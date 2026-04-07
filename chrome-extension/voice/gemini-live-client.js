/**
 * gemini-live-client.js
 * Gemini Live 翻译客户端（商业化版）
 *
 * 连接到后端 WebSocket 代理 /ws/live/{token}，
 * 后端负责转发到 Gemini API 并计量用量。
 * 用户无需接触 Gemini API Key。
 *
 * 使用方法:
 *   const client = new GeminiLiveClient({
 *       serverUrl: "wss://api.yoursite.com",
 *       wsToken: "xxx",
 *       sourceLang: "Chinese",
 *       targetLang: "English",
 *       channelId: "outbound",
 *   });
 *   client.onAudio = (pcmBase64) => { ... };
 *   client.connect();
 *   client.sendAudio(pcmBase64Chunk);
 */

// NOTE: 后端代理模式——不直连 Gemini，使用自有服务器
const DEFAULT_SERVER = "ws://localhost:8766";

class GeminiLiveClient {
    /**
     * @param {Object} options
     * @param {string} options.serverUrl   后端服务器地址（如 wss://api.yoursite.com）
     * @param {string} options.wsToken     登录后获取的 ws_token
     * @param {string} options.sourceLang  源语言名称（如 "Chinese"）
     * @param {string} options.targetLang  目标语言名称（如 "English"）
     * @param {string} [options.channelId] 通道标识（"outbound" | "inbound"）
     */
    constructor({ serverUrl, wsToken, sourceLang, targetLang, channelId = "default" }) {
        this.serverUrl = serverUrl || DEFAULT_SERVER;
        this.wsToken = wsToken;
        this.sourceLang = sourceLang;
        this.targetLang = targetLang;
        this.channelId = channelId;

        /** @type {WebSocket|null} */
        this.ws = null;
        this.isConnected = false;
        this.isSetupDone = false;

        // 重连配置
        this._reconnectTimer = null;
        this._reconnectDelay = 1000;
        this._shouldReconnect = true;

        // ── 外部回调 ──
        /** 收到翻译后音频 PCM base64 */
        this.onAudio = null;
        /** 收到文本转录 (text, role: "user"|"model") */
        this.onTranscript = null;
        /** 连接状态变化 (state, msg) */
        this.onStatusChange = null;
        /** 模型被打断 */
        this.onInterrupted = null;
        /** 配额超出 */
        this.onQuotaExceeded = null;
        /** 需要登录 */
        this.onAuthRequired = null;

        // RTT 延迟追踪器
        this._rttTracker = {
            pendingSendTime: null,  // 最近一条音频帧的发送时刻
            min: Infinity,
            max: 0,
            total: 0,
            count: 0,
        };
    }

    /**
     * 建立 WebSocket 连接到后端代理
     */
    connect() {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) return;

        this._shouldReconnect = true;
        this.isSetupDone = false;
        this._emitStatus("connecting", "正在连接翻译服务…");

        // 构建代理端点 URL（含鉴权和翻译配置参数）
        const wsBase = this.serverUrl.replace(/^http/, "ws");
        const url = `${wsBase}/ws/live/${this.wsToken}`
            + `?channel=${this.channelId}`
            + `&src=${encodeURIComponent(this.sourceLang)}`
            + `&tgt=${encodeURIComponent(this.targetLang)}`;

        this.ws = new WebSocket(url);

        this.ws.onopen = () => {
            this.isConnected = true;
            this._reconnectDelay = 1000;
            clearTimeout(this._reconnectTimer);
            // NOTE: 后端代理会自动发送 setup 到 Gemini，客户端不需要手动发 setup
            this._emitStatus("connecting", "等待翻译服务就绪…");
        };

        this.ws.onmessage = (event) => {
            try {
                const msg = JSON.parse(event.data);
                this._handleMessage(msg);
            } catch (e) {
                console.error(`[GeminiLive:${this.channelId}] 消息解析失败:`, e);
            }
        };

        this.ws.onerror = () => {
            this._emitStatus("error", "连接错误");
        };

        this.ws.onclose = (e) => {
            this.isConnected = false;
            this.isSetupDone = false;
            const reason = e.reason || `code=${e.code}`;

            // 401 = token 无效/过期
            if (e.code === 4001 || e.code === 1008) {
                this._emitStatus("error", "登录已过期，请重新登录");
                if (this.onAuthRequired) this.onAuthRequired();
                return; // 不自动重连
            }

            // 429 = 配额超出
            if (e.code === 4029) {
                this._emitStatus("error", "本月额度已用完");
                if (this.onQuotaExceeded) this.onQuotaExceeded();
                return;
            }

            this._emitStatus("disconnected", `已断开 (${reason})`);

            // 自动重连
            if (this._shouldReconnect) {
                this._reconnectTimer = setTimeout(() => {
                    this._reconnectDelay = Math.min(this._reconnectDelay * 1.5, 30000);
                    this.connect();
                }, this._reconnectDelay);
            }
        };
    }

    /**
     * 处理服务端消息
     */
    _handleMessage(msg) {
        // 错误消息
        if (msg.error) {
            console.error(`[GeminiLive:${this.channelId}] 服务端错误:`, msg.error, msg.message);
            if (msg.error === "quota_exceeded") {
                if (this.onQuotaExceeded) this.onQuotaExceeded();
            }
            return;
        }

        // setup 完成确认（来自 Gemini 经代理转发）
        if (msg.setupComplete) {
            this.isSetupDone = true;
            this._emitStatus("connected", `已连接 (${this.channelId})`);
            return;
        }

        // 服务端内容（Gemini 翻译结果经代理转发）
        if (msg.serverContent) {
            const sc = msg.serverContent;

            if (sc.interrupted) {
                if (this.onInterrupted) this.onInterrupted();
                return;
            }

            if (sc.modelTurn && sc.modelTurn.parts) {
                for (const part of sc.modelTurn.parts) {
                    if (part.inlineData && part.inlineData.data) {
                        if (this.onAudio) this.onAudio(part.inlineData.data);
                    }
                    if (part.text) {
                        if (this.onTranscript) this.onTranscript(part.text, "model");
                    }
                }
            }

            if (sc.inputTranscription && sc.inputTranscription.text) {
                if (this.onTranscript) this.onTranscript(sc.inputTranscription.text, "user");
            }

            if (sc.outputTranscription && sc.outputTranscription.text) {
                if (this.onTranscript) this.onTranscript(sc.outputTranscription.text, "model");
            }
        }
    }

    /**
     * 发送音频数据帧
     * @param {string} pcmBase64 base64 编码的 PCM 16-bit 16kHz mono 音频
     */
    sendAudio(pcmBase64) {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.isSetupDone) return;

        // 记录发送时刻，用于 RTT 计算
        this._rttTracker.pendingSendTime = performance.now();

        const msg = {
            realtimeInput: {
                mediaChunks: [{
                    mimeType: "audio/pcm;rate=16000",
                    data: pcmBase64,
                }],
            },
        };

        this.ws.send(JSON.stringify(msg));
    }

    /**
     * 发送 Barge-in 打断信号
     * 当 VAD 检测到本地用户开始说话时调用，
     * 通知后端立即中断 Gemini 的当前输出生成
     */
    sendBargeIn() {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
        this.ws.send(JSON.stringify({ type: "bargeIn" }));
        console.log(`[GeminiLive:${this.channelId}] 已发送 bargeIn 信号`);
    }

    /**
     * 断开连接
     */
    disconnect() {
        this._shouldReconnect = false;
        clearTimeout(this._reconnectTimer);
        if (this.ws) {
            this.ws.close();
            this.ws = null;
        }
        this.isConnected = false;
        this.isSetupDone = false;
        this._emitStatus("disconnected", "已手动断开");
    }

    _emitStatus(state, msg) {
        if (this.onStatusChange) this.onStatusChange(state, msg);
    }
}

// 导出供 voice.js 使用
window.GeminiLiveClient = GeminiLiveClient;
