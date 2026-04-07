// vad.js - Voice Activity Detection (语音活动检测)
// 使用 RMS 音量计算 + 状态机防抖，实现精准的打断机制

class VoiceActivityDetector {
    /**
     * @param {AudioContext} audioContext - 现有的音频上下文
     * @param {MediaStream} mediaStream - 物理麦克风 MediaStream
     * @param {Function} onVoiceStart - 当检测到开始说话时触发的回调
     * @param {Function} onVoiceStop - 当检测到停止说话时触发的回调
     * @param {Object} options - 配置选项
     */
    constructor(audioContext, mediaStream, onVoiceStart, onVoiceStop, options = {}) {
        this.context = audioContext;
        this.stream = mediaStream;
        this.onVoiceStart = onVoiceStart;
        this.onVoiceStop = onVoiceStop;

        // 配置参数（可覆盖）
        this.threshold = options.threshold || 0.015;  // 音量触发阈值 (0.0 - 1.0)
        this.speakingMinFrames = options.speakingMinFrames || 5;   // 约 80ms 才判定为"开始说话"
        // NOTE: 200ms 安静即判定停止说话（原 750ms），接近同传实时感
        // 若环境噪音较大导致频繁误触，可适当调大此值（最多 30 帧 ≈ 500ms）
        this.silenceMinFrames = options.silenceMinFrames || 12;    // 约 200ms 安静才判定为"停止说话"
        this.smoothingTimeConstant = options.smoothing || 0.8;     // 平滑过渡
        this.fftSize = options.fftSize || 1024;

        // 创建分析器节点
        this.analyser = this.context.createAnalyser();
        this.analyser.fftSize = this.fftSize;
        this.analyser.smoothingTimeConstant = this.smoothingTimeConstant;

        // 将麦克风流连接到分析器
        this.source = this.context.createMediaStreamSource(this.stream);
        this.source.connect(this.analyser);

        // 用于存储时域波形数据的数组
        this.dataArray = new Float32Array(this.analyser.fftSize);

        // 状态变量
        this.isSpeaking = false;
        this.speakingFrames = 0;
        this.silenceFrames = 0;
        this.animationId = null;
        this.isRunning = false;

        // 调试统计
        this.stats = {
            maxRms: 0,
            minRms: 1,
            avgRms: 0,
            frameCount: 0
        };
    }

    start() {
        if (this.isRunning) return;
        this.isRunning = true;

        console.log(`[VAD] 启动监听 (threshold: ${this.threshold})`);

        const checkVolume = () => {
            if (!this.isRunning) return;

            // 获取实时的时域波形数据 (范围 -1.0 到 1.0)
            this.analyser.getFloatTimeDomainData(this.dataArray);

            // 计算 RMS (Root Mean Square, 均方根)
            let sumSquares = 0.0;
            for (let i = 0; i < this.dataArray.length; i++) {
                sumSquares += this.dataArray[i] * this.dataArray[i];
            }
            const rms = Math.sqrt(sumSquares / this.dataArray.length);

            // 更新统计
            this.stats.maxRms = Math.max(this.stats.maxRms, rms);
            this.stats.minRms = Math.min(this.stats.minRms, rms);
            this.stats.avgRms = (this.stats.avgRms * this.stats.frameCount + rms) / (this.stats.frameCount + 1);
            this.stats.frameCount++;

            // 状态机逻辑判定
            if (rms > this.threshold) {
                // 声音超过阈值
                this.silenceFrames = 0;
                this.speakingFrames++;

                if (!this.isSpeaking && this.speakingFrames >= this.speakingMinFrames) {
                    this.isSpeaking = true;
                    console.log(`[VAD] 🎤 检测到人声输入开始 (RMS: ${rms.toFixed(4)})`);
                    if (this.onVoiceStart) this.onVoiceStart();
                }
            } else {
                // 声音低于阈值
                this.speakingFrames = 0;
                this.silenceFrames++;

                if (this.isSpeaking && this.silenceFrames >= this.silenceMinFrames) {
                    this.isSpeaking = false;
                    console.log(`[VAD] 🔇 检测到人声输入停止 (RMS: ${rms.toFixed(4)})`);
                    if (this.onVoiceStop) this.onVoiceStop();
                }
            }

            // 循环调用
            this.animationId = requestAnimationFrame(checkVolume);
        };

        checkVolume();
    }

    stop() {
        if (!this.isRunning) return;
        this.isRunning = false;

        if (this.animationId) {
            cancelAnimationFrame(this.animationId);
            this.animationId = null;
        }

        if (this.source) {
            try {
                this.source.disconnect();
            } catch (e) {
                // 忽略已断开的错误
            }
        }

        this.isSpeaking = false;
        this.speakingFrames = 0;
        this.silenceFrames = 0;

        console.log("[VAD] 监听已停止");
        this.logStats();
    }

    /**
     * 获取当前是否正在说话
     */
    getSpeakingState() {
        return this.isSpeaking;
    }

    /**
     * 输出调试统计
     */
    logStats() {
        console.log("[VAD] 统计信息:", {
            maxRms: this.stats.maxRms.toFixed(4),
            minRms: this.stats.minRms.toFixed(4),
            avgRms: this.stats.avgRms.toFixed(4),
            frames: this.stats.frameCount
        });
    }

    /**
     * 调整阈值（用于动态调优）
     */
    setThreshold(newThreshold) {
        this.threshold = newThreshold;
        console.log(`[VAD] 阈值已调整为: ${newThreshold}`);
    }
}

// 导出
if (typeof module !== 'undefined' && module.exports) {
    module.exports = VoiceActivityDetector;
}
