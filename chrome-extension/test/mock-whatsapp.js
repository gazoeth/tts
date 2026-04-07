// mock-whatsapp.js - 模拟 WhatsApp Web 环境
// 用于测试 Extension 的 inject.js

console.log("[Mock WhatsApp] 模拟 WhatsApp Web 环境加载");

// 模拟 WhatsApp 的 WebRTC 调用
window.MockWhatsApp = {
    callActive: false,
    audioElement: null,
    
    // 模拟发起通话
    async startCall() {
        console.log("[Mock WhatsApp] 发起通话...");
        
        // 模拟获取麦克风
        try {
            const stream = await navigator.mediaDevices.getUserMedia({ 
                audio: true, 
                video: false 
            });
            
            console.log("[Mock WhatsApp] 获取到麦克风流:", stream);
            console.log("[Mock WhatsApp] 音频轨道:", stream.getAudioTracks().map(t => t.label));
            
            this.callActive = true;
            
            // 创建音频元素播放对方声音
            this.audioElement = document.createElement('audio');
            this.audioElement.autoplay = true;
            document.body.appendChild(this.audioElement);
            
            console.log("[Mock WhatsApp] 通话已建立");
            
            return stream;
        } catch (e) {
            console.error("[Mock WhatsApp] 获取麦克风失败:", e);
            throw e;
        }
    },
    
    // 模拟对方说话（播放音频）
    async simulateIncomingAudio(audioUrl) {
        if (!this.audioElement) {
            console.warn("[Mock WhatsApp] 通话未建立");
            return;
        }
        
        console.log("[Mock WhatsApp] 播放对方音频:", audioUrl);
        this.audioElement.src = audioUrl;
        this.audioElement.play();
    },
    
    // 结束通话
    endCall() {
        console.log("[Mock WhatsApp] 结束通话");
        this.callActive = false;
        if (this.audioElement) {
            this.audioElement.remove();
            this.audioElement = null;
        }
    }
};

// 创建测试界面
function createTestUI() {
    const div = document.createElement('div');
    div.id = 'mock-whatsapp-test';
    div.style.cssText = `
        position: fixed;
        top: 10px;
        right: 10px;
        background: #1a1a2e;
        color: #eee;
        padding: 20px;
        border-radius: 10px;
        font-family: monospace;
        z-index: 99999;
        width: 400px;
        box-shadow: 0 4px 20px rgba(0,0,0,0.5);
    `;
    
    div.innerHTML = `
        <h3 style="margin: 0 0 15px 0; color: #4CAF50;">🧪 WhatsApp 模拟测试</h3>
        <div style="margin-bottom: 10px;">
            <button id="btn-start-call" style="padding: 8px 15px; margin-right: 10px; cursor: pointer;">📞 开始通话</button>
            <button id="btn-end-call" style="padding: 8px 15px; cursor: pointer;" disabled>🔴 结束通话</button>
        </div>
        <div style="margin-bottom: 10px;">
            <button id="btn-test-vad" style="padding: 8px 15px; margin-right: 10px; cursor: pointer;">🎤 测试 VAD</button>
            <button id="btn-inject-audio" style="padding: 8px 15px; cursor: pointer;">🔊 注入测试音频</button>
        </div>
        <div style="margin-bottom: 10px;">
            <button id="btn-check-state" style="padding: 8px 15px; margin-right: 10px; cursor: pointer;">📊 检查状态</button>
            <button id="btn-activate-translator" style="padding: 8px 15px; cursor: pointer;">⚡ 激活翻译器</button>
        </div>
        <div id="status-display" style="background: #0f0f1a; padding: 10px; border-radius: 5px; font-size: 12px; max-height: 200px; overflow-y: auto;">
            等待操作...
        </div>
    `;
    
    document.body.appendChild(div);
    
    // 绑定事件
    document.getElementById('btn-start-call').onclick = async () => {
        try {
            await window.MockWhatsApp.startCall();
            document.getElementById('btn-start-call').disabled = true;
            document.getElementById('btn-end-call').disabled = false;
            logStatus("✅ 通话已建立，麦克风流已被劫持");
        } catch (e) {
            logStatus("❌ 通话失败: " + e.message);
        }
    };
    
    document.getElementById('btn-end-call').onclick = () => {
        window.MockWhatsApp.endCall();
        document.getElementById('btn-start-call').disabled = false;
        document.getElementById('btn-end-call').disabled = true;
        logStatus("🔴 通话已结束");
    };
    
    document.getElementById('btn-test-vad').onclick = () => {
        if (window.vadInstance) {
            window.vadInstance.logStats();
            logStatus("📊 VAD 统计已输出到控制台");
        } else {
            logStatus("⚠️ VAD 未启动，请先开始通话");
        }
    };
    
    document.getElementById('btn-inject-audio').onclick = async () => {
        // 创建测试 PCM 音频（正弦波）
        const sampleRate = 24000;
        const duration = 1; // 1秒
        const frequency = 440; // A4音符
        const samples = sampleRate * duration;
        
        const pcmData = new Int16Array(samples);
        for (let i = 0; i < samples; i++) {
            const t = i / sampleRate;
            const sample = Math.sin(2 * Math.PI * frequency * t);
            pcmData[i] = sample * 32767;
        }
        
        if (window.injectTranslatedAudio) {
            window.injectTranslatedAudio(pcmData.buffer, sampleRate);
            logStatus("🔊 已注入 1秒 测试音频 (440Hz)");
        } else {
            logStatus("⚠️ injectTranslatedAudio 不可用");
        }
    };
    
    document.getElementById('btn-check-state').onclick = () => {
        const state = {
            isActive: window.__translatorState?.isActive,
            isSpeaking: window.__translatorState?.isSpeaking,
            hasRealMicStream: !!window.__translatorState?.realMicStream,
            hasAudioQueue: !!window.__audioQueue,
            vadRunning: window.vadInstance?.isRunning,
            audioContextState: window.__translatorAudioContext?.state
        };
        logStatus("📊 状态:\n" + JSON.stringify(state, null, 2));
    };
    
    document.getElementById('btn-activate-translator').onclick = () => {
        if (window.setTranslatorActive) {
            const newState = !window.__translatorState?.isActive;
            window.setTranslatorActive(newState);
            logStatus(newState ? "⚡ 翻译器已激活" : "⏸️ 翻译器已停用");
        } else {
            logStatus("⚠️ setTranslatorActive 不可用");
        }
    };
}

function logStatus(msg) {
    const display = document.getElementById('status-display');
    if (display) {
        const time = new Date().toLocaleTimeString();
        display.innerHTML += `[${time}] ${msg}\n`;
        display.scrollTop = display.scrollHeight;
    }
    console.log("[Test Status]", msg);
}

// 页面加载后创建 UI
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', createTestUI);
} else {
    createTestUI();
}

console.log("[Mock WhatsApp] 模拟环境已就绪，测试 UI 已创建");
