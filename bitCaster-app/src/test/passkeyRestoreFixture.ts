import { hexToBytes } from "@noble/hashes/utils.js";
import { nip19 } from "nostr-tools";
import { getPublicKey } from "nostr-tools/pure";
import type { PasskeyStoreOptions } from "@bitcaster/client-sdk/passkeyVaultStore";
import { RecoveryIndexFakeEngine } from "../../../bitcaster-client-sdk/test/support/recoveryIndexFakeEngine";
import {
  createPasskeyCeremonies,
  type PasskeyAssertion,
  type PasskeyCeremonies,
} from "@/lib/browserPasskey";
import type { PasskeyRuntime } from "@/lib/browserPasskeyRuntime";
import { PASSKEY_RECORD_STORAGE_KEY } from "@/lib/browserPasskeyRecord";
import {
  confirmPasskeyEnrollment,
  growPasskeyVault,
  startPasskeyEnrollment,
  type PasskeySecret,
} from "@/lib/browserPasskeyVault";
import { useSettingsStore } from "@/stores/settings";
import { DEFAULT_MINT_URL, useWalletStore } from "@/stores/wallet";
import { FakePasskeyAuthenticator } from "./fakePasskeyAuthenticator";

/**
 * Two devices of one user for the restore tests: the first device saves its
 * secrets with the production enrollment, and a new device restores them.
 * One fake provider syncs each passkey to both devices, and one fake engine
 * holds the documents. Fixed test values only.
 */

export const REALM = "bitcaster-local";
export const NOW_MS = 1_800_000_000_000;
export const PRF_INPUT = new TextEncoder().encode("bitcaster/passkey/v2/prf/bitcaster-local");
export const NSEC_HEX = "11".repeat(32);
export const NSEC = nip19.nsecEncode(hexToBytes(NSEC_HEX));
export const PUBLIC_KEY = getPublicKey(hexToBytes(NSEC_HEX));
export const OTHER_NSEC = nip19.nsecEncode(hexToBytes("44".repeat(32)));
export const OTHER_PUBLIC_KEY = getPublicKey(hexToBytes("44".repeat(32)));
export const SEED_1 =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
export const SEED_1_ENTROPY = "00".repeat(16);
export const SEED_2 = "legal winner thank year wave sausage worth useful legal winner thank yellow";

export interface PasskeyTestProvider {
  readonly fake: FakePasskeyAuthenticator;
  /** Each assertion that a `get()` gave, so that a test can check that its keys were zeroed. */
  readonly assertions: PasskeyAssertion[];
}

export interface PasskeyTestBench {
  readonly engine: RecoveryIndexFakeEngine;
  storeOptions: PasskeyStoreOptions;
  /** Make `fake` the provider of the runtime that `browserPasskeyRuntime()` gives. */
  useProvider(fake?: FakePasskeyAuthenticator): PasskeyTestProvider;
}

/** A fake engine and a runtime factory. `setRuntime` replaces the runtime of the page. */
export function createPasskeyTestBench(setRuntime: (runtime: PasskeyRuntime) => void) {
  const engine = new RecoveryIndexFakeEngine(REALM);
  engine.nowSeconds = NOW_MS / 1000;
  const bench: PasskeyTestBench = {
    engine,
    storeOptions: { engineBaseUrl: engine.baseUrl, fetchImpl: engine.fetch, nowMs: () => NOW_MS },
    useProvider(fake = new FakePasskeyAuthenticator()) {
      const assertions: PasskeyAssertion[] = [];
      const ceremonies = createPasskeyCeremonies(
        { realm: REALM, rpId: "localhost" },
        fake.credentials,
        fake.publicKeyCredential,
      );
      const recorded: PasskeyCeremonies = {
        ...ceremonies,
        get: (input) => {
          const assertion = ceremonies.get(input);
          void assertion.then(
            (value) => assertions.push(value),
            () => undefined,
          );
          return assertion;
        },
      };
      setRuntime({
        realm: REALM,
        ceremonies: recorded,
        offer: Promise.resolve(true),
        store: bench.storeOptions,
      });
      return { fake, assertions };
    },
  };
  return bench;
}

export interface TestDevice {
  readonly nsec?: string | null;
  readonly mnemonic?: string;
  readonly mode?: "nsec" | "nip07" | "none";
}

/** The secrets of this device, as an earlier page load stored them. An entered secret is confirmed. */
export async function setDevice(device: TestDevice): Promise<void> {
  const nsec = device.nsec ?? null;
  const mode = device.mode ?? (nsec === null ? "none" : "nsec");
  localStorage.setItem(
    "bitcaster-settings",
    JSON.stringify({
      state: {
        nostrSignerMode: mode,
        signerSource: mode === "nsec" ? "user-nsec" : mode === "nip07" ? "nip07" : "none",
        signerBackupState: mode === "none" ? "none" : "confirmed",
        nsecSecret: nsec,
        signerBackupDialogShownPubkey: null,
        relays: [],
      },
      version: 0,
    }),
  );
  const mnemonic = device.mnemonic ?? "";
  localStorage.setItem(
    "bitcaster-wallet",
    JSON.stringify({
      state: {
        mnemonic,
        walletBackupState: mnemonic === "" ? "none" : "confirmed",
        walletBackupDialogShownScopeId: null,
        // The default mint is known, so a wallet setup asks no mint.
        mints: [{ url: DEFAULT_MINT_URL }],
        activeMintUrl: DEFAULT_MINT_URL,
      },
      version: 0,
    }),
  );
  await useSettingsStore.persist.rehydrate();
  await useWalletStore.persist.rehydrate();
  useSettingsStore.setState({ signerPublicKey: null, signerConnectionStatus: "disconnected" });
}

/**
 * Save `secrets` of `device` with one new passkey of `provider`, as the backup
 * dialogs do: the first secret by enrollment, each other secret by growth.
 */
export async function saveVault(
  provider: PasskeyTestProvider,
  device: TestDevice,
  secrets: readonly [PasskeySecret, ...PasskeySecret[]],
): Promise<{ readonly vaultKey: string; readonly version: number; readonly credentialId: string }> {
  await setDevice(device);
  await startPasskeyEnrollment(secrets[0]);
  await confirmPasskeyEnrollment();
  for (const secret of secrets.slice(1)) await growPasskeyVault(secret);
  const { vault } = storedRecord()!;
  return {
    vaultKey: vault.key,
    version: vault.version,
    credentialId: [...provider.fake.passkeys.keys()].at(-1)!,
  };
}

/** A new browser profile: no secret, no device record. */
export async function newDevice(device: TestDevice = {}): Promise<void> {
  localStorage.clear();
  await setDevice(device);
}

/** The stored device record, as JSON. */
export function storedRecord(): Record<string, any> | null {
  const text = localStorage.getItem(PASSKEY_RECORD_STORAGE_KEY);
  return text === null ? null : JSON.parse(text);
}

/** Install a NIP-07 extension that gives `publicKey`, or no extension. */
export function setExtension(getPublicKey: (() => Promise<unknown>) | null): void {
  if (getPublicKey === null) delete (window as { nostr?: unknown }).nostr;
  else (window as { nostr?: unknown }).nostr = { getPublicKey };
}
