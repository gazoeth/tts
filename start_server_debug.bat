@echo off
cd /d "E:\py\whatsapp tts"
echo Starting server...
.venv\Scripts\python.exe -u server.py --http-port 8766
pause
