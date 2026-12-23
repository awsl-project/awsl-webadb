import type { CameraState } from "../../shared/sessions";

type Sample = Pick<CameraState, "producerId" | "frames" | "lastFrameAt"> & {
  bytes?: number;
};

/** Turns the running frame and byte totals into rates, using the server's own clock. */
export class CameraRate {
  private last?: Sample;
  fps?: number;
  bytesPerSecond?: number;

  update({ producerId, frames, lastFrameAt, bytes }: Sample) {
    const last = this.last;
    if (
      !last ||
      last.producerId !== producerId ||
      frames < last.frames ||
      !last.lastFrameAt
    ) {
      this.last = { producerId, frames, lastFrameAt, bytes };
      this.fps = undefined;
      this.bytesPerSecond = undefined;
      return;
    }
    const elapsed = lastFrameAt - last.lastFrameAt;
    if (elapsed < 800) return;
    this.fps = ((frames - last.frames) * 1000) / elapsed;
    this.bytesPerSecond =
      bytes === undefined || last.bytes === undefined || bytes < last.bytes
        ? undefined
        : ((bytes - last.bytes) * 1000) / elapsed;
    this.last = { producerId, frames, lastFrameAt, bytes };
  }
}
