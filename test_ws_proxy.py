import asyncio
import aiohttp

API_KEY = 'AIzaSyDvYmKAgHDxg-wzEnNNxXBB2Pqv0c3dNpw'
URL = f'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key={API_KEY}'
PROXY = 'http://127.0.0.1:10809'

async def test():
    print(f'Connecting via proxy {PROXY}...')
    session = aiohttp.ClientSession()
    try:
        ws = await session.ws_connect(URL, proxy=PROXY, heartbeat=20)
        print('WebSocket connected!')
        
        setup = {
            'setup': {
                'model': 'models/gemini-2.5-flash-native-audio-latest',
                'generationConfig': {'responseModalities': ['AUDIO']},
            }
        }
        await ws.send_json(setup)
        print('Setup sent')
        
        msg = await asyncio.wait_for(ws.receive(), timeout=10)
        print(f'Received: {msg}')
        
        await ws.close()
    except Exception as e:
        print(f'Error: {type(e).__name__}: {e}')
    finally:
        await session.close()

asyncio.run(test())
