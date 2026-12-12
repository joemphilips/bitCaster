import { Check, Fingerprint, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  passkeyFailureText,
  usePasskeyAction,
  usePasskeyOffer,
  usePasskeySaveState,
  type PasskeyFailureView,
} from "@/hooks/usePasskeyBackup";
import { passkeyFailureStyle } from "@/lib/browserPasskey";
import {
  confirmPasskeyEnrollment,
  growPasskeyVault,
  startPasskeyEnrollment,
  type PasskeySecret,
} from "@/lib/browserPasskeyVault";
import { HelpTip } from "./HelpTip";

const BUTTON = {
  dialog:
    "flex flex-1 items-center justify-center gap-2 rounded-lg border border-slate-200 py-2.5 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-60 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-700",
  settings:
    "flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-100 px-4 py-2.5 text-sm font-medium text-slate-900 transition-colors hover:bg-slate-200 disabled:opacity-60 dark:border-slate-600 dark:bg-slate-700 dark:text-white dark:hover:bg-slate-600",
} as const;

/**
 * The passkey save of one secret (ADR-058 decision 7, ADR-017 "Passkey
 * backup"): "Also save with passkey" in a backup dialog, "Back up with
 * passkey" in Settings. A vault that lacks the secret gets it with one click.
 * A pending enrollment shows "Confirm passkey". A vault never confirms a
 * backup: the written backup stays the backup of record.
 */
export function PasskeySaveButton({
  secret,
  variant,
  className = "",
}: {
  secret: PasskeySecret;
  variant: keyof typeof BUTTON;
  className?: string;
}) {
  const { t } = useTranslation();
  const offered = usePasskeyOffer();
  const { state, deviceBound } = usePasskeySaveState(secret);
  const { busy, failure, run } = usePasskeyAction();
  if (!offered || state === "hidden") return null;
  const onClick = () => {
    switch (state) {
      case "save":
        return run("create", () => startPasskeyEnrollment(secret));
      case "grow":
        return run("grow", () => growPasskeyVault(secret));
      case "confirm":
        return run("confirm", () => confirmPasskeyEnrollment());
      case "saved":
        return undefined;
      default:
        return assertNever(state);
    }
  };
  return (
    <div className={className}>
      <div className="flex items-center gap-3">
        {state === "saved" ? (
          <p className="flex items-center gap-2 text-sm font-medium text-green-700 dark:text-green-400">
            <Check aria-hidden="true" className="h-4 w-4" />
            {t("passkey.saved")}
          </p>
        ) : (
          <button type="button" disabled={busy} onClick={onClick} className={BUTTON[variant]}>
            {busy ? (
              <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />
            ) : (
              <Fingerprint aria-hidden="true" className="h-4 w-4" />
            )}
            {state === "confirm"
              ? t("passkey.confirm")
              : variant === "dialog"
                ? t("passkey.save")
                : t("passkey.backup")}
          </button>
        )}
        {/* The risk and the security model of the backup. */}
        <HelpTip label={t("passkey.helpLabel")} content={t("passkey.help")} />
      </div>
      {deviceBound && (
        <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
          {t("passkey.deviceBound")}
        </p>
      )}
      <PasskeyFailureNotice failure={failure} />
    </div>
  );
}

/**
 * The message and the code of the last failure of a passkey action (ADR-058
 * decision 8). A closed prompt is a notice, not an error.
 */
export function PasskeyFailureNotice({
  failure,
}: {
  failure: { readonly view: PasskeyFailureView; readonly atMs: number } | null;
}) {
  if (failure === null) return null;
  const style = passkeyFailureStyle(failure.view.kind);
  const text = passkeyFailureText(failure.view, failure.atMs);
  if (!text.message || style === "hidden") return null;
  return (
    <div
      role={style === "notice" ? "status" : "alert"}
      className={`mt-2 text-sm ${style === "notice" ? "text-slate-600 dark:text-slate-300" : "text-red-600 dark:text-red-400"}`}
    >
      <p>{text.hint === null ? text.message : `${text.message} ${text.hint}`}</p>
      <p className="mt-0.5 font-mono text-xs opacity-75">{failure.view.code}</p>
    </div>
  );
}

function assertNever(value: never): never {
  throw new Error(`unhandled passkey save state: ${String(value)}`);
}
