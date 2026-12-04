import type { DeviceRecord } from "../types";

export type DeviceSelection = {
  serial: string;
  transportId?: bigint;
  ambiguous?: boolean;
};

export function reconcileSelection(
  devices: DeviceRecord[],
  selection?: DeviceSelection,
) {
  if (!selection) {
    const first = devices.find((device) => device.state === "device");
    if (!first) return undefined;
    selection = { serial: first.serial, transportId: first.transportId };
  }
  const matches = devices.filter(
    (device) => device.serial === selection.serial,
  );
  const ambiguous = selection.ambiguous || matches.length > 1;
  const current = matches.find(
    (device) => device.transportId === selection.transportId,
  );
  return {
    serial: selection.serial,
    transportId:
      current?.transportId ??
      (ambiguous ? selection.transportId : matches[0]?.transportId),
    ambiguous,
  };
}
