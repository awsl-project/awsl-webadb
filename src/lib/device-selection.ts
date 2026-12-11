import type { DeviceRecord } from "../types";
import { normalizeNodeId } from "../../shared/nodes";

export type DeviceSelection = {
  nodeId?: string;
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
    selection = {
      nodeId: normalizeNodeId(first.nodeId),
      serial: first.serial,
      transportId: first.transportId,
    };
  }
  const targetNodeId = normalizeNodeId(selection.nodeId);
  const matches = devices.filter(
    (device) =>
      normalizeNodeId(device.nodeId) === targetNodeId &&
      device.serial === selection.serial,
  );
  const ambiguous = selection.ambiguous || matches.length > 1;
  const current = matches.find(
    (device) => device.transportId === selection.transportId,
  );
  return {
    nodeId: targetNodeId,
    serial: selection.serial,
    transportId:
      current?.transportId ??
      (ambiguous ? selection.transportId : matches[0]?.transportId),
    ambiguous,
  };
}
