/**
 * popup/popup.js
 * 扩展 popup 设置面板逻辑
 */

const DEFAULTS = {
    enabled: true,
    engine: "google",
    sourceLang: "auto",
    targetLang: "zh-CN",
    outboundLang: "en",
    blockChineseSend: false,
    autoTranslateOutbound: false,
    showOriginal: true,
    deeplApiKey: "",
};

// ─── DOM 引用 ──────────────────────────────────────────────────
const $id = id => document.getElementById(id);

const els = {
    masterToggle: $id("masterToggle"),
    statusDot: $id("statusDot"),
    statusText: $id("statusText"),
    settingsPanel: $id("settingsPanel"),
    targetLang: $id("targetLang"),
    sourceLang: $id("sourceLang"),
    outboundLang: $id("outboundLang"),
    blockChineseSend: $id("blockChineseSend"),
    autoTranslateOutbound: $id("autoTranslateOutbound"),
    engine: $id("engine"),
    deeplKeyField: $id("deeplKeyField"),
    deeplApiKey: $id("deeplApiKey"),
    showOriginal: $id("showOriginal"),
    saveBtn: $id("saveBtn"),
    saveStatus: $id("saveStatus"),
};

// ─── 初始化 ────────────────────────────────────────────────────
document.addEventListener("DOMContentLoaded", async () => {
    await loadSettings();
    bindEvents();
    checkTabStatus();
    loadUsage();  // NOTE: 异步加载用量，不阻塞其他初始化
});

async function loadSettings() {
    return new Promise(resolve => {
        chrome.storage.sync.get(DEFAULTS, settings => {
            applySettingsToUI(settings);
            resolve(settings);
        });
    });
}

function applySettingsToUI(settings) {
    els.masterToggle.checked = settings.enabled;
    els.targetLang.value = settings.targetLang;
    els.sourceLang.value = settings.sourceLang;
    els.outboundLang.value = settings.outboundLang;
    els.blockChineseSend.checked = settings.blockChineseSend;
    els.autoTranslateOutbound.checked = settings.autoTranslateOutbound;
    els.engine.value = settings.engine;
    els.deeplApiKey.value = settings.deeplApiKey || "";
    els.showOriginal.checked = settings.showOriginal;

    // 控制 DeepL Key 字段显示
    toggleDeepLKey(settings.engine);

    // 控制面板整体启用/禁用
    updatePanelState(settings.enabled);
}

function bindEvents() {
    // 全局开关
    els.masterToggle.addEventListener("change", () => {
        updatePanelState(els.masterToggle.checked);
    });

    // 引擎切换 → 显示/隐藏 DeepL Key 输入框
    els.engine.addEventListener("change", () => {
        toggleDeepLKey(els.engine.value);
    });

    // 保存按钮
    els.saveBtn.addEventListener("click", saveSettings);

    // 语音翻译入口：在新标签页打开 voice.html
    const voiceBtn = document.getElementById("openVoiceBtn");
    if (voiceBtn) {
        voiceBtn.addEventListener("click", () => {
            const voiceUrl = chrome.runtime.getURL("voice/voice.html");
            chrome.tabs.create({ url: voiceUrl });
            window.close();
        });
    }

    // 按 Enter 也保存（方便键盘操作）
    document.addEventListener("keydown", e => {
        if (e.key === "Enter" && !e.target.matches("input[type='text'], input[type='password']")) {
            saveSettings();
        }
    });
}

function toggleDeepLKey(engine) {
    els.deeplKeyField.style.display = engine === "deepl" ? "flex" : "none";
}

function updatePanelState(enabled) {
    // 视觉更新：禁用状态下面板半透明
    els.settingsPanel.style.opacity = enabled ? "1" : "0.45";
    els.settingsPanel.style.pointerEvents = enabled ? "auto" : "none";

    els.statusDot.className = `status-dot ${enabled ? "dot-active" : "dot-inactive"}`;
    els.statusText.textContent = enabled ? "翻译已开启" : "翻译已关闭";
}

function saveSettings() {
    const settings = {
        enabled: els.masterToggle.checked,
        engine: els.engine.value,
        sourceLang: els.sourceLang.value,
        targetLang: els.targetLang.value,
        outboundLang: els.outboundLang.value,
        blockChineseSend: els.blockChineseSend.checked,
        autoTranslateOutbound: els.autoTranslateOutbound.checked,
        showOriginal: els.showOriginal.checked,
        deeplApiKey: els.deeplApiKey.value.trim(),
    };

    chrome.storage.sync.set(settings, () => {
        // 通知当前 WhatsApp 标签页应用新设置
        notifyContentScript(settings);

        // 显示保存成功状态
        els.saveStatus.textContent = "✓ 已保存";
        els.saveStatus.style.color = "#25d366";
        setTimeout(() => {
            els.saveStatus.textContent = "";
        }, 2000);
    });
}

/**
 * 通知 content.js 设置已变更
 */
function notifyContentScript(settings) {
    chrome.tabs.query({ active: true, currentWindow: true }, tabs => {
        if (!tabs[0]) return;
        chrome.tabs.sendMessage(tabs[0].id, {
            type: "SETTINGS_UPDATED",
            settings,
        }).catch(() => {
            // content.js 可能未注入（非 WA 页面），忽略错误
        });
    });
}

/**
 * 检测当前标签页是否是 WhatsApp Web
 */
function checkTabStatus() {
    chrome.tabs.query({ active: true, currentWindow: true }, tabs => {
        if (!tabs[0]) return;

        const url = tabs[0].url || "";
        const isWhatsApp = url.includes("web.whatsapp.com");

        if (!isWhatsApp) {
            els.statusDot.className = "status-dot dot-warning";
            els.statusText.textContent = "请打开 WhatsApp Web";

            // 添加跳转按钮
            const openBtn = document.createElement("button");
            openBtn.className = "btn-open-wa";
            openBtn.textContent = "打开 WhatsApp Web →";
            openBtn.addEventListener("click", () => {
                chrome.tabs.create({ url: "https://web.whatsapp.com" });
                window.close();
            });
            $id("statusBar").appendChild(openBtn);
        }
    });
}

/**
 * 从服务器加载用量统计，渲染进度条
 * NOTE: token 存在 chrome.storage.local（与 user_access_token 一致）
 */
async function loadUsage() {
    // 优先从 chrome.storage.local 读取 token
    chrome.storage.local.get(['user_access_token', 'server_url'], async (data) => {
        const token = data.user_access_token || '';
        // 服务器地址：默认用 whatsapp.berkam.com，本地开发覆盖
        const serverUrl = data.server_url || 'https://whatsapp.berkam.com';
        if (!token) return;  // 未登录，不显示用量卡片

        try {
            const r = await fetch(`${serverUrl}/api/me`, {
                headers: { 'Authorization': `Bearer ${token}` }
            });
            if (!r.ok) return;
            const d = await r.json();
            const q = d.quota || {};
            if (q.limit_minutes == null) return;  // 无限制套餐暂不显示进度条

            // 格式化分钟为 "Xh Ym" 或 "X 分钟"
            const fmt = (m) => {
                if (m >= 60) return `${Math.floor(m / 60)}h ${m % 60}m`;
                return `${m}m`;
            };

            const pct = Math.min((q.used_minutes / q.limit_minutes) * 100, 100);
            const card = document.getElementById('usageCard');
            const badge = document.getElementById('usagePlanBadge');

            // 套餐标签
            badge.textContent = d.plan_name || d.plan;
            badge.className = `usage-plan-badge badge-${d.plan}`;

            // 数字
            document.getElementById('usageUsed').textContent = fmt(q.used_minutes);
            document.getElementById('usageTotal').textContent = fmt(q.limit_minutes);
            document.getElementById('usageRemain').textContent = fmt(q.remaining_minutes);

            // 进度条
            const fill = document.getElementById('usageFill');
            fill.style.width = pct + '%';
            fill.className = `usage-fill${pct > 80 ? ' warn' : ''}`;

            // 重置时间（下月1日）
            const now = new Date();
            const reset = new Date(now.getFullYear(), now.getMonth() + 1, 1);
            document.getElementById('usageReset').textContent =
                `${reset.getMonth() + 1}月${reset.getDate()}日重置`;

            card.style.display = 'block';
        } catch (e) {
            // 网络失败静默处理，不影响 popup 正常功能
        }
    });
}
