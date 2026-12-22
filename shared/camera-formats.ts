export const CAMERA_FORMATS = [
  { value: "original", label: "原始比例", width: 0, height: 0 },
  { value: "3:4", label: "3:4 · 竖屏", width: 960, height: 1280 },
  { value: "4:3", label: "4:3 · 横屏", width: 1280, height: 960 },
  { value: "9:16", label: "9:16 · 竖屏", width: 720, height: 1280 },
  { value: "16:9", label: "16:9 · 横屏", width: 1280, height: 720 },
  { value: "1:1", label: "1:1 · 方形", width: 1280, height: 1280 },
] as const;

export type CameraAspect = (typeof CAMERA_FORMATS)[number]["value"];

export function cameraFormat(value: unknown = "original") {
  const format = CAMERA_FORMATS.find((item) => item.value === value);
  if (!format)
    throw new Error("比例应为 original、3:4、4:3、9:16、16:9 或 1:1");
  return format;
}

export function browserCameraSize(
  aspect: unknown,
  width: number,
  height: number,
) {
  const format = cameraFormat(aspect);
  if (format.width) return { width: format.width, height: format.height };
  if (![width, height].every((n) => Number.isSafeInteger(n) && n > 0))
    throw new Error("无法读取本机摄像头尺寸");
  const scale = Math.min(1, 1280 / Math.max(width, height));
  const even = (n: number) => Math.max(2, Math.floor((n * scale) / 2) * 2);
  return { width: even(width), height: even(height) };
}

// Browser H.264 camera upload: a batch of length-prefixed units
// [u8 kind][u32 length][bytes], kinds below. Preview units carry an occasional
// JPEG for the control panel and never reach the phone.
export const VIDEO_CONTENT_TYPE = "application/x-webadb-h264";
export const VIDEO_DELTA = 1;
export const VIDEO_KEY = 2;
export const VIDEO_PREVIEW = 3;
const MAX_VIDEO_UNIT = 2 * 1024 * 1024;

export function encodeVideoBatch(units: { kind: number; bytes: Uint8Array }[]) {
  const size = units.reduce((total, unit) => total + 5 + unit.bytes.byteLength, 0);
  const batch = new Uint8Array(size);
  const view = new DataView(batch.buffer);
  let offset = 0;
  for (const unit of units) {
    view.setUint8(offset, unit.kind);
    view.setUint32(offset + 1, unit.bytes.byteLength);
    batch.set(unit.bytes, offset + 5);
    offset += 5 + unit.bytes.byteLength;
  }
  return batch;
}

export function parseVideoBatch<T extends Uint8Array>(batch: T) {
  const units: { kind: number; bytes: T }[] = [];
  const view = new DataView(batch.buffer, batch.byteOffset, batch.byteLength);
  let offset = 0;
  while (offset < batch.byteLength) {
    if (offset + 5 > batch.byteLength) throw new Error("视频帧数据不完整");
    const kind = view.getUint8(offset);
    const length = view.getUint32(offset + 1);
    if (![VIDEO_DELTA, VIDEO_KEY, VIDEO_PREVIEW].includes(kind) || !length || length > MAX_VIDEO_UNIT)
      throw new Error("视频帧格式无效");
    if (offset + 5 + length > batch.byteLength) throw new Error("视频帧数据不完整");
    units.push({ kind, bytes: batch.subarray(offset + 5, offset + 5 + length) as T });
    offset += 5 + length;
  }
  if (!units.length) throw new Error("视频帧为空");
  return units;
}
