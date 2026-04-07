/**
 * voice.js
 * Gemini Live 实时双向语音翻译 — 商业化版主控逻辑
 *
 * 流程：登录/注册 → 获取 access_token → 换取 ws_token → 连接后端代理 → 翻译
 * 用户无需 Gemini API Key，后端统一管理和计费。
 */

// ─── 语言列表 ──────────────────────────────────────────────────
const LANGUAGES = [
    { code: "zh", name: "Chinese", label: "中文（普通话）" },
    { code: "en", name: "English", label: "English" },
    { code: "ja", name: "Japanese", label: "日本語" },
    { code: "ko", name: "Korean", label: "한국어" },
    { code: "es", name: "Spanish", label: "Español" },
    { code: "fr", name: "French", label: "Français" },
    { code: "de", name: "German", label: "Deutsch" },
    { code: "ar", name: "Arabic", label: "العربية" },
    { code: "pt", name: "Portuguese", label: "Português" },
    { code: "ru", name: "Russian", label: "Русский" },
    { code: "it", name: "Italian", label: "Italiano" },
    { code: "vi", name: "Vietnamese", label: "Tiếng Việt" },
    { code: "th", name: "Thai", label: "ภาษาไทย" },
    { code: "id", name: "Indonesian", label: "Bahasa Indonesia" },
];

const LANG_MAP = Object.fromEntries(LANGUAGES.map(l => [l.code, l]));

// ─── 状态 ──────────────────────────────────────────────────────
let isRunning = false;
let accessToken = "";
let wsToken = "";
let currentUser = null;   // { user_id, email, plan }
let serverUrl = "ws://localhost:8766";

// Gemini Live 客户端（双通道）
let outboundClient = null;
let inboundClient = null;

// 音频相关
let micStream = null;
let tabStream = null;
let outAudioCtx = null;
let inAudioCtx = null;
let playbackCtx = null;

// 播放队列
const outPlayQueue = [];
const inPlayQueue = [];
let isPlayingOut = false;
let isPlayingIn = false;

// 语言配置
let langConfig = {
    outSrc: "zh", outTgt: "en",
    inSrc: "en", inTgt: "zh",
};

// ─── 初始化 ──────────────────────────────────────────────────
document.addEventListener("DOMContentLoaded", async () => {
    populateLangSelects();
    bindEvents();
    await loadSettings();
    await tryAutoLogin();
});

/**
 * 绑定所有按钮事件
 * NOTE: Chrome MV3 CSP 禁止 onclick，必须用 addEventListener
 */
function bindEvents() {
    // 手机验证码
    document.getElementById("btnSendCode").addEventListener("click", doSendSmsCode);
    document.getElementById("btnPhoneLogin").addEventListener("click", doPhoneLogin);
    document.getElementById("btnLogout").addEventListener("click", doLogout);

    // 第三方登录
    document.getElementById("btnGoogle").addEventListener("click", doGoogleLogin);
    document.getElementById("btnWechat").addEventListener("click", doWechatLogin);

    // Enter 键提交
    document.getElementById("smsCode").addEventListener("keydown", (e) => {
        if (e.key === "Enter") doPhoneLogin();
    });

    // 控制
    document.getElementById("btnStart").addEventListener("click", toggleTranslation);
    document.getElementById("btnSettingsTop").addEventListener("click", toggleSettings);
    document.getElementById("btnSaveSettings").addEventListener("click", saveSettings);
    document.getElementById("btnExport").addEventListener("click", exportChat);
    document.getElementById("btnClearChat").addEventListener("click", clearChat);
    document.getElementById("btnUpgrade").addEventListener("click", doUpgrade);

    // 语言选择器
    document.querySelectorAll(".lang-select").forEach(el => {
        el.addEventListener("change", () => {
            saveLangConfig();
            if (isRunning) showHint("语言已更改，请停止后重新开始以生效");
        });
    });
}

function populateLangSelects() {
    ["outSrcLang", "outTgtLang", "inSrcLang", "inTgtLang"].forEach(id => {
        const el = document.getElementById(id);
        if (!el) return;
        LANGUAGES.forEach(lang => {
            const opt = document.createElement("option");
            opt.value = lang.code;
            opt.textContent = lang.label;
            el.appendChild(opt);
        });
    });
}

// ─── 认证流程 ──────────────────────────────────────────────────


// ─── 手机验证码登录 ────────────────────────────────────────────

let smsCountdown = 0;

async function doSendSmsCode() {
    const phone = document.getElementById("phoneNumber").value.trim();
    if (!phone) {
        setAuthHint("phone", "❌ 请输入手机号");
        return;
    }

    const btn = document.getElementById("btnSendCode");
    btn.disabled = true;
    setAuthHint("phone", "⏳ 发送中…");

    try {
        const httpUrl = serverUrl.replace(/^ws/, "http");
        const resp = await fetch(`${httpUrl}/auth/sms/send`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ phone }),
        });
        const data = await resp.json();

        if (!resp.ok) {
            setAuthHint("phone", `❌ ${data.error || "发送失败"}`);
            btn.disabled = false;
            return;
        }

        // 倒计时 60 秒
        smsCountdown = 60;
        setAuthHint("phone", "✅ 验证码已发送");
        const timer = setInterval(() => {
            smsCountdown--;
            btn.textContent = `${smsCountdown}s`;
            if (smsCountdown <= 0) {
                clearInterval(timer);
                btn.textContent = "发送验证码";
                btn.disabled = false;
            }
        }, 1000);
    } catch (e) {
        setAuthHint("phone", `❌ ${e.message}`);
        btn.disabled = false;
    }
}

async function doPhoneLogin() {
    const phone = document.getElementById("phoneNumber").value.trim();
    const code = document.getElementById("smsCode").value.trim();
    if (!phone || !code) {
        setAuthHint("phone", "❌ 请输入手机号和验证码");
        return;
    }

    setAuthHint("phone", "⏳ 验证中…");
    try {
        const httpUrl = serverUrl.replace(/^ws/, "http");
        const resp = await fetch(`${httpUrl}/auth/sms/verify`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ phone, code }),
        });
        const data = await resp.json();
        if (!resp.ok) {
            setAuthHint("phone", `❌ ${data.error || "验证失败"}`);
            return;
        }
        handleOAuthSuccess(data);
    } catch (e) {
        setAuthHint("phone", `❌ ${e.message}`);
    }
}

// ─── Google 登录 ─────────────────────────────────────────────

async function doGoogleLogin() {
    setAuthHint("phone", "");   // 清空其他错误提示
    showHint("⏳ 正在唤起 Google 授权...");

    try {
        // NOTE: voice.html 是通过 chrome.tabs.create 以 chrome-extension:// 协议打开的扩展页面，
        // chrome.identity.getAuthToken 在此上下文可直接调用（有完整扩展权限）
        // 授权弹窗所使用的 client_id 来自 manifest.json 的 oauth2.client_id 字段
        const token = await new Promise((resolve, reject) => {
            chrome.identity.getAuthToken({ interactive: true }, (token) => {
                if (chrome.runtime.lastError) {
                    const msg = chrome.runtime.lastError.message || "未知错误";
                    // 常见错误诊断
                    if (msg.includes("not granted")) {
                        reject(new Error("用户拒绝了 Google 授权，请重试并点击允许"));
                    } else if (msg.includes("OAuth2 not granted or revoked")) {
                        reject(new Error("Google 授权被拒绝或撤销，请检查 Google Cloud Console 配置"));
                    } else if (msg.includes("Invalid client")) {
                        reject(new Error("Client ID 无效，请检查 manifest.json 中 oauth2.client_id 与 Google Cloud Console 是否匹配"));
                    } else {
                        reject(new Error(`获取 Google Token 失败: ${msg}`));
                    }
                    return;
                }
                if (!token) {
                    reject(new Error("获取 Google Token 为空，请重试"));
                    return;
                }
                resolve(token);
            });
        });

        showHint("⏳ 正在验证 Google 账户...");

        // 发送 access_token 到后端验证并登录
        const httpUrl = serverUrl.replace(/^ws/, "http");
        const resp = await fetch(`${httpUrl}/auth/google`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ access_token: token }),
        });

        const data = await resp.json();
        if (!resp.ok) throw new Error(data.error || "Google 后端验证失败");

        handleOAuthSuccess(data);
        showHint("✅ Google 登录成功");
    } catch (e) {
        showHint(`❌ Google 登录失败: ${e.message}`);
        console.error("[Google Login]", e);
    }
}

// ─── 微信登录 ────────────────────────────────────────────────

async function doWechatLogin() {
    // NOTE: 微信 OAuth 需要网页端引导，在新 Tab 打开微信授权页
    try {
        const httpUrl = serverUrl.replace(/^ws/, "http");
        // 通常微信登录需要跳转，这里打开微信扫码页面
        // 后端会返回微信授权 URL
        showHint("微信登录：请在弹出页面中扫码授权");

        // 打开微信 OAuth 授权页
        const wechatAuthUrl = `https://open.weixin.qq.com/connect/qrconnect`
            + `?appid=YOUR_WECHAT_APP_ID`
            + `&redirect_uri=${encodeURIComponent(httpUrl + "/auth/wechat/callback")}`
            + `&response_type=code`
            + `&scope=snsapi_login`
            + `&state=${Math.random().toString(36).slice(2)}#wechat_redirect`;

        // 在新标签页中打开微信授权
        chrome.tabs.create({ url: wechatAuthUrl });
    } catch (e) {
        showHint(`微信登录失败: ${e.message}`);
    }
}

/**
 * OAuth 登录统一成功处理
 * NOTE: Google / 微信 / 手机验证码均调用此函数
 */
async function handleOAuthSuccess(data) {
    accessToken = data.access_token;
    currentUser = {
        user_id: data.user_id,
        email: data.email || data.phone || "",
        plan: data.plan,
        name: data.name || "",
        avatar_url: data.avatar_url || "",
    };
    await saveAuth();
    onLoginSuccess();
}

async function doLogout() {
    accessToken = "";
    wsToken = "";
    currentUser = null;
    if (isRunning) stopTranslation();

    try {
        await chrome.storage.sync.remove(["authToken", "authUser"]);
    } catch (e) { /* 忽略 */ }

    // 切回登录界面
    showAuthUI();
}

/**
 * 尝试自动登录（从存储恢复 token）
 */
async function tryAutoLogin() {
    try {
        const data = await chrome.storage.sync.get(["authToken", "authUser", "serverUrl"]);
        if (data.serverUrl) serverUrl = data.serverUrl;
        if (data.authToken && data.authUser) {
            accessToken = data.authToken;
            currentUser = data.authUser;

            // 验证 token 是否仍有效：请求用量
            const httpUrl = serverUrl.replace(/^ws/, "http");
            const resp = await fetch(`${httpUrl}/usage`, {
                headers: { "Authorization": `Bearer ${accessToken}` },
            });
            if (resp.ok) {
                onLoginSuccess();
                return;
            }
        }
    } catch (e) { /* 忽略 */ }

    showAuthUI();
}

/**
 * 登录成功后的 UI 切换
 */
function onLoginSuccess() {
    // 隐藏登录面板
    document.getElementById("authPanel").style.display = "none";

    // 显示功能面板
    document.getElementById("userBar").style.display = "";
    document.getElementById("langBar").style.display = "";
    document.getElementById("channelBar").style.display = "";
    document.getElementById("controlArea").style.display = "";
    document.getElementById("liveArea").style.display = "";
    document.getElementById("chatSection").style.display = "";
    document.getElementById("btnLogout").style.display = "";

    // 设置用户信息
    document.getElementById("userEmail").textContent = currentUser.email;
    document.getElementById("userPlan").textContent = (currentUser.plan || "free").toUpperCase();

    // 加载用量
    loadUsage();
}

function showAuthUI() {
    document.getElementById("authPanel").style.display = "";
    document.getElementById("userBar").style.display = "none";
    document.getElementById("langBar").style.display = "none";
    document.getElementById("channelBar").style.display = "none";
    document.getElementById("controlArea").style.display = "none";
    document.getElementById("liveArea").style.display = "none";
    document.getElementById("chatSection").style.display = "none";
    document.getElementById("btnLogout").style.display = "none";
}

/**
 * 加载用量数据
 */
async function loadUsage() {
    try {
        const httpUrl = serverUrl.replace(/^ws/, "http");
        const resp = await fetch(`${httpUrl}/usage`, {
            headers: { "Authorization": `Bearer ${accessToken}` },
        });
        if (!resp.ok) return;
        const data = await resp.json();
        const q = data.quota;

        const used = q.used_minutes || 0;
        const limit = q.limit_minutes || 500;
        const pct = limit ? Math.min(100, (used / limit) * 100) : 0;

        document.getElementById("usageFill").style.width = `${pct}%`;
        document.getElementById("usageText").textContent =
            q.limit_minutes ? `${used} / ${limit} 分钟` : `${used} 分钟（无限制）`;
    } catch (e) { /* 忽略 */ }
}

/**
 * 获取 ws_token
 */
async function obtainWsToken() {
    const httpUrl = serverUrl.replace(/^ws/, "http");
    const resp = await fetch(`${httpUrl}/ws-token`, {
        method: "POST",
        headers: {
            "Authorization": `Bearer ${accessToken}`,
            "Content-Type": "application/json",
        },
    });
    if (!resp.ok) throw new Error("获取 ws_token 失败，请重新登录");
    const data = await resp.json();
    wsToken = data.ws_token;
    return wsToken;
}

// ─── 保存/加载设置 ────────────────────────────────────────────

async function saveAuth() {
    try {
        await chrome.storage.sync.set({
            authToken: accessToken,
            authUser: currentUser,
        });
    } catch (e) { /* 忽略 */ }
}

async function loadSettings() {
    try {
        const data = await chrome.storage.sync.get(["serverUrl", "geminiLangConfig"]);
        if (data.serverUrl) {
            serverUrl = data.serverUrl;
            document.getElementById("serverUrl").value = serverUrl;
        }
        if (data.geminiLangConfig) langConfig = data.geminiLangConfig;
    } catch (e) { /* 忽略 */ }
    applyLangToUI();
}

function applyLangToUI() {
    document.getElementById("outSrcLang").value = langConfig.outSrc;
    document.getElementById("outTgtLang").value = langConfig.outTgt;
    document.getElementById("inSrcLang").value = langConfig.inSrc;
    document.getElementById("inTgtLang").value = langConfig.inTgt;
}

async function saveSettings() {
    serverUrl = document.getElementById("serverUrl").value.trim() || "ws://localhost:8766";
    try {
        await chrome.storage.sync.set({ serverUrl });
        showHint("✅ 设置已保存");
    } catch (e) {
        showHint("⚠️ 保存失败");
    }
}

async function saveLangConfig() {
    langConfig = {
        outSrc: document.getElementById("outSrcLang").value,
        outTgt: document.getElementById("outTgtLang").value,
        inSrc: document.getElementById("inSrcLang").value,
        inTgt: document.getElementById("inTgtLang").value,
    };
    try {
        await chrome.storage.sync.set({ geminiLangConfig: langConfig });
    } catch (e) { /* 忽略 */ }
}

// ─── UI 辅助 ──────────────────────────────────────────────────

function setAuthHint(form, msg) {
    const ids = { login: "loginHint", register: "registerHint", phone: "phoneHint" };
    const el = document.getElementById(ids[form]);
    if (el) el.textContent = msg;
}

function showHint(msg) {
    const el = document.getElementById("settingsHint");
    if (el) el.textContent = msg;
    setTimeout(() => { if (el) el.textContent = ""; }, 3000);
}

function toggleSettings() {
    const panel = document.getElementById("settingsPanel");
    panel.style.display = panel.style.display === "none" ? "" : "none";
}

function doUpgrade() {
    // 跳转到升级页面（Stripe Checkout）
    const httpUrl = serverUrl.replace(/^ws/, "http");
    fetch(`${httpUrl}/billing/checkout`, {
        method: "POST",
        headers: {
            "Authorization": `Bearer ${accessToken}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ plan: "pro" }),
    }).then(r => r.json()).then(data => {
        if (data.checkout_url) window.open(data.checkout_url, "_blank");
        else showHint(data.error || "升级功能暂不可用");
    }).catch(() => showHint("无法连接服务器"));
}

// ─── 主控制 ────────────────────────────────────────────────────

async function toggleTranslation() {
    if (isRunning) stopTranslation();
    else await startTranslation();
}

async function startTranslation() {
    // 获取 ws_token
    try {
        await obtainWsToken();
    } catch (e) {
        showHint(`❌ ${e.message}`);
        return;
    }

    isRunning = true;
    updateStartButton(true);

    const outSrcName = LANG_MAP[langConfig.outSrc]?.name || "Chinese";
    const outTgtName = LANG_MAP[langConfig.outTgt]?.name || "English";
    const inSrcName = LANG_MAP[langConfig.inSrc]?.name || "English";
    const inTgtName = LANG_MAP[langConfig.inTgt]?.name || "Chinese";

    // ── 1. Outbound（麦克风 → 翻译） ──
    try {
        outboundClient = new GeminiLiveClient({
            serverUrl,
            wsToken,
            sourceLang: outSrcName,
            targetLang: outTgtName,
            channelId: "outbound",
        });
        setupClientCallbacks(outboundClient, "outbound");
        outboundClient.connect();

        micStream = await navigator.mediaDevices.getUserMedia({
            audio: { channelCount: 1, sampleRate: 16000 },
        });
        await setupAudioPipeline(micStream, outboundClient, "outbound");
    } catch (e) {
        console.error("[Outbound] 启动失败:", e);
        setChannelStatus("outbound", "error", `启动失败: ${e.message}`);
    }

    // ── 2. Inbound（Tab 音频 → 翻译） ──
    try {
        inboundClient = new GeminiLiveClient({
            serverUrl,
            wsToken,
            sourceLang: inSrcName,
            targetLang: inTgtName,
            channelId: "inbound",
        });
        setupClientCallbacks(inboundClient, "inbound");
        inboundClient.connect();

        tabStream = await captureTabAudio();
        if (tabStream) {
            await setupAudioPipeline(tabStream, inboundClient, "inbound");
        } else {
            setChannelStatus("inbound", "error", "Tab 音频捕获失败");
        }
    } catch (e) {
        console.error("[Inbound] 启动失败:", e);
        setChannelStatus("inbound", "error", `启动失败: ${e.message}`);
    }

    if (!playbackCtx) playbackCtx = new AudioContext({ sampleRate: 24000 });
}

function stopTranslation() {
    isRunning = false;
    updateStartButton(false);

    if (outboundClient) { outboundClient.disconnect(); outboundClient = null; }
    if (inboundClient) { inboundClient.disconnect(); inboundClient = null; }

    if (micStream) { micStream.getTracks().forEach(t => t.stop()); micStream = null; }
    if (tabStream) { tabStream.getTracks().forEach(t => t.stop()); tabStream = null; }
    if (outAudioCtx) { outAudioCtx.close(); outAudioCtx = null; }
    if (inAudioCtx) { inAudioCtx.close(); inAudioCtx = null; }

    outPlayQueue.length = 0;
    inPlayQueue.length = 0;

    setChannelStatus("outbound", "disconnected", "已停止");
    setChannelStatus("inbound", "disconnected", "已停止");

    // 刷新用量
    loadUsage();
}

// ─── 音频管道 ──────────────────────────────────────────────────

async function setupAudioPipeline(stream, client, channel) {
    const ctx = new AudioContext({ sampleRate: 48000 });
    await ctx.audioWorklet.addModule("audio-processor.js");

    const source = ctx.createMediaStreamSource(stream);
    const workletNode = new AudioWorkletNode(ctx, "pcm-resampler");

    workletNode.port.onmessage = (e) => {
        if (client && client.isSetupDone) client.sendAudio(e.data.pcmBase64);
        updateMeter(channel === "outbound" ? "meterIn" : "meterOut", e.data.pcmBase64);
    };

    const gainNode = ctx.createGain();
    gainNode.gain.value = 0;
    source.connect(workletNode);
    workletNode.connect(gainNode);
    gainNode.connect(ctx.destination);

    // NOTE: 仅对 outbound 通道（麦克风）进行 Barge-in检测。
    // inbound 通道是 Tab 音频，不需要打断逻辑。
    if (channel === "outbound" && typeof VoiceActivityDetector !== "undefined") {
        const vad = new VoiceActivityDetector(
            ctx,
            stream,
            // onVoiceStart: 当用户开始说话时立即打断当前翻译播放
            () => {
                // 1. 清空 outbound 播放队列
                outPlayQueue.length = 0;
                // 2. 向后端发送打断信号，Gemini 将停止当前输出
                if (client && client.isSetupDone) client.sendBargeIn();
                console.log("[Barge-in] 检测到说话，已打断翻译播放");
            },
            () => { /* onVoiceStop: 无需额外处理 */ },
            {
                threshold: 0.015,
                speakingMinFrames: 5,
                silenceMinFrames: 12,
                smoothing: 0.8,
            }
        );
        vad.start();
        // 将 VAD 实例绑定到鼠标上以便停止时清理
        ctx.__vad = vad;
    }

    if (channel === "outbound") outAudioCtx = ctx;
    else inAudioCtx = ctx;
}

async function captureTabAudio() {
    try {
        const streamId = await new Promise((resolve, reject) => {
            chrome.runtime.sendMessage({ type: "getTabCaptureStreamId" }, (response) => {
                if (chrome.runtime.lastError) { reject(new Error(chrome.runtime.lastError.message)); return; }
                if (response && response.streamId) resolve(response.streamId);
                else reject(new Error(response?.error || "获取 streamId 失败"));
            });
        });
        return await navigator.mediaDevices.getUserMedia({
            audio: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId } },
        });
    } catch (e) {
        console.error("[TabCapture]", e);
        return null;
    }
}

// ─── Gemini 回调 ──────────────────────────────────────────────

function setupClientCallbacks(client, channel) {
    client.onStatusChange = (state, msg) => setChannelStatus(channel, state, msg);

    client.onAudio = (pcmBase64) => {
        const queue = channel === "outbound" ? outPlayQueue : inPlayQueue;
        queue.push(pcmBase64);
        if (channel === "outbound" && !isPlayingOut) playNextAudio("outbound");
        if (channel === "inbound" && !isPlayingIn) playNextAudio("inbound");
    };

    client.onTranscript = (text, role) => {
        updateLiveText(channel, role, text);
        if (role === "model" && text.trim()) {
            const origEl = document.getElementById(channel === "outbound" ? "liveOutOriginal" : "liveInOriginal");
            addBubble(channel === "outbound" ? "me" : "them", origEl?.textContent || "", text);
        }
    };

    // 当 Gemini 输出被打断时：清空队列 + 强制停止当前引擎正在播放的音频
    client.onInterrupted = () => {
        (channel === "outbound" ? outPlayQueue : inPlayQueue).length = 0;
        // NOTE: 必须将 isPlaying 标志设开，否则队列进模式会锹塞
        if (channel === "outbound") isPlayingOut = false;
        else isPlayingIn = false;
        console.log(`[Interrupted] ${channel} 通道已打断`);
    };

    client.onQuotaExceeded = () => {
        showHint("⚠️ 本月额度已用完，请升级套餐");
        stopTranslation();
    };

    client.onAuthRequired = () => {
        showHint("⚠️ 登录已过期");
        doLogout();
    };
}

// ─── 音频播放 ──────────────────────────────────────────────────

async function playNextAudio(channel) {
    const queue = channel === "outbound" ? outPlayQueue : inPlayQueue;
    if (channel === "outbound") isPlayingOut = true; else isPlayingIn = true;

    while (queue.length > 0) {
        const pcmBase64 = queue.shift();
        try {
            const binaryStr = atob(pcmBase64);
            const bytes = new Uint8Array(binaryStr.length);
            for (let i = 0; i < binaryStr.length; i++) bytes[i] = binaryStr.charCodeAt(i);
            const int16 = new Int16Array(bytes.buffer);
            const float32 = new Float32Array(int16.length);
            for (let i = 0; i < int16.length; i++) float32[i] = int16[i] / 32768;

            if (!playbackCtx || playbackCtx.state === "closed") playbackCtx = new AudioContext({ sampleRate: 24000 });
            const buffer = playbackCtx.createBuffer(1, float32.length, 24000);
            buffer.getChannelData(0).set(float32);
            const source = playbackCtx.createBufferSource();
            source.buffer = buffer;
            source.connect(playbackCtx.destination);
            await new Promise(r => { source.onended = r; source.start(); });
        } catch (e) { /* 忽略 */ }
    }

    if (channel === "outbound") isPlayingOut = false; else isPlayingIn = false;
}

// ─── UI 更新 ───────────────────────────────────────────────────

function updateStartButton(running) {
    const icon = document.getElementById("startIcon");
    const text = document.getElementById("startText");
    const btn = document.getElementById("btnStart");
    icon.textContent = running ? "⏹" : "▶";
    text.textContent = running ? "停止翻译" : "开始翻译";
    btn.classList.toggle("running", running);
}

function setChannelStatus(channel, state, msg) {
    const dot = document.getElementById(`${channel}Dot`);
    const text = document.getElementById(`${channel}Text`);
    if (dot) dot.className = `channel-dot dot-${state}`;
    if (text) text.textContent = msg;
}

function updateLiveText(channel, role, text) {
    if (!text || !text.trim()) return;
    const elIds = {
        outbound: { user: "liveOutOriginal", model: "liveOutTranslated" },
        inbound: { user: "liveInOriginal", model: "liveInTranslated" },
    };
    const id = elIds[channel]?.[role];
    if (id) document.getElementById(id).textContent = text;
}

function updateMeter(meterId, pcmBase64) {
    const el = document.getElementById(meterId);
    if (!el) return;
    try {
        const b = atob(pcmBase64);
        const bytes = new Uint8Array(Math.min(b.length, 200));
        for (let i = 0; i < bytes.length; i++) bytes[i] = b.charCodeAt(i);
        const int16 = new Int16Array(bytes.buffer);
        let sum = 0;
        for (let i = 0; i < int16.length; i++) sum += (int16[i] / 32768) ** 2;
        el.style.width = `${Math.min(100, Math.sqrt(sum / int16.length) * 500)}%`;
    } catch (e) { /* 忽略 */ }
}

// ─── 对话记录 ──────────────────────────────────────────────────

function addBubble(speaker, original, translated) {
    if (!translated || !translated.trim()) return;
    const empty = document.getElementById("chatEmpty");
    if (empty) empty.remove();
    const list = document.getElementById("chatList");
    const now = new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const bubble = document.createElement("div");
    bubble.className = `chat-bubble bubble-${speaker}`;
    bubble.innerHTML = `
        <div class="bubble-original">${escHtml(original)}</div>
        <div class="bubble-translated">${escHtml(translated)}</div>
        <div class="bubble-meta">
            <span class="bubble-who">${speaker === "me" ? "我" : "TA"}</span>
            <span class="bubble-engine">Gemini Live</span>
            <span class="bubble-time">${now}</span>
        </div>`;
    list.appendChild(bubble);
    list.scrollTop = list.scrollHeight;
}

function clearChat() {
    document.getElementById("chatList").innerHTML =
        `<div class="chat-empty" id="chatEmpty">点击「开始翻译」进入通话翻译</div>`;
}

function exportChat() {
    const bubbles = document.querySelectorAll(".chat-bubble");
    if (!bubbles.length) return;
    const lines = [`实时翻译记录 — ${new Date().toLocaleString("zh-CN")}\n`];
    bubbles.forEach(b => {
        const who = b.querySelector(".bubble-who")?.textContent || "";
        const orig = b.querySelector(".bubble-original")?.textContent || "";
        const trans = b.querySelector(".bubble-translated")?.textContent || "";
        const time = b.querySelector(".bubble-time")?.textContent || "";
        lines.push(`[${time}] ${who}: ${orig} → ${trans}`);
    });
    const blob = new Blob([lines.join("\n")], { type: "text/plain;charset=utf-8" });
    const a = Object.assign(document.createElement("a"), {
        href: URL.createObjectURL(blob), download: `翻译记录_${Date.now()}.txt`,
    });
    a.click();
    URL.revokeObjectURL(a.href);
}

function escHtml(s) {
    return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
