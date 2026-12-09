"""Unit tests for Windows smart tool discovery, incremental dependency checks, and binding."""

from __future__ import annotations

import json
import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT_DIR))

from app.settings_store import (
    build_problem_report,
    get_public_global_settings,
    load_global_settings,
    save_global_settings,
)
from app.tools_discovery import (
    REQUIRED_FONTS,
    bind_discovered_tools,
    check_fonts_status,
    check_python_requirements,
    find_tool_executable,
    get_ffmpeg_bin,
    get_ffprobe_bin,
    inject_tool_paths,
    scan_all_tools,
)


def _make_fake_exec(path: Path) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("#!/bin/sh\necho fake\n", encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    return path


class TestToolsDiscovery(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp_ctx = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp_ctx.name)
        self.base_dir = self.tmp / "autocut"
        (self.base_dir / "app").mkdir(parents=True)
        (self.base_dir / "web" / "fonts").mkdir(parents=True)
        (self.base_dir / "requirements.txt").write_text(
            "fastapi>=0.115.0\nuvicorn[standard]>=0.30.0\nPillow>=10.4.0\nopencv-python-headless>=4.10.0\n",
            encoding="utf-8",
        )

    def tearDown(self) -> None:
        self._tmp_ctx.cleanup()

    def test_incremental_pip_checks_only_missing_packages(self) -> None:
        req_file = self.base_dir / "requirements.txt"

        # Case 1: 3 already installed (case/hyphen variations), 1 missing (opencv-python-headless)
        partial_installed = {
            "fastapi": "0.116.1",
            "uvicorn": "0.32.0",
            "pillow": "10.4.0",
        }
        res_partial = check_python_requirements(req_file, installed_map=partial_installed)
        self.assertFalse(res_partial["satisfied"])
        self.assertEqual(len(res_partial["installed"]), 3)
        self.assertEqual(res_partial["missing"], ["opencv-python-headless>=4.10.0"])
        self.assertEqual(res_partial["missing_names"], ["opencv-python-headless"])

        # Case 2: Version too old triggers targeted upgrade of only that package
        outdated_installed = {
            "fastapi": "0.100.0",
            "uvicorn": "0.32.0",
            "pillow": "10.4.0",
            "opencv-python-headless": "4.10.0.84",
        }
        res_outdated = check_python_requirements(req_file, installed_map=outdated_installed)
        self.assertFalse(res_outdated["satisfied"])
        self.assertEqual(res_outdated["missing"], ["fastapi>=0.115.0"])

        # Case 3: Everything already installed -> zero downloads
        full_installed = {
            "fastapi": "0.115.0",
            "uvicorn": "0.34.0",
            "pillow": "11.0.0",
            "opencv-python-headless": "4.11.0",
        }
        res_full = check_python_requirements(req_file, installed_map=full_installed)
        self.assertTrue(res_full["satisfied"])
        self.assertEqual(res_full["missing"], [])

    def test_discovers_ffmpeg_in_winget_outside_path_and_binds_env(self) -> None:
        local_app = self.tmp / "LocalAppData"
        winget_bin = (
            local_app
            / "Microsoft"
            / "WinGet"
            / "Packages"
            / "Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe"
            / "ffmpeg-7.1-full_build"
            / "bin"
        )
        fake_ff = _make_fake_exec(winget_bin / "ffmpeg.exe")
        fake_fp = _make_fake_exec(winget_bin / "ffprobe.exe")

        mock_env = {
            "PATH": str(self.tmp / "empty_path"),
            "LOCALAPPDATA": str(local_app),
            "ProgramFiles": str(self.tmp / "ProgramFiles"),
            "USERPROFILE": str(self.tmp / "User"),
        }

        found_ff = find_tool_executable("ffmpeg", base_dir=self.base_dir, env=mock_env)
        self.assertEqual(Path(found_ff).resolve(), fake_ff.resolve())
        found_fp = find_tool_executable(
            "ffprobe",
            base_dir=self.base_dir,
            env=mock_env,
            preferred_dir=Path(found_ff).parent,
        )
        self.assertEqual(Path(found_fp).resolve(), fake_fp.resolve())

        # Bind tools into settings.json (while preserving existing user settings) + PATH
        settings_path = self.base_dir / "settings.json"
        save_global_settings({"update_source": {"repo": "owner/repo"}}, settings_file=settings_path)

        bound = bind_discovered_tools(
            base_dir=self.base_dir,
            settings_file=settings_path,
            env=mock_env,
            save=True,
            probe_versions=False,
        )
        self.assertTrue(bound["ffmpeg_ok"])
        self.assertTrue(bound["ffprobe_ok"])
        self.assertEqual(Path(bound["ffmpeg_path"]).resolve(), fake_ff.resolve())
        self.assertIn(str(winget_bin.resolve()), mock_env["PATH"])
        self.assertEqual(Path(mock_env["AUTOCUT_FFMPEG_BIN"]).resolve(), fake_ff.resolve())
        self.assertEqual(Path(mock_env["AUTOCUT_FFPROBE_BIN"]).resolve(), fake_fp.resolve())

        saved = load_global_settings(settings_file=settings_path)
        self.assertEqual(saved["update_source"]["repo"], "owner/repo")
        self.assertTrue(saved["tools"]["auto_discovered"])
        self.assertEqual(Path(saved["tools"]["ffmpeg_path"]).resolve(), fake_ff.resolve())
        self.assertEqual(Path(saved["tools"]["ffprobe_path"]).resolve(), fake_fp.resolve())

    def test_scan_all_tools_ready_when_everything_present(self) -> None:
        # Place ffmpeg/ffprobe inside autocut/tools/ffmpeg/bin
        tools_bin = self.base_dir / "tools" / "ffmpeg" / "bin"
        _make_fake_exec(tools_bin / "ffmpeg.exe")
        _make_fake_exec(tools_bin / "ffprobe.exe")

        # Populate all 4 fonts (>1024 bytes each)
        for fname in REQUIRED_FONTS:
            (self.base_dir / "web" / "fonts" / fname).write_bytes(b"wOF2" + b"0" * 2048)

        fonts_res = check_fonts_status(self.base_dir / "web")
        self.assertTrue(fonts_res["satisfied"])
        self.assertEqual(fonts_res["missing_files"], [])

        scan = scan_all_tools(
            base_dir=self.base_dir,
            settings_file=self.base_dir / "settings.json",
            env={"PATH": ""},
            installed_map={
                "fastapi": "0.115.6",
                "uvicorn": "0.32.0",
                "pillow": "10.4.0",
                "opencv-python-headless": "4.10.0",
            },
            probe_versions=False,
        )
        self.assertTrue(scan["ready"])
        self.assertFalse(scan["needs_download"])
        self.assertEqual(scan["missing_items"], [])

    def test_get_ffmpeg_bin_prefers_injected_env_var(self) -> None:
        custom_dir = self.tmp / "custom_ffmpeg"
        fake_ff = _make_fake_exec(custom_dir / "ffmpeg.exe")
        fake_fp = _make_fake_exec(custom_dir / "ffprobe.exe")

        old_ff = os.environ.get("AUTOCUT_FFMPEG_BIN")
        old_fp = os.environ.get("AUTOCUT_FFPROBE_BIN")
        old_path = os.environ.get("PATH", "")
        try:
            inject_tool_paths(str(fake_ff), str(fake_fp), env=os.environ)
            self.assertEqual(Path(get_ffmpeg_bin(self.base_dir)).resolve(), fake_ff.resolve())
            self.assertEqual(Path(get_ffprobe_bin(self.base_dir)).resolve(), fake_fp.resolve())
        finally:
            if old_ff is None:
                os.environ.pop("AUTOCUT_FFMPEG_BIN", None)
            else:
                os.environ["AUTOCUT_FFMPEG_BIN"] = old_ff
            if old_fp is None:
                os.environ.pop("AUTOCUT_FFPROBE_BIN", None)
            else:
                os.environ["AUTOCUT_FFPROBE_BIN"] = old_fp
            os.environ["PATH"] = old_path

    def test_batch_scripts_and_settings_integration(self) -> None:
        install_bat = (ROOT_DIR / "install.bat").read_text(encoding="utf-8")
        run_bat = (ROOT_DIR / "run.bat").read_text(encoding="utf-8")

        self.assertNotIn("whisper", install_bat.lower())
        self.assertIn("--system-site-packages", install_bat)
        self.assertIn("--install-missing-pip", install_bat)
        self.assertIn("--check-ffmpeg", install_bat)
        self.assertIn("--download-missing-fonts", install_bat)
        self.assertIn("--bind", install_bat)
        self.assertIn("launcher.py", install_bat)

        self.assertIn("--check-ready", run_bat)
        self.assertIn("install.bat", run_bat)
        self.assertIn("--bind", run_bat)
        self.assertIn("launcher.py", run_bat)

        sfile = self.base_dir / "settings.json"
        save_global_settings({"tools": {"ffmpeg_path": "C:\\ffmpeg\\bin\\ffmpeg.exe", "auto_discovered": True}}, settings_file=sfile)
        pub = get_public_global_settings(settings_file=sfile)
        self.assertEqual(pub["tools"]["ffmpeg_path"], "C:\\ffmpeg\\bin\\ffmpeg.exe")
        rep = build_problem_report(
            {"ffmpeg_ok": True, "ffmpeg_version": "ffmpeg 7.1", "rapidfuzz_ok": True},
            base_dir=ROOT_DIR,
            settings_file=sfile,
        )
        self.assertIn("C:\\ffmpeg\\bin\\ffmpeg.exe", rep)


if __name__ == "__main__":
    unittest.main()
