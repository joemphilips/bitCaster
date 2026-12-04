import { useState } from "react";
import { Loader2, Plus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { withDefaultHttps } from "@/lib/url";

/**
 * Shared inline add-mint form. Lifted out of `Settings.tsx` (P5.2) so the
 * portfolio's mint selector can offer the same flow without duplicating
 * the URL-validation, in-flight-spinner, error-surface logic.
 *
 * The form is "trigger button → expanded input row" — same shape as the
 * Settings page version. The single shared piece of state (the actual mint
 * row) lives behind the callback supplied by the page-level wallet operation;
 * this component is purely the UX shell around the async call. That keeps the
 * component dumb and the wallet store the single source of truth, satisfying
 * T5.2.c (no duplicate state).
 */
interface AddMintFormProps {
  /** Async add-mint callback. Resolves on success, rejects on failure. */
  onAddMint: (url: string) => Promise<void>;
  /** Tone variant — `inline` for Settings rows, `sheet` for bottom-sheet dialogs. */
  variant?: "inline" | "sheet";
}

export function AddMintForm({ onAddMint, variant = "inline" }: AddMintFormProps) {
  const { t } = useTranslation();
  const [showInput, setShowInput] = useState(false);
  const [url, setUrl] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    const trimmed = url.trim();
    if (!trimmed) return;
    setSubmitting(true);
    setError(null);
    try {
      await onAddMint(withDefaultHttps(trimmed));
      setUrl("");
      setShowInput(false);
    } catch {
      // Every add failure is a mint that cannot be reached or read. Raw error text is not shown.
      setError(t("mint.connectFailed"));
    } finally {
      setSubmitting(false);
    }
  };

  const cancel = () => {
    setShowInput(false);
    setUrl("");
    setError(null);
  };

  if (!showInput) {
    return (
      <button
        onClick={() => setShowInput(true)}
        data-testid="add-mint-trigger"
        className={
          variant === "inline"
            ? "flex items-center gap-2 px-3 py-2 rounded-lg text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/20 text-sm font-medium transition-colors"
            : "w-full flex items-center justify-center gap-2 px-3 py-3 rounded-xl border border-dashed border-slate-600 text-blue-400 hover:bg-slate-800 hover:border-blue-500 text-sm font-medium transition-colors"
        }
      >
        <Plus className="w-4 h-4" />
        {t("mint.addMint")}
      </button>
    );
  }

  return (
    <div className="space-y-2">
      {/* On a narrow screen the field fills its own row and the actions wrap below it. */}
      <div className="flex flex-wrap gap-2">
        <input
          type="url"
          value={url}
          onChange={(e) => {
            setUrl(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => e.key === "Enter" && submit()}
          placeholder={t("mint.mintUrlPlaceholder")}
          disabled={submitting}
          data-testid="add-mint-url-input"
          className="min-w-0 flex-1 basis-full sm:basis-0 px-3 py-2 rounded-lg bg-slate-50 dark:bg-slate-700/50 border border-slate-200 dark:border-slate-600 text-sm font-mono text-slate-900 dark:text-white placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-60"
          autoFocus
        />
        <button
          onClick={submit}
          disabled={submitting}
          data-testid="add-mint-submit"
          className="shrink-0 px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium transition-colors disabled:opacity-60 disabled:cursor-not-allowed flex items-center gap-2"
        >
          {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
          {t("common.add")}
        </button>
        <button
          onClick={cancel}
          disabled={submitting}
          className="shrink-0 px-3 py-2 rounded-lg text-slate-500 hover:text-slate-700 dark:hover:text-slate-300 text-sm transition-colors disabled:opacity-60"
        >
          {t("common.cancel")}
        </button>
      </div>
      {error && (
        <p className="text-sm text-red-500 dark:text-red-400" data-testid="add-mint-error">
          {error}
        </p>
      )}
    </div>
  );
}
