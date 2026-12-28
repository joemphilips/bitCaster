import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { useFuturesStore } from "@/stores/futures";

/** On a phone, one navigation item opens both views. The desktop header names them. */
export function MarketsViewSwitch({
  active,
  className = "",
}: {
  active: "predictions" | "futures";
  className?: string;
}) {
  const { t } = useTranslation();
  const hasFutures = useFuturesStore((s) => !!s.markets?.length);
  if (!hasFutures && active === "predictions") return null;
  return (
    <nav
      className={`grid grid-cols-2 gap-1 rounded-lg bg-slate-200 p-1 text-center text-sm font-medium dark:bg-slate-800 md:hidden ${className}`}
    >
      {(["predictions", "futures"] as const).map((view) => (
        <Link
          key={view}
          to={view === "futures" ? "/futures" : "/markets"}
          aria-current={view === active ? "page" : undefined}
          className={`rounded-md py-2 ${
            view === active
              ? "bg-white text-slate-900 dark:bg-slate-600 dark:text-white"
              : "text-slate-600 dark:text-slate-400"
          }`}
        >
          {t(`nav.${view}`)}
        </Link>
      ))}
    </nav>
  );
}
