import type { ReactNode } from "react";
import { ArrowLeft, Bitcoin } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { MintInfo } from "@/types/deposit-withdraw";
import { MintSelector } from "./MintSelector";
import { AmountDisplay } from "./AmountDisplay";
import { Numpad } from "./Numpad";

interface PayLightningAmountProps {
  mints: MintInfo[];
  selectedMintId: string;
  statusMessage?: ReactNode;
  /** The Lightning address or LNURL that receives the payment. */
  address: string;
  amountSats: number;
  amountLabel?: string;
  /** Error for an amount outside the address or mint limits. */
  amountError?: string | null;
  isLoading?: boolean;
  onMintChange?: (mintId: string) => void;
  onNumpadPress?: (key: string) => void;
  onContinue?: () => void;
  onBack?: () => void;
}

export function PayLightningAmount({
  mints,
  selectedMintId,
  statusMessage,
  address,
  amountSats,
  amountLabel,
  amountError = null,
  isLoading = false,
  onMintChange,
  onNumpadPress,
  onContinue,
  onBack,
}: PayLightningAmountProps) {
  const { t } = useTranslation();
  return (
    <div className="fixed inset-0 z-[70] bg-slate-900 flex flex-col">
      <div className="flex items-center justify-between px-5 py-4">
        <button
          onClick={() => onBack?.()}
          aria-label={t("common.back")}
          className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
        >
          <ArrowLeft className="w-5 h-5" />
        </button>
        <h2 className="text-lg font-semibold text-white">{t("deposit.payLightning")}</h2>
        <div className="p-1.5 text-slate-400">
          <Bitcoin className="w-5 h-5" />
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex min-h-full w-full max-w-md flex-col">
          {statusMessage && <div className="px-5 pt-2">{statusMessage}</div>}
          <div className="px-5 pt-2">
            <MintSelector
              mints={mints}
              selectedMintId={selectedMintId}
              onMintChange={onMintChange}
            />
          </div>

          <div className="px-5 pt-4">
            <div
              data-testid="lightning-address"
              className="truncate rounded-xl border border-slate-700 bg-slate-800 p-4 text-sm text-white"
            >
              {address}
            </div>
          </div>

          <div className="flex flex-1 flex-col items-center justify-center">
            <AmountDisplay amountSats={amountSats} amountLabel={amountLabel} />
            {amountError !== null && (
              <p
                id="lightning-address-amount-error"
                role="alert"
                data-testid="lightning-address-amount-error"
                className="px-5 pb-4 text-center text-sm text-red-300"
              >
                {amountError}
              </p>
            )}
          </div>

          <Numpad onPress={onNumpadPress} />

          <div className="px-5 py-6">
            <button
              onClick={() => onContinue?.()}
              disabled={amountSats === 0 || amountError !== null || isLoading}
              aria-describedby={amountError !== null ? "lightning-address-amount-error" : undefined}
              className="w-full py-4 rounded-xl text-base font-bold uppercase tracking-wide transition-colors disabled:opacity-40 disabled:cursor-not-allowed bg-slate-200 text-slate-900 hover:bg-white active:bg-slate-300 disabled:hover:bg-slate-200"
            >
              {t("common.continue")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
