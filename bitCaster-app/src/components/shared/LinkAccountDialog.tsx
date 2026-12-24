import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, Copy, ExternalLink, Loader2 } from "lucide-react";
import { npubEncode } from "nostr-tools/nip19";
import {
  externalIdentityProofText,
  parseExternalIdentityProof,
  type ExternalIdentityClaim,
} from "@bitcaster/client-sdk/nostrExternalIdentity";
import { externalPlatformName, saveExternalIdentity } from "@/lib/browserExternalIdentity";
import { BrowserProfileError } from "@/lib/browserNostrProfile";
import { assertNever } from "@/lib/enumDiscipline";
import { withDefaultHttps } from "@/lib/url";
import { useToastStore } from "@/stores/toast";
import { NativeDialog } from "./NativeDialog";

const PLATFORMS = [
  {
    id: "twitter",
    postUrl: (text: string) => `https://x.com/intent/post?text=${encodeURIComponent(text)}`,
    placeholder: "https://x.com/…",
  },
  {
    id: "github",
    postUrl: () => "https://gist.github.com/",
    placeholder: "https://gist.github.com/…",
  },
] as const;

interface LinkAccountDialogProps {
  /** The account that signs. The owner removes the dialog when the signer changes. */
  pubkey: string;
  onClose: () => void;
  onLinked: (claim: ExternalIdentityClaim) => void;
}

/** Link an X or GitHub account: publish a text there, then the link to it on Nostr (NIP-39). */
export function LinkAccountDialog({ pubkey, onClose, onLinked }: LinkAccountDialogProps) {
  const { t } = useTranslation();
  const [platform, setPlatform] = useState<(typeof PLATFORMS)[number]>(PLATFORMS[0]);
  const [link, setLink] = useState("");
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [incompleteRead, setIncompleteRead] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const operation = useRef<AbortController | null>(null);
  const linkRef = useRef<HTMLInputElement>(null);
  const linkId = useId();
  const errorId = useId();
  const text = externalIdentityProofText(npubEncode(pubkey));

  useEffect(() => () => operation.current?.abort(), []);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const changeLink = (value: string) => {
    setLink(value);
    setError(null);
    setIncompleteRead(false);
  };
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    linkRef.current?.focus();
    const claim = parseExternalIdentityProof(platform.id, withDefaultHttps(link.trim()));
    if (!claim) return setError(`linkAccount.invalidLink.${platform.id}`);
    operation.current = new AbortController();
    setBusy(true);
    setError(null);
    try {
      const options = { confirmIncompleteRead: incompleteRead };
      const { signal } = operation.current;
      const status = await saveExternalIdentity(pubkey, claim, options, signal);
      switch (status) {
        case "saved":
          useToastStore.getState().addToast({ type: "success", message: t("linkAccount.linked") });
          return onLinked(claim);
        case "incomplete-read":
          return setIncompleteRead(true);
        case "not-found":
          return setError("linkAccount.notFound");
        case "not-acknowledged":
          return setError("settings.profileEditNotAcknowledged");
        default:
          return assertNever(status);
      }
    } catch (failure) {
      const code = failure instanceof BrowserProfileError ? failure.code : "cache-unavailable";
      setError(`settings.profileEditError.${code}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    // The user comes back from another tab, so a click beside the card does not close it.
    <NativeDialog ariaLabel={t("linkAccount.title")} dismissOnBackdrop={false} onDismiss={onClose}>
      {(dismiss) => (
        <div className="flex min-h-full items-center justify-center p-4">
          <form
            noValidate
            onSubmit={(event) => void submit(event)}
            className="max-h-full w-full max-w-md overflow-y-auto rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-700 shadow-2xl dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
          >
            <h2 className="text-lg font-semibold text-slate-900 dark:text-white">
              {t("linkAccount.title")}
            </h2>
            <div className="my-4 flex rounded-lg bg-slate-100 p-1 dark:bg-slate-700/50">
              {PLATFORMS.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={platform === option}
                  disabled={busy}
                  onClick={() => {
                    setPlatform(option);
                    changeLink("");
                  }}
                  className={`flex-1 rounded-md py-1.5 font-medium transition-colors ${
                    platform === option
                      ? "bg-white text-slate-900 shadow-sm dark:bg-slate-600 dark:text-white"
                      : "text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-300"
                  }`}
                >
                  {externalPlatformName(option.id)}
                </button>
              ))}
            </div>
            <p className="font-medium">{t(`linkAccount.post.${platform.id}`)}</p>
            <div className="my-2 flex items-center rounded-lg bg-slate-50 dark:bg-slate-700/50">
              <p className="min-w-0 flex-1 select-text py-2 pl-3 text-slate-900 [overflow-wrap:anywhere] dark:text-white">
                {text}
              </p>
              <button
                type="button"
                aria-label={copied ? t("common.copied") : t("common.copy")}
                onClick={() =>
                  // After a refusal, the user can still select the text.
                  void navigator.clipboard?.writeText(text).then(
                    () => setCopied(true),
                    () => {},
                  )
                }
                className="shrink-0 rounded-lg p-3 text-slate-600 hover:bg-slate-200 dark:text-slate-300 dark:hover:bg-slate-600"
              >
                {copied ? (
                  <Check className="h-5 w-5 text-green-500" />
                ) : (
                  <Copy className="h-5 w-5" />
                )}
              </button>
            </div>
            <a
              href={platform.postUrl(text)}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 font-medium text-blue-600 hover:underline dark:text-blue-400"
            >
              <ExternalLink aria-hidden="true" className="h-4 w-4" />
              {t("linkAccount.open", { platform: externalPlatformName(platform.id) })}
            </a>
            <label htmlFor={linkId} className="mb-2 mt-5 block font-medium">
              {t(`linkAccount.paste.${platform.id}`)}
            </label>
            <input
              ref={linkRef}
              id={linkId}
              type="url"
              inputMode="url"
              autoComplete="off"
              value={link}
              readOnly={busy}
              placeholder={platform.placeholder}
              aria-invalid={error !== null}
              aria-describedby={error ? errorId : undefined}
              onChange={(event) => changeLink(event.target.value)}
              className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-slate-900 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500 dark:border-slate-600 dark:bg-slate-700/50 dark:text-white dark:placeholder-slate-500"
            />
            {error && (
              <p id={errorId} role="alert" className="mt-2 text-red-600 dark:text-red-400">
                {t(error)}
              </p>
            )}
            {incompleteRead && (
              <p role="status" className="mt-2 text-amber-700 dark:text-amber-400">
                {t("linkAccount.relayWarning")}
              </p>
            )}
            <div className="mt-5 flex gap-3">
              <button
                type="button"
                onClick={dismiss}
                className="flex-1 rounded-lg border border-slate-200 py-2.5 font-medium transition-colors hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-700"
              >
                {t("common.cancel")}
              </button>
              <button
                type="submit"
                disabled={busy || !link.trim()}
                className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg bg-blue-600 py-2.5 font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
              >
                {busy && <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />}
                {t(incompleteRead ? "linkAccount.submitAnyway" : "linkAccount.submit")}
              </button>
            </div>
          </form>
        </div>
      )}
    </NativeDialog>
  );
}
