import { useEffect, useReducer, useState } from "react";
import { useTranslation } from "react-i18next";
import { useConnectedSignerPubkey } from "@/hooks/useConnectedSignerPubkey";
import { createAuthenticatedBrowserEngineClient } from "@/lib/markets";
import { getNdk } from "@/lib/nostr";
import { pushPermissionState, type PushPermissionState } from "@/lib/pushPermission";
import {
  PUSH_RECORD_KEY,
  enablePushNotifications,
  revokePushRegistration,
} from "@/lib/pushRegistration";
import { useToastStore } from "@/stores/toast";

export type PushNotificationsState = PushPermissionState | "pending";

/** A signer and the engine client that signs with it. */
interface Account {
  readonly signer: NonNullable<ReturnType<typeof getNdk>["signer"]>;
  readonly engine: ReturnType<typeof createAuthenticatedBrowserEngineClient>;
}

/**
 * The notices of the logged-in account in this browser (ADR-059 decisions 4 and 5). Settings and
 * the ask use it. The state reads the browser again after each action, at a change of the record
 * in another tab, and when the tab shows again.
 */
export function usePushNotifications() {
  const { t } = useTranslation();
  const subject = useConnectedSignerPubkey();
  const [pending, setPending] = useState(false);
  const [, refresh] = useReducer((count: number) => count + 1, 0);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === PUSH_RECORD_KEY) refresh();
    };
    window.addEventListener("storage", onStorage);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("storage", onStorage);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);

  const state: PushNotificationsState = pending ? "pending" : pushPermissionState(subject);
  const fail = (key: string) =>
    useToastStore.getState().addToast({ type: "error", message: t(key) });

  async function run(work: (account: Account) => Promise<void>): Promise<void> {
    const signer = getNdk().signer;
    if (!signer || pending) return;
    setPending(true);
    try {
      // The engine client signs with the signer whose key the record names.
      await work({ signer, engine: createAuthenticatedBrowserEngineClient(signer) });
    } finally {
      setPending(false);
      refresh();
    }
  }

  return {
    state,
    /** Call in the click: a browser shows its permission ask only for a user action. */
    turnOn(): Promise<void> {
      const permission =
        Notification.permission === "default"
          ? Notification.requestPermission()
          : Promise.resolve(Notification.permission);
      return run(async (account) => {
        if ((await permission) !== "granted") return;
        const result = await enablePushNotifications(account).catch(() => "failed" as const);
        if (result === "registered" || result === "current") return;
        // Show the authoritative state: a failed step leaves no consent and no subscription.
        await revokePushRegistration(account);
        fail("settings.notificationsFailed");
      });
    },
    turnOff: () => run((account) => revokePushRegistration(account)),
    /** "Turn off notices on all browsers" (decision 4), also this one. */
    turnOffEverywhere: () =>
      run(async (account) => {
        try {
          await account.engine.endAllPushRegistrations();
        } catch {
          fail("settings.accountSettingFailed");
          return;
        }
        await revokePushRegistration(account);
        // The other browsers of the account show no change, so name the result here.
        useToastStore.getState().addToast({
          type: "success",
          message: t("settings.notificationsOffAllBrowsersDone"),
        });
      }),
  };
}
