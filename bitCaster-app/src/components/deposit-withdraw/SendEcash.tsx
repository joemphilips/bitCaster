import { useEffect, type ReactNode } from "react";
import { X, Lock, Bitcoin } from "lucide-react";
import type { DepositWithdrawProps, MintInfo } from "@/types/deposit-withdraw";
import { MintSelector } from "./MintSelector";
import { AmountDisplay } from "./AmountDisplay";
import { Numpad } from "./Numpad";
import { useTranslation } from "react-i18next";
import { formatAmount } from "@/lib/formatAmount";

interface SendEcashProps extends Pick<
  DepositWithdrawProps,
  "onScan" | "onPaste" | "onReceiveEcashText" | "requestPayment"
> {
  mints: MintInfo[];
  selectedMintId: string;
  statusMessage?: ReactNode;
  amountSats: number;
  /** True while a send or reclaim runs. */
  isLoading?: boolean;
  onMintChange?: (mintId: string) => void;
  onNumpadPress?: (key: string) => void;
  onSendEcash?: () => void;
  onReclaimEcash?: () => void;
  hasPendingBearerReclaim?: boolean;
  /** Amount of the retained token that the recipient has not redeemed, else null. */
  pendingTokenAmountMsat?: number | null;
  onShowPendingToken?: () => void;
  onClose?: () => void;
}

export function SendEcash({
  mints,
  selectedMintId,
  statusMessage,
  amountSats,
  isLoading = false,
  onMintChange,
  onNumpadPress,
  onSendEcash,
  onScan,
  onPaste,
  onReceiveEcashText,
  requestPayment,
  onReclaimEcash,
  hasPendingBearerReclaim,
  pendingTokenAmountMsat = null,
  onShowPendingToken,
  onClose,
}: SendEcashProps) {
  const { t } = useTranslation();
  useEffect(() => {
    if (!onReceiveEcashText || isLoading || requestPayment) return;
    const paste = (event: ClipboardEvent) => {
      const text = event.clipboardData?.getData("text").trim();
      if (text && /^creq/i.test(text)) {
        event.preventDefault();
        onReceiveEcashText(text);
      }
    };
    window.addEventListener("paste", paste);
    return () => window.removeEventListener("paste", paste);
  }, [onReceiveEcashText, isLoading, requestPayment]);
  const reviewing = requestPayment && !requestPayment.published && !requestPayment.pending;
  const actionClass =
    "w-full py-4 rounded-xl text-base font-bold uppercase tracking-wide transition-colors disabled:opacity-40 disabled:cursor-not-allowed bg-slate-200 text-slate-900 hover:bg-white active:bg-slate-300 disabled:hover:bg-slate-200";
  return (
    <div className="fixed inset-0 z-[70] bg-slate-900 flex flex-col">
      {/* Header */}
      <div className="flex items-center justify-between px-5 py-4">
        <button
          onClick={() => onClose?.()}
          disabled={!!requestPayment && isLoading}
          aria-label={t("common.close")}
          className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
        >
          <X className="w-5 h-5" />
        </button>
        <h2 className="text-lg font-semibold text-white">
          {t(requestPayment ? "deposit.paymentRequest" : "deposit.sendEcash")}
        </h2>
        <div className="flex items-center gap-1 text-slate-400">
          <Lock className="w-4 h-4" />
          <Bitcoin className="w-5 h-5" />
        </div>
      </div>

      {/* Content */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex min-h-full w-full max-w-md flex-col">
          {statusMessage && <div className="px-5 pt-2">{statusMessage}</div>}
          {requestPayment ? (
            <>
              <div className="flex flex-1 flex-col items-center justify-center gap-2 px-5 py-5 text-white">
                <div className="break-all text-center text-sm text-slate-300">
                  {requestPayment.mintUrl}
                </div>
                <AmountDisplay
                  amountSats={requestPayment.amountMsat / 1000}
                  amountLabel={formatAmount(requestPayment.amountMsat, "sat")}
                />
                <span className="font-mono text-slate-300">
                  {requestPayment.amountMsat.toLocaleString()} msat
                </span>
                {requestPayment.published && (
                  <p role="status" className="text-center text-amber-300">
                    {t("deposit.cashuRequest.published")}
                  </p>
                )}
              </div>
              {reviewing && !requestPayment.fixed && (
                <Numpad onPress={isLoading ? undefined : onNumpadPress} />
              )}
              {reviewing && (
                <div className="px-5 py-6">
                  <button
                    type="button"
                    className={actionClass}
                    disabled={requestPayment.amountMsat === 0 || isLoading}
                    onClick={onSendEcash}
                  >
                    {t(isLoading ? "common.paying" : "common.pay")}
                  </button>
                </div>
              )}
            </>
          ) : (
            <>
              <div className="px-5 pt-2">
                <MintSelector
                  mints={mints}
                  selectedMintId={selectedMintId}
                  onMintChange={onMintChange}
                />
              </div>

              <div className="flex gap-2 px-5 pt-3">
                <button
                  type="button"
                  disabled={isLoading}
                  onClick={onPaste}
                  className="flex-1 rounded-xl bg-slate-800 px-2 py-3 text-sm font-semibold text-white hover:bg-slate-700"
                >
                  {t("deposit.cashuRequest.paste")}
                </button>
                <button
                  type="button"
                  disabled={isLoading}
                  onClick={onScan}
                  className="flex-1 rounded-xl bg-slate-800 px-2 py-3 text-sm font-semibold text-white hover:bg-slate-700"
                >
                  {t("deposit.cashuRequest.scan")}
                </button>
              </div>
              {/* Amount */}
              <div className="flex-1 flex items-center justify-center">
                <AmountDisplay amountSats={amountSats} />
              </div>

              {/* Numpad */}
              <Numpad onPress={onNumpadPress} />

              {/* Action button */}
              <div className="px-5 py-6">
                <button
                  onClick={() => onSendEcash?.()}
                  disabled={amountSats === 0 || isLoading}
                  className={actionClass}
                >
                  {t("common.send")}
                </button>
                {pendingTokenAmountMsat !== null ? (
                  <button
                    type="button"
                    onClick={() => onShowPendingToken?.()}
                    disabled={isLoading}
                    className="mt-3 w-full rounded-xl border border-slate-600 py-3 text-sm font-semibold text-slate-200 transition-colors hover:bg-slate-800 disabled:opacity-40"
                  >
                    {t("deposit.pendingToken", {
                      amount: formatAmount(pendingTokenAmountMsat, "sat"),
                    })}
                    {" · "}
                    {t("deposit.showToken")}
                  </button>
                ) : null}
                {hasPendingBearerReclaim ? (
                  <button
                    type="button"
                    disabled={isLoading}
                    onClick={() => onReclaimEcash?.()}
                    className="mt-3 w-full rounded-xl border border-amber-400 py-3 text-sm font-bold text-amber-200 transition-colors hover:bg-amber-400/10 disabled:opacity-40"
                  >
                    {t("deposit.reclaim")}
                  </button>
                ) : null}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
