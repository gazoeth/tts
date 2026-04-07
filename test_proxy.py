import asyncio
import aiohttp
import json
import os

GEMINI_WS_ENDPOINT = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent'
API_KEY = 'AIzaSyDvYmKAgHDxg-wzEnNNxXBB2Pqv0c3dNpw'

async def test_gemini():
    url = f'{GEMINI_WS_ENDPOINT}?key={API_KEY}'
    print(f'[Test] URL: {url}')
    
    # Check system proxy
    try:
        import winreg
        key = winreg.OpenKey(winreg.HKEY_CURRENT_USER, r'Software\Microsoft\Windows\CurrentVersion\Internet Settings')
        proxy_enable, _ = winreg.QueryValueEx(key, 'ProxyEnable')
        proxy_server, _ = winreg.QueryValueEx(key, 'ProxyServer')
        print(f'[Test] Windows proxy enabled: {proxy_enable}, server: {proxy_server}')
    except Exception as e:
        print(f'[Test] Cannot read Windows proxy: {e}')
    
    # Try WITHOUT proxy first
    print('\n[Test] === Trying WITHOUT proxy ===')
    await try_connect(None)
    
    # Try WITH proxy
    proxy_url = 'http://127.0.0.1:10809'
    print(f'\n[Test] === Trying WITH proxy {proxy_url} ===')
    await try_connect(proxy_url)

async def try_connect(proxy_url):
    session = aiohttp.ClientSession()
    try:
        url = f'{GEMINI_WS_ENDPOINT}?key={API_KEY}'
        print(f'[Test] Connecting WebSocket...')
        
        ws = await session.ws_connect(url, heartbeat=20, proxy=proxy_url)
        print(f'[Test] Connected!')
        
        setup_msg = {
            'setup': {
                'model': 'models/gemini-2.5-flash-native-audio-latest',
                'generationConfig': {'responseModalities': ['AUDIO']},
                'systemInstruction': {'parts': [{'text': 'Translate'}]},
            }
        }
        
        print(f'[Test] Sending: {json.dumps(setup_msg)}')
        await ws.send_json(setup_msg)
        print(f'[Test] Setup sent')
        
        # Wait for response with timeout
        try:
            print(f'[Test] Waiting for response (10s timeout)...')
            msg = await asyncio.wait_for(ws.receive(), timeout=10)
            print(f'[Test] Received: {msg.type}')
            
            if msg.type == aiohttp.WSMsgType.TEXT:
                data = json.loads(msg.data)
                print(f'[Test] Data: {json.dumps(data, indent=2)}')
            else:
                print(f'[Test] Non-text message: {msg}')
        except asyncio.TimeoutError:
            print('[Test] TIMEOUT waiting for response')
        
        await ws.close()
        print('[Test] Connection closed')
        
    except Exception as e:
        print(f'[Test] ERROR: {type(e).__name__}: {e}')
    finally:
        await session.close()

if __name__ == '__main__':
    print('='*60)
    print('Gemini Live API Test')
    print('='*60)
    asyncio.run(test_gemini())
    input('Press Enter...')
