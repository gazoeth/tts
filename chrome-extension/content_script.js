// content_script.js - 运行在 Isolated World，与页面隔离
(function() {
    'use strict';
    
    console.log("[WhatsApp Translator] Content Script loaded");
    
    // ===== 1. 注入 inject.js 到 Main World =====
    const script = document.createElement('script');
    script.src = chrome.runtime.getURL('inject.js');
    script.onload = function() {
        console.log("[WhatsApp Translator] Inject script loaded");
        this.remove();
    };
    (document.head || document.documentElement).appendChild(script);
    
    // ===== 2. WebSocket 连接后端 =====
    let ws = null;
    let wsToken = null;
    let isTranslating = false;
    
    const WS_URL = 'ws://localhost:8766/ws/live/';
    
    async function connectWebSocket(direction, srcLang, tgtLang) {
        if (!wsToken) {
            console.error("[WhatsApp Translator] No WS token available");
            return null;
        }
        
        const url = `${WS_URL}${wsToken}?channel=${direction}&src=${srcLang}&tgt=${tgtLang}`;
        console.log(`[WhatsApp Translator] Connecting ${direction} WebSocket...`);
        
        const socket = new WebSocket(url);
        
        socket.onopen = () => {
            console.log(`[WhatsApp Translator] ${direction} WebSocket connected`);
        };
        
        socket.onmessage = (event) => {
            const msg = JSON.parse(event.data);
            handleWebSocketMessage(direction, msg);
        };
        
        socket.onerror = (error) => {
            console.error(`[WhatsApp Translator] ${direction} WebSocket error:`, error);
        };
        
        socket.onclose = () => {
            console.log(`[WhatsApp Translator] ${direction} WebSocket closed`);
        };
        
        return socket;
    }
    
    function handleWebSocketMessage(direction, msg) {
        if (msg.setupComplete) {
            console.log(`[WhatsApp Translator] ${direction} Setup complete!`);
            if (direction === 'outbound') {
                startRecordingMic();
            }
        }
        
        if (msg.serverContent?.modelTurn?.parts) {
            for (const part of msg.serverContent.modelTurn.parts) {
                if (part.inlineData?.data) {
                    // 收到翻译后的音频
                    const pcmData = base64ToArrayBuffer(part.inlineData.data);
                    
                    if (direction === 'outbound') {
                        // 中文→英文：注入到 WhatsApp
                        window.injectTranslatedAudio?.(pcmData, 24000);
                    } else if (direction === 'inbound') {
                        // 英文→中文：播放给用户
                        playTranslatedAudio(pcmData, 24000);
                    }
                }
            }
        }
    }
    
    // ===== 3. 录制真实麦克风（Outbound 通道）=====
    let micRecorder = null;
    let micStream = null;
    let outboundWs = null;
    
    function startRecordingMic() {
        // 从 Main World 获取真实麦克风流
        micStream = window.getRealMicStream?.();
        if (!micStream) {
            console.warn("[WhatsApp Translator] Real mic stream not available yet");
            setTimeout(startRecordingMic, 500);
            return;
        }
        
        console.log("[WhatsApp Translator] Starting microphone recording");
        
        const audioContext = new AudioContext({ sampleRate: 16000 });
        const source = audioContext.createMediaStreamSource(micStream);
        const processor = audioContext.createScriptProcessor(4096, 1, 1);
        
        source.connect(processor);
        processor.connect(audioContext.destination);
        
        processor.onaudioprocess = (e) => {
            if (!isTranslating || !outboundWs || outboundWs.readyState !== WebSocket.OPEN) return;
            
            const floatData = e.inputBuffer.getChannelData(0);
            const pcmData = float32ToPCM16(floatData);
            const base64 = arrayBufferToBase64(pcmData);
            
            outboundWs.send(JSON.stringify({
                realtimeInput: {
                    mediaChunks: [{
                        mimeType: 'audio/pcm;rate=16000',
                        data: base64
                    }]
                }
            }));
        };
        
        micRecorder = { audioContext, source, processor };
    }
    
    // ===== 4. 捕获对方音频（Inbound 通道）- 防御性实现 =====
    let inboundWs = null;
    const processedElements = new WeakSet(); // 避免重复处理
    
    function setupIncomingAudioCapture() {
        console.log("[WhatsApp Translator] Setting up incoming audio capture (defensive mode)");
        
        // 防御性监听：只关注 HTMLMediaElement
        const observer = new MutationObserver((mutations) => {
            for (const mutation of mutations) {
                for (const node of mutation.addedNodes) {
                    // 检查是否是媒体元素
                    if (node instanceof HTMLMediaElement) {
                        if (!processedElements.has(node)) {
                            handleIncomingAudioNode(node);
                        }
                    }
                    // 也检查子节点
                    if (node.querySelectorAll) {
                        node.querySelectorAll('audio, video').forEach(el => {
                            if (!processedElements.has(el)) {
                                handleIncomingAudioNode(el);
                            }
                        });
                    }
                }
            }
        });
        
        observer.observe(document.body, { 
            childList: true, 
            subtree: true 
        });
        
        // 检查已存在的元素
        document.querySelectorAll('audio, video').forEach(el => {
            if (!processedElements.has(el)) {
                handleIncomingAudioNode(el);
            }
        });
        
        console.log("[WhatsApp Translator] DOM observer active");
    }
    
    function handleIncomingAudioNode(mediaElement) {
        // 标记为已处理
        processedElements.add(mediaElement);
        
        // 检查是否是 WhatsApp 通话音频（播放状态变化）
        let captureTimeout;
        
        const tryCapture = () => {
            // 静音原始音频（但不暂停，避免挂断）
            mediaElement.volume = 0;
            mediaElement.muted = true;
            
            // 尝试捕获流
            let stream = null;
            
            // 方法1: captureStream
            if (mediaElement.captureStream) {
                try {
                    stream = mediaElement.captureStream();
                } catch (e) {
                    console.warn("[WhatsApp Translator] captureStream failed:", e);
                }
            }
            
            // 方法2: Web Audio API 备用
            if (!stream) {
                console.log("[WhatsApp Translator] Using Web Audio fallback");
                try {
                    const ctx = new AudioContext({ sampleRate: 16000 });
                    const source = ctx.createMediaElementSource(mediaElement);
                    const destination = ctx.createMediaStreamDestination();
                    source.connect(destination);
                    stream = destination.stream;
                } catch (e) {
                    console.warn("[WhatsApp Translator] Web Audio fallback failed:", e);
                    return;
                }
            }
            
            // 处理捕获的流
            processIncomingStream(stream, mediaElement);
        };
        
        // 监听播放事件
        mediaElement.addEventListener('play', () => {
            console.log("[WhatsApp Translator] Media element started playing");
            clearTimeout(captureTimeout);
            captureTimeout = setTimeout(tryCapture, 100); // 延迟确保流就绪
        });
        
        // 如果已经在播放
        if (!mediaElement.paused) {
            tryCapture();
        }
    }
    
    function processIncomingStream(stream, sourceElement) {
        const audioTrack = stream.getAudioTracks()[0];
        if (!audioTrack) {
            console.warn("[WhatsApp Translator] No audio track in captured stream");
            return;
        }
        
        console.log("[WhatsApp Translator] Captured incoming audio stream");
        
        // 创建处理管道
        const audioContext = new AudioContext({ sampleRate: 16000 });
        const source = audioContext.createMediaStreamSource(new MediaStream([audioTrack]));
        
        // 使用 AudioWorklet 处理（如果支持）
        setupAudioWorklet(audioContext, source);
    }
    
    async function setupAudioWorklet(audioContext, source) {
        try {
            await audioContext.audioWorklet.addModule(chrome.runtime.getURL('pcm-worker.js'));
            const processor = new AudioWorkletNode(audioContext, 'pcm-processor');
            
            source.connect(processor);
            
            processor.port.onmessage = (event) => {
                if (!isTranslating || !inboundWs || inboundWs.readyState !== WebSocket.OPEN) return;
                
                // event.data 是 ArrayBuffer (PCM16)
                const base64 = arrayBufferToBase64(event.data);
                
                inboundWs.send(JSON.stringify({
                    realtimeInput: {
                        mediaChunks: [{
                            mimeType: 'audio/pcm;rate=16000',
                            data: base64
                        }]
                    }
                }));
            };
            
            console.log("[WhatsApp Translator] AudioWorklet processing active");
        } catch (e) {
            console.warn("[WhatsApp Translator] AudioWorklet failed, using ScriptProcessor fallback:", e);
            // 备用: ScriptProcessor
            useScriptProcessorFallback(audioContext, source);
        }
    }
    
    function useScriptProcessorFallback(audioContext, source) {
        const processor = audioContext.createScriptProcessor(4096, 1, 1);
        source.connect(processor);
        processor.connect(audioContext.destination);
        
        processor.onaudioprocess = (e) => {
            if (!isTranslating || !inboundWs || inboundWs.readyState !== WebSocket.OPEN) return;
            
            const floatData = e.inputBuffer.getChannelData(0);
            const pcmData = float32ToPCM16(floatData);
            const base64 = arrayBufferToBase64(pcmData);
            
            inboundWs.send(JSON.stringify({
                realtimeInput: {
                    mediaChunks: [{
                        mimeType: 'audio/pcm;rate=16000',
                        data: base64
                    }]
                }
            }));
        };
        
        console.log("[WhatsApp Translator] ScriptProcessor fallback active");
    }
    
    // ===== 5. 播放翻译后的音频（Inbound 结果）=====
    function playTranslatedAudio(pcmData, sampleRate) {
        const audioContext = new AudioContext({ sampleRate });
        
        // PCM16 转 Float32
        const floatData = pcm16ToFloat32(pcmData);
        
        // 创建缓冲区
        const buffer = audioContext.createBuffer(1, floatData.length, sampleRate);
        buffer.copyToChannel(floatData, 0);
        
        // 播放
        const source = audioContext.createBufferSource();
        source.buffer = buffer;
        source.connect(audioContext.destination);
        source.start(0);
    }
    
    // ===== 6. 启动翻译 =====
    async function startTranslation(myLang, theirLang) {
        console.log("[WhatsApp Translator] Starting translation...");
        
        if (!wsToken) {
            // 获取开发 token
            try {
                const resp = await fetch('http://localhost:8766/dev-token');
                const data = await resp.json();
                wsToken = data.ws_token;
                console.log("[WhatsApp Translator] Got WS token");
            } catch (e) {
                console.error("[WhatsApp Translator] Failed to get token:", e);
                return;
            }
        }
        
        isTranslating = true;
        
        // 激活 Main World 的翻译器
        window.postMessage({ type: 'TRANSLATOR_ACTIVATE', active: true }, '*');
        
        // 连接两个 WebSocket
        outboundWs = await connectWebSocket('outbound', myLang, theirLang);
        inboundWs = await connectWebSocket('inbound', theirLang, myLang);
        
        // 设置对方音频捕获
        setupIncomingAudioCapture();
        
        console.log("[WhatsApp Translator] Translation started!");
    }
    
    // ===== 工具函数 =====
    function float32ToPCM16(floatArray) {
        const pcm = new Int16Array(floatArray.length);
        for (let i = 0; i < floatArray.length; i++) {
            const s = Math.max(-1, Math.min(1, floatArray[i]));
            pcm[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
        }
        return pcm.buffer;
    }
    
    function pcm16ToFloat32(pcmData) {
        const view = new DataView(pcmData);
        const length = pcmData.byteLength / 2;
        const floatArray = new Float32Array(length);
        
        for (let i = 0; i < length; i++) {
            const int16 = view.getInt16(i * 2, true);
            floatArray[i] = int16 / 32768;
        }
        
        return floatArray;
    }
    
    function arrayBufferToBase64(buffer) {
        const bytes = new Uint8Array(buffer);
        let binary = '';
        for (let i = 0; i < bytes.byteLength; i++) {
            binary += String.fromCharCode(bytes[i]);
        }
        return btoa(binary);
    }
    
    function base64ToArrayBuffer(base64) {
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }
        return bytes.buffer;
    }
    
    // ===== 监听来自 Main World 的消息 =====
    window.addEventListener('message', (event) => {
        if (event.data.type === 'TRANSLATOR_BARGE_IN') {
            // 用户开始说话，发送打断信号给后端
            console.log("[WhatsApp Translator] Barge-in: interrupting Gemini");
            
            // 发送打断信号给后端（如果有定义的话）
            if (outboundWs?.readyState === WebSocket.OPEN) {
                outboundWs.send(JSON.stringify({
                    clientContent: {
                        turns: [],
                        turnComplete: true
                    }
                }));
            }
            
            if (inboundWs?.readyState === WebSocket.OPEN) {
                inboundWs.send(JSON.stringify({
                    clientContent: {
                        turns: [],
                        turnComplete: true
                    }
                }));
            }
        }
    });
    chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
        if (request.action === 'startTranslation') {
            startTranslation(request.myLang || 'Chinese', request.theirLang || 'English')
                .then(() => sendResponse({ success: true }))
                .catch(e => sendResponse({ success: false, error: e.message }));
            return true; // 保持消息通道开放
        }
        
        if (request.action === 'stopTranslation') {
            isTranslating = false;
            outboundWs?.close();
            inboundWs?.close();
            window.postMessage({ type: 'TRANSLATOR_ACTIVATE', active: false }, '*');
            sendResponse({ success: true });
        }
    });
    
    console.log("[WhatsApp Translator] Content Script initialization complete");
})();
