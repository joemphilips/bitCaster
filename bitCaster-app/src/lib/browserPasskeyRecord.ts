import { holdsSecretWriterLock } from "./secretWriterLock";
import {
  isRecoveryIndexRealm,
  type RecoveryIndexRealm,
} from "@bitcaster/client-sdk/recoveryIndexEngine";

export const PASSKEY_RECORD_STORAGE_KEY = "bitcaster-passkey-snapshots";
const RECORD_FORMAT = 1;

/** Public metadata only. Each credential has an independent snapshot. */
export interface PasskeyRecordEntry {
  readonly realm: RecoveryIndexRealm;
  readonly credentialId: string;
  readonly label: string;
  readonly createdAtSeconds: number;
  readonly backupEligible: boolean;
  readonly walletId: string;
  readonly nostrPublicKey: string;
  readonly hasNsec: boolean;
  readonly deletionPending?: true;
}

export interface PasskeyPendingRecord extends PasskeyRecordEntry {
  /** Once set, abandonment cannot rule out a committed snapshot. */
  readonly writeAttempted: boolean;
}

export interface PasskeyDeviceRecord {
  readonly passkeys: readonly PasskeyRecordEntry[];
  /** A null credential ID blocks removal until explicit discard of unreadable metadata. */
  readonly pending: PasskeyPendingRecord | typeof UNREADABLE | null;
}

const EMPTY: PasskeyDeviceRecord = { passkeys: [], pending: null };
const UNREADABLE = { credentialId: null, writeAttempted: null } as const;
const listeners = new Set<() => void>();

/** Read storage on every action so that a stale tab sees changes by another tab. */
export function readPasskeyRecord(): PasskeyDeviceRecord {
  let value: unknown;
  try {
    const raw = globalThis.localStorage.getItem(PASSKEY_RECORD_STORAGE_KEY);
    if (raw === null) return EMPTY;
    value = JSON.parse(raw);
  } catch {
    return { passkeys: [], pending: UNREADABLE };
  }
  if (!isObject(value) || value.v !== RECORD_FORMAT) return { passkeys: [], pending: UNREADABLE };
  const { passkeys, pending } = value;
  const entries = Array.isArray(passkeys) ? passkeys.filter(isEntry) : [];
  if (Array.isArray(passkeys) && entries.length === passkeys.length) {
    if (pending === null) return { passkeys: entries, pending };
    if (isObject(pending) && typeof pending.writeAttempted === "boolean" && isEntry(pending)) {
      return { passkeys: entries, pending: { ...pending, writeAttempted: pending.writeAttempted } };
    }
  }
  return { passkeys: entries, pending: UNREADABLE };
}

export function writePasskeyRecord(record: PasskeyDeviceRecord): void {
  requireLock();
  if (record.pending?.credentialId === null) throw new Error("Unreadable passkey record");
  globalThis.localStorage.setItem(
    PASSKEY_RECORD_STORAGE_KEY,
    JSON.stringify({ v: RECORD_FORMAT, ...record }),
  );
  notify();
}

/** Forget verified metadata on account removal. Only explicit discard abandons setup. */
export function dropPasskeyBackup(): void {
  requireLock();
  const { pending } = readPasskeyRecord();
  if (pending?.credentialId === null) return;
  if (pending) return writePasskeyRecord({ passkeys: [], pending });
  globalThis.localStorage.removeItem(PASSKEY_RECORD_STORAGE_KEY);
  notify();
}

/** Drop obsolete records without reading any legacy key. */
export function removeReleaseEightPasskeyList(): void {
  try {
    globalThis.localStorage.removeItem("bitcaster-passkeys");
    globalThis.localStorage.removeItem("bitcaster-passkey-vault");
  } catch {
    // A browser without site storage has no list.
  }
}

export function passkeyRecordViewSnapshot(): string {
  return JSON.stringify(readPasskeyRecord());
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

function isEntry(value: unknown): value is PasskeyRecordEntry {
  return (
    isObject(value) &&
    typeof value.realm === "string" &&
    isRecoveryIndexRealm(value.realm) &&
    isCredentialId(value.credentialId) &&
    typeof value.label === "string" &&
    typeof value.createdAtSeconds === "number" &&
    Number.isSafeInteger(value.createdAtSeconds) &&
    value.createdAtSeconds >= 0 &&
    value.createdAtSeconds <= 8_640_000_000_000 &&
    typeof value.backupEligible === "boolean" &&
    isKey(value.nostrPublicKey) &&
    typeof value.hasNsec === "boolean" &&
    (value.deletionPending === undefined || value.deletionPending === true) &&
    isKey(value.walletId)
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isKey(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function isCredentialId(value: unknown): value is string {
  return typeof value === "string" && /^(?:[0-9a-f]{2}){1,1023}$/.test(value);
}
