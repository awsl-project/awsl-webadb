export const windowBorder = 2;
const titleHeight = 42;
export const windowChrome = titleHeight + windowBorder;

export function fittedWindowSize(width: number, height: number, aspect: number) {
  const contentHeight = Math.min(height - windowChrome, (width - windowBorder) / aspect);
  return {
    width: Math.round(contentHeight * aspect) + windowBorder,
    height: Math.round(contentHeight) + windowChrome,
  };
}
