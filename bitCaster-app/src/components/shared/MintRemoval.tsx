import { useState } from "react";
import { useTranslation } from "react-i18next";
import { amountToNumber } from "@bitcaster/client-sdk/proofSelection";
import { cashuAmountToMarketSubunits } from "@bitcaster/client-sdk/marketUnits";
import { useWalletStore } from "@/stores/wallet";
import { getCanonicalCurrentProofs, isCtfProof } from "@/stores/proof-db";
import { normalizeUrl } from "@/lib/url";
import { formatAmount } from "@/lib/formatAmount";
import { browserWalletScopeIdFromMnemonic } from "@/lib/browserWalletProfile";
import { hasBrowserNonterminalBearerTransfer } from "@/lib/browserDurableOutgoingCashuTransfer";
import { hasPaidUnmintedBrowserMintQuote } from "@/lib/browserDurableBolt11MintQuote";

export type MintRemovalState =
  | { readonly kind: "idle" }
  | { readonly kind: "checking"; readonly mintUrl: string }
  | { readonly kind: "confirm"; readonly mintUrl: string }
  | { readonly kind: "refused"; readonly mintUrl: string; readonly message: string };

type Translate = (key: string, values?: Record<string, string>) => string;

/**
 * The refusal message while the mint holds funds or positions, else null.
 * Removal hides these funds, so the user must withdraw them first.
 */
async function readMintRemovalRefusal(mintUrl: string, t: Translate): Promise<string | null> {
  const scopeId = browserWalletScopeIdFromMnemonic(useWalletStore.getState().mnemonic);
  if (scopeId === null) return null;
  const proofs = await getCanonicalCurrentProofs(scopeId);
  // Without a complete proof read, the balance is unknown. Removal stays refused.
  if (proofs === null) return t("wallet.operationFailed");
  const held = proofs.filter((proof) => normalizeUrl(proof.mintUrl) === mintUrl);
  if (held.some((proof) => isCtfProof(proof))) return t("mintDetail.removeBlockedPositions");
  if (held.length === 0) {
    // A sent Ecash token can come back through Reclaim. A paid deposit is
    // minted later. Both funds belong to this mint without a held proof.
    const [retainedToken, paidDeposit] = await Promise.all([
      hasBrowserNonterminalBearerTransfer({ scopeId, mintUrl }),
      hasPaidUnmintedBrowserMintQuote({ scopeId, mintUrl }),
    ]);
    return retainedToken || paidDeposit ? t("mintDetail.removeBlockedTransfer") : null;
  }
  const amountMsat = held.reduce(
    (sum, proof) => sum + cashuAmountToMarketSubunits(amountToNumber(proof.amount), proof.unit),
    0,
  );
  return t("mintDetail.removeBlockedBalance", { amount: formatAmount(amountMsat, "sat") });
}

/** Checks the mint for funds, then asks for confirmation before `onRemove` runs. */
export function useMintRemoval(onRemove: (mintUrl: string) => void) {
  const { t } = useTranslation();
  const [removal, setRemoval] = useState<MintRemovalState>({ kind: "idle" });

  const request = async (mintUrl: string) => {
    setRemoval({ kind: "checking", mintUrl });
    let next: MintRemovalState;
    try {
      const refusal = await readMintRemovalRefusal(normalizeUrl(mintUrl), t);
      next =
        refusal === null
          ? { kind: "confirm", mintUrl }
          : { kind: "refused", mintUrl, message: refusal };
    } catch {
      next = { kind: "refused", mintUrl, message: t("wallet.operationFailed") };
    }
    // A later request replaces this check.
    setRemoval((current) =>
      current.kind === "checking" && current.mintUrl === mintUrl ? next : current,
    );
  };

  const confirm = () => {
    if (removal.kind !== "confirm") return;
    setRemoval({ kind: "idle" });
    onRemove(removal.mintUrl);
  };

  const cancel = () => setRemoval({ kind: "idle" });

  return { removal, request, confirm, cancel };
}

/** The refusal or the confirmation for the mint removal, else nothing. */
export function MintRemovalPanel({
  removal,
  onConfirm,
  onCancel,
}: {
  removal: MintRemovalState;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  if (removal.kind === "refused") {
    return (
      <p role="alert" className="text-sm text-red-600 dark:text-red-400">
        {removal.message}
      </p>
    );
  }
  if (removal.kind !== "confirm") return null;
  return (
    <div
      role="group"
      aria-label={t("mintDetail.remove")}
      className="space-y-3 rounded-xl border border-red-200 p-4 dark:border-red-800"
    >
      <p className="text-sm text-slate-700 dark:text-slate-300">{t("mintDetail.removeConfirm")}</p>
      <div className="flex gap-2">
        <button
          type="button"
          onClick={onConfirm}
          className="rounded-lg bg-red-700 px-4 py-2 text-sm font-medium text-white"
        >
          {t("common.remove")}
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="rounded-lg bg-slate-100 px-4 py-2 text-sm font-medium text-slate-700 dark:bg-slate-700 dark:text-slate-200"
        >
          {t("common.cancel")}
        </button>
      </div>
    </div>
  );
}
