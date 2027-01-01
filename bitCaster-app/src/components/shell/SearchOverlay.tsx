import { useEffect, useRef } from "react";
import { Search } from "lucide-react";
import { useTranslation } from "react-i18next";

interface SearchOverlayProps {
  query: string;
  onQueryChange: (query: string) => void;
  onClose: () => void;
  /** The page below shows the markets, so it shows the results of the search. */
  listShown: boolean;
  /** Opens the list of the markets under the search box. */
  onShowList: () => void;
  /** A page of one market has its own top row. The box waits behind it. */
  hidden?: boolean;
}

/**
 * The search of a phone: the box takes the place of the logo row, and the list of the
 * markets below it shows the results while the user types.
 */
export function SearchOverlay({
  query,
  onQueryChange,
  onClose,
  listShown,
  onShowList,
  hidden = false,
}: SearchOverlayProps) {
  const { t } = useTranslation();
  const sawList = useRef(false);
  const askedForList = useRef(false);
  useEffect(() => {
    if (listShown) sawList.current = true;
    // The user went on to a page that shows no results.
    else if (sawList.current) onClose();
    else if (!askedForList.current) {
      askedForList.current = true;
      onShowList();
    }
  }, [listShown, onClose, onShowList]);

  return (
    <div
      role="search"
      className={`fixed inset-x-0 top-0 z-[60] flex h-14 animate-enter-drop items-center gap-3 border-b border-slate-200 bg-white px-4 dark:border-slate-800 dark:bg-slate-900 md:hidden ${
        hidden ? "hidden" : ""
      }`}
    >
      <div className="relative min-w-0 flex-1">
        <Search
          className="pointer-events-none absolute left-3 top-1/2 h-5 w-5 -translate-y-1/2 text-slate-400"
          aria-hidden="true"
        />
        <input
          type="text"
          enterKeyHint="search"
          aria-label={t("common.search")}
          placeholder={t("nav.searchMarkets")}
          autoFocus
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          className="h-10 w-full rounded-full bg-slate-100 pl-10 pr-4 text-base text-slate-900 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500 dark:bg-slate-800 dark:text-slate-100"
        />
      </div>
      <button
        type="button"
        // The list must not keep a search that has no box.
        onClick={() => {
          if (query) onQueryChange("");
          onClose();
        }}
        className="shrink-0 text-sm font-medium text-slate-600 dark:text-slate-300"
      >
        {t("common.cancel")}
      </button>
    </div>
  );
}
