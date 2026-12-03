export function syncPwaViewport() {
  const viewport = window.visualViewport;
  const standalone = window.matchMedia("(display-mode: standalone)");
  if (!viewport || !CSS.supports("-webkit-touch-callout", "none")) return;
  const root = document.documentElement;
  const sync = () => {
    if (
      !standalone.matches &&
      !(navigator as Navigator & { standalone?: boolean }).standalone
    ) {
      root.style.removeProperty("--app-viewport-height");
      return;
    }
    const editable = document.activeElement?.matches(
      "textarea, input:not([type=checkbox]):not([type=radio]), [contenteditable=true]",
    );
    const scale = viewport.scale > 0 ? viewport.scale : 1;
    const scaledHeight = viewport.height * scale;
    const keyboardVisible = editable && scaledHeight < window.innerHeight - 80;
    const height = Math.min(
      window.innerHeight,
      keyboardVisible ? viewport.height : scaledHeight,
    );
    if (height > 0)
      root.style.setProperty("--app-viewport-height", height + "px");
  };
  for (const event of ["resize", "scroll"])
    viewport.addEventListener(event, sync);
  for (const event of ["resize", "pageshow", "focusin", "focusout"])
    window.addEventListener(event, sync);
  standalone.addEventListener("change", sync);
  sync();
}
