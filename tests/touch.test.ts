import { expect, test } from "bun:test";
import { touchPacket, validTouchPacket } from "../src/shared/touch";

test("touch packets stay on the display and carry a known action", () => {
  const valid = (action: number, x: number, y: number) =>
    validTouchPacket(new Uint8Array(touchPacket(action, 1234.5, x, y)), 1080, 1920);
  expect(valid(0, 0, 0)).toBe(true);
  expect(valid(2, 1079, 1919)).toBe(true);
  expect(valid(4, 10, 10)).toBe(false);
  expect(valid(2, 1080, 10)).toBe(false);
  expect(valid(2, 10, -1)).toBe(false);
  expect(valid(2, NaN, 10)).toBe(false);
  expect(validTouchPacket(new Uint8Array(12), 1080, 1920)).toBe(false);
});
