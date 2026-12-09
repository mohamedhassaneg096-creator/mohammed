@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
cd /d "%~dp0"

set "PY_EXE="

REM 1. Prefer .venv if present, otherwise locate existing Python on device
if exist ".venv\Scripts\python.exe" (
    set "PY_EXE=%~dp0.venv\Scripts\python.exe"
) else (
    where python >nul 2>&1
    if not errorlevel 1 (
        for /f "delims=" %%p in ('where python 2^>nul') do (
            if not defined PY_EXE (
                echo %%p | findstr /i "WindowsApps" >nul
                if errorlevel 1 set "PY_EXE=%%p"
            )
        )
    )
    if not defined PY_EXE (
        for %%R in ("%LocalAppData%\Programs\Python" "%ProgramFiles%") do (
            if exist "%%~R" (
                for /d %%D in ("%%~R\Python3*") do (
                    if not defined PY_EXE if exist "%%~D\python.exe" set "PY_EXE=%%~D\python.exe"
                )
            )
        )
    )
)

REM 2. If Python is missing or tools need first-time incremental setup, run smart discovery setup
if not defined PY_EXE (
    echo [SETUP] First-time setup: searching device and installing missing tools...
    call "%~dp0install.bat" --no-launch
    if errorlevel 1 exit /b 1
    if exist ".venv\Scripts\python.exe" set "PY_EXE=%~dp0.venv\Scripts\python.exe"
)

if not defined PY_EXE (
    for /f "delims=" %%p in ('where python 2^>nul') do if not defined PY_EXE set "PY_EXE=%%p"
)

if not defined PY_EXE (
    echo [ERROR] Could not locate Python executable after setup.
    pause
    exit /b 1
)

"%PY_EXE%" -m app.tools_discovery --check-ready --base-dir "%~dp0" >nul 2>&1
if errorlevel 2 (
    echo [SETUP] Missing tools detected. Running incremental setup...
    call "%~dp0install.bat" --no-launch
    if errorlevel 1 exit /b 1
    if exist ".venv\Scripts\python.exe" set "PY_EXE=%~dp0.venv\Scripts\python.exe"
)

REM 3. Bind discovered tool paths (FFmpeg/FFprobe/Python/Vibe) and launch immediately
"%PY_EXE%" -m app.tools_discovery --bind --base-dir "%~dp0" >nul 2>&1

echo Starting AutoCut server on http://127.0.0.1:8000 ...
start "" cmd /c "timeout /t 2 /nobreak >nul && start http://127.0.0.1:8000"

"%PY_EXE%" launcher.py
if errorlevel 1 (
    echo.
    echo [ERROR] AutoCut server stopped unexpectedly. Check logs\app.log for details.
    pause
    exit /b 1
)
