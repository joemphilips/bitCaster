import { useId, useState } from "react";
import { Eye, EyeOff, Loader2, Plug } from "lucide-react";
import { useTranslation } from "react-i18next";
import { currentExtensionPublicKey, type IdentityActionResult } from "@/lib/identityOps";
import { decodePrivateNostrSignerKey } from "@bitcaster/client-sdk";
import { validPublicKey } from "@/lib/browserAccountState";
import { captureNostrIdentityAttempt } from "@/lib/nostrIdentityAttempt";
import { isNip07Available } from "@/lib/nostr";
import { useLoginDialogStore } from "@/stores/loginDialog";
import { HelpTip } from "@/components/shared/HelpTip";
import { ERROR, PRIMARY_BUTTON, SECONDARY_BUTTON } from "./loginButtons";
import type { LoginStepProps } from "./loginMethods";

/** Product names are not translated. */
const NOSTR_EXTENSIONS = [
  { name: "Alby", href: "https://getalby.com/" },
  { name: "nos2x", href: "https://github.com/fiatjaf/nos2x" },
  { name: "Keys.Band", href: "https://keys.band/" },
] as const;

type NostrAction = "extension" | "secretKey";

const INPUT =
  "w-full rounded-lg border bg-slate-50 px-3 py-2.5 text-sm text-slate-900 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500 dark:bg-slate-800 dark:text-white dark:placeholder-slate-500";

/** Log in with an extension or a secret key. Account creation is below the login methods. */
export function NostrLoginStep(props: LoginStepProps) {
  const { login, busy, onKey, reconnect, localOnly, initialKey } = props;
  const { t } = useTranslation();
  const ids = useId();
  const [pending, setPending] = useState<NostrAction | null>(null);
  const [message, setMessage] = useState<string>();
  const [failed, setFailed] = useState<NostrAction | null>(null);
  const [secretKey, setSecretKey] = useState(initialKey ?? "");
  const [passphrase, setPassphrase] = useState("");
  const [showSecretKey, setShowSecretKey] = useState(false);
  const extensionAvailable = isNip07Available();
  const trimmedKey = secretKey.trim();
  const encrypted = !reconnect && trimmedKey.startsWith("ncryptsec1");
  const secretKeyError = failed === "secretKey";

  const run = async (kind: NostrAction, action: () => Promise<IdentityActionResult | null>) => {
    if (busy) return;
    setPending(kind);
    setFailed(null);
    const request = login(action);
    if (kind === "extension") useLoginDialogStore.setState({ pendingExtension: request });
    try {
      const result = await request;
      if (result && !result.ok) {
        setMessage(result.error);
        setFailed(kind);
      }
    } finally {
      if (useLoginDialogStore.getState().pendingExtension === request)
        useLoginDialogStore.setState({ pendingExtension: null });
      setPending(null);
    }
  };

  const submitSecretKey = () => {
    if (!trimmedKey || (encrypted && !passphrase)) return;
    void run("secretKey", async () => {
      try {
        if (reconnect && !trimmedKey.startsWith("nsec1")) return { ok: false };
        const { nsec, publicKeyHex } = decodePrivateNostrSignerKey(
          trimmedKey,
          encrypted ? passphrase : undefined,
        );
        return onKey({ nsec, publicKey: publicKeyHex });
      } catch {
        return { ok: false };
      }
    });
  };

  const spinner = (kind: NostrAction) =>
    pending === kind ? <Loader2 className="h-4 w-4 animate-spin" /> : null;

  return (
    <div>
      {localOnly ? null : extensionAvailable ? (
        <>
          {/* An extension cannot sign the market result. The help states this limit. */}
          <div className="flex items-center gap-3">
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void run("extension", async () => {
                  const attempt = captureNostrIdentityAttempt();
                  const publicKey = await currentExtensionPublicKey();
                  if (!attempt.isCurrent()) return null;
                  return validPublicKey(publicKey)
                    ? onKey({ publicKey, nsec: null })
                    : { ok: false };
                })
              }
              className={PRIMARY_BUTTON}
            >
              {spinner("extension") ?? <Plug className="h-4 w-4" />}
              {t("login.nostr.extension")}
            </button>
            <HelpTip
              label={t("login.nostr.extensionHelpTipLabel")}
              content={t("login.nostr.extensionHelpTip")}
              testId="login-extension-help"
            />
          </div>
          {failed === "extension" && (
            <p role="alert" className={ERROR}>
              {message ?? t("settings.nip07ConnectionFailed")}
            </p>
          )}
        </>
      ) : (
        <div className="text-sm text-slate-600 dark:text-slate-400">
          <p>{t("login.nostr.extensionMissing")}</p>
          <details className="mt-1">
            <summary className="cursor-pointer select-none">
              {t("login.nostr.extensionHelp")}
            </summary>
            <ul className="mt-2 space-y-1 pl-4">
              {NOSTR_EXTENSIONS.map(({ name, href }) => (
                <li key={name}>
                  <a
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-blue-600 hover:underline dark:text-blue-400"
                  >
                    {name}
                  </a>
                </li>
              ))}
            </ul>
          </details>
        </div>
      )}

      <div
        className={
          localOnly
            ? "hidden"
            : "my-5 flex items-center gap-3 text-sm text-slate-500 dark:text-slate-400"
        }
      >
        <span className="h-px flex-1 bg-slate-200 dark:bg-slate-700" />
        {t("login.nostr.or")}
        <span className="h-px flex-1 bg-slate-200 dark:bg-slate-700" />
      </div>

      <form
        onSubmit={(event) => {
          event.preventDefault();
          submitSecretKey();
        }}
      >
        <label
          htmlFor={`${ids}-key`}
          className="mb-2 block text-sm font-medium text-slate-700 dark:text-slate-300"
        >
          {t("login.nostr.secretKey")}
        </label>
        <div className="relative">
          <input
            id={`${ids}-key`}
            type={showSecretKey ? "text" : "password"}
            value={secretKey}
            onChange={(event) => {
              setSecretKey(event.target.value);
              if (!event.target.value.trim().startsWith("ncryptsec1")) setPassphrase("");
              if (failed === "secretKey") setFailed(null);
            }}
            placeholder={t(reconnect ? "login.nsec" : "settings.nsecPlaceholder")}
            autoComplete="off"
            spellCheck={false}
            aria-invalid={secretKeyError}
            aria-describedby={secretKeyError ? `${ids}-key-error` : undefined}
            className={`${INPUT} pr-10 font-mono ${
              secretKeyError ? "border-red-500" : "border-slate-200 dark:border-slate-600"
            }`}
          />
          <button
            type="button"
            onClick={() => setShowSecretKey(!showSecretKey)}
            aria-label={showSecretKey ? t("settings.hideKey") : t("settings.showKey")}
            className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-600 dark:hover:text-slate-300"
          >
            {showSecretKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
          </button>
        </div>
        {encrypted && (
          <>
            <label
              htmlFor={`${ids}-passphrase`}
              className="mb-2 mt-3 block text-sm font-medium text-slate-700 dark:text-slate-300"
            >
              {t("settings.passphrase")}
            </label>
            <input
              id={`${ids}-passphrase`}
              type="password"
              value={passphrase}
              onChange={(event) => {
                setPassphrase(event.target.value);
                if (failed === "secretKey") setFailed(null);
              }}
              autoComplete="off"
              spellCheck={false}
              className={`${INPUT} border-slate-200 dark:border-slate-600`}
            />
          </>
        )}
        {secretKeyError && (
          <p id={`${ids}-key-error`} role="alert" className={ERROR}>
            {message ??
              t(
                encrypted
                  ? "login.nostr.secretKeyOrPassphraseInvalid"
                  : "login.nostr.secretKeyInvalid",
              )}
          </p>
        )}
        <button
          type="submit"
          disabled={busy || !trimmedKey || (encrypted && !passphrase)}
          className={`${SECONDARY_BUTTON} mt-3`}
        >
          {spinner("secretKey")}
          {t("login.nostr.secretKeyLogin")}
        </button>
      </form>
    </div>
  );
}
