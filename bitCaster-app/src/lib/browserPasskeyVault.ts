import { bytesToHex, equalBytes, hexToBytes } from "@noble/curves/utils.js";
import { mnemonicToEntropy } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { nip19 } from "nostr-tools";
import {
  createPasskeyVaultKey,
  derivePasskeyVaultKeys,
  type PasskeyVaultContent,
  type PasskeyVaultEntry,
  type PasskeyVaultKeys,
} from "@bitcaster/client-sdk/passkeyVault";
import {
  PasskeyVaultStore,
  PasskeyWrapStore,
  type PasskeyVaultChange,
  type PasskeyVaultState,
} from "@bitcaster/client-sdk/passkeyVaultStore";
import { RecoveryIndexEngineError } from "@bitcaster/client-sdk/recoveryIndexEngine";
import { useSettingsStore } from "@/stores/settings";
import { useWalletStore } from "@/stores/wallet";
import * as bip39 from "./bip39";
import {
  PasskeyActionError,
  PasskeyCeremonyError,
  zeroPasskeyWrapKeys,
  type PasskeyAssertion,
} from "./browserPasskey";
import {
  readPasskeyRecord,
  writePasskeyRecord,
  type PasskeyDeviceRecord,
  type PasskeyPendingRecord,
  type PasskeyRecordView,
  type PasskeyVaultRecord,
} from "./browserPasskeyRecord";
import { browserPasskeyRuntime, type PasskeyRuntime } from "./browserPasskeyRuntime";
import { browserWalletIdFromMnemonic } from "./browserWalletProfile";
import { resolveNsecIdentity } from "./nsecIdentity";
import { syncStoredSecrets, withSecretWriterLock } from "./secretWriterLock";

/**
 * Passkey enrollment and growth of ADR-058 decision 7. Each save button
 * saves one secret: the user agrees to each secret that leaves the device
 * (Q15m). The vault binds only the secrets that it holds, so a save never
 * needs the public key of a NIP-07 signer. Each ceremony runs in the click
 * task. Each record write and each document write runs under the secret
 * writer lock, so no secret writer of another tab runs between them. Each
 * action zeroes its wrap keys and vault key bytes when it ends.
 */

export type PasskeySecret = "nostr-key" | "seed";

/** The identities of the local secrets. A NIP-07 signer keeps no secret key on the device. */
export interface PasskeyDeviceSecrets {
  readonly nostrPublicKey: string | null;
  readonly walletId: string | null;
}

/** The secrets that the user saw at the click. */
export interface PasskeyShownSecrets {
  readonly nostrSignerMode: string;
  readonly nsecSecret: string | null;
  readonly mnemonic: string;
}

/**
 * The control of one secret: `hidden` with no such secret, `save` for a first
 * passkey, `grow` to add the secret to the vault, `confirm` for a pending
 * enrollment, and `saved` when the vault holds the secret.
 */
export type PasskeySaveState = "hidden" | "save" | "grow" | "confirm" | "saved";

/** The pending passkey targets another vault than the vault of this device. */
export class PasskeyTargetChangedError extends PasskeyActionError {
  constructor() {
    super("changed");
    this.name = "PasskeyTargetChangedError";
  }
}

const DAY_MS = 86_400_000;

export function passkeyShownSecrets(): PasskeyShownSecrets {
  const settings = useSettingsStore.getState();
  return {
    nostrSignerMode: settings.nostrSignerMode,
    nsecSecret: settings.nsecSecret,
    mnemonic: useWalletStore.getState().mnemonic,
  };
}

export function passkeyDeviceSecrets(shown: PasskeyShownSecrets): PasskeyDeviceSecrets {
  return {
    nostrPublicKey: passkeyNostrPublicKey(shown.nostrSignerMode, shown.nsecSecret),
    walletId: passkeyWalletId(shown.mnemonic),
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

export function passkeySaveState(
  view: PasskeyRecordView,
  device: PasskeyDeviceSecrets,
  secret: PasskeySecret,
): PasskeySaveState {
  const own = identityOf(device, secret);
  if (own === null) return "hidden";
  const pending = bound(view.pending, device);
  if (pending !== null && identityOf(pending, secret) === own) return "confirm";
  const vault = bound(view.vault, device);
  if (vault !== null && identityOf(vault, secret) === own) return "saved";
  // Q15m: the user agreed to the secrets of the pending enrollment only. This
  // secret gets its own save after the confirmation.
  if (pending !== null) return "hidden";
  return vault === null ? "save" : "grow";
}

/**
 * `user.name` and the list label: "bitCaster", the short `npub` and the short
 * wallet id of this device, and the UTC day, so that the passkey picker tells
 * two bitCaster passkeys apart.
 */
export function passkeyUserName(device: PasskeyDeviceSecrets, nowMs: number): string {
  const parts = ["bitCaster"];
  if (device.nostrPublicKey !== null) {
    const npub = nip19.npubEncode(device.nostrPublicKey);
    parts.push(`${npub.slice(0, 12)}…${npub.slice(-4)}`);
  }
  if (device.walletId !== null) parts.push(device.walletId.slice(0, 8));
  parts.push(new Date(nowMs).toISOString().slice(0, 10));
  return parts.join(" ");
}

/**
 * Enrollment step 1: `create()` in the click task, then the pending
 * enrollment. A first passkey gets a new vault key. With a vault on this
 * device, the passkey joins that vault.
 */
export function startPasskeyEnrollment(secret: PasskeySecret): Promise<void> {
  try {
    const runtime = requireRuntime();
    const shown = passkeyShownSecrets();
    const device = passkeyDeviceSecrets(shown);
    if (identityOf(device, secret) === null) throw new PasskeyActionError("no-secret");
    const vault = bound(readPasskeyRecord().vault, device);
    const label = passkeyUserName(device, nowMs(runtime));
    const created = runtime.ceremonies.create({
      userName: label,
      excludeCredentialIds: (vault?.passkeys ?? []).map(({ credentialId }) =>
        hexToBytes(credentialId),
      ),
    });
    const start = {
      shown,
      device,
      label,
      agreed: agreedSecret(device, secret),
      vaultLocator: vault === null ? null : vaultLocator(runtime, vault.key),
    };
    return storePending(runtime, created, start);
  } catch (error) {
    return Promise.reject(error);
  }
}

/**
 * Enrollment steps 2 to 4: the `get()` bound to the pending passkey in the
 * click task, then the wrap write, the vault write, and the read-back. The
 * vault gets only the secrets that the user agreed to at `create()`. A
 * failure keeps the pending enrollment.
 */
export function confirmPasskeyEnrollment(): Promise<void> {
  try {
    const runtime = requireRuntime();
    const shown = passkeyShownSecrets();
    const pending = readPasskeyRecord().pending;
    if (pending === null) throw new PasskeyActionError("changed");
    const credentialId = hexToBytes(pending.credentialId);
    const asserted = runtime.ceremonies.get({ credentialId });
    return finishConfirmation(runtime, asserted, { shown, credentialId: pending.credentialId });
  } catch (error) {
    return Promise.reject(error);
  }
}

/** Growth (Q15m): add one secret to the vault of this device with the vault key, and no ceremony. */
export function growPasskeyVault(secret: PasskeySecret): Promise<void> {
  try {
    const runtime = requireRuntime();
    const shown = passkeyShownSecrets();
    return withSecretWriterLock(() => growInLock(runtime, shown, secret));
  } catch (error) {
    return Promise.reject(error);
  }
}

interface EnrollmentStart {
  readonly shown: PasskeyShownSecrets;
  readonly device: PasskeyDeviceSecrets;
  readonly label: string;
  readonly agreed: PasskeyDeviceSecrets;
  readonly vaultLocator: string | null;
}

async function storePending(
  runtime: PasskeyRuntime,
  created: Promise<{ readonly credentialId: Uint8Array }>,
  start: EnrollmentStart,
): Promise<void> {
  const { credentialId } = await created;
  try {
    await withSecretWriterLock(async () => {
      await requireShown(start.shown);
      const record = readPasskeyRecord();
      if (bound(record.pending, start.device) !== null) throw new PasskeyActionError("changed");
      const vault = bound(record.vault, start.device);
      const target = vault === null ? null : vaultLocator(runtime, vault.key);
      if (target !== start.vaultLocator) throw new PasskeyActionError("changed");
      const newVault = vault === null ? createVault(runtime) : null;
      writePasskeyRecord({
        // A vault of other secrets is no vault of this device.
        vault,
        pending: {
          credentialId: bytesToHex(credentialId),
          label: start.label,
          vaultLocator: newVault?.locator ?? target!,
          newVault: newVault === null ? null : { key: newVault.key, version: 0 },
          wrapAttempted: false,
          ...start.agreed,
        },
      });
      // A pending passkey of other secrets opens no backup of this device.
      if (record.pending !== null) signalUnknown(runtime, record.pending.credentialId);
    });
  } catch (error) {
    // No document names the new passkey.
    void runtime.ceremonies.signalUnknown(credentialId);
    throw error;
  }
}

interface ConfirmationClick {
  readonly shown: PasskeyShownSecrets;
  readonly credentialId: string;
}

async function finishConfirmation(
  runtime: PasskeyRuntime,
  asserted: Promise<PasskeyAssertion>,
  click: ConfirmationClick,
): Promise<void> {
  let assertion: PasskeyAssertion;
  try {
    assertion = await asserted;
  } catch (error) {
    // ADR-058 decision 9: without PRF, the app writes nothing and signals the passkey.
    if (error instanceof PasskeyCeremonyError && error.kind === "no-prf") {
      signalUnknown(runtime, click.credentialId);
    }
    throw error;
  }
  try {
    await withSecretWriterLock(() => confirmInLock(runtime, assertion, click));
  } finally {
    zeroPasskeyWrapKeys(assertion.wrapKeys);
  }
}

async function confirmInLock(
  runtime: PasskeyRuntime,
  assertion: PasskeyAssertion,
  click: ConfirmationClick,
): Promise<void> {
  await requireShown(click.shown);
  const device = passkeyDeviceSecrets(click.shown);
  const record = readPasskeyRecord();
  let pending = record.pending;
  if (pending?.credentialId !== click.credentialId || bound(pending, device) === null) {
    throw new PasskeyActionError("changed");
  }
  let target = confirmationTarget(runtime, record, pending, device);
  if (target === null || (await isAbsent(runtime, target))) {
    // ADR-058 decision 5: a vault of the device that is absent or a tombstone
    // gets no write. The confirmation starts a new vault before any write.
    pending = withNewVault(runtime, pending);
    target = pending.newVault!;
    writePasskeyRecord({ vault: null, pending });
  }
  if (!pending.wrapAttempted) {
    pending = { ...pending, wrapAttempted: true };
    writePasskeyRecord({ ...readPasskeyRecord(), pending });
  }
  const vaultKey = hexToBytes(target.key);
  const keys = derivePasskeyVaultKeys(vaultKey, runtime.realm);
  const secrets = deviceSecretBytes(click.shown);
  try {
    const wrap = new PasskeyWrapStore({ ...runtime.store, keys: assertion.wrapKeys });
    const wrapped = await wrap.put(vaultKey);
    if (wrapped.status === "conflict") throw new PasskeyActionError("conflict");
    const vault = new PasskeyVaultStore({
      ...runtime.store,
      keys,
      vault: vaultState(target.version),
    });
    const entry: PasskeyVaultEntry = {
      credentialId: hexToBytes(pending.credentialId),
      label: pending.label,
      day: Math.floor(nowMs(runtime) / DAY_MS),
      backupEligible: assertion.backupEligible,
    };
    const updated = await vault.update(vaultChange({ runtime, secrets, add: pending, entry }));
    switch (updated.status) {
      case "absent":
        // A delete came after the read. The next confirmation starts a new vault.
        writePasskeyRecord({ vault: null, pending: withNewVault(runtime, pending) });
        throw new PasskeyActionError("conflict");
      case "conflict":
        throw new PasskeyActionError("conflict");
      case "written":
      case "unchanged":
        break;
      default:
        return assertNever(updated);
    }
    if (pending.newVault?.version === 0) {
      // A lost row must never make this written vault look new.
      pending = { ...pending, newVault: { key: target.key, version: updated.version } };
      writePasskeyRecord({ ...readPasskeyRecord(), pending });
    }
    const content = await readBack(wrap, vault, vaultKey, entry, updated.content);
    writePasskeyRecord({
      // The record claims only the content that this device checked, not a later write of another device.
      vault: vaultRecord(target.key, content.version, updated.content, device),
      pending: null,
    });
  } finally {
    vaultKey.fill(0);
    zeroVaultKeys(keys);
  }
}

/** The target vault of the pending enrollment, or null when the absent-vault rule dropped it. */
function confirmationTarget(
  runtime: PasskeyRuntime,
  record: PasskeyDeviceRecord,
  pending: PasskeyPendingRecord,
  device: PasskeyDeviceSecrets,
): { readonly key: string; readonly version: number } | null {
  if (pending.newVault !== null) {
    if (
      record.vault !== null ||
      vaultLocator(runtime, pending.newVault.key) !== pending.vaultLocator
    ) {
      throw new PasskeyTargetChangedError();
    }
    return pending.newVault;
  }
  if (record.vault === null) return null;
  const vault = bound(record.vault, device);
  if (vault === null || vaultLocator(runtime, vault.key) !== pending.vaultLocator) {
    throw new PasskeyTargetChangedError();
  }
  return vault;
}

/** The vault has no row after its first write, or it is a tombstone. */
async function isAbsent(
  runtime: PasskeyRuntime,
  target: { readonly key: string; readonly version: number },
): Promise<boolean> {
  const vaultKey = hexToBytes(target.key);
  const keys = derivePasskeyVaultKeys(vaultKey, runtime.realm);
  try {
    const store = new PasskeyVaultStore({
      ...runtime.store,
      keys,
      vault: vaultState(target.version),
    });
    const read = await store.read();
    return read.status !== "found" && (target.version > 0 || read.version > 0);
  } finally {
    vaultKey.fill(0);
    zeroVaultKeys(keys);
  }
}

/** Read both documents back and decrypt them before success (ADR-058 decision 7, step 4). */
async function readBack(
  wrap: PasskeyWrapStore,
  vault: PasskeyVaultStore,
  vaultKey: Uint8Array,
  entry: PasskeyVaultEntry,
  written: PasskeyVaultContent,
): Promise<{ readonly version: number; readonly content: PasskeyVaultContent }> {
  const wrapRead = await wrap.read();
  const wrapHolds = wrapRead.status === "found" && equalBytes(wrapRead.vaultKey, vaultKey);
  if (wrapRead.status === "found") wrapRead.vaultKey.fill(0);
  const vaultRead = await vault.read();
  if (
    !wrapHolds ||
    vaultRead.status !== "found" ||
    !vaultRead.content.passkeys.some(({ credentialId }) =>
      equalBytes(credentialId, entry.credentialId),
    ) ||
    !holdsSecret(vaultRead.content.nostrSecretKey, written.nostrSecretKey) ||
    !holdsSecret(vaultRead.content.recoveryEntropy, written.recoveryEntropy)
  ) {
    throw new RecoveryIndexEngineError("invalid-response");
  }
  return { version: vaultRead.version, content: vaultRead.content };
}

async function growInLock(
  runtime: PasskeyRuntime,
  shown: PasskeyShownSecrets,
  secret: PasskeySecret,
): Promise<void> {
  await requireShown(shown);
  const device = passkeyDeviceSecrets(shown);
  if (identityOf(device, secret) === null) throw new PasskeyActionError("no-secret");
  const record = readPasskeyRecord();
  const current = bound(record.vault, device);
  if (current === null) throw new PasskeyActionError("changed");
  const vaultKey = hexToBytes(current.key);
  const keys = derivePasskeyVaultKeys(vaultKey, runtime.realm);
  const secrets = deviceSecretBytes(shown);
  try {
    const store = new PasskeyVaultStore({
      ...runtime.store,
      keys,
      vault: vaultState(current.version),
    });
    const updated = await store.update(
      vaultChange({ runtime, secrets, add: agreedSecret(device, secret), entry: null }),
    );
    switch (updated.status) {
      case "absent":
        // ADR-058 decision 5: drop the vault key and the list, and write nothing to that vault.
        writePasskeyRecord({ ...record, vault: null });
        throw new PasskeyActionError("vault-unavailable");
      case "conflict":
        throw new PasskeyActionError("conflict");
      case "written":
      case "unchanged":
        writePasskeyRecord({
          ...record,
          vault: vaultRecord(current.key, updated.version, updated.content, device),
        });
        return;
      default:
        return assertNever(updated);
    }
  } finally {
    vaultKey.fill(0);
    zeroVaultKeys(keys);
  }
}

interface SecretBytes {
  readonly nostr: Uint8Array | null;
  readonly seed: Uint8Array | null;
}

/**
 * The vault change of a confirmation or a growth. It uses the stored content
 * that it gets, so a repeat after a 409 gives the same result: no write when
 * the vault already holds the change. A stored secret stays, and it must be
 * the secret of this device. A secret that the user agreed to save joins.
 */
function vaultChange(input: {
  readonly runtime: PasskeyRuntime;
  readonly secrets: SecretBytes;
  readonly add: PasskeyDeviceSecrets;
  readonly entry: PasskeyVaultEntry | null;
}): PasskeyVaultChange {
  return (current) => {
    const nostrSecretKey = keptSecret(
      current?.nostrSecretKey ?? null,
      input.secrets.nostr,
      input.add.nostrPublicKey !== null,
    );
    const recoveryEntropy = keptSecret(
      current?.recoveryEntropy ?? null,
      input.secrets.seed,
      input.add.walletId !== null,
    );
    const passkeys = current?.passkeys ?? [];
    const { entry } = input;
    const listed =
      entry === null ||
      passkeys.some(({ credentialId }) => equalBytes(credentialId, entry.credentialId));
    if (
      current !== null &&
      listed &&
      nostrSecretKey === current.nostrSecretKey &&
      recoveryEntropy === current.recoveryEntropy
    ) {
      return null;
    }
    return {
      nostrSecretKey,
      recoveryEntropy,
      writtenAtSeconds: Math.floor(nowMs(input.runtime) / 1000),
      passkeys: listed ? passkeys : [...passkeys, entry],
    };
  };
}

function keptSecret(
  stored: Uint8Array | null,
  device: Uint8Array | null,
  agreed: boolean,
): Uint8Array | null {
  if (stored !== null) {
    if (device === null || !equalBytes(stored, device))
      throw new PasskeyActionError("other-secret");
    return stored;
  }
  return agreed ? device : null;
}

function holdsSecret(stored: Uint8Array | null, written: Uint8Array | null): boolean {
  return written === null || (stored !== null && equalBytes(stored, written));
}

function vaultRecord(
  key: string,
  version: number,
  content: PasskeyVaultContent,
  device: PasskeyDeviceSecrets,
): PasskeyVaultRecord {
  return {
    key,
    version,
    passkeys: content.passkeys.map((entry) => ({
      credentialId: bytesToHex(entry.credentialId),
      label: entry.label,
      day: entry.day,
      backupEligible: entry.backupEligible,
    })),
    nostrPublicKey: content.nostrSecretKey === null ? null : device.nostrPublicKey,
    walletId: content.recoveryEntropy === null ? null : device.walletId,
  };
}

function withNewVault(
  runtime: PasskeyRuntime,
  pending: PasskeyPendingRecord,
): PasskeyPendingRecord {
  const vault = createVault(runtime);
  return { ...pending, vaultLocator: vault.locator, newVault: { key: vault.key, version: 0 } };
}

function createVault(runtime: PasskeyRuntime): { readonly key: string; readonly locator: string } {
  const key = createPasskeyVaultKey();
  try {
    return { key: bytesToHex(key), locator: vaultLocator(runtime, key) };
  } finally {
    key.fill(0);
  }
}

function vaultLocator(runtime: PasskeyRuntime, key: string | Uint8Array): string {
  const bytes = typeof key === "string" ? hexToBytes(key) : key;
  const keys = derivePasskeyVaultKeys(bytes, runtime.realm);
  zeroVaultKeys(keys);
  if (typeof key === "string") bytes.fill(0);
  return keys.locatorPublicKey;
}

/** The store state of ADR-058 decision 6: a vault key is new until its first vault write. */
function vaultState(version: number): PasskeyVaultState {
  return version === 0 ? "new" : "written";
}

/** The value, when each secret that it names is a secret of this device. */
function bound<T extends PasskeyDeviceSecrets>(
  value: T | null,
  device: PasskeyDeviceSecrets,
): T | null {
  if (value === null) return null;
  return (value.nostrPublicKey === null || value.nostrPublicKey === device.nostrPublicKey) &&
    (value.walletId === null || value.walletId === device.walletId)
    ? value
    : null;
}

function identityOf(value: PasskeyDeviceSecrets, secret: PasskeySecret): string | null {
  switch (secret) {
    case "nostr-key":
      return value.nostrPublicKey;
    case "seed":
      return value.walletId;
    default:
      return assertNever(secret);
  }
}

function agreedSecret(device: PasskeyDeviceSecrets, secret: PasskeySecret): PasskeyDeviceSecrets {
  return {
    nostrPublicKey: secret === "nostr-key" ? device.nostrPublicKey : null,
    walletId: secret === "seed" ? device.walletId : null,
  };
}

/**
 * The stored secrets and the secrets of this tab are still the secrets that
 * the user saw (P2 `syncStoredSecrets`). Another tab can have changed them
 * before the lock. Then this tab loads them, and the action writes nothing.
 */
async function requireShown(shown: PasskeyShownSecrets): Promise<void> {
  const nostr = await syncStoredSecrets(useSettingsStore, nostrSecrets, nostrSecrets(shown));
  const seed = await syncStoredSecrets(useWalletStore, seedSecret, seedSecret(shown));
  const current = passkeyShownSecrets();
  if (
    nostr === "changed" ||
    seed === "changed" ||
    nostrSecrets(current) !== nostrSecrets(shown) ||
    seedSecret(current) !== seedSecret(shown)
  ) {
    throw new PasskeyActionError("changed");
  }
}

function nostrSecrets(state: {
  readonly nostrSignerMode: string;
  readonly nsecSecret: string | null;
}) {
  return JSON.stringify([state.nostrSignerMode, state.nsecSecret]);
}

function seedSecret(state: { readonly mnemonic: string }): string {
  return state.mnemonic;
}

function deviceSecretBytes(shown: PasskeyShownSecrets): SecretBytes {
  const identity = shown.nostrSignerMode === "nsec" ? resolveNsecIdentity(shown.nsecSecret) : null;
  const words = seedWords(shown.mnemonic);
  return {
    nostr: identity === null ? null : hexToBytes(identity.privateKeyHex),
    seed: words === null ? null : mnemonicToEntropy(words.join(" "), wordlist),
  };
}

function seedWords(mnemonic: string): string[] | null {
  const words = mnemonic.trim().split(/\s+/).filter(Boolean);
  return words.length > 0 && bip39.validate(words) ? words : null;
}

function zeroVaultKeys(keys: PasskeyVaultKeys): void {
  keys.encryptionKey.fill(0);
  keys.locatorSecretKey.fill(0);
}

function signalUnknown(runtime: PasskeyRuntime, credentialId: string): void {
  void runtime.ceremonies.signalUnknown(hexToBytes(credentialId));
}

function requireRuntime(): PasskeyRuntime {
  const runtime = browserPasskeyRuntime();
  if (runtime === null) throw new PasskeyCeremonyError("not-supported");
  return runtime;
}

function nowMs(runtime: PasskeyRuntime): number {
  return runtime.store.nowMs?.() ?? Date.now();
}

function assertNever(value: never): never {
  throw new Error(`unhandled passkey enrollment value: ${String(value)}`);
}
