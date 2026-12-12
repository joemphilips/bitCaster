import { useId, type ReactNode } from "react";
import { X, Bitcoin, ScanLine } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { MintInfo } from "@/types/deposit-withdraw";
import type { OnchainWithdrawalView, WithdrawalMethod } from "@/hooks/useOnchainWithdrawal";
import { MintSelector } from "./MintSelector";
import { PayOnchain } from "./PayOnchain";

interface PayLightningProps {
  mints: MintInfo[];
  selectedMintId: string;
  statusMessage?: ReactNode;
  lightningInput: string;
  /** Error for a destination that cannot be paid. It comes before the limit error. */
  destinationError?: string | null;
  /** Error for an invoice amount outside the mint limits. */
  invoiceError?: string | null;
  isLoading?: boolean;
  onMintChange?: (mintId: string) => void;
  onLightningInputChange?: (value: string) => void;
  onLightningInputBlur?: () => void;
  onContinueLightning?: () => void;
  onPaste?: () => void;
  onScanQR?: () => void;
  onClose?: () => void;
  /** The on-chain method of the selected mint. Null when the mint has none. */
  onchain?: OnchainWithdrawalView | null;
}

const METHODS: readonly WithdrawalMethod[] = ["lightning", "onchain"];

export function PayLightning({
  mints,
  selectedMintId,
  statusMessage,
  lightningInput,
  destinationError = null,
  invoiceError = null,
  isLoading = false,
  onMintChange,
  onLightningInputChange,
  onLightningInputBlur,
  onContinueLightning,
  onPaste,
  onScanQR,
  onClose,
  onchain = null,
}: PayLightningProps) {
  const { t } = useTranslation();
  const errorId = useId();
  // One error for the field: a destination that cannot be paid comes before a limit.
  const fieldError = destinationError ?? invoiceError;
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
          {onchain === null ? t("deposit.payLightning") : t("deposit.withdrawal")}
        </h2>
        <div className="p-1.5 text-slate-400">
          <Bitcoin className="w-5 h-5" />
        </div>
      </div>

      {/* Content */}
      <div className="min-h-0 flex-1 overflow-y-auto">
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
              aria-label={t("deposit.onchainWithdrawal.methods")}
              className="mx-5 mt-3 grid grid-cols-2"
            >
              {METHODS.map((option) => (
                <button
                  key={option}
                  type="button"
                  role="tab"
                  aria-selected={method === option}
                  data-testid={`withdrawal-method-${option}`}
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
            <PayOnchain onchain={onchain} />
          ) : (
            <>
              {/* Invoice input */}
              <div className="px-5 pt-8">
                <div className="relative bg-slate-800 border border-slate-700 rounded-xl p-4">
                  <textarea
                    value={lightningInput}
                    onChange={(e) => onLightningInputChange?.(e.target.value)}
                    onBlur={() => onLightningInputBlur?.()}
                    aria-invalid={fieldError !== null}
                    aria-describedby={fieldError !== null ? errorId : undefined}
                    placeholder={t("deposit.lightningAddressOrInvoice")}
                    rows={3}
                    className="w-full bg-transparent text-white placeholder-slate-500 text-sm resize-none focus:outline-none"
                  />
                  <div className="flex justify-end mt-2">
                    <button
                      onClick={() => onPaste?.()}
                      className="text-sm font-semibold text-white hover:text-slate-300 transition-colors"
                    >
                      {t("common.paste")}
                    </button>
                  </div>
                </div>
                {fieldError !== null && (
                  <p
                    id={errorId}
                    role="alert"
                    data-testid="withdrawal-invoice-error"
                    className="mt-2 text-sm text-red-300"
                  >
                    {fieldError}
                  </p>
                )}
                {/* A shown destination error disables Continue. Before it shows, a tap shows it. */}
                {lightningInput.trim() !== "" && (
                  <button
                    type="button"
                    onClick={() => onContinueLightning?.()}
                    disabled={isLoading || destinationError !== null}
                    className="mt-3 w-full py-4 rounded-xl text-base font-bold uppercase tracking-wide transition-colors disabled:opacity-40 disabled:cursor-not-allowed bg-slate-200 text-slate-900 hover:bg-white active:bg-slate-300 disabled:hover:bg-slate-200"
                  >
                    {t("common.continue")}
                  </button>
                )}
              </div>

              {/* Scan QR */}
              <div className="px-5 pt-4">
                <button
                  onClick={() => onScanQR?.()}
                  className="w-full flex items-center gap-4 p-4 bg-slate-800 border border-slate-700 hover:border-slate-600 rounded-xl transition-colors group"
                >
                  <div className="w-10 h-10 rounded-full bg-slate-700 flex items-center justify-center group-hover:bg-slate-600 transition-colors">
                    <ScanLine className="w-5 h-5 text-slate-300" />
                  </div>
                  <div className="text-left">
                    <div className="text-sm font-semibold text-white">
                      {t("deposit.scanQrCode")}
                    </div>
                    <div className="text-xs text-slate-400">{t("deposit.tapToScan")}</div>
                  </div>
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
