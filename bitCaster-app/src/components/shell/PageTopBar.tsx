import type { ReactNode } from "react";
import { ChevronLeft } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";

/** One round control of the top row. */
export const TOP_BAR_BUTTON =
  "flex h-10 w-10 items-center justify-center rounded-full text-slate-700 transition-colors hover:text-slate-900 dark:text-slate-200 dark:hover:text-white";

/**
 * The top row of a page on which a phone shows no logo row and no bar,
 * so the row has the way back. The actions of the page are its children.
 */
export function PageTopBar({ fallback, children }: { fallback: string; children?: ReactNode }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  return (
    <div className="flex h-14 items-center gap-3 px-4 max-md:sticky max-md:top-0 max-md:z-30 max-md:bg-slate-50/85 max-md:backdrop-blur-md max-md:dark:bg-slate-950/85 lg:h-12 lg:px-0">
      <button
        type="button"
        aria-label={t("common.back")}
        // A page that was opened from a link has no earlier page of this app. The
        // fallback takes its place, so the next way back does not return to this page.
        onClick={() =>
          window.history.state?.idx > 0 ? navigate(-1) : navigate(fallback, { replace: true })
        }
        className={`${TOP_BAR_BUTTON} bg-slate-200/70 dark:bg-white/10 md:hidden`}
      >
        <ChevronLeft className="h-5 w-5" aria-hidden="true" />
      </button>
      {children && (
        <div className="ml-auto flex items-center rounded-full bg-slate-200/70 dark:bg-white/10">
          {children}
        </div>
      )}
    </div>
  );
}
