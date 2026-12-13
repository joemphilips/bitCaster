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
  /**
   * Resolve true when another identity can replace the stored one. The
   * caller connects the new identity, which replaces the key only on success.
   */
  confirmIdentityReplacement: () => Promise<boolean>;
  confirmation: NostrLogoutConfirmation | null;
} {
  const openNostrSettings = useOpenNostrSettings();
  const [dialog, setDialog] = useState<Omit<
    NostrLogoutConfirmation,
    "onBackUp" | "onDismiss"
  > | null>(null);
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

  const evaluate = useCallback(
    async (change: "logout" | "replace") => {
      const generation = ++readGeneration.current;
      const identity = useSettingsStore.getState();
      const block = nostrLogoutBlock(identity, change);
      if (!block) return finish(true);
      const ordersInProgress = block === "key" && (await hasLocalOrdersInProgress());
      if (generation === readGeneration.current) {
        setDialog({
          setup: block === "passkey",
          ordersInProgress,
          onDangerousLogout:
            change === "logout" && block === "key"
              ? () => {
                  finish(false);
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

  const start = useCallback(
    (
      settle: (proceed: boolean) => void,
      change: "replace" | "logout",
      returnFocusTo?: HTMLElement | null,
    ) => {
      // A new request replaces an earlier one that did not finish.
      finish(false);
      settleRequest.current = settle;
      returnFocus.current = returnFocusTo ?? focusedElement();
      void evaluate(change);
    },
    [evaluate, finish],
  );

  const requestLogout = useCallback(
    (returnFocusTo?: HTMLElement | null) =>
      start(
        (proceed) => {
          if (proceed) disconnect("logout");
        },
        "logout",
        returnFocusTo,
      ),
    [start],
  );

  const confirmIdentityReplacement = useCallback(
    () => new Promise<boolean>((resolve) => start(resolve, "replace")),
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
