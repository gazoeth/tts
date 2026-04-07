import asyncio
import aiohttp
import json

GEMINI_WS_ENDPOINT = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent'
API_KEY = 'AIzaSyDvYmKAgHDxg-wzEnNNxXBB2Pqv0c3dNpw'

async def test_gemini():
    url = f'{GEMINI_WS_ENDPOINT}?key={API_KEY}'
    print(f'[Test] URL: {url[:60]}...')
    
    session = aiohttp.ClientSession()
    try:
        print('[Test] Connecting WebSocket...')
        ws = await session.ws_connect(url, heartbeat=20)
        print('[Test] ✅ WebSocket connected!')
        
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
        
        # 等待响应，最多10秒
        try:
            async with asyncio.timeout(10):
                async for msg in ws:
                    if msg.type == aiohttp.WSMsgType.TEXT:
                        data = json.loads(msg.data)
                        print(f'[Test] Received: {json.dumps(data, indent=2)[:200]}')
                        if 'setupComplete' in data:
                            print('[Test] ✅ SetupComplete received!')
                            break
                        if 'error' in data:
                            print(f'[Test] ❌ Error: {data}')
                            break
        except asyncio.TimeoutError:
            print('[Test] ❌ Timeout waiting for setupComplete')
        
        await ws.close()
    except Exception as e:
        print(f'[Test] ❌ Error: {e}')
    finally:
        await session.close()

if __name__ == '__main__':
    print('='*50)
    print('Gemini Live API Connection Test')
    print('='*50)
    asyncio.run(test_gemini())
    print('='*50)
    print('Test complete')
    input('Press Enter to exit...')
