import { bytesToHex, equalBytes, hexToBytes } from "@noble/curves/utils.js";
import { mnemonicToEntropy } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { nip19 } from "nostr-tools";
import {
  createPasskeyVaultKey,
  derivePasskeyVaultKeys,
  PASSKEY_VAULT_PASSKEYS_MAX,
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
  dropPasskeyBackup,
  readPasskeyRecord,
  writePasskeyRecord,
  type PasskeyDeviceRecord,
  type PasskeyPendingRecord,
  type PasskeyRecordEntry,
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

/** The Settings "Passkeys" card of this device (ADR-058 decision 7). */
export interface PasskeyCardState {
  /** The passkeys of the vault of this device. */
  readonly passkeys: readonly PasskeyRecordEntry[];
  readonly pending: Pick<PasskeyPendingRecord, "credentialId" | "label" | "wrapAttempted"> | null;
  /** This device has a vault, so "Start a new backup" has a vault to drop. */
  readonly hasVault: boolean;
  /** "Add passkey": `full` at the cap; `hidden` with no vault or with a pending enrollment. */
  readonly add: "offer" | "full" | "hidden";
}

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
  // A secret in the vault stays saved while an added passkey is pending. The
  // Passkeys card confirms that passkey.
  const vault = bound(view.vault, device);
  if (vault !== null && identityOf(vault, secret) === own) return "saved";
  const pending = bound(view.pending, device);
  if (pending !== null && identityOf(pending, secret) === own) return "confirm";
  // Q15m: the user agreed to the secrets of the pending enrollment only. This
  // secret gets its own save after the confirmation.
  if (pending !== null) return "hidden";
  return vault === null ? "save" : "grow";
}

/**
 * The card of this device, or null when the device has no vault and no
 * pending enrollment: the save controls of the secrets make the first vault.
 */
export function passkeyCardState(
  view: PasskeyRecordView,
  device: PasskeyDeviceSecrets,
): PasskeyCardState | null {
  const vault = bound(view.vault, device);
  const pending = bound(view.pending, device);
  if (vault === null && pending === null) return null;
  const passkeys = vault?.passkeys ?? [];
  let add: PasskeyCardState["add"] = "hidden";
  if (vault !== null && pending === null) {
    add = passkeys.length < PASSKEY_VAULT_PASSKEYS_MAX ? "offer" : "full";
  }
  return {
    passkeys,
    pending:
      pending === null
        ? null
        : {
            credentialId: pending.credentialId,
            label: pending.label,
            wrapAttempted: pending.wrapAttempted,
          },
    hasVault: vault !== null,
    add,
  };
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

/** Enrollment step 1 of the save control of one secret. The enrollment covers that secret. */
export function startPasskeyEnrollment(secret: PasskeySecret): Promise<void> {
  try {
    const runtime = requireRuntime();
    const shown = passkeyShownSecrets();
    const device = passkeyDeviceSecrets(shown);
    if (identityOf(device, secret) === null) throw new PasskeyActionError("no-secret");
    const vault = bound(readPasskeyRecord().vault, device);
    return createPending(runtime, { shown, device, vault, agreed: agreedSecret(device, secret) });
  } catch (error) {
    return Promise.reject(error);
  }
}

/**
 * "Add passkey": enrollment step 1 of another passkey of the vault of this
 * device. The enrollment covers exactly the secrets that the vault holds for
 * this device, and adds none. A secret that the vault lacks gets its own
 * click after the confirmation (Q15m).
 */
export function addPasskey(): Promise<void> {
  try {
    const runtime = requireRuntime();
    const shown = passkeyShownSecrets();
    const device = passkeyDeviceSecrets(shown);
    const vault = bound(readPasskeyRecord().vault, device);
    if (vault === null) throw new PasskeyActionError("changed");
    const agreed = { nostrPublicKey: vault.nostrPublicKey, walletId: vault.walletId };
    return createPending(runtime, { shown, device, vault, agreed });
  } catch (error) {
    return Promise.reject(error);
  }
}

/**
 * "Remove" (ADR-058 decision 7): the `get()` bound to the passkey in the click
 * task, a delete of its wrap document, and a vault rewrite without it. The
 * last removal deletes the vault, and the device drops the vault key and the
 * list. Each delete uses the version of a successful read, never the version
 * of a 409.
 */
export function removePasskey(credentialId: string): Promise<void> {
  try {
    const runtime = requireRuntime();
    const shown = passkeyShownSecrets();
    const asserted = runtime.ceremonies.get({ credentialId: hexToBytes(credentialId) });
    return finishRemoval(runtime, asserted, { shown, credentialId });
  } catch (error) {
    return Promise.reject(error);
  }
}

/**
 * "Discard": drop the pending enrollment with no ceremony, and signal its
 * passkey as unknown (ADR-058 decisions 7 and 9). After `wrapAttempted`, a
 * wrap document can still name the passkey, so the card warns first.
 */
export function discardPasskeyEnrollment(credentialId: string): Promise<void> {
  return withSecretWriterLock(async () => {
    const record = readPasskeyRecord();
    if (record.pending === null) return;
    if (record.pending.credentialId !== credentialId) throw new PasskeyActionError("changed");
    writePasskeyRecord({ ...record, pending: null });
    void browserPasskeyRuntime()?.ceremonies.signalUnknown(hexToBytes(credentialId));
  });
}

/**
 * "Start a new backup" (Q15e): this device drops the vault key, the list, and
 * a pending enrollment, as a secret replacement does. The old vault and its
 * passkeys stay as they are. The next save starts a new vault.
 */
export function startNewPasskeyBackup(): Promise<void> {
  return withSecretWriterLock(async () => dropPasskeyBackup());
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

/**
 * `create()` in the click task, then the pending enrollment. A first passkey
 * gets a new vault key. With a vault on this device, the passkey joins that
 * vault. A vault holds at most 5 passkeys (ADR-058 decision 5).
 */
function createPending(
  runtime: PasskeyRuntime,
  input: {
    readonly shown: PasskeyShownSecrets;
    readonly device: PasskeyDeviceSecrets;
    readonly vault: PasskeyVaultRecord | null;
    readonly agreed: PasskeyDeviceSecrets;
  },
): Promise<void> {
  const { shown, device, vault, agreed } = input;
  if (vault !== null && vault.passkeys.length >= PASSKEY_VAULT_PASSKEYS_MAX) {
    throw new PasskeyActionError("full");
  }
  const label = passkeyUserName(device, nowMs(runtime));
  const created = runtime.ceremonies.create({
    userName: label,
    excludeCredentialIds: (vault?.passkeys ?? []).map(({ credentialId }) =>
      hexToBytes(credentialId),
    ),
  });
  const vaultTarget = vault === null ? null : vaultLocator(runtime, vault.key);
  return storePending(runtime, created, {
    shown,
    device,
    label,
    agreed,
    vaultLocator: vaultTarget,
  });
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

/** The secrets that the user saw at the click of a bound `get()`, and its passkey. */
interface CeremonyClick {
  readonly shown: PasskeyShownSecrets;
  readonly credentialId: string;
}

async function finishConfirmation(
  runtime: PasskeyRuntime,
  asserted: Promise<PasskeyAssertion>,
  click: CeremonyClick,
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
  click: CeremonyClick,
): Promise<void> {
  await requireShown(click.shown);
  const device = passkeyDeviceSecrets(click.shown);
  const record = readPasskeyRecord();
  let pending = record.pending;
  if (pending?.credentialId !== click.credentialId || bound(pending, device) === null) {
    throw new PasskeyActionError("changed");
  }
  let target = confirmationTarget(runtime, record, pending, device);
  const stored =
    target === null ? "absent" : await storedTarget(runtime, target, pending.credentialId);
  // ADR-058 decision 5: no room for the passkey. Refuse before the wrap write.
  if (stored === "full") throw new PasskeyActionError("full");
  if (target === null || stored === "absent") {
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

/**
 * The stored target vault: `absent` when it has no row after its first write
 * or it is a tombstone, `full` when it has no room for the passkey, else
 * `open`.
 */
async function storedTarget(
  runtime: PasskeyRuntime,
  target: { readonly key: string; readonly version: number },
  credentialId: string,
): Promise<"absent" | "full" | "open"> {
  const vaultKey = hexToBytes(target.key);
  const keys = derivePasskeyVaultKeys(vaultKey, runtime.realm);
  try {
    const store = new PasskeyVaultStore({
      ...runtime.store,
      keys,
      vault: vaultState(target.version),
    });
    const read = await store.read();
    switch (read.status) {
      case "absent":
        return target.version > 0 || read.version > 0 ? "absent" : "open";
      case "found":
        return isFull(read.content.passkeys, hexToBytes(credentialId)) ? "full" : "open";
      default:
        return assertNever(read);
    }
  } finally {
    vaultKey.fill(0);
    zeroVaultKeys(keys);
  }
}

/** The list holds 5 passkeys, and the passkey is not one of them (ADR-058 decision 5). */
function isFull(passkeys: readonly PasskeyVaultEntry[], credentialId: Uint8Array): boolean {
  return (
    passkeys.length >= PASSKEY_VAULT_PASSKEYS_MAX &&
    !passkeys.some((entry) => equalBytes(entry.credentialId, credentialId))
  );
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

async function finishRemoval(
  runtime: PasskeyRuntime,
  asserted: Promise<PasskeyAssertion>,
  click: CeremonyClick,
): Promise<void> {
  const assertion = await asserted;
  try {
    await withSecretWriterLock(() => removeInLock(runtime, assertion, click));
  } finally {
    zeroPasskeyWrapKeys(assertion.wrapKeys);
  }
}

async function removeInLock(
  runtime: PasskeyRuntime,
  assertion: PasskeyAssertion,
  click: CeremonyClick,
): Promise<void> {
  await requireShown(click.shown);
  const device = passkeyDeviceSecrets(click.shown);
  const record = readPasskeyRecord();
  const current = bound(record.vault, device);
  if (!current?.passkeys.some(({ credentialId }) => credentialId === click.credentialId)) {
    throw new PasskeyActionError("changed");
  }
  const credentialId = hexToBytes(click.credentialId);
  const vaultKey = hexToBytes(current.key);
  const keys = derivePasskeyVaultKeys(vaultKey, runtime.realm);
  try {
    await removeWrap(
      new PasskeyWrapStore({ ...runtime.store, keys: assertion.wrapKeys }),
      vaultKey,
    );
    const vault = new PasskeyVaultStore({
      ...runtime.store,
      keys,
      vault: vaultState(current.version),
    });
    const read = await vault.read();
    switch (read.status) {
      case "absent":
        // ADR-058 decision 5: drop the vault key and the list, and write nothing to that vault.
        writePasskeyRecord({ ...record, vault: null });
        throw new PasskeyActionError("vault-unavailable");
      case "found":
        break;
      default:
        return assertNever(read);
    }
    if (read.content.passkeys.every((entry) => equalBytes(entry.credentialId, credentialId))) {
      // The last passkey. The delete uses the version of this read.
      const deleted = await vault.remove(read.version);
      if (deleted.status === "conflict") throw new PasskeyActionError("conflict");
      writePasskeyRecord({ ...record, vault: null });
      return;
    }
    const updated = await vault.update(withoutPasskey(runtime, credentialId));
    switch (updated.status) {
      case "absent":
        writePasskeyRecord({ ...record, vault: null });
        throw new PasskeyActionError("vault-unavailable");
      case "conflict":
        throw new PasskeyActionError("conflict");
      case "written":
      case "unchanged":
        // A removal checks no secret, so the record keeps the secrets that it claims.
        writePasskeyRecord({
          ...record,
          vault: { ...current, version: updated.version, passkeys: recordEntries(updated.content) },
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

/**
 * Delete the wrap document of the passkey when it holds this vault key, at
 * the version of this read. A wrap that holds another vault key opens another
 * vault, so it stays.
 */
async function removeWrap(wrap: PasskeyWrapStore, vaultKey: Uint8Array): Promise<void> {
  const read = await wrap.read();
  switch (read.status) {
    case "absent":
      return;
    case "found": {
      const holds = equalBytes(read.vaultKey, vaultKey);
      read.vaultKey.fill(0);
      if (!holds) return;
      const deleted = await wrap.remove(read.version);
      if (deleted.status === "conflict") throw new PasskeyActionError("conflict");
      return;
    }
    default:
      return assertNever(read);
  }
}

/** The vault change of a removal. It gives the same result when the vault lacks the passkey. */
function withoutPasskey(runtime: PasskeyRuntime, credentialId: Uint8Array): PasskeyVaultChange {
  return (current) => {
    const passkeys =
      current?.passkeys.filter((entry) => !equalBytes(entry.credentialId, credentialId)) ?? [];
    if (current !== null && passkeys.length === current.passkeys.length) return null;
    // Another device removed the other passkeys after the read. A vault list is never empty.
    if (current === null || passkeys.length === 0) throw new PasskeyActionError("conflict");
    return { ...current, writtenAtSeconds: Math.floor(nowMs(runtime) / 1000), passkeys };
  };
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
    // Other devices filled the vault after the confirmation read it.
    if (!listed && passkeys.length >= PASSKEY_VAULT_PASSKEYS_MAX) {
      throw new PasskeyActionError("full");
    }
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
    passkeys: recordEntries(content),
    nostrPublicKey: content.nostrSecretKey === null ? null : device.nostrPublicKey,
    walletId: content.recoveryEntropy === null ? null : device.walletId,
  };
}

function recordEntries(content: PasskeyVaultContent): PasskeyRecordEntry[] {
  return content.passkeys.map((entry) => ({
    credentialId: bytesToHex(entry.credentialId),
    label: entry.label,
    day: entry.day,
    backupEligible: entry.backupEligible,
  }));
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
export function bound<T extends PasskeyDeviceSecrets>(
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
export async function requireShown(shown: PasskeyShownSecrets): Promise<void> {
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
