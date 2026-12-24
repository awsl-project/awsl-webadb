import { useCallback, useEffect, useRef, useState } from "react";

import type { ToastState } from "../types";
import { getToastTone } from "../utils";

export function useToast() {
  const idRef = useRef(0);
  const [queue, setQueue] = useState<ToastState[]>([]);
  const toast = queue[0];

  const showToast = useCallback((message: string) => {
    const next = { id: ++idRef.current, message, tone: getToastTone(message) };
    setQueue(current => {
      if (current.some(item => item.message === message)) return current;
      return current.length < 4 ? [...current, next] : [current[0], ...current.slice(-2), next];
    });
  }, []);

  const dismissToast = useCallback((id: number) => {
    setQueue(current => current.filter(item => item.id !== id));
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => dismissToast(toast.id), toast.tone === "error" ? 8000 : 3600);
    return () => window.clearTimeout(timer);
  }, [toast, dismissToast]);

  return { toast, showToast, dismissToast };
}
