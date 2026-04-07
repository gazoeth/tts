/**
 * utils/translator.js
 * 翻译工具函数：在 content.js 中使用（发送消息给 background.js）
 * NOTE: content.js 中不能直接调用 fetch 到外部域名，必须通过 background Service Worker
 */

/**
 * 请求 background.js 进行翻译
 * @param {string} text - 待翻译文本
 * @param {"inbound"|"outbound"} direction - 翻译方向
 * @returns {Promise<string>} 翻译结果
 */
async function requestTranslation(text, direction = "inbound") {
    return new Promise((resolve, reject) => {
        chrome.runtime.sendMessage(
            { type: "TRANSLATE", text, direction },
            response => {
                if (chrome.runtime.lastError) {
                    reject(new Error(chrome.runtime.lastError.message));
                    return;
                }
                if (response && response.success) {
                    resolve(response.result);
                } else {
                    reject(new Error(response?.error || "翻译失败"));
                }
            }
        );
    });
}

/**
 * 获取当前设置
 * @returns {Promise<object>}
 */
async function getExtSettings() {
    return new Promise((resolve, reject) => {
        chrome.runtime.sendMessage({ type: "GET_SETTINGS" }, response => {
            if (chrome.runtime.lastError) {
                reject(new Error(chrome.runtime.lastError.message));
                return;
            }
            resolve(response);
        });
    });
}

/**
 * 检测文本是否包含中文字符
 * @param {string} text
 * @returns {boolean}
 */
function containsChinese(text) {
    return /[\u4e00-\u9fff\u3400-\u4dbf]/.test(text);
}

/**
 * 防抖函数工厂
 * @param {Function} fn
 * @param {number} delay
 */
function debounce(fn, delay) {
    let timer = null;
    return function (...args) {
        clearTimeout(timer);
        timer = setTimeout(() => fn.apply(this, args), delay);
    };
}
