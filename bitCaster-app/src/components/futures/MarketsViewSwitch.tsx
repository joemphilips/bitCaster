import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { useFuturesStore } from "@/stores/futures";
import { MarketsViewIcon } from "./MarketsViewIcon";

export const MARKETS_VIEW_PATHS = { predictions: "/markets", futures: "/futures" } as const;

/** On a phone, one navigation item opens both views. The desktop header names them. */
export function MarketsViewSwitch({ active }: { active: "predictions" | "futures" }) {
  const { t } = useTranslation();
  const hasFutures = useFuturesStore((s) => !!s.markets?.length);
  if (!hasFutures && active === "predictions") return null;
  return (
    <nav className="relative m-4 grid grid-cols-2 gap-1 rounded-lg bg-slate-200 p-1 text-sm font-medium dark:bg-slate-800 md:hidden">
      {/* The mark of the open view. It slides when the user changes the view. */}
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute inset-y-1 left-1 w-[calc((100%-0.75rem)/2)] rounded-md bg-white transition-transform duration-200 ease-out motion-reduce:transition-none dark:bg-slate-600 ${
          active === "futures" ? "translate-x-[calc(100%+0.25rem)]" : ""
        }`}
      />
      {(["predictions", "futures"] as const).map((view) => (
        <Link
          key={view}
          to={MARKETS_VIEW_PATHS[view]}
          aria-current={view === active ? "page" : undefined}
          className={`relative flex items-center justify-center gap-2 rounded-md py-2 transition-colors ${
            view === active
              ? "text-slate-900 dark:text-white"
              : "text-slate-600 dark:text-slate-400"
          }`}
        >
          <MarketsViewIcon view={view} />
          {t(`nav.${view}`)}
        </Link>
      ))}
    </nav>
  );
}
