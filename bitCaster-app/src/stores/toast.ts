import { create } from "zustand";

export type ToastType = "success" | "warning" | "error" | "info";

export interface Toast {
  id: string;
  message: string;
  type: ToastType;
  /** Auto-dismiss delay in ms. Defaults to 4000 for success and info. Errors and warnings ignore this value. */
  duration?: number;
  /** Visible text lines for success and info. Defaults to 2. Use 3 only for a short notice that names an action. */
  lines?: 2 | 3;
}

interface ToastState {
  toasts: Toast[];
  addToast: (toast: Omit<Toast, "id">) => void;
  removeToast: (id: string) => void;
}

const MAX_TOASTS = 10;
let nextId = 0;

export function isTransient({ type }: Pick<Toast, "type">): boolean {
  return type === "success" || type === "info";
}

function removeOverflowingTransientToasts(toasts: Toast[], addedType: ToastType): Toast[] {
  const maxExistingTransients = isTransient({ type: addedType }) ? MAX_TOASTS - 1 : MAX_TOASTS;
  const excessCount = toasts.filter(isTransient).length - maxExistingTransients;
  if (excessCount <= 0) return toasts;

  const removedIds = new Set(
    toasts
      .filter(isTransient)
      .slice(0, excessCount)
      .map((toast) => toast.id),
  );
  return toasts.filter((toast) => !removedIds.has(toast.id));
}

export const useToastStore = create<ToastState>()((set) => ({
  toasts: [],
  addToast: (toast) => {
    const id = `toast-${Date.now()}-${nextId++}`;
    set((s) => {
      // A repeated message replaces its visible copy. The new ID restarts the
      // display time, so repeated actions do not stack identical toasts.
      const others = s.toasts.filter(
        (shown) => shown.type !== toast.type || shown.message !== toast.message,
      );
      return {
        toasts: [...removeOverflowingTransientToasts(others, toast.type), { ...toast, id }],
      };
    });
  },
  removeToast: (id) => {
    set((s) => {
      const next = s.toasts.filter((t) => t.id !== id);
      if (next.length === s.toasts.length) return s;
      return { toasts: next };
    });
  },
}));
