import type { ReactNode } from "react";
import { X, Link, Zap, Bitcoin } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { DepositWithdrawMode, MethodType } from "@/types/deposit-withdraw";

interface MethodChooserProps {
  mode: DepositWithdrawMode;
  onchain: boolean;
  statusMessage?: ReactNode;
  onSelectMethod?: (method: MethodType) => void;
  onClose?: () => void;
}

export function MethodChooser({
  mode,
  onchain,
  statusMessage,
  onSelectMethod,
  onClose,
}: MethodChooserProps) {
  const { t } = useTranslation();
  const title = mode === "deposit" ? t("deposit.title") : t("common.withdraw");

  const methods = [
    { method: "ecash", icon: Link, label: t("deposit.ecash") },
    { method: "lightning", icon: Zap, label: t("deposit.lightning") },
    { method: "onchain", icon: Bitcoin, label: t("deposit.onchainDeposit.method") },
  ] as const;

  return (
    <div className="fixed inset-0 z-[70] flex items-end md:items-center justify-center">
      {/* Backdrop */}
      <div
        className="absolute inset-0 animate-enter-fade bg-black/60"
        onClick={() => onClose?.()}
      />

      {/* Sheet */}
      <div className="relative max-h-[calc(100vh-2rem)] w-full overflow-y-auto rounded-t-2xl bg-slate-800 animate-enter-sheet md:max-w-md md:animate-enter-scale md:rounded-2xl">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4">
          <button
            onClick={() => onClose?.()}
            aria-label={t("common.close")}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-700 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
          <h2 className="text-lg font-semibold text-white">{title}</h2>
          <div className="w-8" />
        </div>

        {statusMessage && <div className="px-5 pb-3">{statusMessage}</div>}

        {/* Options */}
        <div className={`grid gap-2 px-5 pb-6 ${onchain ? "grid-cols-3" : "grid-cols-2"}`}>
          {methods.map(({ method, icon: Icon, label }) =>
            method === "onchain" && !onchain ? null : (
              <button
                key={method}
                onClick={() => onSelectMethod?.(method)}
                className="flex flex-col items-center gap-3 rounded-xl bg-slate-700/60 py-4 text-sm font-medium text-white transition-colors hover:bg-slate-700"
              >
                <Icon className="h-6 w-6 text-slate-300" />
                {label}
              </button>
            ),
          )}
        </div>
      </div>
    </div>
  );
}
