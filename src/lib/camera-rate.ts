import type { CameraState } from "../../shared/sessions";

type Sample = Pick<CameraState, "producerId" | "frames" | "lastFrameAt">;

/** Turns the running frame total into frames per second, using the server's own clock. */
export class CameraRate {
  private last?: Sample;
  fps?: number;

  update({ producerId, frames, lastFrameAt }: Sample) {
    const last = this.last;
    if (
      !last ||
      last.producerId !== producerId ||
      frames < last.frames ||
      !last.lastFrameAt
    ) {
      this.last = { producerId, frames, lastFrameAt };
      this.fps = undefined;
      return;
    }
    const elapsed = lastFrameAt - last.lastFrameAt;
    if (elapsed < 800) return;
    this.fps = ((frames - last.frames) * 1000) / elapsed;
    this.last = { producerId, frames, lastFrameAt };
  }
}
