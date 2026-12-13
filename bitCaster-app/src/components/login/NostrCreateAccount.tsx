import { useEffect, useState, type ReactNode } from "react";
import { Fingerprint, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { HelpTip } from "@/components/shared/HelpTip";
import { PasskeyFailureNotice, PasskeySetup } from "@/components/shared/PasskeySaveButton";
import {
  usePasskeyAction,
  usePasskeyOffer,
  usePasskeySaveState,
  usePendingPasskey,
} from "@/hooks/usePasskeyBackup";
import { startPasskeyEnrollment } from "@/lib/browserPasskeyVault";
import { createGeneratedNostrIdentity, preparePasskeyAccount } from "@/lib/identityOps";
import { useSettingsStore } from "@/stores/settings";
import { useToastStore } from "@/stores/toast";
import { PRIMARY_BUTTON } from "./loginButtons";
import type { LoginStepProps } from "./loginMethods";

export function NostrCreateAccount({
  heading,
  login,
  busy,
  setClosable,
  onLoggedIn,
}: Pick<LoginStepProps, "login" | "busy" | "setClosable"> & {
  heading: ReactNode;
  onLoggedIn: () => void;
}) {
  const { t } = useTranslation();
  const [installed, setInstalled] = useState(false);
  const [failed, setFailed] = useState(false);
  const offered = usePasskeyOffer();
  const action = usePasskeyAction();
  const pending = usePendingPasskey();
  const choosing =
    !installed || (action.failure?.view.kind === "closed" && action.failure.view.step === "create");
  const { state, deviceBound } = usePasskeySaveState("nostr-key");

  useEffect(() => {
    if (action.busy) return;
    if (choosing) {
      setClosable(true);
      return;
    }
    if (action.succeeded === "discard") return onLoggedIn();
    if (state !== "saved" || !action.succeeded) return;
    const message = t("passkey.saved");
    useToastStore.getState().addToast({
      type: "success",
      message: deviceBound ? message + " · " + t("passkey.deviceBound") : message,
    });
    onLoggedIn();
  }, [action.busy, action.succeeded, choosing, state, deviceBound, onLoggedIn, setClosable, t]);

  if (installed && !action.busy && action.succeeded && !pending) return null;
  // Creation can install the account before the prompt closes. Reuse it for either choice.
  const manageKeys = () => useSettingsStore.setState({ signerBackupDialogShownPubkey: null });
  if (!choosing && action.running !== "create") {
    return <PasskeySetup pending={pending} action={action} onManageKeys={manageKeys} />;
  }

  return (
    <div className="space-y-3 text-center text-sm">
      {heading}
      {offered && (
        <button
          type="button"
          disabled={busy || action.busy}
          className={PRIMARY_BUTTON}
          onClick={() => {
            setFailed(false);
            setClosable(false);
            action.run("create", async () =>
              startPasskeyEnrollment(
                installed ? undefined : preparePasskeyAccount(() => setInstalled(true)),
              ),
            );
          }}
        >
          {action.busy ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <Fingerprint className="h-4 w-4" />
          )}
          {t("login.nostr.createPasskey")}
        </button>
      )}
      <div className="flex items-center justify-center gap-4">
        <button
          type="button"
          disabled={busy || action.busy}
          onClick={async () => {
            if (installed) {
              manageKeys();
              return onLoggedIn();
            }
            const result = await login(createGeneratedNostrIdentity);
            setFailed(!!result && !result.ok);
          }}
          className={offered ? "text-blue-600 hover:underline dark:text-blue-400" : PRIMARY_BUTTON}
        >
          {t("login.nostr.manageKeys")}
        </button>
        <HelpTip
          alwaysBelow
          label={t("login.nostr.backupHelpLabel")}
          content={t("login.nostr.backupHelp")}
        />
      </div>
      <PasskeyFailureNotice failure={action.failure} />
      {failed && (
        <p role="alert" className="mt-2 text-red-600 dark:text-red-400">
          {t("login.nostr.createFailed")}
        </p>
      )}
    </div>
  );
}
