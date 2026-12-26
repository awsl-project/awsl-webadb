class MicrophoneProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const targetRate = options?.processorOptions?.targetSampleRate || 48000;
    const packetBytes =
      options?.processorOptions?.packetBytes || (targetRate / 25) * 2;
    this.ratio = sampleRate / targetRate;
    this.phase = 0;
    this.prevSample = 0;
    this.hasPrev = false;
    this.packet = new DataView(new ArrayBuffer(packetBytes));
    this.offset = 0;
  }

  pushSample(sample) {
    const clipped = Math.max(-1, Math.min(1, sample));
    const value =
      clipped < 0 ? Math.round(clipped * 32768) : Math.round(clipped * 32767);
    this.packet.setInt16(this.offset, value, true);
    this.offset += 2;
    if (this.offset === this.packet.byteLength) {
      const { buffer } = this.packet;
      this.packet = new DataView(new ArrayBuffer(buffer.byteLength));
      this.offset = 0;
      this.port.postMessage(buffer, [buffer]);
    }
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel || !channel.length) return true;
    if (this.ratio === 1) {
      for (let i = 0; i < channel.length; i += 1) {
        this.pushSample(channel[i]);
      }
      return true;
    }
    if (!this.hasPrev) {
      this.prevSample = channel[0];
      this.hasPrev = true;
    }
    let pos = this.phase;
    const limit = channel.length - 1;
    while (pos < limit) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = idx < 0 ? this.prevSample : channel[idx];
      const s1 = channel[idx + 1];
      this.pushSample(s0 + (s1 - s0) * frac);
      pos += this.ratio;
    }
    this.prevSample = channel[limit];
    this.phase = pos - channel.length;
    return true;
  }
}

registerProcessor("webadb-microphone", MicrophoneProcessor);
