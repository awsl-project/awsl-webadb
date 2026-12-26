import { expect, test } from "bun:test";
import { reconcileSelection } from "../src/web/lib/device-selection";
import type { DeviceRecord } from "../src/web/types";

const device = (serial: string, transportId: bigint): DeviceRecord => ({
  serial,
  transportId,
  state: "device",
  authenticating: false,
});

test("unique serial reconnects but a reused transport does not change device", () => {
  const a = device("A", 1n);
  const gone = reconcileSelection([device("B", 1n)], a);
  expect(gone?.serial).toBe("A");
  expect(gone?.transportId).toBeUndefined();
  expect(reconcileSelection([device("A", 7n)], gone)?.transportId).toBe(7n);
});

test("duplicate serials retain the explicitly selected transport across reorder and disconnect", () => {
  const a = device("same", 1n);
  const b = device("same", 2n);
  const choice = reconcileSelection([a, b], b);
  expect(choice?.transportId).toBe(2n);
  expect(reconcileSelection([b, a], choice)?.transportId).toBe(2n);
  const gone = reconcileSelection([a], choice);
  expect(gone?.transportId).toBe(2n);
  expect(reconcileSelection([], gone)?.transportId).toBe(2n);
  expect(reconcileSelection([a, device("same", 3n)], gone)?.transportId).toBe(
    2n,
  );
});
