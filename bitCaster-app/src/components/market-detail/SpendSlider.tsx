import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { DEFAULT_MINT_URL, useBalance } from "@/stores/wallet";
import { PartSlider } from "./PartSlider";

/** A part of the wallet's sats becomes the amount of the order. */
export function SpendSlider({
  baseAsset,
  spendSats,
  tone,
  disabled = false,
  onPick,
  children,
}: {
  baseAsset: string;
  spendSats: number;
  tone: string;
  disabled?: boolean;
  onPick: (sats: number) => void;
  /** A note at the right, below the track. */
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  // An order pays with the sats at the mint of the markets.
  const available = Math.floor(useBalance(DEFAULT_MINT_URL, { baseAsset }) / 1_000);
  return (
    <div>
      <PartSlider
        part={available > 0 ? Math.min(100, Math.round((spendSats / available) * 100)) : 0}
        tone={tone}
        label={t("trade.available")}
        testId="trade-spend-slider"
        disabled={disabled || available <= 0}
        onChange={(part) => onPick(Math.floor((available * part) / 100))}
      />
      <div className="mt-2 flex justify-between gap-3 text-xs text-slate-500 dark:text-slate-400">
        <span>
          {t("trade.available")}{" "}
          <span data-testid="trade-available" className="font-mono">
            {available.toLocaleString()} sats
          </span>
        </span>
        {children}
      </div>
    </div>
  );
}
