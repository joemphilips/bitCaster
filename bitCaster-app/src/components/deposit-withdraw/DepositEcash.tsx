import { useState, type ReactNode } from "react";
import { ChevronLeft, Clipboard, ScanLine, FileText } from "lucide-react";
import { useTranslation } from "react-i18next";
import { MintSelector } from "./MintSelector";
import type { MintInfo } from "@/types/deposit-withdraw";

interface DepositEcashProps {
  mints?: MintInfo[];
  selectedMintId?: string;
  depositReminder?: ReactNode;
  statusMessage?: ReactNode;
  /** True while a token is received. */
  isLoading?: boolean;
  onMintChange?: (mintId: string) => void;
  onPaste?: () => void;
  /** Receive a token pasted into the field by hand. */
  onReceiveEcashText?: (text: string) => void;
  onScan?: () => void;
  onRequest?: () => void;
  onBack?: () => void;
}

export function DepositEcash({
  mints,
  selectedMintId,
  depositReminder,
  statusMessage,
  isLoading = false,
  onMintChange,
  onPaste,
  onReceiveEcashText,
  onScan,
  onRequest,
  onBack,
}: DepositEcashProps) {
  const { t } = useTranslation();
  // A browser can deny clipboard reads. The user can then paste into this field.
  const [tokenText, setTokenText] = useState("");
  return (
    <div className="fixed inset-0 z-[70] flex items-end md:items-center justify-center">
      {/* Backdrop */}
      <div className="absolute inset-0 bg-black/60" />

      {/* Sheet */}
      <div className="relative max-h-[calc(100vh-2rem)] w-full overflow-y-auto rounded-t-2xl bg-slate-800 md:max-w-md md:rounded-2xl">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4">
          <button
            onClick={() => onBack?.()}
            aria-label={t("common.back")}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-700 transition-colors"
          >
            <ChevronLeft className="w-5 h-5" />
          </button>
          <h2 className="text-lg font-semibold text-white">{t("deposit.depositEcash")}</h2>
          <div className="w-8" />
        </div>

        {(statusMessage || depositReminder) && (
          <div className="space-y-3 px-5 pb-3">
            {statusMessage}
            {depositReminder}
          </div>
        )}

        {/* Mint Selector — for choosing which mint to use for payment requests */}
        {mints && mints.length > 0 && selectedMintId && (
          <div className="px-5 pb-3">
            <MintSelector
              mints={mints}
              selectedMintId={selectedMintId}
              onMintChange={onMintChange}
            />
          </div>
        )}

        {/* Options */}
        <div className="px-5 pb-6 space-y-3">
          <form
            className="flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              onReceiveEcashText?.(tokenText);
            }}
          >
            <input
              type="text"
              value={tokenText}
              onChange={(event) => setTokenText(event.target.value)}
              aria-label={t("topUp.ecash.label")}
              placeholder={t("topUp.ecash.placeholder")}
              autoComplete="off"
              spellCheck={false}
              className="min-w-0 flex-1 rounded-xl border border-slate-600 bg-slate-900 px-3 py-3 font-mono text-sm text-white placeholder-slate-500 focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
            <button
              type="submit"
              disabled={tokenText.trim() === "" || isLoading}
              className="shrink-0 rounded-xl bg-slate-200 px-4 text-sm font-bold text-slate-900 transition-colors hover:bg-white disabled:cursor-not-allowed disabled:opacity-40"
            >
              {t("deposit.receiveEcash")}
            </button>
          </form>
          <button
            onClick={() => onPaste?.()}
            className="w-full flex items-center gap-4 p-4 bg-slate-700/60 hover:bg-slate-700 rounded-xl transition-colors group"
          >
            <div className="w-10 h-10 rounded-full bg-slate-600 flex items-center justify-center group-hover:bg-slate-500 transition-colors">
              <Clipboard className="w-5 h-5 text-slate-300" />
            </div>
            <span className="text-base font-medium text-white">{t("common.paste")}</span>
          </button>

          <button
            onClick={() => onScan?.()}
            className="w-full flex items-center gap-4 p-4 bg-slate-700/60 hover:bg-slate-700 rounded-xl transition-colors group"
          >
            <div className="w-10 h-10 rounded-full bg-slate-600 flex items-center justify-center group-hover:bg-slate-500 transition-colors">
              <ScanLine className="w-5 h-5 text-slate-300" />
            </div>
            <span className="text-base font-medium text-white">{t("common.scan")}</span>
          </button>

          <button
            onClick={() => onRequest?.()}
            className="w-full flex items-center gap-4 p-4 bg-slate-700/60 hover:bg-slate-700 rounded-xl transition-colors group"
          >
            <div className="w-10 h-10 rounded-full bg-slate-600 flex items-center justify-center group-hover:bg-slate-500 transition-colors">
              <FileText className="w-5 h-5 text-slate-300" />
            </div>
            <span className="text-base font-medium text-white">{t("common.request")}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
