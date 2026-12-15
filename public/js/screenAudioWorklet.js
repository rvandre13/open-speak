// AudioWorklet leve para receber áudio estéreo PCM f32 (48 kHz) do WASAPI Process Loopback
// e injetá-lo diretamente em um MediaStreamTrack WebRTC sem eco da call.
class ScreenLoopbackProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capacity = 48000; // 1 segundo de ring buffer por canal
    this.left = new Float32Array(this.capacity);
    this.right = new Float32Array(this.capacity);
    this.writeIdx = 0;
    this.readIdx = 0;
    this.buffered = 0;
    this.maxLatencyFrames = 4800; // ~100 ms teto para evitar acúmulo de atraso

    this.port.onmessage = (event) => {
      const data = event.data;
      if (data === 'clear') {
        this.writeIdx = 0;
        this.readIdx = 0;
        this.buffered = 0;
        return;
      }
      if (!(data instanceof ArrayBuffer)) return;
      const samples = new Float32Array(data);
      const frames = samples.length >> 1;
      if (frames <= 0) return;

      // Se o buffer acumulou muito atraso, descarta excesso mantendo ~40ms frescos
      if (this.buffered + frames > this.maxLatencyFrames) {
        const keep = Math.min(this.buffered, 1920);
        const drop = this.buffered - keep;
        this.readIdx = (this.readIdx + drop) % this.capacity;
        this.buffered = keep;
      }

      for (let i = 0; i < frames; i++) {
        this.left[this.writeIdx] = samples[i * 2];
        this.right[this.writeIdx] = samples[i * 2 + 1];
        this.writeIdx = (this.writeIdx + 1) % this.capacity;
      }
      this.buffered = Math.min(this.capacity, this.buffered + frames);
    };
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const outL = out[0];
    const outR = out[1] || out[0];
    const count = outL.length;

    if (this.buffered >= count) {
      for (let i = 0; i < count; i++) {
        outL[i] = this.left[this.readIdx];
        outR[i] = this.right[this.readIdx];
        this.readIdx = (this.readIdx + 1) % this.capacity;
      }
      this.buffered -= count;
    } else {
      for (let i = 0; i < count; i++) {
        if (this.buffered > 0) {
          outL[i] = this.left[this.readIdx];
          outR[i] = this.right[this.readIdx];
          this.readIdx = (this.readIdx + 1) % this.capacity;
          this.buffered--;
        } else {
          outL[i] = 0;
          outR[i] = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('screen-loopback-processor', ScreenLoopbackProcessor);
