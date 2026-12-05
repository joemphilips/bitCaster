import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import {
  browserPasskeyVaultRuntime,
  passkeySecretPresence,
  PasskeyVaultError,
  syncPasskeyList,
  type PasskeySecretPresence,
  type PasskeyVaultFailure,
  type PasskeyVaultRuntime,
  type PendingPasskeyEnrollment,
} from "@/lib/browserPasskeyVault";
import { usePasskeyListStore, type PasskeyListEntry } from "@/stores/passkeys";
import { useSettingsStore } from "@/stores/settings";
import { useWalletStore } from "@/stores/wallet";

/** The runtime of the passkey vault. Without a provider, the page runtime serves. */
export const PasskeyVaultRuntimeContext = createContext<PasskeyVaultRuntime | null | undefined>(
  undefined,
);

export function usePasskeyVaultRuntime(): PasskeyVaultRuntime | null {
  const provided = useContext(PasskeyVaultRuntimeContext);
  return provided === undefined ? browserPasskeyVaultRuntime() : provided;
}

/** The settled offers, so that a later dialog shows its control at once. */
const settledOffers = new WeakMap<PasskeyVaultRuntime, boolean>();

/** True when the browser offers a vault passkey (ADR-055). */
export function usePasskeyEnrollmentOffer(runtime: PasskeyVaultRuntime | null): boolean {
  const [offered, setOffered] = useState(() =>
    runtime === null ? false : (settledOffers.get(runtime) ?? false),
  );
  useEffect(() => {
    if (runtime === null) return;
    let current = true;
    void runtime.enrollmentOffer.then((value) => {
      settledOffers.set(runtime, value);
      if (current) setOffered(value);
    });
    return () => {
      current = false;
    };
  }, [runtime]);
  return runtime !== null && offered;
}

/**
 * The local passkey list. It drops a stored list of another key or seed at
 * mount and at each change of the key or seed (ADR-055).
 */
export function usePasskeyList(): readonly PasskeyListEntry[] {
  const mode = useSettingsStore((s) => s.nostrSignerMode);
  const nsecSecret = useSettingsStore((s) => s.nsecSecret);
  const signerPublicKey = useSettingsStore((s) => s.signerPublicKey);
  const mnemonic = useWalletStore((s) => s.mnemonic);
  useEffect(syncPasskeyList, [mode, nsecSecret, signerPublicKey, mnemonic]);
  return usePasskeyListStore((s) => s.entries);
}

export function usePasskeyDeviceSecrets(): PasskeySecretPresence {
  const nsecSecret = useSettingsStore((s) => (s.nostrSignerMode === "nsec" ? s.nsecSecret : null));
  const mnemonic = useWalletStore((s) => s.mnemonic);
  return useMemo(() => passkeySecretPresence(nsecSecret, mnemonic), [nsecSecret, mnemonic]);
}

/** Settings shows "Passkeys" when the list is not empty or this browser can save a secret. */
export function usePasskeySettingsShown(): boolean {
  const runtime = usePasskeyVaultRuntime();
  const offered = usePasskeyEnrollmentOffer(runtime);
  const device = usePasskeyDeviceSecrets();
  const listed = usePasskeyList().length > 0;
  return runtime !== null && (listed || (offered && (device.nostrKey || device.seed)));
}

/** One passkey action at a time, with the pending enrollment and the last failure. */
export function usePasskeyActions() {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<PasskeyVaultFailure | null>(null);
  const [pending, setPending] = useState<PendingPasskeyEnrollment | null>(null);
  const run = useCallback(async (action: () => Promise<void>) => {
    setBusy(true);
    setFailure(null);
    try {
      await action();
    } catch (error) {
      const value = error instanceof PasskeyVaultError ? error.failure : "other";
      // A cancelled ceremony keeps a pending enrollment, so that Confirm can run again.
      if (value !== "cancelled") {
        setFailure(value);
        setPending(null);
      }
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, failure, pending, setPending, run };
}

/** The translation key of a failure, or null for a cancelled ceremony. */
export function passkeyFailureMessageKey(failure: PasskeyVaultFailure): string | null {
  switch (failure) {
    case "cancelled":
      return null;
    case "no-prf":
    case "not-supported":
      return "passkey.notAvailable";
    case "other-secret":
      return "passkey.otherSecret";
    case "vault-absent":
      return "passkey.vaultAbsent";
    case "device-secret":
      return "passkey.restoreRefused";
    case "no-user-verification":
    case "changed":
    case "no-secret":
    case "conflict":
    case "other":
      return "passkey.failed";
    default:
      return assertNever(failure);
  }
}

function assertNever(value: never): never {
  throw new Error(`unhandled passkey vault failure: ${String(value)}`);
}
