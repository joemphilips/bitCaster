import { useState } from "react";
import { Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { createGeneratedNostrIdentity } from "@/lib/identityOps";
import type { LoginStepProps } from "./loginMethods";

/**
 * "No Nostr account? Create account" below the login methods (ADR-017). It
 * creates a local key and any missing wallet. The key backup opens first.
 */
export function NostrCreateAccount({ login, busy }: Pick<LoginStepProps, "login" | "busy">) {
  const { t } = useTranslation();
  const [creating, setCreating] = useState(false);
  const [failed, setFailed] = useState(false);

  const create = async () => {
    if (busy) return;
    setCreating(true);
    setFailed(false);
    try {
      const result = await login(createGeneratedNostrIdentity);
      if (result && !result.ok) setFailed(true);
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="mt-6 border-t border-slate-200 pt-5 text-center text-sm dark:border-slate-700">
      <p className="flex items-center justify-center gap-1.5 text-slate-600 dark:text-slate-400">
        {t("login.nostr.noAccount")}
        <button
          type="button"
          disabled={busy}
          onClick={() => void create()}
          className="inline-flex items-center gap-1.5 font-semibold text-blue-600 hover:underline disabled:cursor-not-allowed disabled:opacity-60 dark:text-blue-400"
        >
          {creating && <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />}
          {t("login.nostr.create")}
        </button>
      </p>
      {failed && (
        <p role="alert" className="mt-2 text-red-600 dark:text-red-400">
          {t("login.nostr.createFailed")}
        </p>
      )}
    </div>
  );
}
