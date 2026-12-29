import { Clock, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { formatTimeAgo } from "@/lib/format";

interface ResumeBannerProps {
  lastModified: string;
  onDismiss: () => void;
  onStartOver: () => void;
}

export function ResumeBanner({ lastModified, onDismiss, onStartOver }: ResumeBannerProps) {
  const { t } = useTranslation();
  return (
    // Below md, the right padding keeps the dismiss button clear of the fixed wizard close button.
    <div className="w-full max-w-2xl mx-auto pl-4 pr-16 md:pr-4 pt-4">
      <div className="flex items-center justify-between gap-3 p-3 rounded-lg bg-blue-500/10 border border-blue-500/30">
        <div className="flex items-center gap-2.5 min-w-0">
          <Clock className="w-4 h-4 text-blue-400 flex-shrink-0" strokeWidth={1.75} />
          <p className="text-xs text-slate-700 dark:text-slate-300 truncate">
            {t("marketCreation.resumeBanner")}{" "}
            <span className="text-slate-500">· {formatTimeAgo(lastModified)}</span>
          </p>
        </div>
        <div className="flex items-center gap-1 flex-shrink-0">
          <button
            onClick={onStartOver}
            className="px-3 py-1 text-xs font-medium text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white transition-colors"
          >
            {t("common.startOver")}
          </button>
          <button
            onClick={onDismiss}
            aria-label={t("marketCreation.dismissResumeBanner")}
            className="p-1 rounded text-slate-500 hover:text-white hover:bg-slate-800 transition-colors"
          >
            <X className="w-4 h-4" strokeWidth={1.75} />
          </button>
        </div>
      </div>
    </div>
  );
}
