import { useId, useState } from "react";
import { Bitcoin, Check, Copy, Loader2, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { formatAmount } from "@/lib/formatAmount";
import type { OnchainWithdrawalConfirmation } from "@/hooks/useOnchainWithdrawal";
import { MintFeeRow } from "./MeltConfirmation";

/**
 * The fee and the total of an on-chain withdrawal before the user confirms
 * it, then its pending or failed state. The fee is the most that the mint
 * keeps; the change returns the rest.
 */
export function OnchainMeltConfirmation({
  confirmation,
  onClose,
}: {
  confirmation: OnchainWithdrawalConfirmation;
  onClose?: () => void;
}) {
  const { t } = useTranslation();
  const feeName = useId();
  const { stage, amountMsat, feeOptions, feeReserveMsat } = confirmation;
  const selected = feeOptions.find((option) => option.feeIndex === confirmation.feeIndex)!;
  const paying = stage === "paying";
  const upTo = (msat: number) => t("deposit.upToAmount", { amount: formatAmount(msat, "sat") });

  return (
    <div className="fixed inset-0 z-[70] flex flex-col bg-slate-900">
      <div className="flex items-center justify-between px-5 py-4">
        <button
          onClick={() => onClose?.()}
          disabled={paying}
          aria-label={t("common.close")}
          className="rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-slate-800 hover:text-white disabled:opacity-40"
        >
          <X className="h-5 w-5" />
        </button>
        <h2 className="text-lg font-semibold text-white">
          {t(stage === "pending" ? "deposit.onchainWithdrawal.pending" : "deposit.confirmPayment")}
        </h2>
        <div className="p-1.5 text-slate-400">
          <Bitcoin className="h-5 w-5" />
        </div>
      </div>

      <div className="mx-auto flex w-full max-w-md flex-1 flex-col overflow-y-auto px-5">
        <div className="mt-4 rounded-xl border border-slate-700 bg-slate-800 p-4">
          <div
            data-testid="onchain-melt-address"
            className="break-all font-mono text-xs text-slate-300"
          >
            {confirmation.address}
          </div>
        </div>

        <div className="mt-8 space-y-4">
          <div className="flex items-center justify-between gap-4">
            <span className="text-sm text-slate-400">{t("deposit.onchainWithdrawal.amount")}</span>
            <span className="font-mono text-sm text-white">{formatAmount(amountMsat, "sat")}</span>
          </div>
          {feeOptions.length === 1 ? (
            <div className="flex items-center justify-between gap-4">
              <span className="text-sm text-slate-400">{t("deposit.networkFee")}</span>
              <span className="font-mono text-sm text-white">{upTo(feeReserveMsat)}</span>
            </div>
          ) : (
            <div role="radiogroup" aria-label={t("deposit.networkFee")} className="space-y-2">
              <span className="text-sm text-slate-400">{t("deposit.networkFee")}</span>
              {feeOptions.map((option) => {
                const blocks = t("deposit.onchainWithdrawal.feeBlocks", {
                  count: option.estimatedBlocks,
                });
                const fee = upTo(option.feeReserveMsat);
                return (
                  <label
                    key={option.feeIndex}
                    className="flex cursor-pointer items-center gap-3 rounded-xl border border-slate-700 px-3 py-2.5 has-[:checked]:border-white"
                  >
                    <input
                      type="radio"
                      name={feeName}
                      checked={option.feeIndex === confirmation.feeIndex}
                      disabled={stage !== "confirm"}
                      onChange={() => confirmation.onFeeIndexChange(option.feeIndex)}
                      aria-label={`${blocks} ${fee}`}
                      className="accent-white"
                    />
                    <span className="flex-1 text-sm text-white">{blocks}</span>
                    <span className="font-mono text-sm text-white">{fee}</span>
                  </label>
                );
              })}
            </div>
          )}
          <MintFeeRow inputFeeMsat={selected.inputFeeMsat} />
          <div className="flex items-center justify-between gap-4 border-t border-slate-700 pt-4">
            <span className="text-base font-semibold text-white">{t("deposit.total")}</span>
            <span
              data-testid="onchain-melt-total"
              className="font-mono text-base font-bold text-white"
            >
              {upTo(amountMsat + feeReserveMsat + selected.inputFeeMsat)}
            </span>
          </div>
        </div>

        {stage === "pending" && <PendingWithdrawal outpoint={confirmation.outpoint} />}

        {confirmation.message && typeof confirmation.message === "object" && (
          <p role="status" className="mt-6 text-center text-sm text-slate-200">
            {t(confirmation.message.key)}
          </p>
        )}
        {typeof confirmation.message === "string" && (
          <p role="alert" className="mt-6 text-center text-sm text-red-300">
            {confirmation.message}
          </p>
        )}

        <div className="flex-1" />

        <div className="py-6">
          {(stage === "confirm" || stage === "paying") && (
            <button
              onClick={confirmation.onConfirm}
              disabled={paying}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-slate-200 py-4 text-base font-bold uppercase tracking-wide text-slate-900 transition-colors hover:bg-white active:bg-slate-300 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-slate-200"
            >
              {paying ? (
                <>
                  <Loader2 className="h-5 w-5 animate-spin" />
                  {t("common.paying")}
                </>
              ) : (
                t("common.pay")
              )}
            </button>
          )}
          {stage === "failed" && (
            <button
              onClick={confirmation.onBack}
              className="w-full rounded-xl border border-slate-600 py-4 text-base font-bold text-white transition-colors hover:bg-slate-800"
            >
              {t("common.back")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/** Show the transaction when the mint supplies an outpoint. */
function PendingWithdrawal({ outpoint }: { outpoint: string | null }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  // An outpoint is `txid:vout`. A block explorer finds the transaction by its txid.
  const txid = outpoint === null ? null : outpoint.split(":")[0]!;
  const handleCopy = async (value: string) => {
    await navigator.clipboard.writeText(value);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  return (
    <div
      role="status"
      data-testid="onchain-melt-pending"
      className="mt-6 rounded-xl border border-amber-700 bg-amber-950/60 px-4 py-3 text-sm text-amber-100"
    >
      <div className="flex items-center gap-2">
        <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
        <span>{t("deposit.onchainWithdrawal.waiting")}</span>
      </div>
      {txid !== null && txid !== "" && (
        <div className="mt-3 flex items-center gap-2">
          <div className="min-w-0 flex-1">
            <div className="text-xs text-amber-200/80">
              {t("deposit.onchainWithdrawal.transaction")}
            </div>
            <div
              data-testid="onchain-melt-transaction"
              className="break-all font-mono text-xs text-white"
            >
              {txid}
            </div>
          </div>
          <button
            onClick={() => void handleCopy(txid)}
            aria-label={t("common.copy")}
            className="shrink-0 rounded-lg p-2 text-amber-200 transition-colors hover:bg-amber-900/60 hover:text-white"
          >
            {copied ? <Check className="h-4 w-4 text-green-400" /> : <Copy className="h-4 w-4" />}
          </button>
        </div>
      )}
    </div>
  );
}
