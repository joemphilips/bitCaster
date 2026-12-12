import type { ReactNode } from "react";
import { X, Bitcoin } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { MintInfo } from "@/types/deposit-withdraw";
import type { DepositMethod, OnchainDepositView } from "@/hooks/useOnchainDeposit";
import { MintSelector } from "./MintSelector";
import { AmountDisplay } from "./AmountDisplay";
import { Numpad } from "./Numpad";
import { DepositOnchain } from "./DepositOnchain";

interface DepositLightningProps {
  mints: MintInfo[];
  selectedMintId: string;
  statusMessage?: ReactNode;
  amountSats: number;
  amountLabel?: string;
  /** Error for an amount outside the mint limits. Null when the mint can accept the amount. */
  amountError?: string | null;
  onMintChange?: (mintId: string) => void;
  onNumpadPress?: (key: string) => void;
  onCreateInvoice?: () => void;
  onClose?: () => void;
  /** The on-chain method of the selected mint. Null when the mint has none. */
  onchain?: OnchainDepositView | null;
}

const METHODS: readonly DepositMethod[] = ["lightning", "onchain"];

export function DepositLightning({
  mints,
  selectedMintId,
  statusMessage,
  amountSats,
  amountLabel,
  amountError = null,
  onMintChange,
  onNumpadPress,
  onCreateInvoice,
  onClose,
  onchain = null,
}: DepositLightningProps) {
  const { t } = useTranslation();
  const method = onchain?.method ?? "lightning";
  return (
    <div className="fixed inset-0 z-[70] bg-slate-900 flex flex-col">
      {/* Header */}
      <div className="flex items-center justify-between px-5 py-4">
        <button
          onClick={() => onClose?.()}
          aria-label={t("common.close")}
          className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
        >
          <X className="w-5 h-5" />
        </button>
        <h2 className="text-lg font-semibold text-white">
          {onchain === null ? t("deposit.depositLightning") : t("deposit.title")}
        </h2>
        <div className="p-1.5 text-slate-400">
          <Bitcoin className="w-5 h-5" />
        </div>
      </div>

      {/* Content */}
      <div data-testid="deposit-lightning-content" className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex min-h-full w-full max-w-md flex-col">
          {statusMessage && <div className="px-5 pt-2">{statusMessage}</div>}

          {/* Mint selector */}
          <div className="px-5 pt-2">
            <MintSelector
              mints={mints}
              selectedMintId={selectedMintId}
              onMintChange={onMintChange}
            />
          </div>

          {onchain !== null && (
            <div
              role="tablist"
              aria-label={t("deposit.onchainDeposit.methods")}
              className="mx-5 mt-3 grid grid-cols-2"
            >
              {METHODS.map((option) => (
                <button
                  key={option}
                  type="button"
                  role="tab"
                  aria-selected={method === option}
                  data-testid={`deposit-method-${option}`}
                  onClick={() => onchain.onMethodChange(option)}
                  className={`border-b-2 py-2.5 text-sm font-semibold transition-colors ${
                    method === option
                      ? "border-white text-white"
                      : "border-transparent text-slate-400 hover:text-slate-300"
                  }`}
                >
                  {option === "lightning"
                    ? t("deposit.lightning")
                    : t("deposit.onchainDeposit.method")}
                </button>
              ))}
            </div>
          )}

          {onchain !== null && method === "onchain" ? (
            <DepositOnchain onchain={onchain} />
          ) : (
            <LightningAmount
              amountSats={amountSats}
              amountLabel={amountLabel}
              amountError={amountError}
              onNumpadPress={onNumpadPress}
              onCreateInvoice={onCreateInvoice}
            />
          )}
        </div>
      </div>
    </div>
  );
}

function LightningAmount({
  amountSats,
  amountLabel,
  amountError,
  onNumpadPress,
  onCreateInvoice,
}: Pick<
  DepositLightningProps,
  "amountSats" | "amountLabel" | "onNumpadPress" | "onCreateInvoice"
> & { amountError: string | null }) {
  const { t } = useTranslation();
  return (
    <>
      {/* Amount */}
      <div className="flex flex-1 flex-col items-center justify-center">
        <AmountDisplay amountSats={amountSats} amountLabel={amountLabel} />
        {amountError !== null && (
          <p
            role="alert"
            data-testid="deposit-amount-error"
            className="px-5 pb-4 text-center text-sm text-red-300"
          >
            {amountError}
          </p>
        )}
      </div>

      {/* Numpad */}
      <Numpad onPress={onNumpadPress} />

      {/* Action button */}
      <div className="px-5 py-6">
        <button
          onClick={() => onCreateInvoice?.()}
          disabled={amountSats === 0 || amountError !== null}
          className="w-full py-4 rounded-xl text-base font-bold uppercase tracking-wide transition-colors disabled:opacity-40 disabled:cursor-not-allowed bg-slate-200 text-slate-900 hover:bg-white active:bg-slate-300 disabled:hover:bg-slate-200"
        >
          {t("deposit.createInvoice")}
        </button>
      </div>
    </>
  );
}
