import { useLayoutEffect, useRef, useState } from "react";

export interface ListMemory {
  query?: string;
  filter?: string;
  path?: string;
  showHidden?: boolean;
  limit?: number;
  scroll?: number;
  grid?: { columns: number; rowHeight: number; anchor: number };
}

const batch = 72;

export function useListPage(memory: ListMemory | undefined, key: string, count: number, ready = count > 0) {
  const root = useRef<HTMLDivElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const [limit, setLimit] = useState(memory?.limit ?? batch);
  const previous = useRef(key);

  useLayoutEffect(() => {
    const list = root.current;
    if (!list) return;
    const page = list.closest<HTMLElement>(".files-page");
    const scroller = () => page && getComputedStyle(list).overflowY === "visible" ? page : list;
    let target = scroller();
    if (previous.current !== key) {
      previous.current = key;
      if (memory) {
        memory.scroll = 0;
        memory.grid = undefined;
      }
      setLimit(batch);
    }
    if (!ready) return;
    target.scrollTop = memory?.scroll ?? 0;
    if (!memory) return;
    const grid = list.querySelector<HTMLElement>(".drawer-grid");
    let gridWidth = 0;
    let rowGap = 0;
    const gridOffset = (el: HTMLElement) => list.getBoundingClientRect().top - el.getBoundingClientRect().top;
    const restoreGrid = () => {
      if (!grid?.clientWidth || !grid.firstElementChild) return;
      gridWidth = grid.clientWidth;
      const style = getComputedStyle(grid);
      const columns = style.gridTemplateColumns.split(" ").length;
      rowGap = parseFloat(style.rowGap);
      const rowHeight = parseFloat(style.gridTemplateRows) + rowGap;
      if (!rowHeight) return;
      const prior = memory.grid;
      if (prior && (prior.columns !== columns || prior.rowHeight !== rowHeight)) {
        const row = Math.floor(prior.anchor / columns);
        const beforeGrid = list.scrollTop - gridOffset(grid) - parseFloat(getComputedStyle(list).paddingTop);
        list.scrollTop = row ? beforeGrid + row * rowHeight : 0;
        memory.scroll = list.scrollTop;
      }
      memory.grid = { columns, rowHeight, anchor: prior?.anchor ?? 0 };
    };
    restoreGrid();
    const save = () => {
      if (target !== scroller() || !target.clientHeight || memory.scroll === target.scrollTop) return;
      if (grid && grid.clientWidth !== gridWidth) return;
      memory.scroll = target.scrollTop;
      if (grid && memory.grid) {
        const { columns, rowHeight } = memory.grid;
        const firstRow = Math.floor(Math.max(0, gridOffset(grid) + rowGap) / rowHeight);
        memory.grid.anchor = firstRow * columns;
      }
    };
    const resize = new ResizeObserver(() => {
      if (grid) return restoreGrid();
      const next = scroller();
      if (next === target) return;
      target.removeEventListener("scroll", save);
      target = next;
      target.scrollTop = memory.scroll ?? 0;
      target.addEventListener("scroll", save);
    });
    target.addEventListener("scroll", save);
    if (page) resize.observe(page);
    if (grid) resize.observe(grid);
    return () => {
      save();
      target.removeEventListener("scroll", save);
      resize.disconnect();
    };
  }, [key, memory, ready]);

  useLayoutEffect(() => {
    if (memory) memory.limit = limit;
    if (!more.current || !root.current || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setLimit(limit + batch);
    }, { rootMargin: "300px" });
    observer.observe(more.current);
    return () => observer.disconnect();
  }, [count, limit, memory]);

  return { root, more, limit, loadMore: () => setLimit(limit + batch) };
}
