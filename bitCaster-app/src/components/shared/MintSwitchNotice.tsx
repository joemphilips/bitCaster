import { useState } from "react";
import { useTranslation } from "react-i18next";
import { mintHost } from "@/lib/mints";
import { userSelectMarketMint } from "@/lib/walletOps";
import { DEFAULT_MINT_URL } from "@/stores/wallet";

/** All markets use one mint. With another mint selected, this replaces a form that cannot succeed. */
export function MintSwitchNotice() {
  const { t } = useTranslation();
  const [state, setState] = useState<"idle" | "switching" | "failed">("idle");
  const switchMint = async () => {
    setState("switching");
    try {
      await userSelectMarketMint();
    } catch {
      setState("failed");
    }
  };
  return (
    <div data-testid="mint-switch" className="space-y-4">
      <p className="break-words text-sm text-slate-700 dark:text-slate-200">
        {t("wallet.otherMintSelected", { mint: mintHost(DEFAULT_MINT_URL) })}
      </p>
      <button
        type="button"
        onClick={switchMint}
        disabled={state === "switching"}
        className="w-full rounded-full bg-blue-600 px-4 py-3 text-sm font-semibold text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
      >
        {t("wallet.switchMint")}
      </button>
      {state === "failed" && (
        <p role="alert" className="text-sm text-red-600 dark:text-red-300">
          {t("wallet.switchMintFailed")}
        </p>
      )}
    </div>
  );
}
