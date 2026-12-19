import { bytesToHex, hexToBytes } from "@noble/curves/utils.js";
import { mnemonicToEntropy } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { nip19 } from "nostr-tools";
import {
  derivePasskeySnapshotKeys,
  type PasskeySnapshotSecrets,
} from "@bitcaster/client-sdk/passkeyVault";
import { PasskeySnapshotStore } from "@bitcaster/client-sdk/passkeyVaultStore";
import { useSettingsStore } from "@/stores/settings";
import { syncStoredSeed, useWalletStore } from "@/stores/wallet";
import * as bip39 from "./bip39";
import { PasskeyActionError, PasskeyCeremonyError } from "./browserPasskey";
import {
  readPasskeyRecord,
  reservePasskeyEnrollment,
  writePasskeyRecord,
  type PasskeyDeviceRecord,
  type PasskeyPendingRecord,
  type PasskeyRecordEntry,
} from "./browserPasskeyRecord";
import { browserPasskeyRuntime, type PasskeyRuntime } from "./browserPasskeyRuntime";
import { browserWalletIdFromMnemonic } from "./browserWalletProfile";
import { resolveNsecIdentity } from "./nsecIdentity";
import { reloadStoredIdentity, type preparePasskeyAccount } from "./identityOps";
import { SecretWriterLockBusyError, withSecretWriterLock } from "./secretWriterLock";

export type PasskeySecret = "nostr-key" | "seed";

/** The identities of the local secrets. A NIP-07 signer keeps no secret key on the device. */
export interface PasskeyDeviceSecrets {
  readonly nostrPublicKey: string | null;
  readonly walletId: string | null;
  readonly extensionKey?: string | null;
}

/** The secrets that the user saw at the click. */
export interface PasskeyShownSecrets {
  readonly nostrSignerMode: string;
  readonly nsecSecret: string | null;
  readonly mnemonic: string;
  readonly extensionKey?: string | null;
}

export type PasskeySaveState = "hidden" | "save" | "pending" | "unverified" | "saved";

export interface PasskeyCardState extends PasskeyDeviceRecord {
  readonly add: boolean;
}

export function passkeyShownSecrets(): PasskeyShownSecrets {
  const settings = useSettingsStore.getState();
  return {
    nostrSignerMode: settings.nostrSignerMode,
    nsecSecret: settings.nsecSecret,
    mnemonic: useWalletStore.getState().mnemonic,
    extensionKey: passkeyExtensionPublicKey(settings),
  };
}

export function passkeyDeviceSecrets(shown: PasskeyShownSecrets): PasskeyDeviceSecrets {
  return {
    nostrPublicKey: passkeyNostrPublicKey(shown.nostrSignerMode, shown.nsecSecret),
    walletId: passkeyWalletId(shown.mnemonic),
    extensionKey: shown.extensionKey,
  };
}

/** The public key of the local Nostr secret key, or null. */
export function passkeyNostrPublicKey(mode: string, nsec: string | null): string | null {
  return mode === "nsec" ? (resolveNsecIdentity(nsec)?.publicKey ?? null) : null;
}

/** The wallet id of a valid seed, or null. The derivation stretches the seed. */
export function passkeyWalletId(mnemonic: string): string | null {
  return seedWords(mnemonic) === null ? null : browserWalletIdFromMnemonic(mnemonic);
}

/** A connected extension can manage a matching backup without supplying a local secret. */
export function passkeyExtensionPublicKey(s: ReturnType<typeof useSettingsStore.getState>) {
  return s.nostrSignerMode === "nip07" && s.signerConnectionStatus === "connected"
    ? s.signerPublicKey
    : null;
}

function sameAccount(entry: PasskeyRecordEntry, device: PasskeyDeviceSecrets): boolean {
  return (
    entry.realm === browserPasskeyRuntime()?.realm &&
    entry.walletId === device.walletId &&
    entry.nostrPublicKey === (device.nostrPublicKey ?? device.extensionKey)
  );
}

function matches(entry: PasskeyRecordEntry, device: PasskeyDeviceSecrets): boolean {
  return sameAccount(entry, device) && entry.hasNsec === !!device.nostrPublicKey;
}

export function passkeyCardState(
  record: PasskeyDeviceRecord,
  device: PasskeyDeviceSecrets,
): PasskeyCardState | null {
  const passkeys = record.passkeys.filter((entry) => sameAccount(entry, device));
  const { pending } = record;
  if ((!device.walletId || !(device.nostrPublicKey ?? device.extensionKey)) && !pending)
    return null;
  return { passkeys, pending, add: !pending && passkeys.length > 0 };
}

export function passkeySaveState(
  record: PasskeyDeviceRecord,
  device: PasskeyDeviceSecrets,
  secret: PasskeySecret,
): PasskeySaveState {
  if (
    !device.walletId ||
    !(device.nostrPublicKey ?? device.extensionKey) ||
    (secret === "nostr-key" && !device.nostrPublicKey)
  )
    return "hidden";
  if (record.pending) {
    if (record.pending.credentialId === null || !matches(record.pending, device)) return "hidden";
    return record.pending.writeAttempted ? "unverified" : "pending";
  }
  return record.passkeys.some(
    (entry) =>
      !entry.deletionPending && sameAccount(entry, device) && (secret === "seed" || entry.hasNsec),
  )
    ? "saved"
    : "save";
}

/**
 * `user.name` and the list label: "bitCaster", the short `npub` and the short
 * wallet id of this device, and the UTC day, so that the passkey picker tells
 * two bitCaster passkeys apart.
 */
export function passkeyUserName(device: PasskeyDeviceSecrets, nowMs: number): string {
  const parts = ["bitCaster"];
  const key = device.nostrPublicKey ?? device.extensionKey;
  if (key) {
    const npub = nip19.npubEncode(key);
    parts.push(`${npub.slice(0, 12)}…${npub.slice(-4)}`);
  }
  if (device.walletId !== null) parts.push(device.walletId.slice(0, 8));
  parts.push(new Date(nowMs).toISOString().slice(0, 10));
  return parts.join(" ");
}

/** Keep the derived keys only for the duration of this action. */
export async function withPasskeySnapshot<T>(
  runtime: PasskeyRuntime,
  prfOutput: Uint8Array,
  action: (store: PasskeySnapshotStore) => Promise<T>,
): Promise<T> {
  let keys;
  try {
    keys = derivePasskeySnapshotKeys(prfOutput, runtime.realm);
  } finally {
    prfOutput.fill(0);
  }
  try {
    return await action(new PasskeySnapshotStore({ ...runtime.store, keys }));
  } finally {
    keys.encryptionKey.fill(0);
    keys.locatorSecretKey.fill(0);
  }
}

export function snapshotSecrets(shown: PasskeyShownSecrets): PasskeySnapshotSecrets {
  const words = seedWords(shown.mnemonic);
  const identity = shown.nostrSignerMode === "nsec" ? resolveNsecIdentity(shown.nsecSecret) : null;
  const nostrPublicKey = identity?.publicKey ?? shown.extensionKey;
  if (!nostrPublicKey || !words || (shown.nostrSignerMode === "nsec" && !identity)) {
    throw new PasskeyActionError("no-secret");
  }
  return {
    nostrPublicKey,
    recoveryEntropy: mnemonicToEntropy(words.join(" "), wordlist),
    nostrSecretKey: identity ? hexToBytes(identity.privateKeyHex) : null,
  };
}

export function zeroSecrets(secrets: PasskeySnapshotSecrets): void {
  secrets.recoveryEntropy.fill(0);
  secrets.nostrSecretKey?.fill(0);
}

/** Start create() in the click task. A missing creation PRF leaves setup pending for another click. */
export async function startPasskeyEnrollment(
  account?: ReturnType<typeof preparePasskeyAccount>,
): Promise<void> {
  const runtime = requireRuntime();
  const shown = account ?? passkeyShownSecrets();
  const device = passkeyDeviceSecrets(shown);
  if (!device.walletId) throw new PasskeyActionError("no-secret");
  if (readPasskeyRecord().pending) throw new PasskeyActionError("changed");
  const now = runtime.store.nowMs?.() ?? Date.now();
  const label = passkeyUserName(device, now);
  const secrets = snapshotSecrets(shown);
  let release: (() => void) | undefined;
  try {
    // Another tab that creates a passkey now would replace this one at the provider.
    const reservation = reservePasskeyEnrollment(now);
    if (reservation === null) throw new SecretWriterLockBusyError();
    release = reservation.release;
    // Read again: a tab that released just before this reservation can have saved a passkey.
    const record = readPasskeyRecord();
    if (record.pending) throw new PasskeyActionError("changed");
    const registration = runtime.ceremonies.create({
      userName: label,
      secrets,
      excludeCredentialIds: record.passkeys
        .filter((entry) => matches(entry, device))
        .map((entry) => hexToBytes(entry.credentialId)),
      signal: reservation.signal,
    });
    // Start storage work only after create(). Keep the account even when the prompt closes.
    const [created, installed] = await Promise.allSettled([registration, account?.install()]);
    if (created.status === "rejected") throw created.reason;
    const { credentialId, backupEligible, prfOutput } = created.value;
    const pending: PasskeyPendingRecord = {
      realm: runtime.realm,
      credentialId: bytesToHex(credentialId),
      label,
      backupEligible,
      createdAtSeconds: Math.floor(now / 1000),
      walletId: device.walletId,
      nostrPublicKey: secrets.nostrPublicKey,
      hasNsec: !!secrets.nostrSecretKey,
      writeAttempted: false,
    };
    let recorded = false;
    try {
      if (installed.status === "rejected") throw installed.reason;
      if (installed.value && !installed.value.ok) throw new PasskeyActionError("changed");
      await withSecretWriterLock(async () => {
        await requireShown(shown);
        const current = readPasskeyRecord();
        if (
          // After the page went away, another tab can have replaced this passkey.
          reservation.signal.aborted ||
          useWalletStore.getState().pairedPubkey !== pending.nostrPublicKey ||
          current.pending ||
          JSON.stringify(current.passkeys) !== JSON.stringify(record.passkeys)
        ) {
          throw new PasskeyActionError("changed");
        }
        writePasskeyRecord({ ...current, pending });
        recorded = true;
        if (prfOutput) await saveSnapshot(runtime, prfOutput, pending, secrets);
      });
    } catch (error) {
      if (!recorded) void runtime.ceremonies.signalUnknown(credentialId);
      throw error;
    } finally {
      prfOutput?.fill(0);
    }
  } finally {
    release?.();
    zeroSecrets(secrets);
  }
}

/** A fresh, bound assertion resumes either a pending prompt or an uncertain write. */
export async function confirmPasskeyEnrollment(): Promise<void> {
  const runtime = requireRuntime();
  const shown = passkeyShownSecrets();
  const { pending } = readPasskeyRecord();
  if (!pending || pending.credentialId === null || !matches(pending, passkeyDeviceSecrets(shown))) {
    throw new PasskeyActionError("changed");
  }
  const { prfOutput } = await runtime.ceremonies.get({
    credentialId: hexToBytes(pending.credentialId),
  });
  try {
    await withSecretWriterLock(async () => {
      await requireShown(shown);
      const secrets = snapshotSecrets(shown);
      try {
        await saveSnapshot(runtime, prfOutput, pending, secrets);
      } finally {
        zeroSecrets(secrets);
      }
    });
  } finally {
    prfOutput.fill(0);
  }
}

/** Under the writer lock. SDK save checks for a previous commit before any PUT. */
async function saveSnapshot(
  runtime: PasskeyRuntime,
  prfOutput: Uint8Array,
  pending: PasskeyPendingRecord,
  secrets: PasskeySnapshotSecrets,
) {
  const record = readPasskeyRecord();
  if (
    useWalletStore.getState().pairedPubkey !== pending.nostrPublicKey ||
    JSON.stringify(record.pending) !== JSON.stringify(pending)
  ) {
    throw new PasskeyActionError("changed");
  }
  const { writeAttempted, ...entry } = pending;
  const result = await withPasskeySnapshot(runtime, prfOutput, (store) =>
    store.save({ ...secrets, createdAtSeconds: entry.createdAtSeconds }, () => {
      if (!writeAttempted) {
        useWalletStore.setState({ snapshotAttempted: true });
        writePasskeyRecord({ ...record, pending: { ...pending, writeAttempted: true } });
      }
    }),
  );
  if (result.status !== "verified") {
    throw new PasskeyActionError(
      result.status === "absent" && result.version === 0 ? "unverified" : "conflict",
    );
  }
  writePasskeyRecord({ passkeys: [...record.passkeys, entry], pending: null });
}

export async function discardPasskeyEnrollment(credentialId: string | null): Promise<void> {
  await withSecretWriterLock(async () => {
    const record = readPasskeyRecord();
    if (record.pending?.credentialId !== credentialId) throw new PasskeyActionError("changed");
    writePasskeyRecord({ ...record, pending: null });
    if (credentialId !== null && !record.pending.writeAttempted) {
      void browserPasskeyRuntime()?.ceremonies.signalUnknown(hexToBytes(credentialId));
    }
  });
}

export async function removePasskey(credentialId: string): Promise<void> {
  const runtime = requireRuntime();
  const shown = passkeyShownSecrets();
  const { prfOutput } = await runtime.ceremonies.get({ credentialId: hexToBytes(credentialId) });
  await withPasskeySnapshot(runtime, prfOutput, (store) =>
    withSecretWriterLock(async () => {
      await requireShown(shown);
      const record = readPasskeyRecord();
      const entry = record.passkeys.find((entry) => entry.credentialId === credentialId);

      if (
        record.pending?.credentialId === null ||
        !entry ||
        !sameAccount(entry, passkeyDeviceSecrets(shown))
      ) {
        throw new PasskeyActionError("changed");
      }
      writePasskeyRecord({
        ...record,
        passkeys: record.passkeys.map((item) =>
          item === entry ? { ...item, deletionPending: true } : item,
        ),
      });
      if ((await store.remove()).status === "conflict") throw new PasskeyActionError("conflict");
      writePasskeyRecord({ ...record, passkeys: record.passkeys.filter((item) => item !== entry) });
    }),
  );
}

/**
 * Reject even a change to an empty identity. Another tab may have logged
 * out while the provider prompt was open.
 */
export async function requireShown(shown: PasskeyShownSecrets): Promise<void> {
  const identityChanged = await reloadStoredIdentity();
  await syncStoredSeed();
  const current = passkeyShownSecrets();
  if (
    identityChanged ||
    current.nostrSignerMode !== shown.nostrSignerMode ||
    current.nsecSecret !== shown.nsecSecret ||
    current.extensionKey !== (shown.extensionKey ?? null) ||
    current.mnemonic !== shown.mnemonic
  ) {
    throw new PasskeyActionError("changed");
  }
}

function seedWords(mnemonic: string): string[] | null {
  const words = mnemonic.trim().split(/\s+/).filter(Boolean);
  return words.length > 0 && bip39.validate(words) ? words : null;
}

export function requireRuntime(): PasskeyRuntime {
  const runtime = browserPasskeyRuntime();
  if (runtime === null) throw new PasskeyCeremonyError("not-supported");
  return runtime;
}
