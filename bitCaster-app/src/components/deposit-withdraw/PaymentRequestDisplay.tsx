import { X, Copy, Check, Loader2 } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { formatAmount } from "@/lib/formatAmount";

interface PaymentRequestDisplayProps {
  paymentRequestEncoded: string;
  status: "waiting" | "received";
  amountSats?: number;
  onClose?: () => void;
}

export function PaymentRequestDisplay({
  paymentRequestEncoded,
  status,
  amountSats,
  onClose,
}: PaymentRequestDisplayProps) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    await navigator.clipboard.writeText(paymentRequestEncoded);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="fixed inset-0 z-[70] bg-slate-900 flex flex-col">
      {/* Header */}
      <div className="flex items-center justify-between px-5 py-4">
        <button
          onClick={onClose}
          aria-label={t("common.close")}
          className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
        >
          <X className="w-5 h-5" />
        </button>
        <h2 className="text-lg font-semibold text-white">{t("deposit.paymentRequest")}</h2>
        <div className="w-8" />
      </div>

      {/* Content */}
      <div className="flex-1 flex flex-col items-center justify-center max-w-md mx-auto w-full px-5">
        {/* Status */}
        <div className="mb-6 flex items-center gap-2">
          {status === "waiting" && (
            <>
              <Loader2 className="w-5 h-5 text-amber-400 animate-spin" />
              <span className="text-sm text-amber-400">{t("deposit.waitingForPayment")}</span>
            </>
          )}
          {status === "received" && (
            <>
              <Check className="w-5 h-5 text-green-400" />
              <span className="text-sm text-green-400">{t("deposit.paymentReceived")}</span>
            </>
          )}
        </div>

        {/* QR Code */}
        <div className="bg-white p-4 rounded-2xl">
          <QRCodeSVG value={paymentRequestEncoded} size={256} level="M" />
        </div>

        {/* Amount */}
        {amountSats !== undefined && amountSats > 0 && (
          <div className="mt-6 text-2xl font-bold text-white font-mono">
            {formatAmount(Math.round(amountSats * 1_000), "sat")}
          </div>
        )}

        {/* Request text + copy */}
        <div className="mt-4 w-full">
          <div className="bg-slate-800 border border-slate-700 rounded-xl p-3 flex items-center gap-2">
            <span className="flex-1 text-xs text-slate-400 font-mono truncate">
              {paymentRequestEncoded}
            </span>
            <button
              onClick={handleCopy}
              aria-label={t("common.copy")}
              className="flex-shrink-0 p-2 rounded-lg text-slate-400 hover:text-white hover:bg-slate-700 transition-colors"
            >
              {copied ? <Check className="w-4 h-4 text-green-400" /> : <Copy className="w-4 h-4" />}
            </button>
          </div>
        </div>

        {/* Instruction */}
        <p className="mt-4 text-sm text-slate-400 text-center">{t("deposit.paymentRequestHint")}</p>
      </div>
    </div>
  );
}
