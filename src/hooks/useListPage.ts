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

export function useListPage(memory: ListMemory | undefined, key: string, count: number) {
  const root = useRef<HTMLDivElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const [limit, setLimit] = useState(memory?.limit ?? batch);
  const previous = useRef(key);

  useLayoutEffect(() => {
    if (!root.current) return;
    const list = getComputedStyle(root.current).overflowY === "visible"
      ? root.current.closest<HTMLElement>(".files-page") ?? root.current
      : root.current;
    if (previous.current !== key) {
      previous.current = key;
      list.scrollTop = 0;
      setLimit(batch);
    } else {
      list.scrollTop = memory?.scroll ?? 0;
    }
    return () => {
      if (memory) memory.scroll = list.scrollTop;
    };
  }, [key, memory]);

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
