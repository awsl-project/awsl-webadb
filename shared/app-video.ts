export const directVideo = {
  start: 4_000_000,
  max: 12_000_000,
  sizes: [
    { side: 1920, min: 2_200_000 },
    { side: 1280, min: 900_000 },
    { side: 854, min: 0 },
  ],
};

export const relayVideo = {
  start: 550_000,
  max: 2_000_000,
  sizes: [
    { side: 720, min: 500_000 },
    { side: 540, min: 350_000 },
    { side: 426, min: 0 },
  ],
};

export class SizeLadder {
  private index = 0;
  private roomSince?: number;

  constructor(private readonly sizes = directVideo.sizes) {}

  get side() {
    return this.sizes[this.index]!.side;
  }

  update(bitrate: number, now = performance.now()) {
    const fit = this.sizes.findIndex((step) => bitrate >= step.min);
    if (fit > this.index) {
      this.index = fit;
      this.roomSince = undefined;
      return true;
    }
    if (!this.index || bitrate < this.sizes[this.index - 1]!.min * 1.4) {
      this.roomSince = undefined;
      return false;
    }
    this.roomSince ??= now;
    if (now - this.roomSince < 2000) return false;
    this.index--;
    this.roomSince = undefined;
    return true;
  }
}
