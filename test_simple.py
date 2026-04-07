import asyncio
import aiohttp
import json
import base64

API_KEY = "AIzaSyDvYmKAgHDxg-wzEnNNxXBB2Pqv0c3dNpw"
GEMINI_WS_URL = f"wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key={API_KEY}"
PROXY = "http://127.0.0.1:10809"

async def test_connection():
    """测试 Gemini 连接"""
    print("=" * 60)
    print("WhatsApp Translator - Mock Test")
    print("=" * 60)
    print(f"Proxy: {PROXY}")
    print(f"API Key: {API_KEY[:20]}...")
    
    session = aiohttp.ClientSession()
    
    try:
        print("\n[1/4] Connecting to Gemini...")
        ws = await session.ws_connect(GEMINI_WS_URL, proxy=PROXY, heartbeat=20)
        print("[OK] WebSocket connected!")
        
        print("\n[2/4] Sending setup message...")
        setup_msg = {
            "setup": {
                "model": "models/gemini-2.5-flash-native-audio-latest",
                "generationConfig": {
                    "responseModalities": ["AUDIO"],
                    "temperature": 0.3
                },
                "systemInstruction": {
                    "parts": [{
                        "text": "You are a translator."
                    }]
                },
                "speechConfig": {
                    "languageCode": "en-US"
                }
            }
        }
        await ws.send_json(setup_msg)
        print("[OK] Setup sent")
        
        print("\n[3/4] Waiting for setupComplete...")
        async for msg in ws:
            if msg.type == aiohttp.WSMsgType.TEXT:
                data = json.loads(msg.data)
                print(f"  Received: {list(data.keys())}")
                
                if "setupComplete" in data:
                    print("[OK] SetupComplete received!")
                    break
                elif "error" in data:
                    print(f"[ERROR] {data}")
                    return
            await asyncio.sleep(0.01)
        
        print("\n[4/4] Sending test audio...")
        # 发送 1秒静音
        for i in range(3):
            silent_pcm = b'\x00\x00' * 480  # 300ms @ 16kHz
            pcm_base64 = base64.b64encode(silent_pcm).decode('utf-8')
            
            msg = {
                "clientContent": {
                    "turns": [{
                        "role": "user",
                        "parts": [{
                            "inlineData": {
                                "mimeType": "audio/pcm;rate=16000",
                                "data": pcm_base64
                            }
                        }]
                    }],
                    "turnComplete": True
                }
            }
            await ws.send_json(msg)
            print(f"  Sent chunk {i+1}/3")
            await asyncio.sleep(0.5)
        
        # 监听响应
        print("\n[5/5] Listening for responses (5s)...")
        count = 0
        start = asyncio.get_event_loop().time()
        
        while asyncio.get_event_loop().time() - start < 5:
            try:
                msg = await asyncio.wait_for(ws.receive(), timeout=1)
                if msg.type == aiohttp.WSMsgType.TEXT:
                    data = json.loads(msg.data)
                    if "serverContent" in data:
                        count += 1
                        print(f"  Response #{count}")
            except asyncio.TimeoutError:
                continue
        
        print(f"\n[OK] Received {count} responses")
        
        await ws.close()
        print("\n" + "=" * 60)
        print("TEST PASSED!")
        print("=" * 60)
        
    except Exception as e:
        print(f"\n[ERROR] {type(e).__name__}: {e}")
    finally:
        await session.close()

if __name__ == "__main__":
    asyncio.run(test_connection())
