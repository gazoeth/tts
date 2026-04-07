// pcm-worker.js - AudioWorklet Processor
// 运行在音频渲染线程，将 48kHz Float32 降采样到 16kHz PCM16

class PCMProcessor extends AudioWorkletProcessor {
    constructor() {
        super();
        this.targetSampleRate = 16000;
        this.sourceSampleRate = 48000;  // 浏览器默认
        this.sampleRateRatio = this.sourceSampleRate / this.targetSampleRate;

        // NOTE: 每 20ms 发送一次（原 100ms），减少首字节延迟，逼近实时同传体验
        // 16000 * 0.02 = 320 samples
        this.targetBufferSize = 320;
        this.buffer = new Float32Array(this.targetBufferSize * 2); // 预留空间
        this.bufferIndex = 0;

        // 降采样计数器
        this.sampleCounter = 0;
    }

    process(inputs, outputs, parameters) {
        const input = inputs[0];
        if (!input || !input.length) return true;

        const channelData = input[0]; // 单声道

        for (let i = 0; i < channelData.length; i++) {
            // 降采样: 每 3 个样本取 1 个 (48kHz -> 16kHz)
            this.sampleCounter += this.targetSampleRate;

            if (this.sampleCounter >= this.sourceSampleRate) {
                this.sampleCounter -= this.sourceSampleRate;

                // 保存样本
                this.buffer[this.bufferIndex] = channelData[i];
                this.bufferIndex++;

                // 缓冲区满了，转换为 PCM16 并发送
                if (this.bufferIndex >= this.targetBufferSize) {
                    const pcm16 = this.floatTo16BitPCM(this.buffer.subarray(0, this.bufferIndex));
                    this.port.postMessage(pcm16.buffer, [pcm16.buffer]);
                    this.bufferIndex = 0;
                }
            }
        }

        return true;
    }

    floatTo16BitPCM(float32Array) {
        const int16Array = new Int16Array(float32Array.length);
        for (let i = 0; i < float32Array.length; i++) {
            let s = Math.max(-1, Math.min(1, float32Array[i]));
            int16Array[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
        }
        return int16Array;
    }
}

registerProcessor('pcm-processor', PCMProcessor);
