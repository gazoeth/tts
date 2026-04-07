/**
 * content.js
 * WhatsApp Web 内容脚本
 * 功能：
 *   1. MutationObserver 监听新消息气泡 → 自动翻译并注入翻译文本
 *   2. 监听输入框 → 禁发中文检测 / 快捷键翻译并发送
 *   3. 添加控制侧边栏（开/关、语言切换）
 *   4. 对话窗口打开时批量翻译已有历史消息
 */

// ─── 状态 ──────────────────────────────────────────────────────
let settings = {
    enabled: true,
    engine: "google",
    sourceLang: "auto",
    targetLang: "zh-CN",
    outboundLang: "en",
    blockChineseSend: false,
    autoTranslateOutbound: false,
    showOriginal: true,
};

// 已翻译消息 ID 集合，防止重复翻译
const translatedIds = new Set();

// 输入框上次内容（用于防抖）
let lastInputText = "";

// 当前正在处理历史消息的对话标识（用于防重复扫描）
let currentConversationKey = "";

// 历史消息批量翻译是否进行中（防止并发）
let isBatchTranslating = false;

// ─── 初始化 ──────────────────────────────────────────────────────
async function init() {
    // 从 storage 读取设置
    await loadSettings();

    // 监听 storage 变化（popup 修改设置后实时生效）
    chrome.storage.onChanged.addListener(changes => {
        for (const [key, val] of Object.entries(changes)) {
            settings[key] = val.newValue;
        }
        // 重新挂钩 Observer
        if (settings.enabled) {
            startObserver();
        } else {
            stopObserver();
        }
    });

    if (settings.enabled) {
        startObserver();
        // 页面加载后立即扫描当前对话的历史消息（延迟 800ms 等待 WA 渲染完成）
        setTimeout(() => translateExistingMessages(), 800);
    }

    // 注入控制栏
    injectControlBar();

    // 监听输入框（用于"禁发中文"和"快捷键翻译"）
    setupInputListener();
}

async function loadSettings() {
    return new Promise(resolve => {
        chrome.storage.sync.get(
            {
                enabled: true,
                engine: "google",
                sourceLang: "auto",
                targetLang: "zh-CN",
                outboundLang: "en",
                blockChineseSend: false,
                autoTranslateOutbound: false,
                showOriginal: true,
            },
            result => {
                settings = result;
                resolve();
            }
        );
    });
}

// ─── MutationObserver：监听新消息气泡 ───────────────────────────
let observer = null;

function startObserver() {
    if (observer) return; // 已启动

    // NOTE: WhatsApp Web 的主聊天区域通过 #main 定位
    // 消息气泡 DOM 结构可能随 WA 版本更新而变化，使用多个选择器兜底
    const target = document.querySelector("#main") || document.body;

    observer = new MutationObserver(debounce(mutations => {
        // 检测对话是否切换（联系人标题变化 = 切换了聊天对象）
        detectConversationSwitch();

        for (const mutation of mutations) {
            for (const node of mutation.addedNodes) {
                if (node.nodeType !== Node.ELEMENT_NODE) continue;
                // 检查自身和子孙节点
                processNewNodes(node);
            }
        }
    }, 200)); // 200ms 防抖，批量处理

    observer.observe(target, {
        childList: true,
        subtree: true,
    });
}

/**
 * 停止 MutationObserver
 */
function stopObserver() {
    if (observer) {
        observer.disconnect();
        observer = null;
    }
}

// ─── 历史消息批量翻译 ────────────────────────────────────────────

/**
 * 批量翻译当前对话窗口中的所有历史消息
 * 自动在对话打开时调用，也可由侧边栏按钮手动触发
 */
async function translateExistingMessages() {
    if (!settings.enabled || isBatchTranslating) return;

    const inboundMsgs = collectInboundMessages();
    if (inboundMsgs.length === 0) return;

    isBatchTranslating = true;
    updateBatchButton(true, inboundMsgs.length);

    let done = 0;
    // NOTE: 并发控制：每次最多同时翻译 3 条，避免 API 限流
    const CONCURRENCY = 3;
    const chunks = [];
    for (let i = 0; i < inboundMsgs.length; i += CONCURRENCY) {
        chunks.push(inboundMsgs.slice(i, i + CONCURRENCY));
    }

    for (const chunk of chunks) {
        if (!settings.enabled) break; // 用户关闭翻译时中止
        await Promise.all(chunk.map(node => translateMessageNode(node)));
        done += chunk.length;
        updateBatchButton(true, inboundMsgs.length, done);
        // 每批次间隔 80ms，减少 API 并发压力
        await sleep(80);
    }

    isBatchTranslating = false;
    updateBatchButton(false);
}

/**
 * 收集当前聊天面板中所有尚未翻译的接收消息节点
 */
function collectInboundMessages() {
    const panel =
        document.querySelector("#main") ||
        document.querySelector("div[data-testid='conversation-panel-wrapper']");
    if (!panel) return [];

    // 多选择器兜底
    const allRows = Array.from(
        panel.querySelectorAll(
            'div[class*="message-in"], div[data-id][role="row"]'
        )
    );

    return allRows.filter(node => {
        if (node.querySelector(".wa-trans-result")) return false; // 已翻译过
        if (node.classList.toString().includes("message-out")) return false; // 自己发出的
        const textEl = node.querySelector(
            'span[class*="selectable-text"], div[class*="copyable-text"] span'
        );
        return textEl && textEl.innerText?.trim().length > 1;
    });
}

/**
 * 检测对话是否切换（通过标题栏联系人名称变化判断）
 * 切换时延迟扫描新对话的历史消息
 */
const detectConversationSwitch = debounce(() => {
    const headerTitle = document.querySelector(
        'header span[class*="selectable-text"], ' +
        'div[data-testid="conversation-info-header"] span'
    );
    const newKey = headerTitle?.innerText?.trim() || "";
    if (!newKey || newKey === currentConversationKey) return;

    currentConversationKey = newKey;
    // 延迟扫描，等待新对话消息 DOM 渲染完成
    setTimeout(() => translateExistingMessages(), 700);
}, 400);

/**
 * 更新侧边栏「翻译当前对话」按钮状态
 */
function updateBatchButton(loading, total = 0, done = 0) {
    const btn = document.getElementById("wa-trans-batch-btn");
    if (!btn) return;
    if (loading) {
        btn.textContent = total > 0 ? `翻译中 ${done}/${total}` : "翻译中...";
        btn.disabled = true;
        btn.style.opacity = "0.6";
    } else {
        btn.textContent = "翻译当前对话";
        btn.disabled = false;
        btn.style.opacity = "1";
    }
}

/**
 * 处理新增 DOM 节点，寻找消息气泡并翻译
 */
function processNewNodes(rootNode) {
    // WhatsApp Web 接收消息的气泡选择器（多个兜底）
    // data-id 是消息唯一标识符
    const msgSelectors = [
        'div[class*="message-in"]',
        'div[data-id][class*="focusable-list-item"]',
        'div[role="row"]',
    ];

    let msgNodes = [];
    for (const sel of msgSelectors) {
        const found = rootNode.matches?.(sel)
            ? [rootNode]
            : Array.from(rootNode.querySelectorAll(sel));
        if (found.length > 0) {
            msgNodes = found;
            break;
        }
    }

    for (const msgNode of msgNodes) {
        translateMessageNode(msgNode);
    }
}

/**
 * 翻译单条消息气泡
 */
async function translateMessageNode(msgNode) {
    // 获取消息唯一 ID
    const msgId = msgNode.dataset?.id || msgNode.getAttribute("data-id");

    // 检查是否是接收的消息（非发送出去的消息）
    // WhatsApp 中接收消息的类名包含 "message-in"
    const isInbound = msgNode.classList?.toString().includes("message-in") ||
        msgNode.querySelector('[class*="message-in"]');

    if (!isInbound) return;

    // 防重复翻译
    if (msgId && translatedIds.has(msgId)) return;

    // 找文本内容
    // WhatsApp 消息文本通常在 span[class*="selectable-text"] 或 div[class*="copyable-text"]
    const textEl = msgNode.querySelector(
        'span[class*="selectable-text"], div[class*="copyable-text"] span'
    );
    if (!textEl) return;

    const originalText = textEl.innerText?.trim();
    if (!originalText || originalText.length < 2) return;

    // 跳过已经包含翻译结果的节点（防止翻译套翻译）
    if (msgNode.querySelector(".wa-trans-result")) return;

    // 标记已处理
    if (msgId) translatedIds.add(msgId);

    try {
        const translated = await requestTranslation(originalText, "inbound");
        if (!translated || translated === originalText) return;

        injectTranslation(msgNode, translated, originalText);
    } catch (err) {
        console.warn("[WA翻译] 翻译失败:", err.message);
    }
}

/**
 * 在消息气泡下方注入翻译结果 DOM
 */
function injectTranslation(msgNode, translated, originalText) {
    // 找到最合适的插入点（消息 footer 区域）
    const copyableDiv = msgNode.querySelector('[class*="copyable-text"]') || msgNode;

    // 检查是否已有翻译结果（二次注入防护）
    if (copyableDiv.querySelector(".wa-trans-result")) return;

    const transDiv = document.createElement("div");
    transDiv.className = "wa-trans-result";
    transDiv.setAttribute("data-wa-trans", "true");

    // 翻译内容
    const transText = document.createElement("span");
    transText.className = "wa-trans-text";
    transText.textContent = translated;
    transDiv.appendChild(transText);

    // 引擎角标
    const badge = document.createElement("span");
    badge.className = "wa-trans-badge";
    badge.textContent = settings.engine === "deepl" ? "DeepL" : "谷歌";
    transDiv.appendChild(badge);

    // 插到消息内容末尾
    copyableDiv.appendChild(transDiv);
}

// ─── 输入框监听：禁发中文 + 快捷键翻译 ─────────────────────────

function setupInputListener() {
    // 用 MutationObserver 等待输入框出现（WA 是 SPA，输入框会动态创建）
    const inputObserver = new MutationObserver(() => {
        const inputBox = getInputBox();
        if (inputBox && !inputBox.dataset.waTransHooked) {
            inputBox.dataset.waTransHooked = "1";
            inputBox.addEventListener("keydown", onInputKeydown);
            inputBox.addEventListener("input", debounce(onInputChange, 300));
        }
    });
    inputObserver.observe(document.body, { childList: true, subtree: true });

    // 初始也试一次（如果已存在）
    const inputBox = getInputBox();
    if (inputBox) {
        inputBox.dataset.waTransHooked = "1";
        inputBox.addEventListener("keydown", onInputKeydown);
        inputBox.addEventListener("input", debounce(onInputChange, 300));
    }
}

function getInputBox() {
    // WhatsApp 发送输入框的选择器（多个兜底）
    return (
        document.querySelector('div[data-tab="10"][contenteditable="true"]') ||
        document.querySelector('div[contenteditable="true"][data-lexical-editor="true"]') ||
        document.querySelector('div[contenteditable="true"][class*="lexical-rich-text-input"]')
    );
}

/**
 * 键盘事件处理
 * - Ctrl+Enter: 翻译当前输入并发送
 * - Ctrl+Shift+T: 仅翻译预览（不发送）
 * - Enter: 若「禁发中文」开启，拦截含中文的发送
 */
async function onInputKeydown(e) {
    const inputBox = e.currentTarget;
    const text = inputBox.innerText?.trim() || "";

    // Ctrl+Enter: 翻译并发送
    if (e.ctrlKey && e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        if (!text) return;
        await translateAndSend(inputBox, text);
        return;
    }

    // Ctrl+Shift+T: 仅翻译预览
    if (e.ctrlKey && e.shiftKey && e.key === "T") {
        e.preventDefault();
        if (!text) return;
        showTranslationPreview(text);
        return;
    }

    // Enter（不带 Ctrl）+ 禁发中文模式
    if (e.key === "Enter" && !e.ctrlKey && !e.shiftKey && settings.blockChineseSend) {
        if (containsChinese(text)) {
            e.preventDefault();
            e.stopPropagation();
            showBlockChineseWarning(inputBox, text);
        }
    }
}

/**
 * 输入框内容变化时的处理（自动翻译预览）
 */
function onInputChange(e) {
    const inputBox = e.currentTarget;
    const text = inputBox.innerText?.trim() || "";
    if (!text || text === lastInputText) return;
    lastInputText = text;

    // 更新输入栏的实时提示标记
    const hasChineseClass = "wa-trans-has-chinese";
    if (containsChinese(text) && settings.blockChineseSend) {
        inputBox.classList.add(hasChineseClass);
    } else {
        inputBox.classList.remove(hasChineseClass);
    }
}

/**
 * 翻译文本并填充回输入框，然后发送
 */
async function translateAndSend(inputBox, text) {
    // 显示加载状态
    showLoadingIndicator(inputBox);

    try {
        const translated = await requestTranslation(text, "outbound");
        if (!translated) return;

        // 填充翻译结果到输入框
        setInputBoxContent(inputBox, translated);

        // 等待 DOM 更新后模拟发送
        await sleep(100);
        simulateSend();
    } catch (err) {
        console.error("[WA翻译] 翻译并发送失败:", err);
        showErrorToast("翻译失败，请重试");
    } finally {
        hideLoadingIndicator(inputBox);
    }
}

/**
 * 翻译预览（不发送）
 */
async function showTranslationPreview(text) {
    try {
        const translated = await requestTranslation(text, "outbound");
        if (!translated) return;

        // 显示预览浮层
        showPreviewToast(text, translated);
    } catch (err) {
        showErrorToast("翻译失败");
    }
}

/**
 * 设置输入框内容（需要触发 React / Lexical 的更新事件）
 */
function setInputBoxContent(inputBox, text) {
    // 使用 execCommand 来兼容 Lexical rich text editor
    inputBox.focus();
    document.execCommand("selectAll", false, null);
    document.execCommand("insertText", false, text);
}

/**
 * 模拟点击发送按钮
 */
function simulateSend() {
    const sendBtn =
        document.querySelector('button[data-tab="11"]') ||
        document.querySelector('button[aria-label*="发送"]') ||
        document.querySelector('button[aria-label*="Send"]');
    if (sendBtn) {
        sendBtn.click();
    } else {
        // 兜底：发送 Enter 键事件
        const inputBox = getInputBox();
        if (inputBox) {
            const enterEvent = new KeyboardEvent("keydown", {
                key: "Enter",
                code: "Enter",
                keyCode: 13,
                bubbles: true,
                cancelable: true,
            });
            inputBox.dispatchEvent(enterEvent);
        }
    }
}

// ─── 控制侧边栏 ─────────────────────────────────────────────────

function injectControlBar() {
    // 避免重复注入
    if (document.getElementById("wa-trans-bar")) return;

    const bar = document.createElement("div");
    bar.id = "wa-trans-bar";
    bar.innerHTML = `
    <div class="wa-trans-bar-header">
      <span class="wa-trans-logo">🌐</span>
      <span class="wa-trans-title">实时翻译</span>
      <button class="wa-trans-toggle" id="wa-trans-toggle-btn" title="开启/关闭翻译">
        ${settings.enabled ? "ON" : "OFF"}
      </button>
    </div>
    <div class="wa-trans-bar-body" id="wa-trans-bar-body">
      <button class="wa-trans-batch-btn" id="wa-trans-batch-btn"
              title="翻译当前对话所有已收到的历史消息">
        📋 翻译当前对话
      </button>
      <div class="wa-trans-row">
        <label>翻译为</label>
        <select id="wa-trans-target-lang">
          <option value="zh-CN">中文（简体）</option>
          <option value="zh-TW">中文（繁体）</option>
          <option value="en">英文</option>
          <option value="ja">日文</option>
          <option value="ko">韩文</option>
          <option value="de">德文</option>
          <option value="fr">法文</option>
        </select>
      </div>
      <div class="wa-trans-row">
        <label>引擎</label>
        <select id="wa-trans-engine">
          <option value="google">Google 翻译</option>
          <option value="deepl">DeepL</option>
        </select>
      </div>
      <div class="wa-trans-row">
        <label>禁发中文</label>
        <input type="checkbox" id="wa-trans-block-cn" />
      </div>
      <div class="wa-trans-shortcut-tip">
        💡 <b>Ctrl+Enter</b> 翻译并发送<br>
        &nbsp;&nbsp;&nbsp;<b>Ctrl+Shift+T</b> 翻译预览
      </div>
    </div>
  `;

    document.body.appendChild(bar);

    // ── 绑定事件 ──
    const toggleBtn = document.getElementById("wa-trans-toggle-btn");
    const targetLangSel = document.getElementById("wa-trans-target-lang");
    const engineSel = document.getElementById("wa-trans-engine");
    const blockCnChk = document.getElementById("wa-trans-block-cn");

    // 同步当前设置到 UI
    targetLangSel.value = settings.targetLang;
    engineSel.value = settings.engine;
    blockCnChk.checked = settings.blockChineseSend;

    // 「翻译当前对话」按钮
    document.getElementById("wa-trans-batch-btn").addEventListener("click", () => {
        translateExistingMessages();
    });

    // 折叠/展开
    bar.querySelector(".wa-trans-bar-header").addEventListener("click", e => {
        if (e.target === toggleBtn) return;
        const body = document.getElementById("wa-trans-bar-body");
        body.classList.toggle("wa-trans-collapsed");
    });

    // 翻译总开关
    toggleBtn.addEventListener("click", e => {
        e.stopPropagation();
        settings.enabled = !settings.enabled;
        toggleBtn.textContent = settings.enabled ? "ON" : "OFF";
        toggleBtn.classList.toggle("wa-trans-off", !settings.enabled);
        chrome.storage.sync.set({ enabled: settings.enabled });
        if (settings.enabled) startObserver();
        else stopObserver();
    });

    // 目标语言
    targetLangSel.addEventListener("change", () => {
        settings.targetLang = targetLangSel.value;
        chrome.storage.sync.set({ targetLang: settings.targetLang });
    });

    // 引擎
    engineSel.addEventListener("change", () => {
        settings.engine = engineSel.value;
        chrome.storage.sync.set({ engine: settings.engine });
    });

    // 禁发中文
    blockCnChk.addEventListener("change", () => {
        settings.blockChineseSend = blockCnChk.checked;
        chrome.storage.sync.set({ blockChineseSend: settings.blockChineseSend });
    });
}

// ─── Toast & 提示 UI ──────────────────────────────────────────────

function showLoadingIndicator(inputBox) {
    inputBox.style.opacity = "0.6";
    inputBox.setAttribute("data-wa-trans-loading", "1");
}

function hideLoadingIndicator(inputBox) {
    inputBox.style.opacity = "";
    inputBox.removeAttribute("data-wa-trans-loading");
}

function showErrorToast(msg) {
    showToast(msg, "error");
}

function showPreviewToast(original, translated) {
    const container = document.createElement("div");
    container.className = "wa-trans-preview-toast";
    container.innerHTML = `
    <div class="wa-trans-preview-orig">📝 ${escapeHtml(original)}</div>
    <div class="wa-trans-preview-arrow">↓ 翻译为英文</div>
    <div class="wa-trans-preview-trans">${escapeHtml(translated)}</div>
    <div class="wa-trans-preview-actions">
      <button class="wa-trans-btn-send">发送</button>
      <button class="wa-trans-btn-cancel">取消</button>
    </div>
  `;

    document.body.appendChild(container);

    // 发送按钮
    container.querySelector(".wa-trans-btn-send").addEventListener("click", () => {
        const inputBox = getInputBox();
        if (inputBox) {
            setInputBoxContent(inputBox, translated);
            setTimeout(simulateSend, 100);
        }
        container.remove();
    });

    container.querySelector(".wa-trans-btn-cancel").addEventListener("click", () => {
        container.remove();
    });

    // 5 秒后自动关闭
    setTimeout(() => container.remove(), 5000);
}

function showBlockChineseWarning(inputBox, text) {
    const warning = document.createElement("div");
    warning.className = "wa-trans-warning-toast";
    warning.innerHTML = `
    <div class="wa-trans-warning-icon">⚠️</div>
    <div class="wa-trans-warning-msg">检测到中文！是否翻译后再发送？</div>
    <div class="wa-trans-warning-actions">
      <button class="wa-trans-btn-translate-send">翻译并发送</button>
      <button class="wa-trans-btn-force-send">直接发送</button>
      <button class="wa-trans-btn-cancel">取消</button>
    </div>
  `;

    document.body.appendChild(warning);

    warning.querySelector(".wa-trans-btn-translate-send").addEventListener("click", async () => {
        warning.remove();
        await translateAndSend(inputBox, text);
    });

    warning.querySelector(".wa-trans-btn-force-send").addEventListener("click", () => {
        warning.remove();
        // 临时禁用拦截，模拟 Enter
        settings.blockChineseSend = false;
        simulateSend();
        setTimeout(() => { settings.blockChineseSend = true; }, 500);
    });

    warning.querySelector(".wa-trans-btn-cancel").addEventListener("click", () => {
        warning.remove();
    });

    // 8 秒后自动关闭
    setTimeout(() => warning.remove?.(), 8000);
}

function showToast(msg, type = "info") {
    const toast = document.createElement("div");
    toast.className = `wa-trans-toast wa-trans-toast-${type}`;
    toast.textContent = msg;
    document.body.appendChild(toast);
    setTimeout(() => toast.remove(), 3000);
}

// ─── 工具函数 ─────────────────────────────────────────────────────

function escapeHtml(text) {
    return text
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// ─── 启动 ─────────────────────────────────────────────────────────
// NOTE: WhatsApp Web 是 SPA，需要等待主界面加载后初始化
// 使用轮询而非 DOMContentLoaded，因为 WA 的路由切换不触发 load 事件
let initAttempts = 0;
function tryInit() {
    const mainEl = document.querySelector("#main, div[data-testid='conversation-panel-wrapper']");
    if (mainEl) {
        init();
    } else if (initAttempts < 20) {
        initAttempts++;
        setTimeout(tryInit, 1000);
    }
}

if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", tryInit);
} else {
    tryInit();
}
