import { useState } from "react";
import { Check, Fingerprint, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  passkeyFailureText,
  usePasskeyOffer,
  usePasskeySaveState,
  type PasskeyFailureView,
  type PasskeyAction,
} from "@/hooks/usePasskeyBackup";
import { passkeyFailureStyle } from "@/lib/browserPasskey";
import {
  confirmPasskeyEnrollment,
  discardPasskeyEnrollment,
  startPasskeyEnrollment,
  type PasskeySecret,
} from "@/lib/browserPasskeyVault";
import type { PasskeyDeviceRecord } from "@/lib/browserPasskeyRecord";
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from "../login/loginButtons";
import { HelpTip } from "./HelpTip";

const BUTTON = {
  dialog:
    "flex flex-1 items-center justify-center gap-2 rounded-lg border border-slate-200 py-2.5 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-60 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-700",
  settings:
    "flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-100 px-4 py-2.5 text-sm font-medium text-slate-900 transition-colors hover:bg-slate-200 disabled:opacity-60 dark:border-slate-600 dark:bg-slate-700 dark:text-white dark:hover:bg-slate-600",
} as const;

/** Both backup dialogs save the same complete account snapshot. */
export function PasskeySaveButton({
  action,
  secret,
  variant,
  className = "",
}: {
  action: PasskeyAction;
  secret: PasskeySecret;
  variant: keyof typeof BUTTON;
  className?: string;
}) {
  const { t } = useTranslation();
  const offered = usePasskeyOffer();
  const { state, deviceBound } = usePasskeySaveState(secret);
  const { busy, failure, run } = action;
  if (!offered || state === "hidden") return null;
  return (
    <div className={className}>
      <div className="flex items-center gap-3">
        {state === "saved" ? (
          <p
            role="status"
            className="flex items-center gap-2 text-sm font-medium text-green-700 dark:text-green-400"
          >
            <Check aria-hidden="true" className="h-4 w-4" />
            {t("passkey.saved")}
          </p>
        ) : (
          <button
            type="button"
            disabled={busy}
            onClick={() => run("create", startPasskeyEnrollment)}
            className={BUTTON[variant]}
          >
            {busy ? (
              <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />
            ) : (
              <Fingerprint aria-hidden="true" className="h-4 w-4" />
            )}
            {variant === "dialog" ? t("passkey.save") : t("passkey.backup")}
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
      {failure?.view.step === "create" && <PasskeyFailureNotice failure={failure} />}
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

/** An unfinished snapshot replaces all written-backup and passkey controls. */
export function PasskeySetup({
  pending,
  onManageKeys,
  action: { busy, failure, run },
}: {
  pending: PasskeyDeviceRecord["pending"];
  onManageKeys?: () => void;
  action: PasskeyAction;
}) {
  const { t } = useTranslation();
  const [warned, setWarned] = useState<string | null>(null);
  if (pending?.credentialId === null) {
    return (
      <div className="space-y-3 text-sm">
        <p role="alert">{t("passkey.unreadable")}</p>
        <PasskeyFailureNotice failure={failure} />
        <button
          type="button"
          disabled={busy}
          className={SECONDARY_BUTTON}
          onClick={() => run("discard", () => discardPasskeyEnrollment(null))}
        >
          {t("passkey.discardRecord")}
        </button>
      </div>
    );
  }
  const warning = warned === pending?.credentialId;
  const hasNotice = failure && passkeyFailureStyle(failure.view.kind) !== "hidden";
  let message;
  if (!pending) message = hasNotice ? null : t("passkey.notSaved");
  else if (pending.writeAttempted) message = t("passkey.unverified");
  else message = t(hasNotice ? "passkey.created" : "passkey.pending");
  const cancel = (manual: boolean) => {
    if (pending?.writeAttempted && !warning) {
      setWarned(pending.credentialId);
      return;
    }
    run("discard", async () => {
      if (pending) await discardPasskeyEnrollment(pending.credentialId);
      if (manual) onManageKeys?.();
    });
  };

  return (
    <div className="space-y-3 text-sm text-slate-700 dark:text-slate-300">
      <h2 className="text-lg font-semibold text-slate-900 dark:text-white">
        {t("passkey.finish")}
      </h2>
      {!busy && failure?.view.kind !== "unverified" && message && <p>{message}</p>}
      <PasskeyFailureNotice failure={failure} />
      {warning ? (
        <p className="text-amber-800 dark:text-amber-300">{t("passkey.discardWarning")}</p>
      ) : (
        <button
          type="button"
          className={PRIMARY_BUTTON}
          disabled={busy}
          onClick={() =>
            pending
              ? run("confirm", confirmPasskeyEnrollment)
              : run("create", startPasskeyEnrollment)
          }
        >
          {busy ? (
            <Loader2 aria-label={t("common.loading")} className="h-4 w-4 animate-spin" />
          ) : (
            t(pending?.writeAttempted ? "passkey.retry" : "passkey.confirm")
          )}
        </button>
      )}
      <button
        type="button"
        disabled={busy}
        onClick={() => cancel(false)}
        className={SECONDARY_BUTTON}
      >
        {t("passkey.discard")}
      </button>
      {onManageKeys && (
        <button
          type="button"
          disabled={busy}
          onClick={() => cancel(true)}
          className="w-full text-blue-600 hover:underline dark:text-blue-400"
        >
          {t("login.nostr.manageKeys")}
        </button>
      )}
      {warning && (
        <button
          type="button"
          disabled={busy}
          onClick={() => setWarned(null)}
          className={SECONDARY_BUTTON}
        >
          {t("common.back")}
        </button>
      )}
    </div>
  );
}
