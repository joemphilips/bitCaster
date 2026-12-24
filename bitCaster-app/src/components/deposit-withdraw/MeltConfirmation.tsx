import { X, Zap, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { formatAmount } from "@/lib/formatAmount";

const formatSats = (sats: number) => formatAmount(Math.round(sats * 1_000), "sat");

export function MintFeeRow({ inputFeeMsat }: { inputFeeMsat: number }) {
  const { t } = useTranslation();
  if (inputFeeMsat === 0) return null;
  return (
    <div className="flex items-center justify-between gap-4">
      <span className="text-sm text-slate-400">{t("trade.mintFee")}</span>
      <span className="font-mono text-sm text-white">{formatAmount(inputFeeMsat, "sat")}</span>
    </div>
  );
}

interface MeltConfirmationProps {
  amountSats: number;
  feeSats: number;
  inputFeeMsat?: number;
  invoice: string;
  isPaying: boolean;
  /** The mint has not confirmed the result. The funds stay reserved. */
  pending?: boolean;
  onConfirm?: () => void;
  onClose?: () => void;
  /** Pay the same amount on-chain. Given after a failed Lightning payment. */
  onUseOnchain?: () => void;
}

export function MeltConfirmation({
  amountSats,
  feeSats,
  inputFeeMsat = 0,
  invoice,
  isPaying,
  pending = false,
  onConfirm,
  onClose,
  onUseOnchain,
}: MeltConfirmationProps) {
  const { t } = useTranslation();
  const total = Math.round(amountSats * 1000) + Math.round(feeSats * 1000) + inputFeeMsat;

  return (
    <div className="fixed inset-0 z-[70] bg-slate-900 flex flex-col">
      {/* Header */}
      <div className="flex items-center justify-between px-5 py-4">
        <button
          onClick={() => onClose?.()}
          disabled={isPaying}
          aria-label={t("common.close")}
          className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors disabled:opacity-40"
        >
          <X className="w-5 h-5" />
        </button>
        <h2 className="text-lg font-semibold text-white">{t("deposit.confirmPayment")}</h2>
        <div className="p-1.5 text-slate-400">
          <Zap className="w-5 h-5" />
        </div>
      </div>

      {/* Content */}
      <div className="flex-1 flex flex-col max-w-md mx-auto w-full px-5">
        {/* Invoice preview */}
        <div className="mt-4 bg-slate-800 border border-slate-700 rounded-xl p-4">
          <div className="text-xs text-slate-400 font-mono truncate">{invoice}</div>
        </div>

        {/* Amount breakdown */}
        <div className="mt-8 space-y-4">
          <div className="flex justify-between items-center">
            <span className="text-sm text-slate-400">{t("deposit.invoiceAmount")}</span>
            <span className="text-sm font-mono text-white">{formatSats(amountSats)}</span>
          </div>
          <div className="flex justify-between items-center">
            <span className="text-sm text-slate-400">{t("deposit.networkFee")}</span>
            <span className="text-sm font-mono text-white">
              {t("deposit.upToAmount", { amount: formatSats(feeSats) })}
            </span>
          </div>
          <MintFeeRow inputFeeMsat={inputFeeMsat} />
          <div className="border-t border-slate-700 pt-4 flex justify-between items-center">
            <span className="text-base font-semibold text-white">
              {t("deposit.totalEstimated")}
            </span>
            <span className="text-base font-bold font-mono text-white">
              {t("deposit.upToAmount", { amount: formatAmount(total, "sat") })}
            </span>
          </div>
        </div>

        {pending && (
          <p
            role="status"
            data-testid="melt-pending"
            className="mt-6 rounded-xl border border-amber-700 bg-amber-950/60 px-4 py-3 text-sm text-amber-100"
          >
            {t("deposit.meltPending")}
          </p>
        )}

        {/* Spacer */}
        <div className="flex-1" />

        {/* Action button */}
        <div className="py-6">
          {onUseOnchain !== undefined && (
            <button
              type="button"
              onClick={onUseOnchain}
              disabled={isPaying || pending}
              className="mb-3 w-full rounded-xl border border-slate-600 py-4 text-base font-bold text-white transition-colors hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {t("deposit.onchainWithdrawal.useOnchain")}
            </button>
          )}
          <button
            onClick={() => onConfirm?.()}
            disabled={isPaying || pending}
            className="w-full py-4 rounded-xl text-base font-bold uppercase tracking-wide transition-colors disabled:opacity-40 disabled:cursor-not-allowed bg-slate-200 text-slate-900 hover:bg-white active:bg-slate-300 disabled:hover:bg-slate-200 flex items-center justify-center gap-2"
          >
            {isPaying ? (
              <>
                <Loader2 className="w-5 h-5 animate-spin" />
                {t("common.paying")}
              </>
            ) : (
              t("common.pay")
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
