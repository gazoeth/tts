// audio-queue.js - 音频播放队列 (Jitter Buffer)
// 解决网络抖动导致的爆音和卡顿问题

class AudioPlayerQueue {
    constructor(audioContext, targetDestinationNode) {
        this.context = audioContext;
        this.destination = targetDestinationNode;
        this.nextStartTime = 0;
        this.activeSources = [];
        this.isPlaying = false;
        
        // 配置参数
        this.bufferTime = 0.1;      // 100ms 缓冲
        this.maxLatency = 0.5;      // 最大允许延迟 500ms
        this.minBufferSize = 2;     // 最小缓冲块数
        this.pendingBuffers = [];   // 预缓冲队列
    }

    /**
     * 接收并排队播放 24kHz 16-bit PCM 数据
     * @param {ArrayBuffer} pcmArrayBuffer 
     * @param {number} sampleRate - 采样率 (默认 24000)
     */
    async enqueueAndPlay(pcmArrayBuffer, sampleRate = 24000) {
        if (!pcmArrayBuffer || pcmArrayBuffer.byteLength === 0) return;

        // 1. PCM16 转 Float32
        const int16Array = new Int16Array(pcmArrayBuffer);
        const float32Array = new Float32Array(int16Array.length);
        
        for (let i = 0; i < int16Array.length; i++) {
            float32Array[i] = int16Array[i] / 32768.0;
        }

        // 2. 创建音频缓冲区
        const audioBuffer = this.context.createBuffer(1, float32Array.length, sampleRate);
        audioBuffer.getChannelData(0).set(float32Array);

        // 3. 添加到预缓冲队列
        this.pendingBuffers.push(audioBuffer);

        // 4. 如果缓冲足够，开始播放
        if (!this.isPlaying && this.pendingBuffers.length >= this.minBufferSize) {
            this.startPlayback();
        }
    }

    /**
     * 开始播放队列
     */
    startPlayback() {
        this.isPlaying = true;
        this.scheduleNextBuffer();
    }

    /**
     * 调度下一个音频块
     */
    scheduleNextBuffer() {
        if (this.pendingBuffers.length === 0) {
            // 缓冲不足，等待更多数据
            this.isPlaying = false;
            console.warn("[AudioQueue] 缓冲不足，等待数据...");
            return;
        }

        const audioBuffer = this.pendingBuffers.shift();
        const source = this.context.createBufferSource();
        source.buffer = audioBuffer;
        source.connect(this.destination);

        // 精确时间调度
        const currentTime = this.context.currentTime;
        
        // 断流检测与重同步
        if (this.nextStartTime < currentTime) {
            console.warn("[AudioQueue] 发生断流，重同步...");
            this.nextStartTime = currentTime + this.bufferTime;
        }

        // 检查延迟是否过大
        const latency = this.nextStartTime - currentTime;
        if (latency > this.maxLatency) {
            console.warn(`[AudioQueue] 延迟过大 (${latency.toFixed(3)}s)，快进追赶...`);
            this.nextStartTime = currentTime + this.bufferTime;
        }

        // 设定起播时间
        source.start(this.nextStartTime);
        this.nextStartTime += audioBuffer.duration;

        // 保存引用
        this.activeSources.push(source);

        // 播放结束后清理并调度下一个
        source.onended = () => {
            const index = this.activeSources.indexOf(source);
            if (index > -1) {
                this.activeSources.splice(index, 1);
            }
            
            // 继续调度下一个
            if (this.pendingBuffers.length > 0) {
                this.scheduleNextBuffer();
            } else {
                this.isPlaying = false;
            }
        };
    }

    /**
     * 立即停止所有播放并清空队列 (打断机制 / Barge-in)
     */
    stopAllAndClear() {
        console.log("[AudioQueue] 打断 - 清空播放队列");
        
        // 停止所有活跃源
        for (const source of this.activeSources) {
            try {
                source.stop();
                source.disconnect();
            } catch (e) {
                // 忽略已停止的错误
            }
        }
        
        this.activeSources = [];
        this.pendingBuffers = [];
        this.nextStartTime = 0;
        this.isPlaying = false;
    }

    /**
     * 获取当前队列状态
     */
    getStats() {
        return {
            pendingBuffers: this.pendingBuffers.length,
            activeSources: this.activeSources.length,
            nextStartTime: this.nextStartTime,
            currentTime: this.context.currentTime,
            latency: this.nextStartTime - this.context.currentTime
        };
    }
}

// 导出供其他模块使用
if (typeof module !== 'undefined' && module.exports) {
    module.exports = AudioPlayerQueue;
}
