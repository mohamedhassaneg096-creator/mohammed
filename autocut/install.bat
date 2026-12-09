@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
cd /d "%~dp0"

set "NO_LAUNCH=0"
if /i "%~1"=="--no-launch" set "NO_LAUNCH=1"

echo ==================================================
echo   AutoCut - Smart Local Discovery ^& Setup (Windows)
echo ==================================================
echo.

REM --------------------------------------------------
REM 1. Search device for an existing Python 3.10+ interpreter
REM --------------------------------------------------
set "SYS_PY="

if exist ".venv\Scripts\python.exe" (
    set "SYS_PY=%~dp0.venv\Scripts\python.exe"
    goto :py_found
)

where python >nul 2>&1
if not errorlevel 1 (
    for /f "delims=" %%p in ('where python 2^>nul') do (
        if not defined SYS_PY (
            echo %%p | findstr /i "WindowsApps" >nul
            if errorlevel 1 set "SYS_PY=%%p"
        )
    )
)
if defined SYS_PY goto :py_found

where py >nul 2>&1
if not errorlevel 1 (
    for /f "delims=" %%p in ('py -3 -c "import sys; print(sys.executable)" 2^>nul') do (
        if exist "%%p" set "SYS_PY=%%p"
    )
)
if defined SYS_PY goto :py_found

for %%R in ("%LocalAppData%\Programs\Python" "%ProgramFiles%") do (
    if exist "%%~R" (
        for /d %%D in ("%%~R\Python3*") do (
            if not defined SYS_PY if exist "%%~D\python.exe" set "SYS_PY=%%~D\python.exe"
        )
    )
)
if not defined SYS_PY if exist "%USERPROFILE%\scoop\shims\python.exe" set "SYS_PY=%USERPROFILE%\scoop\shims\python.exe"
if not defined SYS_PY if exist "%USERPROFILE%\miniconda3\python.exe" set "SYS_PY=%USERPROFILE%\miniconda3\python.exe"
if not defined SYS_PY if exist "%USERPROFILE%\anaconda3\python.exe" set "SYS_PY=%USERPROFILE%\anaconda3\python.exe"
if defined SYS_PY goto :py_found

echo [SCAN] Python not found yet. Attempting automatic install via winget...
where winget >nul 2>&1
if not errorlevel 1 (
    winget install -e --id Python.Python.3.11 --accept-package-agreements --accept-source-agreements
    for %%R in ("%LocalAppData%\Programs\Python" "%ProgramFiles%") do (
        if exist "%%~R" (
            for /d %%D in ("%%~R\Python3*") do (
                if not defined SYS_PY if exist "%%~D\python.exe" set "SYS_PY=%%~D\python.exe"
            )
        )
    )
)

if not defined SYS_PY (
    echo [ERROR] Python 3.11+ was not found on this device.
    echo Please install Python 3.11+ from https://www.python.org/downloads/ and check "Add Python to PATH".
    pause
    exit /b 1
)

:py_found
for /f "tokens=2 delims= " %%v in ('"%SYS_PY%" --version 2^>^&1') do set "PY_VER=%%v"
echo [OK] Using Python %PY_VER% (%SYS_PY%)

REM --------------------------------------------------
REM 2. Create/reuse .venv with --system-site-packages so existing Python libs are reused
REM --------------------------------------------------
set "PY_EXE=%SYS_PY%"
if not exist ".venv\Scripts\python.exe" (
    echo [1/4] Preparing .venv environment (reusing already-installed system libraries)...
    "%SYS_PY%" -m venv --system-site-packages .venv
    if exist ".venv\Scripts\python.exe" (
        set "PY_EXE=%~dp0.venv\Scripts\python.exe"
    ) else (
        echo [WARN] Could not create .venv; continuing directly with %SYS_PY%.
    )
) else (
    echo [1/4] Virtual environment already exists.
    set "PY_EXE=%~dp0.venv\Scripts\python.exe"
)

REM --------------------------------------------------
REM 3. Full local scan first (no unnecessary downloads)
REM --------------------------------------------------
echo [2/4] Scanning PC for Python packages, FFmpeg, FFprobe, and UI fonts...
"%PY_EXE%" -m app.tools_discovery --scan --base-dir "%~dp0"

"%PY_EXE%" -m app.tools_discovery --install-missing-pip --base-dir "%~dp0"
if errorlevel 1 (
    echo [ERROR] Failed installing missing Python packages. Check your internet connection.
    pause
    exit /b 1
)

REM --------------------------------------------------
REM 4. FFmpeg & FFprobe discovery -> install ONLY if genuinely missing
REM --------------------------------------------------
echo [3/4] Checking FFmpeg ^& FFprobe across device paths...
"%PY_EXE%" -m app.tools_discovery --check-ffmpeg --base-dir "%~dp0"
if errorlevel 2 (
    echo [INSTALL] FFmpeg/FFprobe missing. Installing via winget (Gyan.FFmpeg)...
    where winget >nul 2>&1
    if not errorlevel 1 (
        winget install -e --id Gyan.FFmpeg --accept-package-agreements --accept-source-agreements
        "%PY_EXE%" -m app.tools_discovery --check-ffmpeg --base-dir "%~dp0"
    ) else (
        echo [WARN] winget not available. Install FFmpeg manually: winget install Gyan.FFmpeg
    )
)

REM --------------------------------------------------
REM 5. Download ONLY missing offline Arabic fonts
REM --------------------------------------------------
echo [4/4] Checking offline Arabic UI fonts...
"%PY_EXE%" -m app.tools_discovery --download-missing-fonts --base-dir "%~dp0"

REM --------------------------------------------------
REM 6. Bind all discovered tools into settings.json & launch if ready
REM --------------------------------------------------
echo.
"%PY_EXE%" -m app.tools_discovery --bind --base-dir "%~dp0"
if errorlevel 2 (
    echo.
    echo [WARN] Setup finished, but FFmpeg/FFprobe or required packages are still missing.
    echo Install FFmpeg ^(winget install Gyan.FFmpeg^) then double-click run.bat.
    pause
    exit /b 1
)

echo.
echo ==================================================
echo   AutoCut is ready and all tools are bound!
echo ==================================================
if "%NO_LAUNCH%"=="1" exit /b 0

echo Starting AutoCut on http://127.0.0.1:8000 ...
start "" cmd /c "timeout /t 2 /nobreak >nul && start http://127.0.0.1:8000"
"%PY_EXE%" launcher.py
if errorlevel 1 (
    echo.
    echo [ERROR] AutoCut server stopped unexpectedly. Check logs\app.log for details.
    pause
    exit /b 1
)
exit /b 0
