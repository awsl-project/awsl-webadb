import { expect, test } from "bun:test";
import { CameraRate } from "../src/web/lib/camera-rate";

test("the camera label shows a rate, not the running total", () => {
  const rate = new CameraRate();
  const update = (frames: number, lastFrameAt: number, producerId = "a") => {
    rate.update({ producerId, frames, lastFrameAt });
    return rate.fps;
  };
  expect(update(1_000, 10_000)).toBeUndefined();
  expect(update(1_060, 11_000)).toBeCloseTo(60);
  // Updates close together keep the last value.
  expect(update(1_061, 11_100)).toBeCloseTo(60);
  expect(update(1_090, 12_000)).toBeCloseTo(30);
  rate.update({ producerId: "c", frames: 0, lastFrameAt: 1_000, bytes: 500 });
  rate.update({ producerId: "c", frames: 30, lastFrameAt: 2_000, bytes: 100_500 });
  expect(rate.bytesPerSecond).toBeCloseTo(100_000);
  // A new source starts over.
  expect(update(5, 12_500, "b")).toBeUndefined();
  expect(update(35, 13_500, "b")).toBeCloseTo(30);
});
