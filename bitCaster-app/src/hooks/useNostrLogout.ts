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
  onDismiss: () => void;
}

function focusedElement(): HTMLElement | null {
  return document.activeElement instanceof HTMLElement ? document.activeElement : null;
}

/** Both logout and replacement must preserve an unfinished setup and an unbacked key. */
export function useNostrLogout(): {
  /** Focus returns to `returnFocusTo`, or to the focused control, after a dialog. */
  requestLogout: (returnFocusTo?: HTMLElement | null) => void;
  /**
   * Resolve true when another identity can replace the stored one. The
   * caller connects the new identity, which replaces the key only on success.
   */
  confirmIdentityReplacement: () => Promise<boolean>;
  confirmation: NostrLogoutConfirmation | null;
} {
  const openNostrSettings = useOpenNostrSettings();
  const [dialog, setDialog] = useState<{ setup: boolean; ordersInProgress: boolean } | null>(null);
  // Only the latest local read can open or change the dialog.
  const readGeneration = useRef(0);
  // Runs the removal when the guard passes, or reports that it did not.
  const settleRequest = useRef<((proceed: boolean) => void) | null>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const dialogWasOpen = useRef(false);

  const finish = useCallback((proceed: boolean) => {
    readGeneration.current += 1;
    setDialog(null);
    const settle = settleRequest.current;
    settleRequest.current = null;
    settle?.(proceed);
  }, []);

  useEffect(() => () => finish(false), [finish]);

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

  const evaluate = useCallback(async () => {
    const generation = ++readGeneration.current;
    const block = nostrLogoutBlock(useSettingsStore.getState());
    if (!block) return finish(true);
    const ordersInProgress = block === "key" && (await hasLocalOrdersInProgress());
    if (generation === readGeneration.current) {
      setDialog({ setup: block === "passkey", ordersInProgress });
    }
  }, [finish]);

  const start = useCallback(
    (settle: (proceed: boolean) => void, returnFocusTo?: HTMLElement | null) => {
      // A new request replaces an earlier one that did not finish.
      finish(false);
      settleRequest.current = settle;
      returnFocus.current = returnFocusTo ?? focusedElement();
      void evaluate();
    },
    [evaluate, finish],
  );

  const requestLogout = useCallback(
    (returnFocusTo?: HTMLElement | null) =>
      start((proceed) => {
        if (!proceed) return;
        // This also cancels a pending connection attempt.
        void disconnectNostrIdentity().then(({ error }) => {
          if (error) useToastStore.getState().addToast({ type: "error", message: error });
        });
      }, returnFocusTo),
    [start],
  );

  const confirmIdentityReplacement = useCallback(
    () => new Promise<boolean>((resolve) => start(resolve)),
    [start],
  );

  const confirmation: NostrLogoutConfirmation | null = dialog
    ? {
        ...dialog,
        onBackUp: () => {
          finish(false);
          openNostrSettings();
        },
        onDismiss: () => finish(false),
      }
    : null;

  return { requestLogout, confirmIdentityReplacement, confirmation };
}
