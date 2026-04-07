/**
 * background.js
 * Service Worker：处理来自 content.js 的翻译请求
 * 通过 chrome.runtime.onMessage 接收消息并调用翻译 API
 */

// NOTE: 在 MV3 中 Service Worker 不能有长期运行的变量，
// 每次被唤醒都是全新的执行环境

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.type === "TRANSLATE") {
        handleTranslation(request)
            .then(result => sendResponse({ success: true, result }))
            .catch(err => sendResponse({ success: false, error: err.message }));
        return true; // 保持消息通道开放（异步响应必须）
    }

    if (request.type === "GET_SETTINGS") {
        chrome.storage.sync.get(defaultSettings, settings => {
            sendResponse(settings);
        });
        return true;
    }

    // ── Google 登录：在 background 中调用 identity API ──
    // NOTE: chrome.identity.getAuthToken 只能在 background / popup 中调用，
    // voice.html 是 web_accessible_resource，权限受限，需要通过消息转发
    if (request.type === "GET_GOOGLE_TOKEN") {
        chrome.identity.getAuthToken({ interactive: true }, (token) => {
            if (chrome.runtime.lastError) {
                sendResponse({ error: chrome.runtime.lastError.message });
            } else {
                sendResponse({ token });
            }
        });
        return true;
    }

    // ── Gemini Live 语音翻译：Tab 音频捕获 ──
    if (request.type === "getTabCaptureStreamId") {
        handleTabCapture(sender)
            .then(streamId => sendResponse({ streamId }))
            .catch(err => sendResponse({ error: err.message }));
        return true;
    }
});

/**
 * 获取当前活跃的 WhatsApp Tab 音频流 ID
 * NOTE: chrome.tabCapture.getMediaStreamId 需要在 background 中调用
 * @param {chrome.runtime.MessageSender} sender 消息发送者
 * @returns {Promise<string>} streamId
 */
async function handleTabCapture(sender) {
    // 查找 WhatsApp Web Tab
    const tabs = await chrome.tabs.query({ url: "https://web.whatsapp.com/*", active: true });
    let targetTabId;

    if (tabs.length > 0) {
        targetTabId = tabs[0].id;
    } else {
        // 如果没有活跃的 WhatsApp Tab，尝试使用发送消息的 Tab
        const allWhatsAppTabs = await chrome.tabs.query({ url: "https://web.whatsapp.com/*" });
        if (allWhatsAppTabs.length > 0) {
            targetTabId = allWhatsAppTabs[0].id;
        } else {
            throw new Error("未找到 WhatsApp Web 标签页，请先打开 web.whatsapp.com");
        }
    }

    // 获取 Tab 音频流 ID
    return new Promise((resolve, reject) => {
        chrome.tabCapture.getMediaStreamId(
            { targetTabId },
            (streamId) => {
                if (chrome.runtime.lastError) {
                    reject(new Error(chrome.runtime.lastError.message));
                } else {
                    resolve(streamId);
                }
            }
        );
    });
}


/** 默认设置 */
const defaultSettings = {
    enabled: true,
    engine: "google",         // "google" | "deepl"
    sourceLang: "auto",       // 接收翻译源语言
    targetLang: "zh-CN",      // 接收翻译目标语言
    outboundLang: "en",       // 发送翻译目标语言
    blockChineseSend: false,  // 禁发中文开关
    autoTranslateOutbound: false,  // 自动翻译发送
    deeplApiKey: "",
    showOriginal: true,       // 是否在翻译下方保留原文
};

/**
 * 根据当前设置调用对应翻译引擎
 */
async function handleTranslation(request) {
    const settings = await getSettings();
    const { text, direction } = request;

    // direction: "inbound"（对方→我方，翻译为中文）| "outbound"（我方→对方，翻译为英文）
    const sourceLang = direction === "inbound" ? settings.sourceLang : "zh";
    const targetLang = direction === "inbound" ? settings.targetLang : settings.outboundLang;

    if (settings.engine === "deepl" && settings.deeplApiKey) {
        return await translateWithDeepL(text, sourceLang, targetLang, settings.deeplApiKey);
    } else {
        return await translateWithGoogle(text, sourceLang, targetLang);
    }
}

/**
 * Google Translate 免费接口（无需 API Key）
 * 限制：单次请求文本量不宜超过 5000 字符
 */
async function translateWithGoogle(text, sourceLang, targetLang) {
    const sl = sourceLang === "auto" ? "auto" : sourceLang;
    const url = new URL("https://translate.googleapis.com/translate_a/single");
    url.searchParams.set("client", "gtx");
    url.searchParams.set("sl", sl);
    url.searchParams.set("tl", targetLang);
    url.searchParams.set("dt", "t");
    url.searchParams.set("q", text);

    const response = await fetch(url.toString());
    if (!response.ok) {
        throw new Error(`Google 翻译请求失败: ${response.status}`);
    }

    const data = await response.json();
    // 返回结构: [[["翻译结果", "原文", null, null, 1], ...], ...]
    const translated = data[0]
        .filter(item => item[0])
        .map(item => item[0])
        .join("");

    return translated;
}

/**
 * DeepL Free API（需要用户提供 API Key）
 * 质量高于 Google，适合专业外贸场景
 */
async function translateWithDeepL(text, sourceLang, targetLang, apiKey) {
    // DeepL 目标语言格式与 Google 不同，需要转换
    const deeplTarget = convertToDeepLLang(targetLang);
    const deeplSource = sourceLang === "auto" ? null : sourceLang.toUpperCase();

    const body = new URLSearchParams();
    body.append("text", text);
    body.append("target_lang", deeplTarget);
    if (deeplSource) body.append("source_lang", deeplSource);

    // DeepL Free API 域名
    const apiUrl = "https://api-free.deepl.com/v2/translate";
    const response = await fetch(apiUrl, {
        method: "POST",
        headers: {
            "Authorization": `DeepL-Auth-Key ${apiKey}`,
            "Content-Type": "application/x-www-form-urlencoded",
        },
        body: body.toString(),
    });

    if (!response.ok) {
        const err = await response.text();
        throw new Error(`DeepL 翻译失败: ${response.status} - ${err}`);
    }

    const data = await response.json();
    return data.translations[0].text;
}

/**
 * 将通用语言代码转换为 DeepL 格式
 * 例如: "zh-CN" → "ZH", "en" → "EN"
 */
function convertToDeepLLang(lang) {
    const map = {
        "zh-CN": "ZH",
        "zh-TW": "ZH",
        "zh": "ZH",
        "en": "EN-US",
        "ja": "JA",
        "ko": "KO",
        "de": "DE",
        "fr": "FR",
        "es": "ES",
        "ru": "RU",
        "pt": "PT-BR",
        "ar": "AR",
    };
    return map[lang] || lang.toUpperCase();
}

/**
 * 从 storage 获取设置（合并默认值）
 */
function getSettings() {
    return new Promise(resolve => {
        chrome.storage.sync.get(defaultSettings, resolve);
    });
}
