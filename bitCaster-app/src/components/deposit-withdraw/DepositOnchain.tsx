import { useState } from "react";
import { Check, Copy, Loader2, RotateCcw, TriangleAlert } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { useTranslation } from "react-i18next";
import { assertNever } from "@/lib/enumDiscipline";
import { formatAmount } from "@/lib/formatAmount";
import type { OnchainDepositView } from "@/hooks/useOnchainDeposit";

const HOUR_MS = 60 * 60 * 1_000;
const MINUTE_MS = 60 * 1_000;

/** The on-chain method of the deposit view: the address is the main content. */
export function DepositOnchain({ onchain }: { onchain: OnchainDepositView }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const { address, status, payments } = onchain;
  const stopped = stoppedMessage(onchain, t);

  const confirmationText = (count: number, eligible: boolean) => {
    const required = onchain.confirmations;
    if (!eligible || required === null) return t("deposit.onchainDeposit.confirmations", { count });
    return t("deposit.onchainDeposit.depth", { depth: Math.min(count, required), required });
  };

  const handleCopy = async (value: string) => {
    await navigator.clipboard.writeText(value);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const facts = [
    onchain.confirmations === null
      ? null
      : t("deposit.onchainDeposit.needed", { count: onchain.confirmations }),
    onchain.expiresAtMs === null
      ? null
      : t("deposit.onchainDeposit.expiresIn", {
          remaining: formatHoursMinutes(onchain.expiresAtMs - onchain.nowMs, t),
        }),
  ].filter((fact): fact is string => fact !== null);

  return (
    <div data-testid="deposit-onchain" className="flex flex-1 flex-col items-center px-5 pt-6">
      {onchain.creditedMsat > 0 && (
        <p role="status" className="mb-4 text-emerald-400">
          {t("deposit.onchainDeposit.credited", {
            amount: formatAmount(onchain.creditedMsat, "sat"),
          })}
        </p>
      )}
      {onchain.minimumSat !== null && (status === "opening" || address !== null) && (
        <p
          role="alert"
          className="mb-4 rounded-xl bg-amber-400/10 p-3 text-sm font-semibold text-amber-300"
        >
          {t("deposit.onchainDeposit.minimum", {
            amount: formatAmount(onchain.minimumSat * 1_000, "sat"),
          })}
        </p>
      )}
      {status === "opening" && (
        <Loader2
          aria-label={t("common.loading")}
          className="my-16 h-8 w-8 animate-spin text-slate-400"
        />
      )}

      {address !== null && (
        <>
          <div className="rounded-2xl bg-white p-4">
            <QRCodeSVG value={`bitcoin:${address}`} size={224} level="M" />
          </div>
          <div className="mt-4 flex w-full items-center gap-2 rounded-xl border border-slate-700 bg-slate-800 p-3">
            <span
              data-testid="onchain-address"
              className="flex-1 break-all font-mono text-sm text-white"
            >
              {address}
            </span>
            <button
              onClick={() => void handleCopy(address)}
              aria-label={t("common.copy")}
              className="flex-shrink-0 rounded-lg p-2 text-slate-400 transition-colors hover:bg-slate-700 hover:text-white"
            >
              {copied ? <Check className="h-4 w-4 text-green-400" /> : <Copy className="h-4 w-4" />}
            </button>
          </div>
          <div className="mt-2 flex flex-wrap justify-center gap-x-3 gap-y-1 text-xs text-slate-400">
            {facts.map((fact) => (
              <span key={fact}>{fact}</span>
            ))}
          </div>
          {!payments?.length && onchain.creditedMsat === 0 && (
            <div className="mt-4 flex items-center gap-2 text-sm text-amber-400">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>{t("deposit.waitingForPayment")}</span>
            </div>
          )}
        </>
      )}

      {payments?.map(({ outpoint, amountMsat, confirmations, eligible }) => (
        <div
          key={outpoint}
          role={eligible ? "status" : "alert"}
          className={`mt-3 w-full rounded-xl p-3 text-center text-sm ${eligible ? "bg-emerald-500/20 text-emerald-400" : "bg-amber-400/10 text-amber-300"}`}
        >
          {eligible ? (
            <Check aria-hidden="true" className="mx-auto mb-1 size-6" />
          ) : (
            <TriangleAlert aria-hidden="true" className="mx-auto mb-1 size-6" />
          )}
          <p className="font-semibold">
            {t("deposit.onchainDeposit.detected", { amount: formatAmount(amountMsat, "sat") })}
            {" · "}
            {confirmationText(confirmations, eligible)}
          </p>
          {eligible ? (
            onchain.confirmations !== null &&
            confirmations < onchain.confirmations && (
              <p>{t("deposit.onchainDeposit.creditAfter", { count: onchain.confirmations })}</p>
            )
          ) : (
            <p>{t("deposit.onchainDeposit.belowMinimum")}</p>
          )}
        </div>
      ))}

      {address === null && status !== "opening" && (
        <div className="my-12 flex flex-col items-center gap-3 text-center">
          {stopped !== null &&
            (status === "recovery" || status === "contention" ? (
              <p role="status" className="text-sm text-slate-200">
                {stopped}
              </p>
            ) : (
              <p role="alert" className="text-sm text-red-300">
                {stopped}
              </p>
            ))}
          <button
            type="button"
            onClick={onchain.onNewAddress}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[#f7931a] px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[#e8850f]"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            {t(
              status === "contention"
                ? "deposit.onchainDeposit.tryAgain"
                : "deposit.onchainDeposit.newAddress",
            )}
          </button>
        </div>
      )}

      {onchain.notice !== null && (status === "waiting" || status === "expired") && (
        <p role="status" className="mt-3 text-center text-xs text-amber-300">
          {onchain.notice === "retrying"
            ? t("deposit.invoiceStatusRetrying")
            : t(`deposit.onchainDeposit.${onchain.notice}`)}
        </p>
      )}
    </div>
  );
}

/** The message of a view without an address, or null while an address shows or opens. */
function stoppedMessage(onchain: OnchainDepositView, t: (key: string) => string): string | null {
  switch (onchain.status) {
    case "opening":
    case "waiting":
      return null;
    case "expired":
      return t("deposit.onchainDeposit.expired");
    case "unknown-at-mint":
      return t("deposit.onchainDeposit.unknownAtMint");
    case "recovery":
    case "contention":
      return onchain.message;
    case "error":
      return onchain.message ?? t("wallet.operationFailed");
    default:
      return assertNever(onchain.status);
  }
}

function formatHoursMinutes(
  remainingMs: number,
  t: (key: string, values: Record<string, number>) => string,
): string {
  const remaining = Math.max(0, remainingMs);
  const hours = Math.floor(remaining / HOUR_MS);
  const minutes = Math.floor((remaining % HOUR_MS) / MINUTE_MS);
  return hours > 0
    ? t("deposit.onchainDeposit.hoursMinutes", { hours, minutes })
    : t("deposit.onchainDeposit.minutes", { minutes });
}
