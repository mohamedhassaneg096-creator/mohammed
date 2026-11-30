"""Unit & FFmpeg integration tests for Stage 5 Sound Effects (SFX) library, AI command validation, hard capping, ducking mix, and secret redaction."""

from __future__ import annotations

import shutil
import sys
import tempfile
import unittest
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT_DIR))

from app.matching import match_segments_to_transcript, parse_numbered_segments
from app.project import create_project, get_project_dir, save_cuts, save_project
from app.render import export_timeline_video
from app.scenes import scan_scenes_folder
from app.settings_store import (
    build_problem_report,
    get_public_global_settings,
    redact_secrets,
    save_global_settings,
)
from app.sfx import (
    HARD_MAX_SFX_PCT,
    add_sfx_batch,
    delete_sfx_item,
    list_sfx_library,
    load_sfx_plan,
    mix_narration_with_sfx,
    rename_sfx_item,
    save_sfx_plan,
    validate_and_apply_ai_commands,
)
from app.timeline import build_timeline
from app.transcribe import probe_media_duration
from app.transcript_import import parse_and_normalize_transcript
from tests.make_sample import make_sine_audio, make_solid_scene_image


class TestStage5Sfx(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="autocut_sfx_test_"))
        self.lib_dir = self.tmp / "sfx_library"
        self.proj_dir = self.tmp / "projects"

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_batch_library_dedup_search_pagination_and_scale(self) -> None:
        # 1) Create real WAV samples + dedup test
        wav1 = make_sine_audio(self.tmp / "thunder_boom.wav", duration_s=1.2)
        wav2 = make_sine_audio(self.tmp / "ocean_waves.wav", duration_s=1.5)
        b1 = wav1.read_bytes()
        b2 = wav2.read_bytes() + b"\x00\x01"

        res = add_sfx_batch(
            [
                ("thunder_boom.wav", b1),
                ("ocean_waves.wav", b2),
                ("thunder_boom_dup.wav", b1),  # duplicate bytes should dedup
                ("ignore_me.txt", b"not audio"),
            ],
            library_root=self.lib_dir,
        )
        self.assertEqual(len(res["skipped"]), 1)
        self.assertEqual(res["total"], 2)

        # Rename first SFX
        first_id = res["added"][0]["id"]
        renamed = rename_sfx_item(first_id, "رعد قوي", library_root=self.lib_dir)
        self.assertIsNotNone(renamed)
        self.assertEqual(renamed["name"], "رعد قوي")

        # Search
        found = list_sfx_library(search="رعد", offset=0, limit=20, library_root=self.lib_dir)
        self.assertEqual(found["matched"], 1)
        self.assertEqual(found["items"][0]["id"], first_id)

        # Scale sanity check with 1,200 batch entries via unique raw bytes
        batch = [(f"sfx_{i:04d}.wav", f"RIFF_FAKE_{i}".encode("utf-8")) for i in range(1200)]
        res_many = add_sfx_batch(batch, library_root=self.lib_dir)
        self.assertGreaterEqual(res_many["total"], 1200)
        page1 = list_sfx_library(search="", offset=0, limit=40, library_root=self.lib_dir)
        page2 = list_sfx_library(search="", offset=40, limit=40, library_root=self.lib_dir)
        self.assertEqual(len(page1["items"]), 40)
        self.assertEqual(len(page2["items"]), 40)
        self.assertNotEqual(page1["items"][0]["id"], page2["items"][0]["id"])

        # Delete works cleanly
        self.assertTrue(delete_sfx_item(first_id, library_root=self.lib_dir))

    def test_ai_command_validation_and_hard_volume_ceiling(self) -> None:
        lib = [
            {"id": "sfx_a", "name": "رعد", "duration": 1.4},
            {"id": "sfx_b", "name": "إنذار", "duration": 1.1},
        ]
        transcript = {
            "words": [
                {"text": "بدأت", "start": 1.2, "end": 1.5},
                {"text": "العاصفة", "start": 2.4, "end": 2.9},
            ]
        }
        commands = [
            # Valid with over-limit volume -> clamped strictly to max_sfx_pct (35 <= 45)
            {"sfx_id": "sfx_a", "sfx_name": "رعد", "time_sec": 2.8, "after_word": "العاصفة", "volume_pct": 99, "reason": "عاصفة"},
            # Missing SFX -> ignored gracefully with warning
            {"sfx_id": "sfx_missing", "sfx_name": "انفجار غير موجود", "time_sec": 4.0, "volume_pct": 25},
            # Out-of-bounds timestamp -> ignored gracefully with warning
            {"sfx_id": "sfx_b", "sfx_name": "إنذار", "time_sec": 95.0, "volume_pct": 20},
        ]
        res = validate_and_apply_ai_commands(
            commands=commands,
            library_items=lib,
            audio_duration=10.0,
            max_sfx_pct=35.0,
            transcript=transcript,
        )
        self.assertEqual(len(res["placements"]), 1)
        self.assertEqual(res["placements"][0]["sfx_id"], "sfx_a")
        self.assertLessEqual(res["placements"][0]["volume_pct"], 35.0)
        self.assertLessEqual(res["placements"][0]["volume_pct"], HARD_MAX_SFX_PCT)
        self.assertEqual(len(res["ignored_warnings"]), 3)

    def test_ffmpeg_mix_ducking_and_export_integration(self) -> None:
        proj = create_project("مشروع مؤثرات", projects_root=self.proj_dir)
        pid = proj["id"]
        pdir = get_project_dir(pid, self.proj_dir)

        narr = make_sine_audio(pdir / "audio" / "voice.wav", duration_s=4.0)
        sfx_wav = make_sine_audio(self.tmp / "whoosh.wav", duration_s=0.8)
        added = add_sfx_batch([("whoosh.wav", sfx_wav.read_bytes())], library_root=self.lib_dir)
        sfx_id = added["added"][0]["id"]

        # Direct mix with sidechaincompress ducking + hard ceiling clamp
        mixed_out = self.tmp / "mixed.m4a"
        plan = save_sfx_plan(
            pid,
            {
                "master_sfx_pct": 30,
                "max_sfx_pct": 85,  # must clamp down to HARD_MAX_SFX_PCT (45)
                "ducking_enabled": True,
                "placements": [
                    {"id": "pl1", "sfx_id": sfx_id, "sfx_name": "whoosh", "time_sec": 1.2, "duration": 0.8, "volume_pct": 90}
                ],
            },
            audio_duration=4.0,
            projects_root=self.proj_dir,
        )
        self.assertLessEqual(plan["max_sfx_pct"], HARD_MAX_SFX_PCT)
        self.assertLessEqual(plan["placements"][0]["volume_pct"], HARD_MAX_SFX_PCT)

        mix_narration_with_sfx(
            narration_path=narr,
            out_audio_path=mixed_out,
            sfx_plan=plan,
            settings={"resource_mode": "light"},
            library_root=self.lib_dir,
        )
        self.assertTrue(mixed_out.exists())
        self.assertAlmostEqual(probe_media_duration(mixed_out), 4.0, delta=0.4)

        # Full timeline export loads sfx_plan cleanly
        scenes_dir = pdir / "scenes"
        scenes_dir.mkdir(parents=True, exist_ok=True)
        make_solid_scene_image(scenes_dir / "1.png", 1, width=320, height=180)
        make_solid_scene_image(scenes_dir / "2.png", 2, width=320, height=180)

        parsed = parse_numbered_segments("1. مشهد أول\n2. مشهد ثاني")
        tr = parse_and_normalize_transcript(
            "1\n00:00:00,000 --> 00:00:02,000\nمشهد أول\n\n2\n00:00:02,000 --> 00:00:04,000\nمشهد ثاني\n",
            audio_duration=4.0,
            filename="t.srt",
        )
        cuts = match_segments_to_transcript(parsed["segments"], tr, audio_duration=4.0)
        save_cuts(pid, cuts, projects_root=self.proj_dir)
        scan = scan_scenes_folder(pid, scenes_dir, [1, 2], projects_root=self.proj_dir)
        tl = build_timeline(cuts, scan["scenes"], fps=24)

        # Save default sfx_plan and verify load + export without crash
        loaded = load_sfx_plan(pid, projects_root=self.proj_dir)
        self.assertEqual(len(loaded["placements"]), 1)

        report = export_timeline_video(
            project_id=pid,
            audio_path=narr,
            timeline=tl,
            settings={"resolution": "320x180", "width": 320, "height": 180, "fps": 24, "resource_mode": "light"},
            motions_data={"global_strength": 15, "assignments": {}},
            projects_root=self.proj_dir,
        )
        self.assertTrue(Path(report["output_path"]).exists())

    def test_ai_key_masking_and_redaction(self) -> None:
        sfile = self.tmp / "settings.json"
        fake_key = "AIzaSyFakeDemoSecretKey1234567890"
        save_global_settings(
            {"ai_sfx": {"api_key": fake_key, "model": "gemini-4-hydrogen", "connected": True}},
            settings_file=sfile,
        )
        pub = get_public_global_settings(sfile)
        self.assertNotIn(fake_key, str(pub))
        self.assertTrue(pub["ai_sfx"]["has_api_key"])
        self.assertNotEqual(pub["ai_sfx"]["api_key_masked"], fake_key)

        redacted = redact_secrets(f"Error calling Gemini with key={fake_key}", settings_file=sfile)
        self.assertNotIn(fake_key, redacted)
        rep = build_problem_report({"ffmpeg_ok": True}, settings_file=sfile)
        self.assertNotIn(fake_key, rep)


if __name__ == "__main__":
    unittest.main()
