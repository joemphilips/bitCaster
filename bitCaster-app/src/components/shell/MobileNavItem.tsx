import type { ComponentPropsWithRef } from "react";

/** One button of the floating navigation of a phone. */
export function MobileNavItem({
  label,
  active = false,
  primary = false,
  children,
  ...button
}: {
  label: string;
  /** The user is on this page. */
  active?: boolean;
  /** The one action of the bar: a filled circle. */
  primary?: boolean;
} & Omit<ComponentPropsWithRef<"button">, "className" | "aria-label">) {
  return (
    <button
      type="button"
      {...button}
      aria-label={label}
      aria-current={active ? "page" : undefined}
      className={`flex items-center justify-center rounded-full transition-[transform,color,background-color] duration-150 active:scale-90 motion-reduce:transition-none motion-reduce:active:scale-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
        primary
          ? "m-auto h-11 w-11 bg-blue-600 text-white hover:bg-blue-700 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-slate-900"
          : `h-full w-full ${
              active
                ? "bg-slate-900/10 text-slate-900 dark:bg-white/15 dark:text-white"
                : "text-slate-600 dark:text-slate-300"
            }`
      }`}
    >
      {children}
    </button>
  );
}
