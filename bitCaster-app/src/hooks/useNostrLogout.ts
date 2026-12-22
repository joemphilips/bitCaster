import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { useSettingsStore } from "@/stores/settings";
import { useToastStore } from "@/stores/toast";
import { prepareAccountRemoval, type RemovalWarning } from "@/lib/identityOps";
import { readPasskeyRecord } from "@/lib/browserPasskeyRecord";
import { SecretWriterLockError } from "@/lib/secretWriterLock";
import { PasskeyActionError } from "@/lib/browserPasskey";
import i18n from "@/i18n";

/** The Settings section that connects, backs up, and removes the Nostr identity. */
export const NOSTR_SETTINGS_PATH = "/settings?category=nostr";

/**
 * Open the backup section of Settings. The deep link opens the card only when
 * the URL changes, so open it in the store first.
 */
function useOpenBackupSettings() {
  const navigate = useNavigate();
  return useCallback(
    (seed: boolean) => {
      useSettingsStore.getState().openCategory(seed ? "cashu" : "nostr");
      if (seed) return navigate("/settings?category=cashu", { state: { openSeedBackup: true } });
      navigate(NOSTR_SETTINGS_PATH, { state: { openKeyBackup: true } });
    },
    [navigate],
  );
}

export interface NostrLogoutConfirmation {
  setup: boolean;
  warning?: RemovalWarning;
  busy: boolean;
  onBackUp: () => void;
  onConfirm?: () => void;
  onDismiss: () => void;
}

function focusedElement(): HTMLElement | null {
  return document.activeElement instanceof HTMLElement ? document.activeElement : null;
}

export function useNostrLogout(): {
  /** Focus returns to `returnFocusTo`, or to the focused control, after a dialog. */
  requestLogout: (returnFocusTo?: HTMLElement | null) => void;
  confirmation: NostrLogoutConfirmation | null;
} {
  const openBackupSettings = useOpenBackupSettings();
  const [dialog, setDialog] = useState<Omit<
    NostrLogoutConfirmation,
    "onBackUp" | "onDismiss" | "busy"
  > | null>(null);
  const [busy, setBusy] = useState(false);
  // Only the latest local read can open or change the dialog.
  const check = useRef<AbortController | null>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const dialogWasOpen = useRef(false);

  const finish = useCallback(() => {
    check.current?.abort();
    check.current = null;
    setBusy(false);
    setDialog(null);
  }, []);

  useEffect(() => () => finish(), [finish]);

  // The menu item that opened the dialog is gone. Run after the dialog closes,
  // so the browser does not move focus again.
  useEffect(() => {
    if (dialog) {
      dialogWasOpen.current = true;
      return;
    }
    if (!dialogWasOpen.current) return;
    dialogWasOpen.current = false;
    const target = returnFocus.current;
    returnFocus.current = null;
    if (target?.isConnected) target.focus();
  }, [dialog]);

  const requestLogout = useCallback(
    async (returnFocusTo?: HTMLElement | null) => {
      finish();
      returnFocus.current = returnFocusTo ?? focusedElement();
      if (readPasskeyRecord().pending) return setDialog({ setup: true });
      setDialog({ setup: false });
      const controller = new AbortController();
      check.current = controller;
      const run = prepareAccountRemoval(controller.signal);
      async function logout(accepted?: RemovalWarning) {
        setBusy(true);
        try {
          const warning = await run(accepted);
          if (controller.signal.aborted) return;
          if (!warning) {
            finish();
            return window.location.replace("/");
          }
          setDialog({ setup: false, warning, onConfirm: () => logout(warning) });
        } catch (error) {
          if (controller.signal.aborted) return;
          finish();
          useToastStore.getState().addToast({
            type: "error",
            message:
              error instanceof SecretWriterLockError
                ? error.message
                : i18n.t(
                    error instanceof PasskeyActionError && error.kind === "changed"
                      ? "auth.secretsChanged"
                      : "login.interrupted",
                  ),
          });
        } finally {
          if (!controller.signal.aborted) setBusy(false);
        }
      }
      await logout();
    },
    [finish],
  );

  const confirmation: NostrLogoutConfirmation | null = dialog
    ? {
        ...dialog,
        busy,
        onBackUp: () => {
          finish();
          openBackupSettings(dialog.warning?.missing === "seed");
        },
        onDismiss: () => finish(),
      }
    : null;

  return { requestLogout, confirmation };
}
