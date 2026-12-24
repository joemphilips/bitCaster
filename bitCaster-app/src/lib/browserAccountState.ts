import { secp256k1 } from "@noble/curves/secp256k1.js";
import { hexToBytes } from "@noble/hashes/utils.js";
import type { SeedRestoreOriginRow } from "@/stores/seed-restore-db";
import type { NostrSignerSource } from "@/types/settings";
import { validate } from "./bip39";
import type { PasskeyDeviceRecord } from "./browserPasskeyRecord";
import { resolveNsecIdentity } from "./nsecIdentity";
import { WALLET_STORAGE_KEY } from "./persistedWalletSecrets";

export const ACCOUNT_REMOVAL_KEY = "bitcaster-account-removal";

/** JSON in a separate key so that a release 8 write cannot erase it. */
export interface AccountRemovalMarker {
  readonly walletId: string | null;
  readonly publicKey: string | null;
}

/** Read under the writer lock for this seed. Pending work includes orders and payments. */
export type BrowserSeedUsage = { readonly mnemonic: string } & (
  | { readonly database: "unavailable" }
  | {
      readonly database: "open";
      readonly origin: SeedRestoreOriginRow["origin"] | null;
      readonly passkeyRecord: PasskeyDeviceRecord;
      readonly hasWalletCounters: boolean;
      readonly hasQuoteKeyCounter: boolean;
      readonly hasPendingWork: boolean;
    }
);

export type BrowserAccountState =
  | { kind: "interrupted-removal"; marker: AccountRemovalMarker | null }
  | { kind: "recovery-required" }
  | { kind: "visitor" }
  | {
      kind: "legacy-incomplete";
      hasSeed: boolean;
      /** A validated local key can supply the missing P for the next wallet write. */
      publicKey: string | null;
      signerSource: NostrSignerSource;
      seedReplaceable: boolean;
    }
  | {
      kind: "account";
      publicKey: string;
      signerSource: NostrSignerSource;
      seedReplaceable: boolean;
    };

export function validSeed(mnemonic: string): boolean {
  if (typeof mnemonic !== "string") return false;
  const words = mnemonic.trim().split(/\s+/);
  return (words.length === 12 || words.length === 24) && validate(words);
}

function isId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

export function validPublicKey(value: unknown): value is string {
  return isId(value) && secp256k1.utils.isValidPublicKey(hexToBytes("02" + value));
}

/** S and P are independent. Only a local secret must derive P. */
export function isValidBrowserAccountPair(
  mnemonic: string,
  publicKey: string,
  nsecSecret: string | null,
): boolean {
  return (
    validSeed(mnemonic) &&
    validPublicKey(publicKey) &&
    (nsecSecret === null || resolveNsecIdentity(nsecSecret)?.publicKey === publicKey)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function removalMarker(raw: string): AccountRemovalMarker | null {
  try {
    const marker: unknown = JSON.parse(raw);
    if (!isRecord(marker)) return null;
    const { walletId, publicKey } = marker;
    if (walletId !== null && !isId(walletId)) return null;
    if (publicKey !== null && !validPublicKey(publicKey)) return null;
    return { walletId, publicKey };
  } catch {
    return null;
  }
}

function storedState(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  const record: unknown = JSON.parse(raw);
  if (
    !isRecord(record) ||
    !isRecord(record.state) ||
    (record.version !== undefined && record.version !== 0)
  ) {
    throw new Error("Unreadable browser account record");
  }
  return record.state;
}

function readSigner(settings: Record<string, unknown> | null): {
  signerSource: NostrSignerSource;
  nsecSecret: string | null;
} {
  if (!settings) return { signerSource: "none", nsecSecret: null };
  const { nostrSignerMode, signerSource, nsecSecret } = settings;
  if (
    (signerSource === "none" || signerSource === "nip07") &&
    nostrSignerMode === signerSource &&
    nsecSecret === null
  )
    return { signerSource, nsecSecret };
  if (
    nostrSignerMode === "nsec" &&
    (signerSource === "user-nsec" || signerSource === "implicit-generated") &&
    typeof nsecSecret === "string"
  )
    return { signerSource, nsecSecret };
  throw new Error("Conflicting browser signer fields");
}

/** Read both records independently. Removal can already have cleared the signer. */
export function readRemovalSecrets(storage: Pick<Storage, "getItem">) {
  const wallet = storedState(storage.getItem(WALLET_STORAGE_KEY)) ?? { mnemonic: "" };
  const { mnemonic, pairedPubkey } = wallet;
  if (typeof mnemonic !== "string" || (pairedPubkey != null && typeof pairedPubkey !== "string"))
    throw new Error("Unreadable browser wallet");
  return {
    mnemonic,
    pairedPubkey,
    ...readSigner(storedState(storage.getItem("bitcaster-settings"))),
  };
}

function unusedGeneratedSeed(wallet: Record<string, unknown>, usage?: BrowserSeedUsage): boolean {
  // Release 8 can erase the snapshot history. Never apply hydration defaults here.
  return (
    wallet.pairedPubkey !== undefined &&
    wallet.removed === false &&
    wallet.snapshotAttempted === false &&
    usage?.database === "open" &&
    usage.mnemonic === wallet.mnemonic &&
    usage.origin === "generated" &&
    usage.passkeyRecord.pending === null &&
    usage.passkeyRecord.passkeys.length === 0 &&
    usage.hasWalletCounters === false &&
    usage.hasQuoteKeyCounter === false &&
    usage.hasPendingWork === false
  );
}

function classify(
  wallet: Record<string, unknown>,
  settings: Record<string, unknown> | null,
  usage?: BrowserSeedUsage,
): BrowserAccountState {
  const { signerSource, nsecSecret } = readSigner(settings);
  const { mnemonic, pairedPubkey, removed, snapshotAttempted, setupComplete } = wallet;
  if (
    typeof mnemonic !== "string" ||
    (removed !== undefined && typeof removed !== "boolean") ||
    (snapshotAttempted !== undefined && typeof snapshotAttempted !== "boolean") ||
    (setupComplete !== undefined && typeof setupComplete !== "boolean")
  )
    return { kind: "recovery-required" };

  const hasSeed = mnemonic !== "";
  if (hasSeed && (removed || (usage?.mnemonic === mnemonic && usage.database === "unavailable")))
    return { kind: "recovery-required" };
  if (!hasSeed && (setupComplete || snapshotAttempted)) return { kind: "recovery-required" };

  const seedReplaceable = hasSeed && unusedGeneratedSeed(wallet, usage);
  if (pairedPubkey != null) {
    if (
      typeof pairedPubkey !== "string" ||
      !isValidBrowserAccountPair(mnemonic, pairedPubkey, nsecSecret)
    )
      return { kind: "recovery-required" };
    return {
      kind: "account",
      publicKey: pairedPubkey,
      signerSource,
      seedReplaceable,
    };
  }

  // A release 8 nsec supplies P for completion. Only the wallet write commits it.
  const publicKey = resolveNsecIdentity(nsecSecret)?.publicKey ?? null;
  if ((nsecSecret !== null && !publicKey) || (hasSeed && !validSeed(mnemonic)))
    return { kind: "recovery-required" };
  if (!hasSeed && signerSource === "none") return { kind: "visitor" };
  return {
    kind: "legacy-incomplete",
    hasSeed,
    publicKey,
    signerSource,
    seedReplaceable,
  };
}

/** Read before hydration. A stored signer mode never proves a live connection. */
export function readBrowserAccountState(
  storage: Pick<Storage, "getItem">,
  usage?: BrowserSeedUsage,
): BrowserAccountState {
  try {
    const marker = storage.getItem(ACCOUNT_REMOVAL_KEY);
    if (marker !== null) return { kind: "interrupted-removal", marker: removalMarker(marker) };
    return classify(
      storedState(storage.getItem(WALLET_STORAGE_KEY)) ?? { mnemonic: "" },
      storedState(storage.getItem("bitcaster-settings")),
      usage,
    );
  } catch {
    return { kind: "recovery-required" };
  }
}
