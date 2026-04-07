"""
gemini_proxy.py
Gemini Live API WebSocket 代理

商业化核心模块：接收客户端音频流，转发到 Gemini Live API，
返回翻译后音频，同时实时计量用量。

架构：
  Chrome 扩展 ←→ (本后端 WebSocket) ←→ Gemini Live API

每个翻译会话对应一个 GeminiLiveProxy 实例，管理：
  - 上游 WebSocket（到 Gemini）
  - 用量累计（音频秒数）
  - 配额检查 + 超额断开
"""

import asyncio
import json
import time
import random
from typing import Optional, Callable

import aiohttp

# Gemini Live API 端点
GEMINI_WS_ENDPOINT = (
    "wss://generativelanguage.googleapis.com/ws/"
    "google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent"
)
DEFAULT_MODEL = "gemini-2.5-flash-native-audio-latest"

# 音频采样参数
INPUT_SAMPLE_RATE = 16000   # 16kHz
INPUT_SAMPLE_WIDTH = 2      # 16-bit = 2 bytes
INPUT_CHANNELS = 1          # mono
BYTES_PER_SECOND = INPUT_SAMPLE_RATE * INPUT_SAMPLE_WIDTH * INPUT_CHANNELS  # 32000


def build_translation_prompt(src_lang: str, tgt_lang: str, context_summary: str = "") -> str:
    """构建翻译系统提示词

    Args:
        src_lang: 源语言
        tgt_lang: 目标语言
        context_summary: 当前对话的上下文摘要，提升术语准确度和循上气连贯性
    """
    base = (
        f"You are a real-time voice interpreter. Your ONLY job is to listen to "
        f"speech in {src_lang} and immediately speak the translation in {tgt_lang}.\n\n"
        f"Rules:\n"
        f"- Translate naturally and conversationally\n"
        f"- Maintain the speaker's tone, emotion, and intent\n"
        f"- Do NOT add explanations, commentary, or greetings\n"
        f"- Do NOT repeat the original language\n"
        f"- If you hear silence or noise, remain completely silent\n"
        f"- Respond as quickly as possible with minimal delay\n"
        f"- For proper nouns and brand names, keep original pronunciation"
    )
    # NOTE: 如果有对话上下文，注入摘要以帮助模型识别术语、话题和语境
    if context_summary:
        base += (
            f"\n\nConversation context (use this to improve accuracy of terminology and references):\n"
            f"{context_summary}"
        )
    return base


# BCP-47 语言代码映射
LANG_CODE_MAP = {
    "Chinese":    "cmn-CN",
    "English":    "en-US",
    "Japanese":   "ja-JP",
    "Korean":     "ko-KR",
    "Spanish":    "es-ES",
    "French":     "fr-FR",
    "German":     "de-DE",
    "Arabic":     "ar-SA",
    "Portuguese": "pt-BR",
    "Russian":    "ru-RU",
    "Italian":    "it-IT",
    "Vietnamese": "vi-VN",
    "Thai":       "th-TH",
    "Indonesian": "id-ID",
}


class GeminiLiveProxy:
    """
    单个翻译会话的 Gemini Live 代理

    负责：
      1. 建立到 Gemini Live API 的上游 WebSocket
      2. 转发客户端音频 → Gemini
      3. 转发 Gemini 翻译音频 → 客户端
      4. 实时累计音频秒数，超额时断开
    """

    def __init__(
        self,
        api_key: str,
        model: str = DEFAULT_MODEL,
        src_lang: str = "Chinese",
        tgt_lang: str = "English",
        channel: str = "outbound",
        user_id: str = "",
        on_usage: Optional[Callable] = None,
        context_summary: str = "",
    ):
        self.api_key = api_key
        self.model = model
        self.src_lang = src_lang
        self.tgt_lang = tgt_lang
        self.channel = channel
        self.user_id = user_id
        # NOTE: 上一次会话的对话摘要，会在 setup 中注入到系统指令
        self.context_summary = context_summary

        # 用量回调：on_usage(user_id, audio_seconds, channel)
        self._on_usage = on_usage

        # 上游 WebSocket 会话
        self._session: Optional[aiohttp.ClientSession] = None
        self._upstream_ws: Optional[aiohttp.ClientWebSocketResponse] = None

        # 状态
        self.is_connected = False
        self.is_setup_done = False
        self._total_input_bytes = 0
        self._total_output_bytes = 0
        self._start_time = 0

        # RTT 延迟监控
        self._rtt_stats = {"min": float("inf"), "max": 0.0, "total": 0.0, "count": 0}
        self._last_audio_send_time: Optional[float] = None

    async def connect(self) -> bool:
        """建立到 Gemini Live API 的上游连接，等待 setupComplete"""
        url = f"{GEMINI_WS_ENDPOINT}?key={self.api_key}"

        try:
            print(f"[GeminiProxy:{self.channel}] 正在连接 Gemini...")
            
            # 创建支持代理的 connector
            proxy_url = "http://127.0.0.1:10809"
            print(f"[GeminiProxy:{self.channel}] 使用代理: {proxy_url}")
            
            # 创建 TCPConnector，支持代理
            from aiohttp import TCPConnector
            connector = TCPConnector(
                ssl=False,  # 测试禁用 SSL 验证
                limit=100,
                limit_per_host=10,
            )
            
            self._session = aiohttp.ClientSession(connector=connector)
            
            print(f"[GeminiProxy:{self.channel}] 连接 WebSocket...")
            try:
                self._upstream_ws = await asyncio.wait_for(
                    self._session.ws_connect(
                        url,
                        heartbeat=20,
                        max_msg_size=10 * 1024 * 1024,
                        proxy=proxy_url,
                        ssl=False,  # 测试禁用 SSL 验证
                    ),
                    timeout=15
                )
            except asyncio.TimeoutError:
                print(f"[GeminiProxy:{self.channel}] 连接超时")
                raise
            except Exception as e:
                print(f"[GeminiProxy:{self.channel}] WebSocket 连接错误: {e}")
                raise
            
            self.is_connected = True
            self._start_time = time.time()
            print(f"[GeminiProxy:{self.channel}] WebSocket 已连接!")

            # 发送 setup 消息
            await self._send_setup()
            print(f"[GeminiProxy:{self.channel}] Setup 已发送，等待响应...")

            # 等待 setupComplete
            try:
                async with asyncio.timeout(20):
                    async for msg in self._upstream_ws:
                        if msg.type == aiohttp.WSMsgType.TEXT:
                            data = json.loads(msg.data)
                            print(f"[GeminiProxy:{self.channel}] 收到: {list(data.keys())}")
                            if "setupComplete" in data:
                                self.is_setup_done = True
                                print(f"[GeminiProxy:{self.channel}] SetupComplete!")
                                return True
                            elif "error" in data:
                                print(f"[GeminiProxy:{self.channel}] Setup错误: {data}")
                                await self.close()
                                return False
                        elif msg.type == aiohttp.WSMsgType.CLOSE:
                            print(f"[GeminiProxy:{self.channel}] 连接被关闭: {msg.data}")
                            break
                        elif msg.type == aiohttp.WSMsgType.ERROR:
                            print(f"[GeminiProxy:{self.channel}] WebSocket 错误")
                            break
            except asyncio.TimeoutError:
                print(f"[GeminiProxy:{self.channel}] 等待setupComplete超时")
                await self.close()
                return False

            return True
        except Exception as e:
            print(f"[GeminiProxy:{self.channel}] 连接失败: {type(e).__name__}: {e}")
            import traceback
            traceback.print_exc()
            await self.close()
            return False

    async def _send_setup(self):
        """发送 Gemini Live setup 消息"""
        setup_msg = {
            "setup": {
                "model": f"models/{self.model}",
                "generationConfig": {
                    "responseModalities": ["AUDIO"],
                    # NOTE: 0.7 比原来的 0.3 更自然，保留说话者情绪特征
                    # 若翻译出现偏差可适当降低至 0.5
                    "temperature": 0.7,
                },
                "systemInstruction": {
                    "parts": [{
                        # NOTE: 注入对话上下文（如有），提升术语和背景理解准确度
                        "text": build_translation_prompt(
                            self.src_lang, self.tgt_lang, self.context_summary
                        ),
                    }],
                },
                "speechConfig": {
                    "languageCode": LANG_CODE_MAP.get(self.tgt_lang, "en-US"),
                    # NOTE: Aoede 是 Gemini 内置声音中情感表达最丰富的一个
                    # 其他可选: Puck（活泼）, Charon（沉稳）, Fenrir（低沉）
                    "voiceConfig": {
                        "prebuiltVoiceConfig": {
                            "voiceName": "Aoede"
                        }
                    },
                },
            },
        }
        await self._upstream_ws.send_json(setup_msg)

    async def relay(self, client_ws) -> dict:
        """
        双向转发主循环

        Args:
            client_ws: 下游客户端 WebSocket（aiohttp.web.WebSocketResponse）

        Returns:
            用量统计 dict: {audio_seconds, duration_seconds, channel}
        """
        # 并发运行：客户端→Gemini 和 Gemini→客户端
        try:
            await asyncio.gather(
                self._client_to_gemini(client_ws),
                self._gemini_to_client(client_ws),
            )
        except asyncio.CancelledError:
            pass
        except Exception as e:
            print(f"[GeminiProxy:{self.channel}] relay 异常: {e}")
        finally:
            await self.close()

        # 返回用量 + RTT 统计
        audio_seconds = self._total_input_bytes / BYTES_PER_SECOND
        rtt = self._rtt_stats
        rtt_avg = round(rtt["total"] / rtt["count"] * 1000, 1) if rtt["count"] > 0 else None
        if rtt_avg is not None:
            print(f"[RTT:{self.channel}] avg={rtt_avg}ms, min={round(rtt['min']*1000,1)}ms, "
                  f"max={round(rtt['max']*1000,1)}ms, count={rtt['count']}")
        return {
            "audio_seconds": round(audio_seconds, 1),
            "duration_seconds": round(time.time() - self._start_time, 1),
            "channel": self.channel,
            "rtt_avg_ms": rtt_avg,
            "rtt_min_ms": round(rtt["min"] * 1000, 1) if rtt["count"] > 0 else None,
            "rtt_max_ms": round(rtt["max"] * 1000, 1) if rtt["count"] > 0 else None,
        }

    async def _client_to_gemini(self, client_ws):
        """客户端 → Gemini：转发音频帧"""
        async for msg in client_ws:
            if msg.type == aiohttp.WSMsgType.TEXT:
                try:
                    data = json.loads(msg.data)

                    # NOTE: 处理前端发来的 Barge-in 打断信号
                    # 向 Gemini 发送 clientContent+turnComplete，让模型立即停止当前音频生成
                    if data.get("type") == "bargeIn":
                        print(f"[GeminiProxy:{self.channel}] 收到 bargeIn 信号，中断 Gemini 输出")
                        if self._upstream_ws and not self._upstream_ws.closed:
                            await self._upstream_ws.send_json({
                                "clientContent": {
                                    "turns": [],
                                    "turnComplete": True,
                                }
                            })
                        # 重置发送时刻，不计入 RTT
                        self._last_audio_send_time = None
                        continue

                    # 客户端发送的音频帧：{ realtimeInput: { mediaChunks: [...] } }
                    if "realtimeInput" in data:
                        # 记录发送时刻，用于 RTT 计算
                        self._last_audio_send_time = time.time()
                        # 累计输入字节数（用于计量）
                        for chunk in data["realtimeInput"].get("mediaChunks", []):
                            if "data" in chunk:
                                # base64 编码的 PCM 数据，实际字节数 ≈ len(base64) * 0.75
                                self._total_input_bytes += len(chunk["data"]) * 3 // 4

                        # 直接转发到 Gemini
                        if self._upstream_ws and not self._upstream_ws.closed:
                            await self._upstream_ws.send_json(data)

                    # 其他消息类型（如 setup 配置更新）也转发
                    elif "setup" not in data:
                        if self._upstream_ws and not self._upstream_ws.closed:
                            await self._upstream_ws.send_json(data)

                except json.JSONDecodeError:
                    pass
            elif msg.type in (aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.ERROR):
                break

    async def _gemini_to_client(self, client_ws):
        """Gemini → 客户端：转发翻译结果"""
        print(f"[GeminiProxy:{self.channel}] 开始接收 Gemini 消息...")
        msg_count = 0
        async for msg in self._upstream_ws:
            msg_count += 1
            if msg.type == aiohttp.WSMsgType.TEXT:
                try:
                    data = json.loads(msg.data)
                    print(f"[GeminiProxy:{self.channel}] 收到消息 #{msg_count}: {list(data.keys())}")

                    # setup 完成
                    if "setupComplete" in data:
                        self.is_setup_done = True
                        print(f"[GeminiProxy:{self.channel}] ✅ SetupComplete 收到!")
                        # 通知客户端 setup 已完成
                        await client_ws.send_json(data)
                        continue

                    # 累计输出音频字节 + 计算 RTT
                    if "serverContent" in data:
                        sc = data["serverContent"]
                        if sc.get("modelTurn", {}).get("parts"):
                            for part in sc["modelTurn"]["parts"]:
                                if part.get("inlineData", {}).get("data"):
                                    self._total_output_bytes += len(part["inlineData"]["data"]) * 3 // 4
                                    # NOTE: 收到首个音频刔时计算 RTT
                                    if self._last_audio_send_time is not None:
                                        rtt = time.time() - self._last_audio_send_time
                                        s = self._rtt_stats
                                        s["min"] = min(s["min"], rtt)
                                        s["max"] = max(s["max"], rtt)
                                        s["total"] += rtt
                                        s["count"] += 1
                                        self._last_audio_send_time = None  # 一次一次取样

                    # 转发到客户端
                    if not client_ws.closed:
                        await client_ws.send_json(data)

                except json.JSONDecodeError as e:
                    print(f"[GeminiProxy:{self.channel}] JSON 解析错误: {e}")
            elif msg.type in (aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.ERROR):
                print(f"[GeminiProxy:{self.channel}] Gemini WebSocket 关闭/错误: {msg.type}")
                break

        print(f"[GeminiProxy:{self.channel}] 消息接收结束，共 {msg_count} 条消息")
        # Gemini 断开时通知客户端
        if not client_ws.closed:
            await client_ws.send_json({
                "error": "upstream_closed",
                "message": "Gemini 连接已断开",
            })

    async def close(self):
        """关闭所有连接"""
        # 上报用量
        if self._on_usage and self._total_input_bytes > 0:
            audio_seconds = self._total_input_bytes / BYTES_PER_SECOND
            self._on_usage(self.user_id, audio_seconds, self.channel)

        if self._upstream_ws and not self._upstream_ws.closed:
            await self._upstream_ws.close()
        if self._session and not self._session.closed:
            await self._session.close()

        self.is_connected = False
        self.is_setup_done = False

    @property
    def audio_seconds_used(self) -> float:
        """当前会话已用音频秒数"""
        return self._total_input_bytes / BYTES_PER_SECOND


class GeminiKeyPool:
    """
    Gemini API Key 池：多 Key 轮转，均衡分配负载

    避免单个 Key 触发 rate limit。
    """

    def __init__(self, api_keys: list[str]):
        if not api_keys:
            raise ValueError("至少需要一个 Gemini API Key")
        self._keys = api_keys
        self._index = 0
        self._lock = asyncio.Lock()

    async def get_key(self) -> str:
        """获取下一个可用 Key（轮转）"""
        async with self._lock:
            key = self._keys[self._index % len(self._keys)]
            self._index += 1
            return key

    @property
    def key_count(self) -> int:
        return len(self._keys)
