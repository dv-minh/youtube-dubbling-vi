@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
title youtube-dubbling-vi server

REM ===== Cấu hình server =====
set "VIDUB_HOST=127.0.0.1"
set "VIDUB_PORT=8000"
REM Model: v3turbo (chất lượng tốt) hoặc v3nano (nhanh hơn, 24 kHz, cho CPU yếu)
set "VIDUB_MODE=v3turbo"
REM Độ chính xác: fp32 (mặc định) hoặc int8 (nhanh hơn ~1,6 lần).
REM Chỉ dùng int8 khi CPU có VNNI; CPU cũ có thể cho tiếng bị rè.
REM Muốn thử int8: đổi dòng dưới thành  set "VIDUB_PRECISION=int8"
set "VIDUB_PRECISION=fp32"
set "VIDUB_CACHE_DIR=%~dp0cache"
set "PYTHONUTF8=1"
set "HF_HUB_DISABLE_SYMLINKS_WARNING=1"

REM ===== Tạo virtualenv và cài thư viện lần đầu =====
if not exist ".venv\.installed" (
    where python >nul 2>&1 || goto :nopython
    if not exist ".venv\Scripts\python.exe" (
        echo Đang tạo virtualenv trong server\.venv ...
        python -m venv .venv || goto :fail
    )
    echo Đang cài thư viện, lần đầu có thể mất vài phút ...
    ".venv\Scripts\python.exe" -m pip install --upgrade pip || goto :fail
    ".venv\Scripts\python.exe" -m pip install -r requirements.txt || goto :fail
    echo ok> ".venv\.installed"
)

REM ===== Chạy server =====
".venv\Scripts\python.exe" main.py
echo.
echo Server đã dừng.
pause
exit /b 0

:nopython
echo Không tìm thấy lệnh python. Hãy cài Python 3.13 từ python.org và tick "Add python.exe to PATH".
pause
exit /b 1

:fail
echo.
echo Cài đặt thất bại. Xem lỗi phía trên, sửa xong thì chạy lại file này.
pause
exit /b 1
