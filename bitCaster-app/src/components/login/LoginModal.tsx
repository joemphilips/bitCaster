import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { NativeDialog } from "@/components/shared/NativeDialog";
import { NostrLogoutConfirmModal } from "@/components/shared/NostrLogoutConfirmModal";
import { useNostrLogout } from "@/hooks/useNostrLogout";
import { usePasskeyOffer } from "@/hooks/usePasskeyBackup";
import type { IdentityActionResult } from "@/lib/identityOps";
import { hasInstalledNostrSigner } from "@/lib/nostr";
import { useSettingsStore } from "@/stores/settings";
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from "./loginButtons";
import { LOGIN_METHODS, type LoginMethod } from "./loginMethods";
import { NostrCreateAccount } from "./NostrCreateAccount";

interface LoginModalProps {
  onClose: () => void;
  /** A method connected an identity. The owner closes the dialog. */
  onLoggedIn: () => void;
  methods?: readonly LoginMethod[];
}

const METHOD_BUTTON: Record<LoginMethod["emphasis"], string> = {
  primary: PRIMARY_BUTTON,
  secondary: SECONDARY_BUTTON,
};
const ICON_BUTTON =
  "rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-white";

/**
 * The one login dialog: a method list, then the step of the chosen method.
 * With one available method, the dialog opens its step at once. Account
 * creation shows below the method list, and below a step that opened at once.
 */
export function LoginModal({ onClose, onLoggedIn, methods = LOGIN_METHODS }: LoginModalProps) {
  const { t } = useTranslation();
  const [methodId, setMethodId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [closable, setClosable] = useState(true);
  const { confirmIdentityReplacement, confirmation } = useNostrLogout();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const shownMethodId = useRef(methodId);
  // Before the offer settles, a browser with WebAuthn shows the passkey method, so that the list does not change.
  const passkeys = usePasskeyOffer(true);

  const available = methods.filter((method) => method.isAvailable({ passkeys }));
  const only = available.length === 1 ? available[0] : null;
  const method = only ?? available.find(({ id }) => id === methodId) ?? null;
  const creating = methodId === "create";
  const title = t(creating ? "login.nostr.create" : method ? method.titleKey : "nav.login");
  const heading = (
    <h2
      ref={headingRef}
      tabIndex={-1}
      className="mb-6 text-left text-2xl font-semibold text-slate-900 outline-none dark:text-white"
    >
      {title}
    </h2>
  );

  // A step change replaces the focused button. Move focus to the new heading.
  useEffect(() => {
    if (shownMethodId.current === methodId) return;
    shownMethodId.current = methodId;
    headingRef.current?.focus();
  }, [methodId]);

  const login = useCallback(
    async (action: () => Promise<IdentityActionResult>) => {
      setBusy(true);
      try {
        // A new identity replaces the stored key, so it uses the logout guard.
        if (!(await confirmIdentityReplacement())) return null;
        const result = await action();
        if (result.superseded) return null;
        if (result.ok) onLoggedIn();
        return result;
      } finally {
        setBusy(false);
      }
    },
    [confirmIdentityReplacement, onLoggedIn],
  );

  // A restore can leave the device without a signer. Then the dialog closes with no login.
  const done = useCallback(() => {
    const { signerConnectionStatus, signerPublicKey } = useSettingsStore.getState();
    if (signerConnectionStatus === "connected" && signerPublicKey && hasInstalledNostrSigner()) {
      onLoggedIn();
    } else onClose();
  }, [onClose, onLoggedIn]);

  return (
    <>
      <NativeDialog ariaLabel={title} canDismiss={closable} onDismiss={onClose}>
        {(dismiss) => (
          <div
            data-testid="login-dialog-backdrop"
            className="flex min-h-full justify-center md:items-center md:p-4"
            onClick={(event) => {
              if (event.target === event.currentTarget) dismiss();
            }}
          >
            {/* Mobile: a full-screen sheet. Wider screens: a centered card. */}
            <section className="min-h-full w-full bg-white p-6 dark:bg-slate-900 md:min-h-0 md:max-w-md md:rounded-2xl md:border md:border-slate-200 md:shadow-2xl md:dark:border-slate-700">
              <div className="mb-4 flex items-center justify-between">
                {creating || (method && !only) ? (
                  <button
                    type="button"
                    onClick={() => setMethodId(null)}
                    disabled={!closable}
                    aria-label={t("common.back")}
                    className={ICON_BUTTON}
                  >
                    <ArrowLeft className="h-5 w-5" />
                  </button>
                ) : (
                  <span />
                )}
                <button
                  type="button"
                  onClick={dismiss}
                  disabled={!closable}
                  aria-label={t("common.close")}
                  className={ICON_BUTTON}
                >
                  <X className="h-5 w-5" />
                </button>
              </div>
              {!creating && heading}
              {creating ? (
                <NostrCreateAccount
                  heading={heading}
                  login={login}
                  busy={busy}
                  setClosable={setClosable}
                  onLoggedIn={onLoggedIn}
                />
              ) : method ? (
                <method.Step login={login} busy={busy} done={done} setClosable={setClosable} />
              ) : (
                <div className="space-y-3">
                  {available.map(({ id, labelKey, icon: Icon, emphasis }) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setMethodId(id)}
                      disabled={busy}
                      className={METHOD_BUTTON[emphasis]}
                    >
                      <Icon className="h-4 w-4" />
                      {t(labelKey)}
                    </button>
                  ))}
                </div>
              )}
              {!creating && (method === null || only !== null) && (
                <p className="mt-6 flex items-center justify-center gap-1.5 border-t border-slate-200 pt-5 text-sm text-slate-600 dark:border-slate-700 dark:text-slate-400">
                  {t("login.nostr.noAccount")}
                  <button
                    type="button"
                    disabled={busy}
                    className="font-semibold text-blue-600 hover:underline dark:text-blue-400"
                    onClick={async () => {
                      if (await confirmIdentityReplacement()) setMethodId("create");
                    }}
                  >
                    {t("login.nostr.create")}
                  </button>
                </p>
              )}
            </section>
          </div>
        )}
      </NativeDialog>
      {confirmation && (
        <NostrLogoutConfirmModal
          {...confirmation}
          onBackUp={() => {
            // The backup opens Settings, so the login dialog closes too.
            confirmation.onBackUp();
            onClose();
          }}
        />
      )}
    </>
  );
}
