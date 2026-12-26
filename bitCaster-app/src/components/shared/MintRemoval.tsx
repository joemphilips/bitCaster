import { useState } from "react";
import { useTranslation } from "react-i18next";
import { amountToNumber } from "@bitcaster/client-sdk/proofSelection";
import { cashuAmountToMarketSubunits } from "@bitcaster/client-sdk/marketUnits";
import { useWalletStore } from "@/stores/wallet";
import { getCanonicalCurrentProofs, hasOpenFunderShare, isCtfProof } from "@/stores/proof-db";
import { normalizeUrl } from "@/lib/url";
import { formatAmount } from "@/lib/formatAmount";
import { browserWalletScopeIdFromMnemonic } from "@/lib/browserWalletProfile";
import { hasBrowserNonterminalBearerTransfer } from "@/lib/browserDurableOutgoingCashuTransfer";
import { hasPaidUnmintedBrowserMintQuote } from "@/lib/browserDurableBolt11MintQuote";

export type MintRemovalState =
  | { readonly kind: "idle" }
  | { readonly kind: "checking"; readonly mintUrl: string }
  | { readonly kind: "confirm"; readonly mintUrl: string; readonly scopeId: string | null }
  | { readonly kind: "refused"; readonly mintUrl: string; readonly message: string };

type Translate = (key: string, values?: Record<string, string>) => string;

/**
 * The refusal message while the mint holds funds or positions, else null.
 * Removal hides these funds, so the user must withdraw them first.
 */
async function readMintRemovalRefusal(
  mintUrl: string,
  scopeId: string | null,
  t: Translate,
): Promise<string | null> {
  if (scopeId === null) return null;
  // Check the journal first. A concurrent close replaces an open share with proofs.
  if (await hasOpenFunderShare(scopeId, mintUrl)) return t("mintDetail.removeBlockedTransfer");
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

function currentScopeId(): string | null {
  return browserWalletScopeIdFromMnemonic(useWalletStore.getState().mnemonic);
}

/**
 * Checks the mint for funds, then asks for confirmation before `onRemove` runs.
 * The confirmation checks the mint again for the same wallet profile, because
 * funds can arrive while the confirmation is open.
 */
export function useMintRemoval(onRemove: (mintUrl: string) => void) {
  const { t } = useTranslation();
  const [removal, setRemoval] = useState<MintRemovalState>({ kind: "idle" });

  const check = async (mintUrl: string, scopeId: string | null): Promise<string | null> => {
    let refusal: string | null;
    try {
      refusal = await readMintRemovalRefusal(normalizeUrl(mintUrl), scopeId, t);
    } catch {
      refusal = t("wallet.operationFailed");
    }
    return currentScopeId() === scopeId ? refusal : t("wallet.operationFailed");
  };

  const request = async (mintUrl: string) => {
    const scopeId = currentScopeId();
    setRemoval({ kind: "checking", mintUrl });
    const refusal = await check(mintUrl, scopeId);
    const next: MintRemovalState =
      refusal === null
        ? { kind: "confirm", mintUrl, scopeId }
        : { kind: "refused", mintUrl, message: refusal };
    // A later request replaces this check.
    setRemoval((current) =>
      current.kind === "checking" && current.mintUrl === mintUrl ? next : current,
    );
  };

  const confirmChecked = async (mintUrl: string, scopeId: string | null) => {
    setRemoval({ kind: "checking", mintUrl });
    const refusal = await check(mintUrl, scopeId);
    if (refusal !== null) {
      setRemoval({ kind: "refused", mintUrl, message: refusal });
      return;
    }
    setRemoval({ kind: "idle" });
    onRemove(mintUrl);
  };

  const confirm = () => {
    if (removal.kind !== "confirm") return;
    void confirmChecked(removal.mintUrl, removal.scopeId);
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
