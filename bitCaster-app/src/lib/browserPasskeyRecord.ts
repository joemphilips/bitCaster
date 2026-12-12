import { hexToBytes } from "@noble/hashes/utils.js";
import { PASSKEY_VAULT_PASSKEYS_MAX } from "@bitcaster/client-sdk/passkeyVault";
import { browserPasskeyRuntime } from "./browserPasskeyRuntime";
import { holdsSecretWriterLock } from "./secretWriterLock";

/**
 * The device record of the ADR-058 passkey backup in localStorage: the vault
 * key and the vault version of the current vault, its passkey list, and a
 * pending enrollment. The vault key is a secret, so each write goes through
 * the secret writer lock. Each read parses storage again, so that this tab
 * never acts on a record that another tab replaced.
 */

export const PASSKEY_RECORD_STORAGE_KEY = "bitcaster-passkey-vault";
/** The passkey list of the release 8 design (ADR-058 decision 10). */
const RELEASE_8_PASSKEY_LIST_STORAGE_KEY = "bitcaster-passkeys";
const RECORD_FORMAT = 1;

/** One passkey of the vault. It holds no secret. */
export interface PasskeyRecordEntry {
  /** The credential id in lowercase hexadecimal. */
  readonly credentialId: string;
  readonly label: string;
  /** The day that the passkey joined the vault, in UTC days since 1970-01-01. */
  readonly day: number;
  readonly backupEligible: boolean;
}

/** The vault of this device. Each secret that the vault holds is a secret of this device. */
export interface PasskeyVaultRecord {
  /** The vault key in lowercase hexadecimal. */
  readonly key: string;
  /** The store version of the last vault write or read. A vault record exists only after a write. */
  readonly version: number;
  readonly passkeys: readonly PasskeyRecordEntry[];
  /** The public key of the Nostr secret key in the vault, or null. */
  readonly nostrPublicKey: string | null;
  /** The wallet id of the seed in the vault, or null. */
  readonly walletId: string | null;
}

/** An enrollment after `create()`, until its confirmation or a drop (ADR-058 decision 7). */
export interface PasskeyPendingRecord {
  readonly credentialId: string;
  readonly label: string;
  /** The vault locator public key of the target vault. */
  readonly vaultLocator: string;
  /**
   * The new vault of a first passkey, or null when the target is the vault of
   * the device. `version` is 0 until the first vault write.
   */
  readonly newVault: { readonly key: string; readonly version: number } | null;
  /** A wrap write started, so a wrap document can name this passkey. */
  readonly wrapAttempted: boolean;
  /** The public key of the Nostr secret key that the user agreed to save, or null. */
  readonly nostrPublicKey: string | null;
  /** The wallet id of the seed that the user agreed to save, or null. */
  readonly walletId: string | null;
}

export interface PasskeyDeviceRecord {
  readonly vault: PasskeyVaultRecord | null;
  readonly pending: PasskeyPendingRecord | null;
}

/** The part of the record that a view can show. It holds no vault key. */
export interface PasskeyRecordView {
  readonly vault: Omit<PasskeyVaultRecord, "key" | "version"> | null;
  readonly pending: Pick<
    PasskeyPendingRecord,
    "credentialId" | "label" | "wrapAttempted" | "nostrPublicKey" | "walletId"
  > | null;
}

const EMPTY: PasskeyDeviceRecord = Object.freeze({ vault: null, pending: null });
const listeners = new Set<() => void>();

/**
 * The stored record. A part that does not parse is absent. A vault or a new
 * vault without a valid version is absent too: a lost version must never
 * make a written vault look new.
 */
export function readPasskeyRecord(): PasskeyDeviceRecord {
  let value: unknown;
  try {
    value = JSON.parse(globalThis.localStorage.getItem(PASSKEY_RECORD_STORAGE_KEY) ?? "null");
  } catch {
    return EMPTY;
  }
  if (!isObject(value) || value.v !== RECORD_FORMAT) return EMPTY;
  return { vault: parseVault(value.vault), pending: parsePending(value.pending) };
}

/** Store the record. The caller holds the secret writer lock. */
export function writePasskeyRecord(record: PasskeyDeviceRecord): void {
  requireLock();
  globalThis.localStorage.setItem(
    PASSKEY_RECORD_STORAGE_KEY,
    JSON.stringify({ v: RECORD_FORMAT, vault: record.vault, pending: record.pending }),
  );
  notify();
}

/**
 * A secret replacement (a logout, a key change, a seed handoff) drops the
 * vault key, the list, and a pending enrollment of this device. The old
 * vault keeps the old secrets. A pending passkey opens no backup of the new
 * secrets, so the provider gets the unknown-credential signal. The caller
 * holds the secret writer lock.
 */
export function dropPasskeyBackup(): void {
  requireLock();
  if (globalThis.localStorage.getItem(PASSKEY_RECORD_STORAGE_KEY) === null) return;
  const { pending } = readPasskeyRecord();
  globalThis.localStorage.removeItem(PASSKEY_RECORD_STORAGE_KEY);
  notify();
  if (pending !== null) {
    void browserPasskeyRuntime()?.ceremonies.signalUnknown(hexToBytes(pending.credentialId));
  }
}

/** Delete the release 8 passkey list at load. Release 9 never reads it. */
export function removeReleaseEightPasskeyList(): void {
  try {
    globalThis.localStorage.removeItem(RELEASE_8_PASSKEY_LIST_STORAGE_KEY);
  } catch {
    // A browser without site storage has no list.
  }
}

/** The view of the stored record as text, so that two equal views compare equal. */
export function passkeyRecordViewSnapshot(): string {
  const { vault, pending } = readPasskeyRecord();
  const view: PasskeyRecordView = {
    vault:
      vault === null
        ? null
        : {
            passkeys: vault.passkeys,
            nostrPublicKey: vault.nostrPublicKey,
            walletId: vault.walletId,
          },
    pending:
      pending === null
        ? null
        : {
            credentialId: pending.credentialId,
            label: pending.label,
            wrapAttempted: pending.wrapAttempted,
            nostrPublicKey: pending.nostrPublicKey,
            walletId: pending.walletId,
          },
  };
  return JSON.stringify(view);
}

/** Call `listener` after each change of the record, also by another tab. */
export function subscribePasskeyRecord(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === PASSKEY_RECORD_STORAGE_KEY || event.key === null) listener();
  };
  listeners.add(listener);
  globalThis.addEventListener?.("storage", onStorage);
  return () => {
    listeners.delete(listener);
    globalThis.removeEventListener?.("storage", onStorage);
  };
}

function notify(): void {
  for (const listener of [...listeners]) listener();
}

function requireLock(): void {
  if (!holdsSecretWriterLock()) {
    throw new Error("A passkey record write needs the secret writer lock.");
  }
}

function parseVault(value: unknown): PasskeyVaultRecord | null {
  if (!isObject(value) || !isKey(value.key) || !isVersion(value.version, 1)) return null;
  const { nostrPublicKey, walletId, passkeys } = value;
  if (!isOptionalKey(nostrPublicKey) || !isOptionalKey(walletId)) return null;
  if (nostrPublicKey === null && walletId === null) return null;
  if (!Array.isArray(passkeys) || passkeys.length < 1) return null;
  if (passkeys.length > PASSKEY_VAULT_PASSKEYS_MAX || !passkeys.every(isEntry)) return null;
  return { key: value.key, version: value.version, passkeys, nostrPublicKey, walletId };
}

function parsePending(value: unknown): PasskeyPendingRecord | null {
  if (!isObject(value) || !isCredentialId(value.credentialId) || !isKey(value.vaultLocator)) {
    return null;
  }
  const { label, newVault, wrapAttempted, nostrPublicKey, walletId } = value;
  if (typeof label !== "string" || typeof wrapAttempted !== "boolean") return null;
  if (!isOptionalKey(nostrPublicKey) || !isOptionalKey(walletId)) return null;
  if (nostrPublicKey === null && walletId === null) return null;
  let target: PasskeyPendingRecord["newVault"] = null;
  if (newVault !== null) {
    if (!isObject(newVault) || !isKey(newVault.key) || !isVersion(newVault.version, 0)) {
      return null;
    }
    target = { key: newVault.key, version: newVault.version };
  }
  return {
    credentialId: value.credentialId,
    label,
    vaultLocator: value.vaultLocator,
    newVault: target,
    wrapAttempted,
    nostrPublicKey,
    walletId,
  };
}

function isEntry(value: unknown): value is PasskeyRecordEntry {
  return (
    isObject(value) &&
    isCredentialId(value.credentialId) &&
    typeof value.label === "string" &&
    isVersion(value.day, 0) &&
    typeof value.backupEligible === "boolean"
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isKey(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function isOptionalKey(value: unknown): value is string | null {
  return value === null || isKey(value);
}

function isCredentialId(value: unknown): value is string {
  return typeof value === "string" && /^(?:[0-9a-f]{2}){1,1023}$/.test(value);
}

function isVersion(value: unknown, min: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min;
}
