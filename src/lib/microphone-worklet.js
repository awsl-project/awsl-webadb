class MicrophoneProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.packet = new DataView(new ArrayBuffer((sampleRate / 25) * 2));
    this.offset = 0;
  }

  process(inputs) {
    const channel = inputs[0][0];
    if (!channel) return true;
    for (const sample of channel) {
      const clipped = Math.max(-1, Math.min(1, sample));
      this.packet.setInt16(this.offset, clipped * 32767, true);
      this.offset += 2;
      if (this.offset === this.packet.byteLength) {
        const { buffer } = this.packet;
        this.packet = new DataView(new ArrayBuffer(buffer.byteLength));
        this.offset = 0;
        this.port.postMessage(buffer, [buffer]);
      }
    }
    return true;
  }
}

registerProcessor("webadb-microphone", MicrophoneProcessor);
