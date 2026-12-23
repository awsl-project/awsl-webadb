/** One touch on an app window: [u8 action][u32 time in ms][f32 x][f32 y], big endian. */
export const TOUCH_PACKET_BYTES = 13;

export function touchPacket(action: number, time: number, x: number, y: number) {
  const view = new DataView(new ArrayBuffer(TOUCH_PACKET_BYTES));
  view.setUint8(0, action);
  view.setUint32(1, Math.round(time) >>> 0);
  view.setFloat32(5, x);
  view.setFloat32(9, y);
  return view.buffer;
}

/** The phone injects these directly, so check the action and that the point is on the display. */
export function validTouchPacket(bytes: Uint8Array, width: number, height: number) {
  if (bytes.byteLength !== TOUCH_PACKET_BYTES) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const x = view.getFloat32(5);
  const y = view.getFloat32(9);
  return view.getUint8(0) <= 3 && x >= 0 && x < width && y >= 0 && y < height;
}
