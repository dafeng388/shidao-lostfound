@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 石岛凤凰中学 - 校园失物招领

where python >nul 2>nul
if errorlevel 1 (
  echo.
  echo 未检测到 Python，请先安装 Python 3：https://www.python.org/downloads/
  echo 安装时请勾选 "Add Python to PATH"。
  echo.
  pause
  exit /b 1
)

python server.py

echo.
echo 服务已停止，按任意键关闭窗口。
pause >nul
