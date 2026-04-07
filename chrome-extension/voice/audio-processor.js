/**
 * audio-processor.js
 * AudioWorklet 处理器 — 将浏览器音频流重采样为 Gemini Live API 要求的格式
 *
 * 浏览器默认 AudioContext 采样率通常为 44.1kHz 或 48kHz，
 * Gemini Live API 要求输入 16kHz 16-bit PCM mono。
 *
 * 处理流程：
 *   Float32 (48kHz) → 降采样 (16kHz) → Int16 PCM → base64
 *
 * 注册方式（在主线程中）：
 *   audioContext.audioWorklet.addModule('audio-processor.js');
 *   const node = new AudioWorkletNode(audioContext, 'pcm-resampler');
 *   node.port.onmessage = (e) => geminiClient.sendAudio(e.data.pcmBase64);
 */

class PCMResamplerProcessor extends AudioWorkletProcessor {
    constructor() {
        super();
        // NOTE: sampleRate 是 AudioWorklet 的全局变量，表示 AudioContext 的采样率
        this._inputRate = sampleRate;
        this._outputRate = 16000;
        this._ratio = this._inputRate / this._outputRate;

        // 积累缓冲区，每攒够一定量再发送
        this._buffer = new Float32Array(0);
        // NOTE: 每次打包约 20ms 的音频（原 100ms），减少首字节延迟
        // 16000 * 0.02 = 320 samples
        this._chunkSize = 320;
    }

    /**
     * AudioWorklet process 回调
     * @param {Float32Array[][]} inputs  输入音频通道数据
     * @returns {boolean} true 表示保持处理器活跃
     */
    process(inputs) {
        const input = inputs[0];
        if (!input || !input.length) return true;

        // 取第一个通道（mono）
        const channelData = input[0];

        // 将新数据追加到缓冲区
        const newBuffer = new Float32Array(this._buffer.length + channelData.length);
        newBuffer.set(this._buffer);
        newBuffer.set(channelData, this._buffer.length);
        this._buffer = newBuffer;

        // 计算需要多少输入样本才能产出一个 chunk
        const inputSamplesNeeded = Math.ceil(this._chunkSize * this._ratio);

        while (this._buffer.length >= inputSamplesNeeded) {
            // 简单线性插值降采样
            const resampled = new Float32Array(this._chunkSize);
            for (let i = 0; i < this._chunkSize; i++) {
                const srcIdx = i * this._ratio;
                const idx0 = Math.floor(srcIdx);
                const idx1 = Math.min(idx0 + 1, this._buffer.length - 1);
                const frac = srcIdx - idx0;
                resampled[i] = this._buffer[idx0] * (1 - frac) + this._buffer[idx1] * frac;
            }

            // Float32 → Int16 PCM
            const pcm16 = new Int16Array(this._chunkSize);
            for (let i = 0; i < this._chunkSize; i++) {
                const s = Math.max(-1, Math.min(1, resampled[i]));
                pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
            }

            // Int16 → base64
            const bytes = new Uint8Array(pcm16.buffer);
            let binary = "";
            for (let i = 0; i < bytes.length; i++) {
                binary += String.fromCharCode(bytes[i]);
            }
            // NOTE: btoa 在 AudioWorklet 中可用（Chromium 支持）
            const pcmBase64 = btoa(binary);

            // 发送到主线程
            this.port.postMessage({ pcmBase64 });

            // 移除已消费的输入样本
            this._buffer = this._buffer.slice(inputSamplesNeeded);
        }

        return true;
    }
}

registerProcessor("pcm-resampler", PCMResamplerProcessor);
