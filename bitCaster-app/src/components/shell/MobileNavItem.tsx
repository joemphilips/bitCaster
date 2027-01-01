import type { ComponentPropsWithRef } from "react";

/** One button of the floating navigation of a phone. */
export function MobileNavItem({
  label,
  active = false,
  children,
  ...button
}: {
  label: string;
  /** The user is on this page. */
  active?: boolean;
} & Omit<ComponentPropsWithRef<"button">, "className" | "aria-label">) {
  return (
    <button
      type="button"
      {...button}
      aria-label={label}
      aria-current={active ? "page" : undefined}
      className={`flex h-full w-full items-center justify-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
        active
          ? "bg-slate-900/10 text-slate-900 dark:bg-white/15 dark:text-white"
          : "text-slate-600 dark:text-slate-300"
      }`}
    >
      {children}
    </button>
  );
}
