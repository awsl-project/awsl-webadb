import { createPortal } from "react-dom";
import type { ToastState } from "../types";

interface ToastProps {
  toast?: ToastState;
  onDismiss: (id: number) => void;
}

export function Toast({ toast, onDismiss }: ToastProps) {
  if (!toast) return null;

  const content = (
    <div className="toast-layer" role="status">
      <button
        key={toast.id}
        className="toast-card"
        type="button"
        aria-label={`${toast.message}，关闭提示`}
        title={toast.message}
        onClick={() => onDismiss(toast.id)}
      >
        <span>{toast.message}</span>
      </button>
    </div>
  );

  return typeof document !== "undefined"
    ? createPortal(content, document.body)
    : content;
}
