export const windowBorder = 2;
export const titleHeight = 42;
export const windowChrome = titleHeight + windowBorder;

export function fittedWindowSize(width: number, height: number, aspect: number, chrome: number) {
  const contentHeight = Math.min(height - chrome, (width - windowBorder) / aspect);
  return {
    width: Math.round(contentHeight * aspect) + windowBorder,
    height: Math.round(contentHeight) + chrome,
  };
}
