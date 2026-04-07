@echo off
chcp 65001 >nul
title WhatsApp - Gemini Live

color 0A
cls

echo.
echo  ==========================================
echo   WhatsApp Real-time Translation
echo   Powered by Gemini Live API
echo  ==========================================
echo.

:: 检查虚拟环境
if not exist ".venv\Scripts\python.exe" (
    echo [!] 未找到 Python 虚拟环境，正在创建...
    python -m venv .venv
    if errorlevel 1 (
        echo [错误] 创建虚拟环境失败，请确保 Python 3.10+ 已安装
        pause & exit /b 1
    )
)

:: 检查依赖
echo [1/2] 检查 Python 依赖...
.venv\Scripts\python.exe -c "import aiohttp, jwt, yaml, sqlalchemy" 2>nul
if errorlevel 1 (
    echo [i] 安装依赖中...
    .venv\Scripts\pip.exe install -r requirements.txt -q
    if errorlevel 1 (
        echo [错误] 依赖安装失败
        pause & exit /b 1
    )
)
echo ✅ 依赖检查完成
echo.

:: 检查配置
echo [2/2] 检查配置文件...
if not exist "config.yaml" (
    echo [错误] 未找到 config.yaml
    pause & exit /b 1
)
.venv\Scripts\python.exe -c "import yaml; c=yaml.safe_load(open('config.yaml',encoding='utf-8')); keys=[k for k in c.get('gemini',{}).get('api_keys',[]) if k]; exit(0 if keys else 1)" 2>nul
if errorlevel 1 (
    echo [!] 警告: config.yaml 中未配置 gemini.api_keys，语音翻译不可用
)
echo ✅ 配置检查完成
echo.

:: 启动服务
echo ==========================================
echo  启动 Gemini Live 翻译服务...
echo ==========================================
echo.
echo  HTTP API : http://localhost:8766
echo  WS 代理  : ws://localhost:8766/ws/live/{token}
echo  健康检查 : http://localhost:8766/health
echo.
echo  使用方式:
echo    1. Chrome 安装扩展 (chrome-extension 目录)
echo    2. 打开 WhatsApp Web -^> 点击扩展图标
echo    3. 点击 "打开语音实时翻译" -^> 登录 -^> 开始翻译
echo.

.venv\Scripts\python.exe server.py --config config.yaml --http-port 8766

if errorlevel 1 (
    echo.
    echo ==========================================
    color 0C
    echo [错误] 服务异常退出
    echo 常见原因:
    echo   - config.yaml 配置错误
    echo   - 端口 8766 被占用 (netstat -ano ^| findstr 8766)
    echo   - 依赖未完整安装: pip install -r requirements.txt
    echo ==========================================
    pause
)
