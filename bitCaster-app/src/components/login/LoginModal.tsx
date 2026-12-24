import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { NativeDialog } from "@/components/shared/NativeDialog";
import { useWalletStore, walletSecrets } from "@/stores/wallet";
import { NostrLogoutConfirmModal } from "@/components/shared/NostrLogoutConfirmModal";
import { useNostrLogout } from "@/hooks/useNostrLogout";
import { usePasskeyOffer } from "@/hooks/usePasskeyBackup";
import { readBrowserAccountState } from "@/lib/browserAccountState";
import {
  cancelNostrLogin,
  userConnectNostrSignerMode,
  userConnectNsecIdentity,
  createGeneratedNostrIdentity,
  type IdentityActionResult,
  type WalletChoice,
} from "@/lib/identityOps";
import { hasInstalledNostrSigner } from "@/lib/nostr";
import { useLoginDialogStore } from "@/stores/loginDialog";
import { useSettingsStore } from "@/stores/settings";
import { ERROR, HEADING, PRIMARY_BUTTON, SECONDARY_BUTTON } from "./loginButtons";
import { LOGIN_METHODS, type LoginMethod } from "./loginMethods";
import { NostrCreateAccount } from "./NostrCreateAccount";

type LoginKey = { publicKey: string; nsec: string | null };
function connectBrowserAccount({ publicKey, nsec }: LoginKey, wallet: WalletChoice) {
  return nsec
    ? userConnectNsecIdentity(nsec, undefined, { publicKey, wallet })
    : userConnectNostrSignerMode("nip07", { publicKey, wallet });
}

export function AccountDialog({ creator = false }) {
  const { isOpen, closeLogin } = useLoginDialogStore();
  if (!isOpen) return null;
  return <LoginModal creator={creator} onClose={closeLogin} onLoggedIn={closeLogin} />;
}

/** This browser holds one account. Another account needs the checked logout first. */
function UseAnotherAccount({ disabled, onClose }: { disabled: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  const { requestLogout, confirmation } = useNostrLogout();
  return (
    <div className="mt-6 border-t border-slate-200 pt-5 text-center text-sm dark:border-slate-700">
      <button
        type="button"
        disabled={disabled}
        className="font-semibold text-blue-600 hover:underline dark:text-blue-400"
        onClick={() => requestLogout()}
      >
        {t("login.useAnother")}
      </button>
      {confirmation && (
        <div className="text-left">
          <NostrLogoutConfirmModal
            {...confirmation}
            onBackUp={() => {
              confirmation.onBackUp();
              onClose();
            }}
          />
        </div>
      )}
    </div>
  );
}

interface LoginModalProps {
  creator?: boolean;
  onClose: () => void;
  /** A method connected an identity. The owner closes the dialog. */
  onLoggedIn: () => void;
  replace?: boolean;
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
export function LoginModal({
  onClose,
  onLoggedIn,
  creator = false,
  replace = false,
  methods = LOGIN_METHODS,
}: LoginModalProps) {
  const { t } = useTranslation();
  const [account] = useState(() => readBrowserAccountState(localStorage));
  const [shown] = useState(() => walletSecrets());
  const [original] = useState(useSettingsStore.getState);
  const legacy = account.kind === "legacy-incomplete" ? account : null;
  const reconnect =
    account.kind === "account" || !!(legacy?.hasSeed && legacy.signerSource !== "none");
  const first = legacy && (legacy.hasSeed ? "identity" : "wallet");
  const start = replace ? "phrase" : reconnect ? "nostr" : first;
  const [steps, setSteps] = useState<(string | null)[]>([start]);
  const methodId = steps.at(-1) ?? null;
  const previous = steps.at(-2);
  const [key, setKey] = useState<LoginKey>();
  const [phrase, setPhrase] = useState<{ phrase: string }>();
  const [accepted, accept] = useState(false);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [closable, setClosable] = useState(true);

  const headingRef = useRef<HTMLHeadingElement>(null);
  const shownMethodId = useRef(methodId);
  // Before the offer settles, a browser with WebAuthn shows the passkey method, so that the list does not change.
  const passkeys = usePasskeyOffer(true);

  const available = methods.filter((method) => method.isAvailable({ passkeys }));
  const only = available.length === 1 ? available[0] : null;
  const method = only ?? available.find(({ id }) => id === methodId) ?? null;
  const creating = methodId === "create";
  const titles: Record<string, string> = {
    wallet: "wallet.setupTitle",
    lost: "login.lost",
    create: "login.nostr.create",
  };
  const title = t(
    reconnect && !replace
      ? "login.reconnect"
      : (titles[methodId ?? ""] ?? method?.titleKey ?? "nav.login"),
  );
  const heading = (
    <h2 ref={headingRef} tabIndex={-1} className={HEADING}>
      {title}
    </h2>
  );

  // A step change replaces the focused button. Move focus to the new heading.
  useEffect(() => {
    if (shownMethodId.current === methodId) return;
    shownMethodId.current = methodId;
    headingRef.current?.focus();
  }, [methodId]);

  const unchanged = useCallback(() => {
    const current = useSettingsStore.getState();
    return (
      shown === walletSecrets() &&
      original.nsecSecret === current.nsecSecret &&
      original.nostrSignerMode === current.nostrSignerMode
    );
  }, [shown, original]);
  const login = useCallback(
    async (action: () => Promise<IdentityActionResult | null>) => {
      setBusy(true);
      try {
        if (!unchanged()) return { ok: false, error: t("auth.secretsChanged") };
        const result = await action();
        if (!result || result.superseded) return null;
        if (result.ok) onLoggedIn();
        return result;
      } catch {
        return { ok: false, error: t("wallet.setupFailed") };
      } finally {
        setBusy(false);
      }
    },
    [onLoggedIn, unchanged, t],
  );

  // A restore can leave the device without a signer. Then the dialog closes with no login.
  const done = useCallback(() => {
    const { signerConnectionStatus, signerPublicKey } = useSettingsStore.getState();
    if (signerConnectionStatus === "connected" && signerPublicKey && hasInstalledNostrSigner()) {
      onLoggedIn();
    } else onClose();
  }, [onClose, onLoggedIn]);

  if (account.kind === "recovery-required" || account.kind === "interrupted-removal") return null;
  function setMethodId(id: string) {
    setError(undefined);
    setSteps([...steps, id]);
  }
  function cancel() {
    if (busy) cancelNostrLogin();
    setError(undefined);
    accept(false);
  }
  function back() {
    cancel();
    setSteps(steps.slice(0, -1));
  }
  async function finish(wallet: WalletChoice = "keep") {
    setError(undefined);
    setClosable(!replace);
    const result = await login(async () => {
      if (replace && typeof wallet === "object") {
        const { valid, error } = await useWalletStore
          .getState()
          .recoverFromMnemonic(wallet.phrase.split(" "));
        return { ok: valid, error };
      }
      if (methodId === "lost" || methodId === "identity")
        return createGeneratedNostrIdentity(phrase);
      if (key) return connectBrowserAccount(key, wallet);
      const publicKey = legacy?.publicKey ?? original.signerPublicKey;
      if (!publicKey) return userConnectNostrSignerMode("nip07", { publicKey: null, wallet });
      return connectBrowserAccount({ publicKey, nsec: original.nsecSecret }, wallet);
    });
    if (result && !result.ok) setError(result.error ?? t("wallet.setupFailed"));
    setClosable(true);
  }
  function choose(label: string, onClick: () => void, primary = false, disabled = busy) {
    const className = primary ? PRIMARY_BUTTON : SECONDARY_BUTTON;
    return (
      <button className={className} onClick={onClick} disabled={disabled}>
        {t(label)}
      </button>
    );
  }
  function close() {
    cancel();
    setKey(undefined);
    setPhrase(undefined);
    setSteps([start]);
    onClose();
  }
  return (
    <>
      <NativeDialog ariaLabel={title} canDismiss={closable} onDismiss={close}>
        {(dismiss) => (
          <div
            data-testid="login-dialog-backdrop"
            className="flex min-h-full justify-center md:items-center md:p-4"
            onClick={(event) => {
              if (event.target === event.currentTarget) dismiss();
            }}
          >
            {/* Mobile: a full-screen sheet. Wider screens: a centered card. */}
            <section className="min-h-full w-full bg-white p-6 text-slate-900 dark:bg-slate-900 dark:text-white md:min-h-0 md:max-w-md md:rounded-2xl md:border md:border-slate-200 md:shadow-2xl md:dark:border-slate-700">
              <div className="mb-4 flex items-center justify-between">
                {methodId !== start ? (
                  <button
                    type="button"
                    onClick={back}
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
              ) : methodId === "wallet" ? (
                <div className="space-y-3">
                  {choose("wallet.restoreWallet", () => setMethodId("phrase"), true)}
                  {choose("wallet.createNewWallet", () => void finish("generate"))}
                  {legacy &&
                    passkeys &&
                    choose("login.methods.passkey", () => setMethodId("passkey"))}
                </div>
              ) : methodId === "identity" ? (
                <div className="space-y-3">
                  {choose("login.myKey", () => setMethodId("nostr"), true)}
                  {phrase ? (
                    choose("login.lost", () => setMethodId("lost"))
                  ) : (
                    <div className="space-y-1">
                      {choose("login.newKey", () => void finish())}
                      <p className="text-sm text-slate-600 dark:text-slate-400">
                        {t("login.bound")}
                      </p>
                    </div>
                  )}
                  {legacy?.hasSeed &&
                    passkeys &&
                    choose("login.methods.passkey", () => setMethodId("passkey"))}
                </div>
              ) : methodId === "lost" ? (
                <div className="space-y-3">
                  <label className="flex items-start gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={accepted}
                      onChange={(e) => accept(e.target.checked)}
                    />
                    {t("login.loss")}
                  </label>
                  {choose("login.newKey", () => void finish(), true, busy || !accepted)}
                </div>
              ) : method ? (
                <method.Step
                  login={login}
                  busy={busy}
                  done={done}
                  setClosable={setClosable}
                  replace={replace}
                  localOnly={creator && reconnect}
                  initialKey={key?.nsec}
                  initialPhrase={phrase?.phrase}
                  onPhrase={(phrase) => {
                    setPhrase({ phrase });
                    if (previous === "wallet" || replace) return void finish({ phrase });
                    setMethodId("identity");
                  }}
                  onKey={async (selected) => {
                    if (!unchanged()) return { ok: false, error: t("auth.secretsChanged") };
                    setKey(selected);
                    if (previous === "identity" || reconnect)
                      return connectBrowserAccount(selected, phrase ?? "keep");
                    setMethodId("wallet");
                    return null;
                  }}
                />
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
              {error && (
                <p role="alert" className={ERROR}>
                  {error}
                </p>
              )}
              {reconnect && !replace && methodId === start && (
                <UseAnotherAccount disabled={busy} onClose={close} />
              )}
              {methodId === null && (
                <p className="mt-6 flex flex-wrap items-center justify-center gap-1.5 border-t border-slate-200 pt-5 text-sm text-slate-600 dark:border-slate-700 dark:text-slate-400">
                  {t("login.nostr.noAccount")}
                  <button
                    type="button"
                    disabled={busy}
                    className="whitespace-nowrap font-semibold text-blue-600 hover:underline dark:text-blue-400"
                    onClick={() => setMethodId("create")}
                  >
                    {t("login.createOne")}
                  </button>
                </p>
              )}
            </section>
          </div>
        )}
      </NativeDialog>
    </>
  );
}
