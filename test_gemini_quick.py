import asyncio
import aiohttp
import json

API_KEY = 'AIzaSyDvYmKAgHDxg-wzEnNNxXBB2Pqv0c3dNpw'
URL = f'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key={API_KEY}'

async def test():
    print('[Test] Connecting to Gemini...')
    print(f'[Test] URL: {URL[:80]}...')
    
    session = aiohttp.ClientSession()
    try:
        ws = await session.ws_connect(URL, heartbeat=20)
        print('[Test] WebSocket connected!')
        
        setup = {
            'setup': {
                'model': 'models/gemini-2.5-flash-native-audio-latest',
                'generationConfig': {'responseModalities': ['AUDIO']},
            }
        }
        await ws.send_json(setup)
        print('[Test] Setup sent')
        
        msg = await ws.receive()
        print(f'[Test] Received: {msg}')
        
        await ws.close()
    except Exception as e:
        print(f'[Test] ERROR: {type(e).__name__}: {e}')
    finally:
        await session.close()

asyncio.run(test())
