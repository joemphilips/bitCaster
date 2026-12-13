import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import i18n from "@/i18n";
import {
  reportPasskeyFailure,
  type PasskeyFailure,
  type PasskeyFailureKind,
  type PasskeyStep,
} from "@/lib/browserPasskey";
import {
  passkeyRecordViewSnapshot,
  subscribePasskeyRecord,
  type PasskeyDeviceRecord,
} from "@/lib/browserPasskeyRecord";
import { browserPasskeyRuntime, type PasskeyRuntime } from "@/lib/browserPasskeyRuntime";
import {
  passkeyCardState,
  passkeyExtensionPublicKey,
  passkeyNostrPublicKey,
  passkeySaveState,
  passkeyWalletId,
  type PasskeyCardState,
  type PasskeyDeviceSecrets,
  type PasskeySaveState,
  type PasskeySecret,
} from "@/lib/browserPasskeyVault";
import { SecretWriterLockError } from "@/lib/secretWriterLock";
import { useSettingsStore } from "@/stores/settings";
import { useWalletStore } from "@/stores/wallet";

/** A failure that a view shows. It holds no key and no secret. */
export interface PasskeyFailureView extends PasskeyFailure {
  /** The message of a secret writer lock refusal. Its kind is `internal`. */
  readonly lockMessage?: string | null;
}

/** The settled offers, so that a later dialog shows its control at once. */
const settledOffers = new WeakMap<PasskeyRuntime, boolean>();

/**
 * True when this browser offers passkeys (ADR-058 decision 9). Before the
 * offer settles, `whileUnknown` gives the value for a supported browser, so
 * that a layout that the offer changes does not change after its first view.
 */
export function usePasskeyOffer(whileUnknown = false): boolean {
  const runtime = browserPasskeyRuntime();
  const [offered, setOffered] = useState(() =>
    runtime === null
      ? false
      : (settledOffers.get(runtime) ?? (whileUnknown && runtime.ceremonies.supported)),
  );
  useEffect(() => {
    if (runtime === null) return;
    let current = true;
    void runtime.offer.then((value) => {
      settledOffers.set(runtime, value);
      if (current) setOffered(value);
    });
    return () => {
      current = false;
    };
  }, [runtime]);
  return runtime !== null && offered;
}

export function usePendingPasskey() {
  const snapshot = useSyncExternalStore(subscribePasskeyRecord, passkeyRecordViewSnapshot);
  return (JSON.parse(snapshot) as PasskeyDeviceRecord).pending;
}

/** The secrets of this device and the stored record view, as text. */
function usePasskeyDeviceRecord(): {
  readonly device: PasskeyDeviceSecrets;
  readonly snapshot: string;
} {
  const nostrPublicKey = useSettingsStore((s) =>
    passkeyNostrPublicKey(s.nostrSignerMode, s.nsecSecret),
  );
  const mnemonic = useWalletStore((s) => s.mnemonic);
  // The wallet id stretches the seed. Derive it once for each seed.
  const walletId = useMemo(() => passkeyWalletId(mnemonic), [mnemonic]);
  const device = useMemo(() => ({ nostrPublicKey, walletId }), [nostrPublicKey, walletId]);
  const snapshot = useSyncExternalStore(subscribePasskeyRecord, passkeyRecordViewSnapshot);
  return { device, snapshot };
}

/** The control of one secret, from the device record and the secrets of this device. */
export function usePasskeySaveState(secret: PasskeySecret): {
  readonly state: PasskeySaveState;
  /** Each known passkey works only on its own device. */
  readonly deviceBound: boolean;
} {
  const { device, snapshot } = usePasskeyDeviceRecord();
  return useMemo(() => {
    const view = JSON.parse(snapshot) as PasskeyDeviceRecord;
    const state = passkeySaveState(view, device, secret);
    return {
      state,
      deviceBound:
        state === "saved" &&
        passkeyCardState(view, device)!.passkeys.every(
          (entry) => entry.nostrPublicKey !== device.nostrPublicKey || !entry.backupEligible,
        ),
    };
  }, [device, secret, snapshot]);
}

/** The Settings "Passkeys" card of this device, or null when Settings shows no such card. */
export function usePasskeyCard(): PasskeyCardState | null {
  const { device, snapshot } = usePasskeyDeviceRecord();
  const extensionKey = useSettingsStore(passkeyExtensionPublicKey);
  const offered = usePasskeyOffer();
  return useMemo(() => {
    const view = JSON.parse(snapshot) as PasskeyDeviceRecord;
    const card = passkeyCardState(view, device, extensionKey);
    return offered || card?.pending || card?.passkeys.length ? card : null;
  }, [device, snapshot, extensionKey, offered]);
}

export type PasskeyAction = ReturnType<typeof usePasskeyAction>;

/** One passkey action at a time, with its last failure. */
export function usePasskeyAction() {
  const [running, setRunning] = useState<PasskeyStep | null>(null);
  const [succeeded, setSucceeded] = useState<PasskeyStep | null>(null);
  const [failure, setFailure] = useState<{ view: PasskeyFailureView; atMs: number } | null>(null);
  const run = useCallback((step: PasskeyStep, start: () => Promise<void>) => {
    setRunning(step);
    setSucceeded(null);
    setFailure(null);
    // The action starts its ceremony in this click task (ADR-058 decision 7).
    void start()
      .then(() => setSucceeded(step))
      .catch((error: unknown) => {
        setFailure({
          view: {
            ...reportPasskeyFailure(step, error),
            lockMessage: error instanceof SecretWriterLockError ? error.message : null,
          },
          atMs: Date.now(),
        });
      })
      .finally(() => setRunning(null));
  }, []);
  return { busy: running !== null, running, succeeded, failure, run };
}

/** The translation key of each failure kind. A save with no secret shows no message. */
const FAILURE_MESSAGE_KEYS: Record<PasskeyFailureKind, string | null> = {
  closed: "passkey.failure.closed",
  "already-saved": "passkey.failure.alreadySaved",
  "not-supported": "passkey.failure.notSupported",
  "no-prf": "passkey.failure.noPrf",
  "no-uv": "passkey.failure.noUv",
  "other-credential": "passkey.failure.otherCredential",
  configuration: "passkey.failure.configuration",
  "provider-error": "passkey.failure.providerError",
  changed: "passkey.failure.changed",
  "no-secret": null,
  unverified: "passkey.unverified",
  "snapshot-version": "passkey.failure.snapshotVersion",
  "invalid-snapshot": "passkey.failure.invalidSnapshot",
  "no-backup": "passkey.failure.noBackup",
  "device-secret": "passkey.failure.deviceSecret",
  conflict: "passkey.failure.conflict",
  limit: "passkey.failure.limit",
  clock: "passkey.failure.clock",
  unauthenticated: "passkey.failure.unauthenticated",
  network: "passkey.failure.network",
  engine: "passkey.failure.engine",
  internal: "passkey.failure.internal",
};

/**
 * The message of a failure in the current language (ADR-058 decision 8). A
 * limit names the local time of `nowMs` plus its `Retry-After`.
 */
export function passkeyFailureText(
  failure: PasskeyFailureView,
  nowMs: number,
): { readonly message: string | null; readonly hint: string | null } {
  const hint =
    failure.kind === "closed" && failure.step === "confirm"
      ? i18n.t("passkey.failure.closedConfirmHint")
      : null;
  if (failure.lockMessage) return { message: failure.lockMessage, hint };
  if (failure.kind === "device-secret" && failure.step === "test") {
    return { message: i18n.t("passkey.testMismatch"), hint };
  }
  if (failure.kind === "other-credential" && failure.step === "remove") {
    return { message: i18n.t("passkey.failure.otherCredentialRemove"), hint };
  }
  if (failure.kind === "limit") {
    const message =
      failure.retryAfterMs === null
        ? i18n.t("passkey.failure.limitLater")
        : i18n.t("passkey.failure.limit", {
            time: new Intl.DateTimeFormat(i18n.language, {
              hour: "2-digit",
              minute: "2-digit",
              hourCycle: "h23",
            }).format(new Date(nowMs + failure.retryAfterMs)),
          });
    return { message, hint };
  }
  const key = FAILURE_MESSAGE_KEYS[failure.kind];
  return { message: key === null ? null : i18n.t(key), hint };
}
