import asyncio
import aiohttp
import json
import base64
import struct

API_KEY = "AIzaSyDvYmKAgHDxg-wzEnNNxXBB2Pqv0c3dNpw"
GEMINI_WS_URL = f"wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key={API_KEY}"
PROXY = "http://127.0.0.1:10809"

class MockTranslationTest:
    """模拟完整的双向翻译流程"""
    
    def __init__(self):
        self.session = None
        self.outbound_ws = None  # 中文→英文
        self.inbound_ws = None   # 英文→中文
        
    async def connect(self):
        """连接两个 Gemini 会话"""
        print("=" * 60)
        print("🧪 WhatsApp Translator - 模拟测试")
        print("=" * 60)
        
        self.session = aiohttp.ClientSession()
        
        # 连接 Outbound 会话 (中→英)
        print("\n📤 [Outbound] 连接 Gemini (中文→英文)...")
        self.outbound_ws = await self.session.ws_connect(
            GEMINI_WS_URL, proxy=PROXY, heartbeat=20
        )
        await self._setup_session(self.outbound_ws, "Chinese", "English")
        print("✅ [Outbound] 连接成功!")
        
        # 连接 Inbound 会话 (英→中)
        print("\n📥 [Inbound] 连接 Gemini (英文→中文)...")
        self.inbound_ws = await self.session.ws_connect(
            GEMINI_WS_URL, proxy=PROXY, heartbeat=20
        )
        await self._setup_session(self.inbound_ws, "English", "Chinese")
        print("✅ [Inbound] 连接成功!")
        
    async def _setup_session(self, ws, src_lang, tgt_lang):
        """发送 setup 消息"""
        setup_msg = {
            "setup": {
                "model": "models/gemini-2.5-flash-native-audio-latest",
                "generationConfig": {
                    "responseModalities": ["AUDIO"],
                    "temperature": 0.3
                },
                "systemInstruction": {
                    "parts": [{
                        "text": f"You are a real-time voice interpreter. Listen to {src_lang} and speak the translation in {tgt_lang}. Be natural and conversational."
                    }]
                },
                "speechConfig": {
                    "languageCode": "en-US" if tgt_lang == "English" else "cmn-CN"
                }
            }
        }
        await ws.send_json(setup_msg)
        
        # 等待 setupComplete
        async for msg in ws:
            if msg.type == aiohttp.WSMsgType.TEXT:
                data = json.loads(msg.data)
                if "setupComplete" in data:
                    return True
            await asyncio.sleep(0.01)
    
    async def test_outbound(self):
        """测试 Outbound 通道 (中文→英文)"""
        print("\n" + "=" * 60)
        print("🎤 测试 Outbound (你说中文 → 对方听英文)")
        print("=" * 60)
        
        # 模拟发送 3 秒的静音音频（用于保持连接）
        print("\n📤 发送 3 秒静音音频...")
        for i in range(10):  # 10 * 300ms = 3秒
            silent_pcm = b'\x00\x00' * 480  # 300ms @ 16kHz
            await self._send_audio(self.outbound_ws, silent_pcm)
            await asyncio.sleep(0.3)
            if i % 3 == 0:
                print(f"  已发送 {i+1}/10 帧")
        
        print("✅ Outbound 测试完成")
        
    async def test_inbound(self):
        """测试 Inbound 通道 (英文→中文)"""
        print("\n" + "=" * 60)
        print("👂 测试 Inbound (对方说英文 → 你听中文)")
        print("=" * 60)
        
        # 模拟发送 3 秒静音音频
        print("\n📥 发送 3 秒静音音频...")
        for i in range(10):
            silent_pcm = b'\x00\x00' * 480
            await self._send_audio(self.inbound_ws, silent_pcm)
            await asyncio.sleep(0.3)
            if i % 3 == 0:
                print(f"  已发送 {i+1}/10 帧")
        
        print("✅ Inbound 测试完成")
    
    async def _send_audio(self, ws, pcm_data):
        """发送音频数据"""
        pcm_base64 = base64.b64encode(pcm_data).decode('utf-8')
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
    
    async def listen_for_responses(self, duration=5):
        """监听响应"""
        print(f"\n⏱️ 监听响应 {duration} 秒...")
        
        async def listen_ws(ws, name):
            count = 0
            start = asyncio.get_event_loop().time()
            
            while asyncio.get_event_loop().time() - start < duration:
                try:
                    msg = await asyncio.wait_for(ws.receive(), timeout=0.5)
                    if msg.type == aiohttp.WSMsgType.TEXT:
                        data = json.loads(msg.data)
                        if "serverContent" in data:
                            count += 1
                            print(f"  [{name}] 收到响应 #{count}")
                except asyncio.TimeoutError:
                    continue
            
            return count
        
        # 同时监听两个通道
        results = await asyncio.gather(
            listen_ws(self.outbound_ws, "Outbound"),
            listen_ws(self.inbound_ws, "Inbound")
        )
        
        print(f"\n📊 响应统计:")
        print(f"  Outbound: {results[0]} 个响应")
        print(f"  Inbound: {results[1]} 个响应")
    
    async def close(self):
        """关闭连接"""
        print("\n" + "=" * 60)
        print("🔌 关闭连接")
        print("=" * 60)
        
        if self.outbound_ws:
            await self.outbound_ws.close()
            print("✅ Outbound 连接已关闭")
        
        if self.inbound_ws:
            await self.inbound_ws.close()
            print("✅ Inbound 连接已关闭")
        
        if self.session:
            await self.session.close()
            print("✅ Session 已关闭")

async def main():
    test = MockTranslationTest()
    
    try:
        # 1. 连接两个会话
        await test.connect()
        
        # 2. 测试 Outbound
        await test.test_outbound()
        
        # 3. 测试 Inbound
        await test.test_inbound()
        
        # 4. 监听响应
        await test.listen_for_responses(duration=5)
        
        print("\n" + "=" * 60)
        print("✅ 模拟测试完成!")
        print("=" * 60)
        
    except Exception as e:
        print(f"\n❌ 测试失败: {e}")
        import traceback
        traceback.print_exc()
    finally:
        await test.close()

if __name__ == "__main__":
    print("开始模拟测试...")
    print(f"代理: {PROXY}")
    print(f"API Key: {API_KEY[:20]}...")
    asyncio.run(main())
