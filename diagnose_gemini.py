import asyncio
import aiohttp
import json
import base64
import sys

API_KEY = "AIzaSyDvYmKAgHDxg-wzEnNNxXBB2Pqv0c3dNpw"
GEMINI_WS_URL = f"wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key={API_KEY}"

# 测试不同的代理配置
PROXY_CONFIGS = [
    ("无代理", None),
    ("V2RayN HTTP", "http://127.0.0.1:10809"),
    ("Clash HTTP", "http://127.0.0.1:7890"),
    ("V2RayN SOCKS5", "socks5://127.0.0.1:10808"),
]

async def test_gemini_connection(proxy_name, proxy_url):
    """测试 Gemini 连接"""
    print(f"\n{'='*60}")
    print(f"测试: {proxy_name}")
    print(f"代理: {proxy_url or '直连'}")
    print('='*60)
    
    session = aiohttp.ClientSession()
    
    try:
        # 1. 连接 WebSocket
        print("[1/5] 连接 WebSocket...")
        ws = await asyncio.wait_for(
            session.ws_connect(GEMINI_WS_URL, proxy=proxy_url, heartbeat=20),
            timeout=10
        )
        print("  ✅ WebSocket 连接成功")
        
        # 2. 发送 setup
        print("[2/5] 发送 setup 消息...")
        setup_msg = {
            "setup": {
                "model": "models/gemini-2.5-flash-native-audio-latest",
                "generationConfig": {
                    "responseModalities": ["AUDIO"],
                    "temperature": 0.3
                },
                "systemInstruction": {
                    "parts": [{"text": "You are a translator."}]
                },
                "speechConfig": {
                    "languageCode": "en-US"
                }
            }
        }
        await ws.send_json(setup_msg)
        print("  ✅ Setup 消息已发送")
        
        # 3. 等待 setupComplete
        print("[3/5] 等待 setupComplete...")
        setup_complete = False
        start_time = asyncio.get_event_loop().time()
        
        while asyncio.get_event_loop().time() - start_time < 10:
            try:
                msg = await asyncio.wait_for(ws.receive(), timeout=1)
                
                if msg.type == aiohttp.WSMsgType.TEXT:
                    data = json.loads(msg.data)
                    print(f"  收到: {list(data.keys())}")
                    
                    if "setupComplete" in data:
                        print("  ✅ SetupComplete 收到!")
                        setup_complete = True
                        break
                    elif "error" in data:
                        print(f"  ❌ Setup 错误: {data}")
                        return False
                        
                elif msg.type == aiohttp.WSMsgType.CLOSE:
                    print(f"  ❌ 连接被关闭: {msg.data}")
                    return False
                elif msg.type == aiohttp.WSMsgType.ERROR:
                    print(f"  ❌ WebSocket 错误")
                    return False
                    
            except asyncio.TimeoutError:
                continue
        
        if not setup_complete:
            print("  ❌ 等待 setupComplete 超时")
            return False
        
        # 4. 发送测试音频
        print("[4/5] 发送测试音频...")
        for i in range(3):
            # 1秒静音音频 (16kHz, 16-bit PCM)
            silent_pcm = b'\x00\x00' * 16000
            pcm_base64 = base64.b64encode(silent_pcm).decode('utf-8')
            
            audio_msg = {
                "realtimeInput": {
                    "mediaChunks": [{
                        "mimeType": "audio/pcm;rate=16000",
                        "data": pcm_base64
                    }]
                }
            }
            
            try:
                await ws.send_json(audio_msg)
                print(f"  ✅ 音频块 {i+1} 已发送")
            except Exception as e:
                print(f"  ❌ 发送音频块 {i+1} 失败: {e}")
                return False
            
            await asyncio.sleep(0.5)
        
        # 5. 监听响应
        print("[5/5] 监听响应 (5秒)...")
        response_count = 0
        start_time = asyncio.get_event_loop().time()
        
        while asyncio.get_event_loop().time() - start_time < 5:
            try:
                msg = await asyncio.wait_for(ws.receive(), timeout=1)
                
                if msg.type == aiohttp.WSMsgType.TEXT:
                    data = json.loads(msg.data)
                    if "serverContent" in data:
                        response_count += 1
                        print(f"  收到响应 #{response_count}")
                elif msg.type == aiohttp.WSMsgType.CLOSE:
                    print(f"  ⚠️ 连接关闭: {msg.data}")
                    break
                    
            except asyncio.TimeoutError:
                continue
            except Exception as e:
                print(f"  ⚠️ 接收错误: {e}")
                break
        
        print(f"\n📊 结果: 收到 {response_count} 个响应")
        
        await ws.close()
        print("✅ 测试通过!" if response_count > 0 else "⚠️ 测试完成但未收到响应")
        return response_count > 0
        
    except asyncio.TimeoutError:
        print("❌ 连接超时")
        return False
    except Exception as e:
        print(f"❌ 错误: {type(e).__name__}: {e}")
        return False
    finally:
        await session.close()

async def main():
    print("="*60)
    print("Gemini API 连接诊断工具")
    print("="*60)
    print(f"API Key: {API_KEY[:20]}...")
    print(f"Model: gemini-2.5-flash-native-audio-latest")
    
    results = []
    
    for name, proxy in PROXY_CONFIGS:
        success = await test_gemini_connection(name, proxy)
        results.append((name, proxy, success))
        await asyncio.sleep(1)
    
    # 打印总结
    print("\n" + "="*60)
    print("测试结果总结")
    print("="*60)
    for name, proxy, success in results:
        status = "✅ 通过" if success else "❌ 失败"
        print(f"{status} - {name} ({proxy or '直连'})")
    
    # 推荐配置
    working = [r for r in results if r[2]]
    if working:
        print(f"\n💡 推荐配置: {working[0][0]} ({working[0][1] or '直连'})")
    else:
        print("\n❌ 所有配置都失败，请检查网络连接")

if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\n\n已取消")
        sys.exit(0)
