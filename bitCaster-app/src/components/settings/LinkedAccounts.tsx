import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import { BadgeCheck, Link2, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  externalIdentityProofUrl,
  type ExternalIdentityClaim,
} from "@bitcaster/client-sdk/nostrExternalIdentity";
import { LinkAccountDialog } from "@/components/shared/LinkAccountDialog";
import { useAbortableLoad } from "@/hooks/useAbortableLoad";
import { externalAccountName, saveExternalIdentity } from "@/lib/browserExternalIdentity";
import { checkExternalIdentity } from "@/lib/nostrProfilePage";
import { useToastStore } from "@/stores/toast";

/**
 * Other people see the account only after its post names this key, as for the
 * NIP-05 address. The owner always sees it, and the icon shows what others see.
 */
export function LinkedAccount({
  claim,
  pubkey,
  own = false,
}: {
  claim: ExternalIdentityClaim;
  pubkey: string;
  own?: boolean;
}) {
  const url = externalIdentityProofUrl(claim)!;
  const checked = useAbortableLoad(`${pubkey} ${url}`, (signal) =>
    checkExternalIdentity(claim, pubkey, signal),
  );
  const passed = checked.status === "ready" && checked.value === true;
  if (!passed && !own) return null;
  return (
    <p
      className={`${own ? "flex-1" : "mt-1"} flex min-w-0 items-center gap-1 text-sm text-slate-600 dark:text-slate-300`}
    >
      {passed && <BadgeCheck aria-hidden="true" className="h-4 w-4 shrink-0 text-blue-500" />}
      <a href={url} target="_blank" rel="noopener noreferrer" className="truncate hover:underline">
        {externalAccountName(claim)}
      </a>
    </p>
  );
}

export interface LinkedAccountsProps {
  /** The connected account. */
  pubkey: string;
  /** The signed claims, also a claim that does not pass its check, so the user can remove it. */
  claims: readonly ExternalIdentityClaim[];
  /** Gets the published list. */
  onChange: (claims: readonly ExternalIdentityClaim[]) => void;
}

export function LinkedAccounts({ pubkey, claims, onChange }: LinkedAccountsProps) {
  const { t } = useTranslation();
  const [linking, setLinking] = useState(false);
  const [removing, setRemoving] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const remove = async (claim: ExternalIdentityClaim, index: number) => {
    setRemoving(true);
    const result = await saveExternalIdentity(pubkey, claim, { remove: true }).catch(() => null);
    const removed = result !== null && typeof result !== "string";
    flushSync(() => {
      setRemoving(false);
      if (removed) onChange(result);
    });
    // The pressed button was disabled or went away. Its place has the next row, or the link button.
    const buttons = listRef.current?.querySelectorAll("button");
    if (buttons && document.activeElement === document.body)
      buttons[Math.min(index, buttons.length - 1)]?.focus();
    if (!removed)
      useToastStore.getState().addToast({ type: "error", message: t("linkAccount.removeFailed") });
  };
  return (
    <div ref={listRef} className="mt-2 space-y-2">
      {claims.map((claim, index) => {
        const account = externalAccountName(claim);
        const label = t("linkAccount.remove", { account });
        return (
          <div
            key={account}
            className="flex items-center gap-3 rounded-lg border border-slate-200 px-3 py-2 dark:border-slate-700"
          >
            <LinkedAccount own claim={claim} pubkey={pubkey} />
            <button
              type="button"
              disabled={removing}
              onClick={() => void remove(claim, index)}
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
        disabled={removing}
        onClick={() => setLinking(true)}
        className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium text-blue-600 hover:bg-blue-100 disabled:opacity-50 dark:text-blue-400 dark:hover:bg-blue-900/30"
      >
        <Link2 aria-hidden="true" className="h-4 w-4" />
        {t("linkAccount.title")}
      </button>
      {linking && (
        <LinkAccountDialog
          pubkey={pubkey}
          onClose={() => setLinking(false)}
          onLinked={(published) => {
            setLinking(false);
            onChange(published);
          }}
        />
      )}
    </div>
  );
}
