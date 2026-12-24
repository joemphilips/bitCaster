import { hexToBytes } from "@noble/hashes/utils.js";
import { nip19 } from "nostr-tools";
import { describe, expect, it, vi } from "vitest";
import {
  ACCOUNT_REMOVAL_KEY,
  isValidBrowserAccountPair,
  readBrowserAccountState,
  type AccountRemovalMarker,
  type BrowserSeedUsage,
} from "../browserAccountState";

const seed = "abandon ".repeat(11) + "about";
const otherSeed = "legal winner thank year wave sausage worth useful legal winner thank yellow";
const hex = "00".repeat(31) + "01";
const nsec = nip19.nsecEncode(hexToBytes(hex));
const pubkey = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const otherKey = "c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";

// Exact release 8 partialize lists. A write from an old tab drops all newer fields.
const wallet = {
  mnemonic: seed,
  setupComplete: true,
  walletBackupState: "needs_backup",
  walletBackupDialogShownScopeId: null,
  mints: [],
  activeMintUrl: "https://mint.example",
  mintConnectionStatuses: {},
};
const emptyWallet = { ...wallet, mnemonic: "", setupComplete: false, walletBackupState: "none" };
const settings = {
  baseCurrency: "BTC",
  language: "en",
  theme: "dark",
  nostrSignerMode: "none",
  signerSource: "none",
  signerBackupState: "none",
  relays: [],
  nostrProfile: null,
  nostrProfileFetchStatus: "idle",
  nsecSecret: null,
  likedMarketCloseNotifications: false,
  profileIndexerEnabled: true,
  walletRestoreNoticeDismissed: false,
  signerBackupDialogShownPubkey: null,
};
const generated = {
  ...settings,
  nostrSignerMode: "nsec",
  signerSource: "implicit-generated",
  signerBackupState: "needs_backup",
  nsecSecret: nsec,
};
const imported = { ...generated, signerSource: "user-nsec", signerBackupState: "confirmed" };
const extension = {
  ...settings,
  nostrSignerMode: "nip07",
  signerSource: "nip07",
  signerBackupState: "confirmed",
  nostrProfile: { pubkey: otherKey },
};
const paired = { ...wallet, pairedPubkey: pubkey, snapshotAttempted: false, removed: false };

function persisted(state: object | null) {
  return state === null ? null : JSON.stringify({ state, version: 0 });
}

function read(walletState: object | null, settingsState: object | null, usage?: BrowserSeedUsage) {
  const records: Record<string, string | null> = {
    "bitcaster-wallet": persisted(walletState),
    "bitcaster-settings": persisted(settingsState),
  };
  return readBrowserAccountState({ getItem: (key) => records[key] ?? null }, usage);
}

describe("browser account pair", () => {
  it.each([
    ["12 words", seed, pubkey, nsec, true],
    ["24 words without a local key", "abandon ".repeat(23) + "art", pubkey, null, true],
    ["legacy hex key", seed, pubkey, hex, true],
    ["wrong key", seed, otherKey, nsec, false],
    ["bad key", seed, pubkey, "nsec1bad", false],
    ["invalid point", seed, "f".repeat(64), null, false],
    ["bad checksum", "abandon ".repeat(12), pubkey, null, false],
    ["valid 15-word checksum", "abandon ".repeat(14) + "address", pubkey, null, false],
  ] as const)("%s", (_, mnemonic, key, secret, valid) => {
    expect(isValidBrowserAccountPair(mnemonic, key, secret)).toBe(valid);
  });

  it("accepts a lost-key phrase with an independent new key on a visitor, but preserves a stored P", () => {
    const newKey = nip19.nsecEncode(hexToBytes("00".repeat(31) + "02"));
    const newSigner = { ...generated, nsecSecret: newKey };
    expect(read(null, null).kind).toBe("visitor");
    expect(isValidBrowserAccountPair(seed, otherKey, newKey)).toBe(true);
    expect(read({ ...paired, pairedPubkey: otherKey }, newSigner).kind).toBe("account");
    expect(read(paired, newSigner).kind).toBe("recovery-required");
  });
});

describe("release 8 records", () => {
  it.each([
    ["empty profile", null, null],
    ["preferences only", emptyWallet, settings],
    ["cached profile only", null, { ...settings, nostrProfile: { pubkey } }],
  ] as const)("%s is a visitor", (_, w, s) => {
    expect(read(w, s).kind).toBe("visitor");
  });

  it.each([
    ["wallet only", wallet, null, true, "none", null],
    ["logout", wallet, { ...settings, signerBackupDialogShownPubkey: pubkey }, true, "none", null],
    ["setup interrupted", { ...wallet, setupComplete: false }, settings, true, "none", null],
    ["nsec only", null, imported, false, "user-nsec", pubkey],
    ["extension only", emptyWallet, extension, false, "nip07", null],
    ["generated key", wallet, generated, true, "implicit-generated", pubkey],
    ["imported key", wallet, imported, true, "user-nsec", pubkey],
    ["extension awaiting validation", wallet, extension, true, "nip07", null],
  ] as const)("%s needs completion", (_, w, s, hasSeed, signerSource, publicKey) => {
    expect(read(w, s)).toMatchObject({
      kind: "legacy-incomplete",
      hasSeed,
      signerSource,
      publicKey,
      seedReplaceable: false,
    });
  });
});

describe("formats after release 8", () => {
  const restored = {
    ...paired,
    snapshotAttempted: true,
    walletBackupDialogShownScopeId: "restored-wallet",
  };
  it.each([
    ["no signer", paired, null, "none"],
    ["stored extension with an unrelated cached profile", paired, extension, "nip07"],
    ["stored key", paired, imported, "user-nsec"],
    ["before activation", { ...paired, setupComplete: false }, generated, "implicit-generated"],
    ["wallet-only passkey", restored, settings, "none"],
    [
      "passkey with key",
      restored,
      { ...generated, signerBackupDialogShownPubkey: pubkey },
      "implicit-generated",
    ],
  ] as const)("%s keeps the account", (_, w, s, signerSource) => {
    expect(read(w, s)).toEqual({
      kind: "account",
      publicKey: pubkey,
      signerSource,
      seedReplaceable: false,
    });
  });

  it("distinguishes a completed logout from the next signer's first write", () => {
    const removed = { ...emptyWallet, pairedPubkey: null, removed: true, snapshotAttempted: false };
    expect(read(removed, settings).kind).toBe("visitor");
    expect(read(removed, generated)).toMatchObject({ kind: "legacy-incomplete", hasSeed: false });
    expect(read(paired, generated).kind).toBe("account");
  });

  it("retains the existing seed between the signer and wallet writes", () => {
    expect(read(wallet, generated)).toMatchObject({
      kind: "legacy-incomplete",
      hasSeed: true,
      publicKey: pubkey,
    });
    expect(read(paired, generated)).toMatchObject({ kind: "account", publicKey: pubkey });
  });
});

describe("release 8 page writes after a pair was stored", () => {
  const current = { ...generated, tradeNotesEnabled: true };
  const mintUpdate = { ...wallet, mintConnectionStatuses: { [wallet.activeMintUrl]: "connected" } };
  const languageUpdate = { ...settings, language: "ja" };
  it.each([
    ["current wallet loses P", mintUpdate, current, "legacy-incomplete", pubkey],
    [
      "current settings retain the key",
      paired,
      { ...generated, language: "ja" },
      "account",
      pubkey,
    ],
    ["stale language erases the signer", paired, languageUpdate, "account", pubkey],
    ["stale mint update erases S", emptyWallet, current, "legacy-incomplete", pubkey],
    [
      "stale wallet restores an old S",
      { ...mintUpdate, mnemonic: otherSeed },
      current,
      "legacy-incomplete",
      pubkey,
    ],
    [
      "stale settings conflict with P",
      paired,
      { ...imported, nsecSecret: "11".repeat(32) },
      "recovery-required",
      undefined,
    ],
  ] as const)("%s", (_, w, s, kind, publicKey) => {
    const state = read(w, s);
    expect(state.kind).toBe(kind);
    if (publicKey) expect(state).toMatchObject({ publicKey, seedReplaceable: false });
  });

  it("keeps the surviving legacy wallet after Deposit, mint and language writes from an escaped tab", () => {
    const deposit = { ...wallet, mnemonic: otherSeed, setupComplete: false };
    const updated = { ...mintUpdate, mnemonic: otherSeed };
    expect(read(deposit, current)).toMatchObject({ kind: "legacy-incomplete", hasSeed: true });
    expect(read(updated, current)).toMatchObject({ kind: "legacy-incomplete", publicKey: pubkey });
    expect(read(updated, languageUpdate)).toEqual({
      kind: "legacy-incomplete",
      hasSeed: true,
      publicKey: null,
      signerSource: "none",
      seedReplaceable: false,
    });
  });
});

describe("recovery-required", () => {
  it.each([
    ["wrong P", { ...paired, pairedPubkey: otherKey }, generated],
    ["invalid P", { ...paired, pairedPubkey: "00".repeat(32) }, settings],
    ["P without S", { ...emptyWallet, pairedPubkey: pubkey }, settings],
    ["S marked removed", { ...paired, removed: true }, generated],
    ["missing mnemonic", {}, null],
    ["malformed mnemonic", { ...wallet, mnemonic: 42 }, null],
    ["bad checksum", { ...wallet, mnemonic: "abandon ".repeat(12) }, imported],
    ["invalid nsec", wallet, { ...generated, nsecSecret: "bad" }],
    ["missing nsec", paired, { ...imported, nsecSecret: null }],
    ["stray nsec", wallet, { ...extension, nsecSecret: nsec }],
    ["unknown source", null, { ...generated, signerSource: "restored" }],
    ["conflicting source", null, { ...generated, signerSource: "nip07" }],
    ["unreadable flag", { ...wallet, snapshotAttempted: 0 }, null],
  ] as const)("%s", (_, w, s) => {
    expect(read(w, s)).toEqual({ kind: "recovery-required" });
  });

  it.each(["bitcaster-wallet", "bitcaster-settings"])("rejects unreadable %s", (name) => {
    for (const raw of ["{", "null", "[]", '{"state":[]}', '{"state":{},"version":1}']) {
      const getItem = (key: string) => (key === name ? raw : null);
      expect(readBrowserAccountState({ getItem }).kind).toBe("recovery-required");
    }
  });

  it("blocks setup when storage throws", () => {
    const getItem = () => {
      throw new Error("Read refused");
    };
    expect(readBrowserAccountState({ getItem }).kind).toBe("recovery-required");
  });

  it("only considers an open or upgrade failure of the stored seed", () => {
    expect(read(paired, generated, { mnemonic: seed, database: "unavailable" }).kind).toBe(
      "recovery-required",
    );
    expect(read(paired, generated, { mnemonic: otherSeed, database: "unavailable" }).kind).toBe(
      "account",
    );
  });
});

describe("unused generated seed", () => {
  const unused = {
    mnemonic: seed,
    database: "open",
    origin: "generated",
    passkeyRecord: { pending: null, passkeys: [] },
    hasWalletCounters: false,
    hasQuoteKeyCounter: false,
    hasPendingWork: false,
  } satisfies BrowserSeedUsage;
  const credential = {
    realm: "bitcaster-local",
    credentialId: "ff",
    label: "test",
    createdAtSeconds: 1,
    backupEligible: true,
    walletId: "11".repeat(32),
    nostrPublicKey: pubkey,
    hasNsec: true,
  } as const;

  it("requires explicit evidence for this seed even when all flags are false", () => {
    expect(read(paired, generated)).toMatchObject({ seedReplaceable: false });
    expect(read(paired, generated, unused)).toMatchObject({ seedReplaceable: true });
    expect(read(wallet, generated, unused)).toMatchObject({ seedReplaceable: false });
  });

  it.each([
    ["another seed", { mnemonic: otherSeed }],
    ["entered seed", { origin: "entered" }],
    ["unknown origin", { origin: null }],
    ["reserved counter", { hasWalletCounters: true }],
    ["quote key counter", { hasQuoteKeyCounter: true }],
    ["pending work", { hasPendingWork: true }],
    ["verified snapshot", { passkeyRecord: { pending: null, passkeys: [credential] } }],
    [
      "pending setup",
      { passkeyRecord: { pending: { ...credential, writeAttempted: false }, passkeys: [] } },
    ],
    [
      "unreadable passkeys",
      { passkeyRecord: { pending: { credentialId: null, writeAttempted: null }, passkeys: [] } },
    ],
  ] as const)("refuses replacement for %s", (_, change) => {
    expect(read(paired, generated, { ...unused, ...change })).toMatchObject({
      seedReplaceable: false,
    });
  });

  it.each([
    ["attempted snapshot", { snapshotAttempted: true }],
    ["missing snapshot history", { snapshotAttempted: undefined }],
    ["missing removal flag", { removed: undefined }],
    ["missing P field", { pairedPubkey: undefined }],
  ] as const)("refuses replacement for %s", (_, change) => {
    expect(read({ ...paired, ...change }, generated, unused)).toMatchObject({
      seedReplaceable: false,
    });
  });
});

describe("read boundary", () => {
  const marker: AccountRemovalMarker = { walletId: "11".repeat(32), publicKey: pubkey };

  it.each([
    ["valid", JSON.stringify(marker), marker],
    ["empty", "", null],
    ["unreadable", "{", null],
    ["invalid wallet ID", '{"walletId":42,"publicKey":null}', null],
  ] as const)("%s marker takes priority before either store", (_, raw, expected) => {
    expect(ACCOUNT_REMOVAL_KEY).toBe("bitcaster-account-removal");
    const getItem = vi.fn((key: string) => (key === ACCOUNT_REMOVAL_KEY ? raw : "{"));
    expect(readBrowserAccountState({ getItem })).toEqual({
      kind: "interrupted-removal",
      marker: expected,
    });
    expect(getItem).toHaveBeenCalledTimes(1);
  });

  it("never writes, removes or clears records when deriving P", () => {
    const storage = {
      getItem: (key: string) => {
        if (key === "bitcaster-settings") return persisted(generated);
        if (key === "bitcaster-wallet") return persisted(wallet);
        return null;
      },
      setItem: vi.fn(),
      removeItem: vi.fn(),
      clear: vi.fn(),
    };
    expect(readBrowserAccountState(storage)).toMatchObject({ publicKey: pubkey });
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.removeItem).not.toHaveBeenCalled();
    expect(storage.clear).not.toHaveBeenCalled();
  });
});
