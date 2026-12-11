import { useId } from "react";
import { useTranslation } from "react-i18next";
import type { MarketBaseAsset } from "@/types/market-creation";
import { formatMarketSubunits } from "@bitcaster/client-sdk/marketUnits";
import { NativeDialog } from "@/components/shared/NativeDialog";

interface RegistrationFeeConfirmationModalProps {
  feeSubunits: number;
  balanceSubunits: number;
  baseAsset: MarketBaseAsset;
  onCancel: () => void;
  onConfirm: () => void;
}

export function RegistrationFeeConfirmationModal({
  feeSubunits,
  balanceSubunits,
  baseAsset,
  onCancel,
  onConfirm,
}: RegistrationFeeConfirmationModalProps) {
  const { t } = useTranslation();
  const feeLabelId = useId();
  const balanceLabelId = useId();
  const feeAmount = formatMarketSubunits(feeSubunits, baseAsset);
  const balanceAmount = formatMarketSubunits(balanceSubunits, baseAsset);

  return (
    <NativeDialog ariaLabel={t("marketCreation.registrationFeeTitle")} onDismiss={onCancel}>
      {(dismiss) => (
        <div
          data-testid="registration-fee-dialog-backdrop"
          className="flex min-h-full items-center justify-center"
          onClick={(event) => {
            if (event.target === event.currentTarget) dismiss();
          }}
        >
          <div className="relative mx-4 w-full max-w-sm rounded-2xl border border-slate-200 bg-white p-6 dark:border-slate-700 dark:bg-slate-800">
            <h2 className="mb-4 text-lg font-bold text-slate-900 dark:text-white">
              {t("marketCreation.registrationFeeTitle")}
            </h2>

            <dl className="mb-6 space-y-2 text-sm">
              <div className="flex items-baseline justify-between gap-4">
                <dt id={feeLabelId} className="text-slate-500 dark:text-slate-400">
                  {t("marketCreation.registrationFeeAmount")}
                </dt>
                <dd
                  aria-labelledby={feeLabelId}
                  className="font-mono text-base font-semibold text-slate-900 dark:text-white"
                >
                  {feeAmount}
                </dd>
              </div>
              <div className="flex items-baseline justify-between gap-4">
                <dt id={balanceLabelId} className="text-slate-500 dark:text-slate-400">
                  {t("marketCreation.registrationFeeBalance")}
                </dt>
                <dd
                  aria-labelledby={balanceLabelId}
                  className="font-mono text-slate-700 dark:text-slate-200"
                >
                  {balanceAmount}
                </dd>
              </div>
            </dl>

            <div className="flex gap-3">
              <button
                data-testid="registration-fee-cancel"
                onClick={dismiss}
                className="flex-1 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 font-medium hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors"
              >
                {t("common.cancel")}
              </button>
              <button
                data-testid="registration-fee-confirm"
                onClick={onConfirm}
                className="flex-1 py-2.5 rounded-xl bg-[#f7931a] hover:bg-[#e8850f] text-white font-semibold transition-colors"
              >
                {t("marketCreation.registrationFeeConfirm")}
              </button>
            </div>
          </div>
        </div>
      )}
    </NativeDialog>
  );
}
