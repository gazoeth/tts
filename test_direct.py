import asyncio
import aiohttp
import json
import os

GEMINI_WS_ENDPOINT = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent'
API_KEY = 'AIzaSyDvYmKAgHDxg-wzEnNNxXBB2Pqv0c3dNpw'

async def test_gemini():
    url = f'{GEMINI_WS_ENDPOINT}?key={API_KEY}'
    print(f'[Test] Connecting to Gemini...')
    print(f'[Test] URL: {url[:80]}...')
    
    # Check proxy settings
    proxy_url = None
    for env_var in ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']:
        proxy_url = os.environ.get(env_var)
        if proxy_url:
            print(f'[Test] Using proxy from env: {proxy_url}')
            break
    
    session = aiohttp.ClientSession()
    try:
        print(f'[Test] Connecting WebSocket (proxy={proxy_url})...')
        ws = await session.ws_connect(url, heartbeat=20, proxy=proxy_url)
        print('[Test] WebSocket connected!')
        
        setup_msg = {
            'setup': {
                'model': 'models/gemini-2.5-flash-native-audio-latest',
                'generationConfig': {'responseModalities': ['AUDIO'], 'temperature': 0.3},
                'systemInstruction': {'parts': [{'text': 'You are a translator.'}]},
                'speechConfig': {'languageCode': 'en-US'}
            }
        }
        print('[Test] Sending setup...')
        await ws.send_json(setup_msg)
        print('[Test] Setup sent, waiting for response...')
        
        msg_count = 0
        async for msg in ws:
            msg_count += 1
            print(f'[Test] Received msg #{msg_count}: type={msg.type}')
            
            if msg.type == aiohttp.WSMsgType.TEXT:
                try:
                    data = json.loads(msg.data)
                    print(f'[Test] Data keys: {list(data.keys())}')
                    print(f'[Test] Data: {json.dumps(data, indent=2)[:500]}')
                    
                    if 'setupComplete' in data:
                        print('[Test] SUCCESS: SetupComplete received!')
                        break
                    if 'error' in data:
                        print(f'[Test] ERROR: {data}')
                        break
                except json.JSONDecodeError as e:
                    print(f'[Test] JSON decode error: {e}')
            elif msg.type in (aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.ERROR):
                print(f'[Test] WebSocket closed/error: {msg.type}')
                break
            
            if msg_count > 10:
                print('[Test] Received 10 messages, stopping')
                break
        
        await ws.close()
    except asyncio.TimeoutError:
        print('[Test] TIMEOUT: Connection timed out')
    except Exception as e:
        print(f'[Test] ERROR: {type(e).__name__}: {e}')
    finally:
        await session.close()
        print('[Test] Session closed')

if __name__ == '__main__':
    print('='*60)
    print('Gemini Live API Test - Direct Connection')
    print('='*60)
    asyncio.run(test_gemini())
    print('='*60)
    print('Test complete')
