import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { useSettingsStore } from "@/stores/settings";
import { useToastStore } from "@/stores/toast";
import { disconnectNostrIdentity } from "@/lib/identityOps";
import { hasLocalOrdersInProgress, nostrLogoutBlock } from "@/lib/nostrLogoutGuard";

/** The Settings section that connects, backs up, and removes the Nostr identity. */
export const NOSTR_SETTINGS_PATH = "/settings?category=nostr";

/**
 * Open the Nostr card of Settings. The deep link opens the card only when
 * the URL changes, so open it in the store first.
 */
export function useOpenNostrSettings(): () => void {
  const navigate = useNavigate();
  return useCallback(() => {
    useSettingsStore.getState().openCategory("nostr");
    navigate(NOSTR_SETTINGS_PATH, { state: { openKeyBackup: true } });
  }, [navigate]);
}

export interface NostrLogoutConfirmation {
  setup: boolean;
  ordersInProgress: boolean;
  onBackUp: () => void;
  onDangerousLogout?: () => void;
  onDismiss: () => void;
}

function focusedElement(): HTMLElement | null {
  return document.activeElement instanceof HTMLElement ? document.activeElement : null;
}

function disconnect(change: "logout" | "dangerous") {
  void disconnectNostrIdentity(change).then(({ error }) => {
    if (error) useToastStore.getState().addToast({ type: "error", message: error });
  });
}

/** Only an explicit logout can discard an unbacked key. */
export function useNostrLogout(): {
  /** Focus returns to `returnFocusTo`, or to the focused control, after a dialog. */
  requestLogout: (returnFocusTo?: HTMLElement | null) => void;
  confirmation: NostrLogoutConfirmation | null;
} {
  const openNostrSettings = useOpenNostrSettings();
  const [dialog, setDialog] = useState<Omit<
    NostrLogoutConfirmation,
    "onBackUp" | "onDismiss"
  > | null>(null);
  // Only the latest local read can open or change the dialog.
  const readGeneration = useRef(0);
  const returnFocus = useRef<HTMLElement | null>(null);
  const dialogWasOpen = useRef(false);

  const finish = useCallback(() => {
    readGeneration.current += 1;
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
      const generation = ++readGeneration.current;
      const identity = useSettingsStore.getState();
      const block = nostrLogoutBlock(identity);
      if (!block) return disconnect("logout");
      const ordersInProgress = block === "key" && (await hasLocalOrdersInProgress());
      if (generation === readGeneration.current) {
        setDialog({
          setup: block === "passkey",
          ordersInProgress,
          onDangerousLogout:
            block === "key"
              ? () => {
                  finish();
                  // Consent applies only to the key that caused this warning.
                  if (useSettingsStore.getState().nsecSecret === identity.nsecSecret)
                    disconnect("dangerous");
                }
              : undefined,
        });
      }
    },
    [finish],
  );

  const confirmation: NostrLogoutConfirmation | null = dialog
    ? {
        ...dialog,
        onBackUp: () => {
          finish();
          openNostrSettings();
        },
        onDismiss: () => finish(),
      }
    : null;

  return { requestLogout, confirmation };
}
