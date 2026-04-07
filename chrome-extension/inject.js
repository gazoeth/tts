// inject.js - 运行在 Main World，抢在 WhatsApp 加载前注入
(function () {
    'use strict';

    console.log("[WhatsApp Translator] Inject script loaded in Main World");

    // 保存原始 API
    const originalGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    const originalEnumerateDevices = navigator.mediaDevices.enumerateDevices.bind(navigator.mediaDevices);

    // 创建音频上下文（48kHz 标准）
    window.__translatorAudioContext = new (window.AudioContext || window.webkitAudioContext)({
        sampleRate: 48000
    });

    // 创建虚拟麦克风目标
    window.__virtualMicDestination = window.__translatorAudioContext.createMediaStreamDestination();

    // 音频播放队列（Jitter Buffer）
    window.__audioQueue = null;

    // 状态管理
    window.__translatorState = {
        isActive: false,
        realMicStream: null,
        virtualStream: null,
        isSpeaking: false,      // VAD 状态
        lastVoiceTime: 0
    };

    // ===== VAD 管理 =====
    let vadInstance = null;

    function startVAD(stream) {
        // 停止之前的 VAD
        if (vadInstance) {
            vadInstance.stop();
        }

        // 创建新的 VAD 实例
        vadInstance = new VoiceActivityDetector(
            window.__translatorAudioContext,
            stream,
            // onVoiceStart: 开始说话时
            () => {
                console.log("[WhatsApp Translator] VAD: 用户开始说话，打断 Gemini");

                // 1. 清空播放队列
                window.__audioQueue?.stopAllAndClear();

                // 2. 通知 Content Script
                window.postMessage({ type: 'TRANSLATOR_BARGE_IN' }, '*');

                // 3. 更新状态
                window.__translatorState.isSpeaking = true;
            },
            // onVoiceStop: 停止说话时
            () => {
                console.log("[WhatsApp Translator] VAD: 用户停止说话");
                window.__translatorState.isSpeaking = false;
            },
            // 配置选项
            {
                threshold: 0.015,           // 音量阈值
                speakingMinFrames: 5,       // 约 80ms
                // NOTE: 与 vad.js 默认值同步，200ms 安静即触发翻译（原 750ms）
                silenceMinFrames: 12,       // 约 200ms
                smoothing: 0.8
            }
        );

        vadInstance.start();
        console.log("[WhatsApp Translator] VAD 已启动");
    }

    function stopVAD() {
        if (vadInstance) {
            vadInstance.stop();
            vadInstance = null;
        }
    }

    // ===== 注入翻译音频的接口 =====
    window.injectTranslatedAudio = async function (pcmData, sampleRate = 24000) {
        try {
            if (!window.__translatorState.isActive) {
                console.warn("[WhatsApp Translator] Translator not active, skipping injection");
                return;
            }

            // 如果用户正在说话，跳过播放（避免冲突）
            if (window.__translatorState.isSpeaking) {
                console.log("[WhatsApp Translator] User is speaking, skipping playback");
                return;
            }

            // 初始化音频队列（如果未创建）
            if (!window.__audioQueue) {
                window.__audioQueue = new AudioPlayerQueue(
                    window.__translatorAudioContext,
                    window.__virtualMicDestination
                );
            }

            // 使用音频队列播放（自动处理 Jitter Buffer）
            await window.__audioQueue.enqueueAndPlay(pcmData, sampleRate);

        } catch (e) {
            console.error("[WhatsApp Translator] Failed to inject audio:", e);
        }
    };

    // ===== 获取真实麦克风音频 =====
    window.getRealMicStream = function () {
        return window.__translatorState.realMicStream;
    };

    // ===== 激活/停用翻译 =====
    window.setTranslatorActive = function (active) {
        window.__translatorState.isActive = active;
        console.log("[WhatsApp Translator] Active state:", active);

        if (active) {
            // 显示耳机警告
            showHeadphoneWarning();

            if (window.__translatorAudioContext.state === 'suspended') {
                window.__translatorAudioContext.resume();
            }
        } else {
            // 清理音频队列
            window.__audioQueue?.stopAllAndClear();
            // 停止 VAD
            stopVAD();
        }
    };

    // ===== 耳机警告 =====
    function showHeadphoneWarning() {
        if (document.getElementById('translator-warning')) return;

        const warning = document.createElement('div');
        warning.id = 'translator-warning';
        warning.style.cssText = `
            position: fixed;
            top: 20px;
            left: 50%;
            transform: translateX(-50%);
            background: #ff4444;
            color: white;
            padding: 15px 30px;
            border-radius: 8px;
            font-size: 16px;
            font-weight: bold;
            z-index: 999999;
            box-shadow: 0 4px 12px rgba(0,0,0,0.3);
            animation: slideDown 0.3s ease;
        `;
        warning.innerHTML = '🎧 请佩戴耳机！避免回声干扰翻译效果';

        document.body.appendChild(warning);

        // 5秒后自动隐藏
        setTimeout(() => {
            warning.style.opacity = '0';
            warning.style.transition = 'opacity 0.5s';
            setTimeout(() => warning.remove(), 500);
        }, 5000);
    }

    // ===== 劫持 getUserMedia =====
    navigator.mediaDevices.getUserMedia = async function (constraints) {
        console.log("[WhatsApp Translator] Intercepted getUserMedia:", constraints);

        // 非音频请求直接放行
        if (!constraints || !constraints.audio) {
            return originalGetUserMedia(constraints);
        }

        console.log("[WhatsApp Translator] Handling audio request for WhatsApp call");

        try {
            // 1. 获取真实麦克风（禁用内置处理，我们自己处理）
            const realConstraints = {
                audio: {
                    echoCancellation: false,  // 禁用浏览器 AEC
                    noiseSuppression: false,
                    autoGainControl: false,
                    sampleRate: 48000,
                    channelCount: 1
                }
            };

            const realStream = await originalGetUserMedia(realConstraints);
            window.__translatorState.realMicStream = realStream;

            // 2. 启动专业 VAD
            startVAD(realStream);

            // 3. 通知 Content Script (不传递 MediaStream，只发信号)
            window.postMessage({
                type: 'TRANSLATOR_REAL_MIC_READY'
                // 注意：不要传递 stream 对象，它不能被克隆
            }, '*');

            // 4. 返回虚拟麦克风流给 WhatsApp
            console.log("[WhatsApp Translator] Returning virtual mic stream to WhatsApp");
            return window.__virtualMicDestination.stream;

        } catch (error) {
            console.error("[WhatsApp Translator] Failed to get microphone:", error);
            throw error;
        }
    };

    // ===== 工具函数：PCM16 转 Float32 =====
    function pcm16ToFloat32(pcmData) {
        const view = new DataView(pcmData.buffer || pcmData);
        const length = pcmData.byteLength / 2;
        const floatArray = new Float32Array(length);

        for (let i = 0; i < length; i++) {
            const int16 = view.getInt16(i * 2, true);  // little-endian
            floatArray[i] = int16 / 32768;  // 归一化到 [-1, 1]
        }

        return floatArray;
    }

    // ===== 工具函数：简单线性重采样 =====
    function resampleAudio(input, inputRate, outputRate) {
        const ratio = outputRate / inputRate;
        const outputLength = Math.floor(input.length * ratio);
        const output = new Float32Array(outputLength);

        for (let i = 0; i < outputLength; i++) {
            const position = i / ratio;
            const index = Math.floor(position);
            const fraction = position - index;

            if (index + 1 < input.length) {
                output[i] = input[index] * (1 - fraction) + input[index + 1] * fraction;
            } else {
                output[i] = input[index];
            }
        }

        return output;
    }

    // ===== 监听来自 Content Script 的消息 =====
    window.addEventListener('message', (event) => {
        if (event.data.type === 'TRANSLATOR_ACTIVATE') {
            window.setTranslatorActive(event.data.active);
        }
    });

    console.log("[WhatsApp Translator] Injection complete!");
})();
