export function syncPwaViewport() {
  const viewport = window.visualViewport;
  const standalone = window.matchMedia("(display-mode: standalone)");
  if (!viewport || !CSS.supports("-webkit-touch-callout", "none")) return;
  const root = document.documentElement;
  const reset = () => root.style.removeProperty("--app-viewport-height");
  const sync = () => {
    if (
      document.hidden ||
      (!standalone.matches && !(navigator as Navigator & { standalone?: boolean }).standalone) ||
      !document.activeElement?.matches(
        "textarea, input:not([type=checkbox]):not([type=radio]), [contenteditable=true]",
      )
    ) return reset();
    const scale = viewport.scale > 0 ? viewport.scale : 1;
    if (viewport.height <= 0 || viewport.height * scale >= window.innerHeight - 80) return reset();
    root.style.setProperty("--app-viewport-height", viewport.height + "px");
  };
  for (const event of ["resize", "scroll"])
    viewport.addEventListener(event, sync);
  for (const event of ["resize", "pageshow", "focusin"])
    window.addEventListener(event, sync);
  window.addEventListener("focusout", reset);
  document.addEventListener("visibilitychange", sync);
  standalone.addEventListener("change", sync);
  sync();
}
