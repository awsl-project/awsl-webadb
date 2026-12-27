import { fittedWindowSize, windowBorder, windowChrome } from "./window-frame";

export const defaultAppCompact = true;

export function initialSize(resizable: boolean, sourceAspect: number) {
  const aspect = !resizable ? sourceAspect : sourceAspect > 1 ? 3 / 2 : Math.max(9 / 16, sourceAspect);
  return fittedWindowSize(
    Math.min(window.innerWidth, 1060),
    Math.max(260, Math.min(720 + windowChrome, window.innerHeight - 116)),
    aspect,
  );
}

export function initialAppDisplay(mobile: boolean) {
  if (mobile) return displaySize(window.innerWidth, Math.max(1, window.innerHeight - 48));
  const frame = initialSize(true, 9 / 16);
  return displaySize(frame.width - windowBorder, frame.height - windowChrome);
}

export function displaySize(width: number, height: number, compact = defaultAppCompact) {
  const long = Math.max(width, height);
  const short = Math.min(width, height);
  const scale = Math.min(2560 / long, Math.max(720 / short, window.devicePixelRatio || 1));
  const density = Math.round(Math.max(120, Math.min(320, 160 * scale, 160 * scale * short / 420)));

  // Some phones keep the physical DPI. Give Android more layout space at the same window size.
  const renderScale = compact
    ? Math.min(scale * 1.5, 3840 / long, Math.sqrt((3840 * 2160) / (width * height)))
    : scale;
  const round = compact ? Math.floor : Math.round;
  const pixels = (value: number) => Math.max(320, 2 * round(value * renderScale / 2));
  return { width: pixels(width), height: pixels(height), density };
}
