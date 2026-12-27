export const windowBorder = 2;
export const mirrorSidebarWidth = 52;
const titleHeight = 42;
export const windowChrome = titleHeight + windowBorder;

export function fittedWindowSize(width: number, height: number, aspect: number, sidebar: number) {
  const contentHeight = Math.min(height - windowChrome, (width - windowBorder - sidebar) / aspect);
  return {
    width: Math.round(contentHeight * aspect) + windowBorder + sidebar,
    height: Math.round(contentHeight) + windowChrome,
  };
}
