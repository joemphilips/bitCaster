import { Delete } from "lucide-react";
import { useTranslation } from "react-i18next";

const KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "00", "0", "back"] as const;

/** The keys of an amount in whole sats. The phone's own keyboard stays closed. */
export function NumberPad({
  value,
  onChange,
  disabled = false,
}: {
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div data-testid="number-pad" className="grid grid-cols-3">
      {KEYS.map((key) => (
        <button
          key={key}
          type="button"
          disabled={disabled}
          data-testid={`number-pad-${key}`}
          aria-label={key === "back" ? t("common.remove") : undefined}
          onClick={() => onChange(key === "back" ? value.slice(0, -1) : value + key)}
          className="press flex h-[3.25rem] touch-manipulation [@media(max-height:780px)]:h-11 select-none items-center justify-center rounded-xl text-2xl font-medium text-slate-900 active:bg-slate-200 disabled:opacity-40 dark:text-white dark:active:bg-slate-800"
        >
          {key === "back" ? <Delete className="h-6 w-6" aria-hidden="true" /> : key}
        </button>
      ))}
    </div>
  );
}
