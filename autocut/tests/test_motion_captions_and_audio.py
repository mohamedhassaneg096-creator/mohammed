"""Tests for Stage 4 bilingual scene caption persistence/AI translation and audio+motion preview muxing."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.motion import render_image_motion_clip
from app.project import (
    create_project,
    get_project_dir,
    load_scene_translations,
    save_scene_translations,
)
from app.sfx_ai import is_mostly_arabic, translate_scene_to_arabic_ai, translate_scenes_ai
from app.transcribe import probe_media_duration
from tests.make_sample import make_sine_audio, make_solid_scene_image


class TestStage4CaptionsAndAudioPreview(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp_obj = tempfile.TemporaryDirectory()
        self.tmp = Path(self.tmp_obj.name)
        self.proj_root = self.tmp / "projects"
        self.proj_root.mkdir(parents=True, exist_ok=True)

    def tearDown(self) -> None:
        self.tmp_obj.cleanup()

    def test_scene_translations_persistence_roundtrip(self) -> None:
        proj = create_project("مشروع ترجمة", projects_root=self.proj_root)
        pid = proj["id"]

        empty = load_scene_translations(pid, projects_root=self.proj_root)
        self.assertEqual(empty.get("items"), {})

        payload = {
            "items": {
                "1": {
                    "source_hash": "abc123",
                    "source": "Rain falls softly over the neon city",
                    "ar": "يهطل المطر بهدوء فوق مدينة النيون",
                    "en": "Rain falls softly over the neon city",
                },
                "2": {
                    "source_hash": "def456",
                    "source": "في قلب الأندلس بدأت القصة",
                    "ar": "في قلب الأندلس بدأت القصة",
                    "en": "",
                },
            }
        }
        save_scene_translations(pid, payload, projects_root=self.proj_root)
        loaded = load_scene_translations(pid, projects_root=self.proj_root)
        self.assertEqual(loaded["items"]["1"]["ar"], "يهطل المطر بهدوء فوق مدينة النيون")
        self.assertEqual(loaded["items"]["2"]["ar"], "في قلب الأندلس بدأت القصة")

    def test_translate_scenes_ai_validation_and_arabic_skip(self) -> None:
        self.assertTrue(is_mostly_arabic("أشرقت الشمس فوق المدينة"))
        self.assertFalse(is_mostly_arabic("Rain falls softly"))
        self.assertFalse(is_mostly_arabic("Guten Morgen Berlin"))

        with self.assertRaises(ValueError):
            translate_scene_to_arabic_ai(api_key="", text="Hello")

        # Arabic text must skip API calls completely (works even with empty api_key)
        self.assertEqual(
            translate_scene_to_arabic_ai(api_key="", text="في قلب الأندلس"),
            "في قلب الأندلس",
        )
        self.assertEqual(translate_scenes_ai(api_key="test-key", scenes=[]), {})

        fake_resp = {
            "candidates": [
                {
                    "content": {
                        "parts": [{"text": "يهطل المطر بهدوء"}]
                    }
                }
            ]
        }

        with patch("app.sfx_ai._http_json", return_value=fake_resp) as mock_http:
            out = translate_scenes_ai(
                api_key="test-key",
                scenes=[
                    {"id": 1, "text": "Rain falls softly"},
                    {"id": 2, "text": "أشرقت الشمس فوق المدينة"},
                ],
                model="gemini-4-hydrogen",
            )
            # Only non-Arabic scene #1 should hit the AI API; scene #2 is skipped
            self.assertEqual(mock_http.call_count, 1)
            self.assertEqual(out["1"]["ar"], "يهطل المطر بهدوء")
            self.assertEqual(out["1"]["en"], "Rain falls softly")
            self.assertEqual(out["2"]["ar"], "أشرقت الشمس فوق المدينة")
            self.assertEqual(out["2"]["en"], "")

        # Multi-scene one-shot batch test: 4 non-Arabic scenes + 1 Arabic scene -> ONE single API call!
        batch_fake_resp = {
            "candidates": [
                {
                    "content": {
                        "parts": [
                            {
                                "text": json.dumps(
                                    [
                                        {"id": "1", "ar": "في فجر هادئ"},
                                        {"id": "3", "ar": "تتألق أضواء المدينة"},
                                        {"id": "4", "ar": "يمشي المسافر وحيداً"},
                                        {"id": "5", "ar": "حتى يطلع النهار"},
                                    ],
                                    ensure_ascii=False,
                                )
                            }
                        ]
                    }
                }
            ]
        }
        with patch("app.sfx_ai._http_json", return_value=batch_fake_resp) as mock_batch_http:
            out_batch = translate_scenes_ai(
                api_key="test-key",
                scenes=[
                    {"id": 1, "text": "At a quiet dawn"},
                    {"id": 2, "text": "الشمس ساطعة في السماء"},
                    {"id": 3, "text": "City lights shimmer"},
                    {"id": 4, "text": "The traveler walks alone"},
                    {"id": 5, "text": "Until morning breaks"},
                ],
                model="gemini-4-hydrogen",
            )
            self.assertEqual(mock_batch_http.call_count, 1)
            self.assertEqual(out_batch["1"]["ar"], "في فجر هادئ")
            self.assertEqual(out_batch["2"]["ar"], "الشمس ساطعة في السماء")
            self.assertEqual(out_batch["2"]["en"], "")
            self.assertEqual(out_batch["3"]["ar"], "تتألق أضواء المدينة")
            self.assertEqual(out_batch["4"]["ar"], "يمشي المسافر وحيداً")
            self.assertEqual(out_batch["5"]["ar"], "حتى يطلع النهار")

    def test_motion_preview_mux_with_scene_audio_slice(self) -> None:
        proj = create_project("معاينة بالصوت", projects_root=self.proj_root)
        pid = proj["id"]
        pdir = get_project_dir(pid, self.proj_root)
        img_path = make_solid_scene_image(pdir / "scene_1.png", 1)
        audio_path = make_sine_audio(pdir / "voice.wav", duration_s=4.0)

        seg_start = 1.0
        seg_dur = 1.5
        fps = 24
        vid_only = pdir / "vid_only.mp4"
        out_mp4 = pdir / "preview_with_audio.mp4"

        render_image_motion_clip(
            src_image=img_path,
            out_clip=vid_only,
            frame_count=int(round(seg_dur * fps)),
            width=854,
            height=480,
            fps=fps,
            background_fill="blurred",
            motion={"type": "zoom_in", "x": 0.4, "y": 0.4, "strength": 18, "ease": True},
            global_strength=15,
            ffmpeg_threads=2,
        )
        mux_cmd = [
            "ffmpeg", "-y",
            "-threads", "2",
            "-i", str(vid_only),
            "-ss", f"{seg_start:.3f}",
            "-t", f"{seg_dur:.3f}",
            "-i", str(audio_path),
            "-c:v", "copy",
            "-c:a", "aac",
            "-b:a", "128k",
            "-shortest",
            str(out_mp4),
        ]
        res = subprocess.run(mux_cmd, capture_output=True, text=True)
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertTrue(out_mp4.exists())

        probe = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "stream=codec_type", "-of", "json", str(out_mp4)],
            capture_output=True,
            text=True,
        )
        streams = {s["codec_type"] for s in json.loads(probe.stdout)["streams"]}
        self.assertIn("video", streams)
        self.assertIn("audio", streams)
        self.assertAlmostEqual(probe_media_duration(out_mp4), seg_dur, delta=0.25)


if __name__ == "__main__":
    unittest.main()
