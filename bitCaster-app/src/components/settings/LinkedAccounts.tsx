import { useState } from "react";
import { Link2, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ExternalIdentityClaim } from "@bitcaster/client-sdk/nostrExternalIdentity";
import { LinkAccountDialog } from "@/components/shared/LinkAccountDialog";
import { externalAccountName, saveExternalIdentity } from "@/lib/browserExternalIdentity";
import { useToastStore } from "@/stores/toast";

export interface LinkedAccountsProps {
  /** The connected account. */
  pubkey: string;
  /** The signed claims, also a claim that does not pass its check, so the user can remove it. */
  claims: readonly ExternalIdentityClaim[];
  onChange: (claims: readonly ExternalIdentityClaim[]) => void;
}

export function LinkedAccounts({ pubkey, claims, onChange }: LinkedAccountsProps) {
  const { t } = useTranslation();
  const [linking, setLinking] = useState(false);
  const [removing, setRemoving] = useState(false);
  const without = (removed: ExternalIdentityClaim) =>
    claims.filter((claim) => externalAccountName(claim) !== externalAccountName(removed));
  const remove = async (claim: ExternalIdentityClaim) => {
    setRemoving(true);
    const status = await saveExternalIdentity(pubkey, claim, { remove: true }).catch(() => null);
    setRemoving(false);
    if (status === "saved") return onChange(without(claim));
    useToastStore.getState().addToast({ type: "error", message: t("linkAccount.removeFailed") });
  };
  return (
    <div className="mt-2 space-y-2">
      {claims.map((claim) => {
        const account = externalAccountName(claim);
        const label = t("linkAccount.remove", { account });
        return (
          <div
            key={account}
            className="flex items-center gap-3 rounded-lg border border-slate-200 px-3 py-2 dark:border-slate-700"
          >
            <span className="min-w-0 flex-1 truncate text-sm text-slate-700 dark:text-slate-300">
              {account}
            </span>
            <button
              type="button"
              disabled={removing}
              onClick={() => void remove(claim)}
              aria-label={label}
              title={label}
              className="shrink-0 rounded-md p-1.5 text-slate-400 transition-colors hover:bg-red-50 hover:text-red-500 disabled:opacity-50 dark:hover:bg-red-900/20"
            >
              <Trash2 className="h-4 w-4" />
            </button>
          </div>
        );
      })}
      <button
        type="button"
        onClick={() => setLinking(true)}
        className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium text-blue-600 hover:bg-blue-100 dark:text-blue-400 dark:hover:bg-blue-900/30"
      >
        <Link2 aria-hidden="true" className="h-4 w-4" />
        {t("linkAccount.title")}
      </button>
      {linking && (
        <LinkAccountDialog
          pubkey={pubkey}
          onClose={() => setLinking(false)}
          onLinked={(claim) => {
            setLinking(false);
            onChange([claim, ...without(claim)]);
          }}
        />
      )}
    </div>
  );
}
