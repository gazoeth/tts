@echo off
echo Starting server...
cd /d "E:\py\whatsapp tts"
set PYTHONUNBUFFERED=1
.venv\Scripts\python.exe server.py --http-port 8766
pause
