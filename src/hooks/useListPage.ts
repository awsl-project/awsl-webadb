import { useLayoutEffect, useRef, useState } from "react";

export interface ListMemory {
  query?: string;
  filter?: string;
  path?: string;
  showHidden?: boolean;
  limit?: number;
  scroll?: number;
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
      if (memory) memory.scroll = 0;
      setLimit(batch);
    }
    if (!ready) return;
    target.scrollTop = memory?.scroll ?? 0;
    if (!memory) return;
    const save = () => {
      if (target === scroller() && target.clientHeight) memory.scroll = target.scrollTop;
    };
    const resize = new ResizeObserver(() => {
      const next = scroller();
      if (next === target) return;
      target.removeEventListener("scroll", save);
      target = next;
      target.scrollTop = memory.scroll ?? 0;
      target.addEventListener("scroll", save);
    });
    target.addEventListener("scroll", save);
    if (page) resize.observe(page);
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
