// @vitest-environment node
import "fake-indexeddb/auto";
import { seedRestoreDatabase, deleteSeedRestoreDatabase } from "../../stores/seed-restore-db";
import Dexie from "dexie";
import { useNotificationsStore, type Notification } from "@/stores/notifications";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createEphemeralCounterSource,
  HttpResponseError,
  Mint,
  MintOperationError,
  Wallet,
  type CounterSource,
  type RequestOptions,
} from "@cashu/cashu-ts";
import { deriveNut20QuoteKey } from "@bitcaster/client-sdk/nut20QuoteKey";
import { serializeDurableWalletMintOperation } from "@bitcaster/client-sdk/durableWalletOperation";
import { amountToNumber } from "@bitcaster/client-sdk/proofSelection";
import {
  createFakeOnchainMint,
  FAKE_ONCHAIN_KEYSET_ID,
  FAKE_ONCHAIN_MINT_URL,
  FAKE_ONCHAIN_SECOND_KEYSET_ID,
} from "../../../../bitcaster-client-sdk/test/support/fakeOnchainMint.ts";
import { toSeed } from "@/lib/bip39";
import {
  browserWalletDatabaseName,
  browserWalletScopeIdFromMnemonic,
  setActiveBrowserWalletProfile,
} from "@/lib/browserWalletProfile";
import {
  activateBrowserWalletDatabase,
  BitcasterDB,
  db,
  DURABLE_ONCHAIN_MINT_QUOTE_OPERATION_METADATA_KEY,
  getCanonicalSelectableProofs,
  getProofOperations,
} from "@/stores/proof-db";
import { browserAccountRecords } from "@/test/secretWriterTabs";
import { removalWorkCheck } from "@/test/seedHandoff";
import { createTestLockManager, installTestLockManager } from "@/test/webLocks";
import { markDepositWait, waitingDeposits } from "../onchainDepositMarks";

const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

const getWalletForUnit = vi.fn();
vi.mock("@/stores/wallet", () => ({
  getWalletForMnemonicUnit: vi.fn(),
  createUncachedWalletForMnemonicUnit: vi.fn(),
  useWalletStore: { getState: () => ({ mnemonic: MNEMONIC, activeMintUrl: "", getWalletForUnit }) },
}));

import {
  browserOnchainDepositController,
  BrowserOnchainRefusalBackoff,
  checkBrowserOnchainDeposits,
  mintBrowserOnchainDeposit,
  openBrowserOnchainDeposit,
  readOnchainDeposits,
  restoreSignedOnchainMintOutputs,
  type BrowserOnchainDepositRuntime,
  type BrowserOnchainDepositSettings,
} from "../browserOnchainDeposit";

const SEED = toSeed(MNEMONIC.split(" "));
const SCOPE = browserWalletScopeIdFromMnemonic(MNEMONIC)!;
const MINT_URL = FAKE_ONCHAIN_MINT_URL;
const NOW_MS = 1_800_000_000_000;
const HOUR_MS = 60 * 60 * 1_000;
const BACKOFF_MS = 5 * 60 * 1_000;
// The fake mint gives each quote a 24 h expiry from NOW_MS.
const BEFORE_EXPIRY_MS = NOW_MS + 23 * HOUR_MS;
// A payment sent just before the expiry can still wait 6 hours for its confirmations.
const AFTER_CONFIRMATION_GRACE_MS = NOW_MS + 30 * HOUR_MS + 1_000;
// Each mint signs, unblinds, and admits proofs with real secp256k1 work. A slow CI runner needs time.
const FUNDS_TEST_TIMEOUT_MS = 30_000;
// The fake mint accepts 2,000 to 5,000 msat for each output and each mint operation.
const SETTINGS: BrowserOnchainDepositSettings = {
  limits: { state: "enabled", minSat: 2, maxSat: 5 },
  confirmations: 3,
  batchSize: 100,
};

let locks: ReturnType<typeof installTestLockManager>;
const databases: BitcasterDB[] = [];

beforeEach(() => {
  const records = browserAccountRecords({ mnemonic: MNEMONIC }, MINT_URL);
  const marks = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (name: keyof typeof records) =>
      JSON.stringify(records[name]) ?? marks.get(name) ?? null,
    setItem: (name: string, value: string) => marks.set(name, value),
  });
  locks = installTestLockManager(createTestLockManager());
});

afterEach(async () => {
  useNotificationsStore.setState(useNotificationsStore.getInitialState());
  useNotificationsStore.persist?.clearStorage();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  locks.restore();
  for (const database of databases.splice(0)) database.close();
  await Dexie.delete(browserWalletDatabaseName(SCOPE));
});

describe("on-chain deposit address", { timeout: FUNDS_TEST_TIMEOUT_MS }, () => {
  it("does not reserve a quote key or request an address before counter recovery", async () => {
    const h = await harness();
    await h.database.walletCounterAssociations.clear();
    const request = vi.spyOn(h.wallet, "createMintQuoteOnchain");
    await expect(openBrowserOnchainDeposit(MINT_URL, h.runtime)).rejects.toMatchObject({
      code: "recovery_incomplete",
    });
    expect(request).not.toHaveBeenCalled();
    expect(await h.database.nut20QuoteKeyCounters.count()).toBe(0);
  });

  it("locks both quote writes and refuses a late address after another tab removed the wallet", async () => {
    const h = await harness();
    const held: boolean[] = [];
    const checkLock = () => {
      held.push(locks.manager.held(`bitcaster:wallet-profile:${SCOPE}`));
    };
    h.database.nut20QuoteKeyCounters.hook("creating", checkLock);
    h.database.onchainMintQuotes.hook("creating", checkLock);
    await openBrowserOnchainDeposit(MINT_URL, h.runtime);
    expect.soft(held).toEqual([true, true]);
    h.clock.nowMs += 13 * HOUR_MS;
    h.intercept.afterQuote = () => vi.stubGlobal("localStorage", { getItem: () => null });
    await expect(openBrowserOnchainDeposit(MINT_URL, h.runtime)).rejects.toThrow(/profile changed/);
    expect(await h.database.onchainMintQuotes.count()).toBe(1);
  });

  it("requires a fresh unpaid quote after grace before releasing the wallet", async () => {
    const h = await harness();
    const { quoteId } = await openBrowserOnchainDeposit(MINT_URL, h.runtime);
    const gate = () => handoffAt(h.database, AFTER_CONFIRMATION_GRACE_MS);
    vi.mocked(Mint.prototype.checkMintQuoteOnchain).mockRejectedValueOnce(new Error("offline"));
    expect(await gate()).toBe("active-wallet-work");
    expect(await gate()).toBe("passed");
    h.fake.pay(quoteId, 3_000n);
    expect(await gate()).toBe("active-wallet-work");
  });

  it("stores the quote record before it returns the address, and never gives a key counter twice", async () => {
    const h = await harness();

    const first = await openBrowserOnchainDeposit(MINT_URL, h.runtime);

    const row = await h.database.onchainMintQuotes.get([SCOPE, first.quoteRecordId]);
    expect(row?.quote.address).toBe(first.address);
    expect(row?.quote.quoteId).toBe(first.quoteId);
    expect(row?.quote.quoteKeyCounter).toBe(0);
    expect(row?.quote.quotePubkey).toBe(deriveNut20QuoteKey(SEED, 0).pubkey);
    expect(first).toEqual({
      issuedAtOpen: "0",
      quoteRecordId: row!.quoteRecordId,
      quoteId: "quote-1",
      address: "bcrt1qfakeaddress1",
      expiryUnixSeconds: NOW_MS / 1_000 + 24 * 60 * 60,
    });
    // An unpaid quote with 12 hours or more left is reused.
    expect(await openBrowserOnchainDeposit(MINT_URL, h.runtime)).toEqual(first);

    // A quote whose record the database refuses gives no address.
    h.clock.nowMs += 13 * HOUR_MS;
    const refuseRecord = () => {
      throw new Error("storage refused the record");
    };
    h.database.onchainMintQuotes.hook("creating", refuseRecord);
    await expect(openBrowserOnchainDeposit(MINT_URL, h.runtime)).rejects.toThrow(/storage refused/);
    h.database.onchainMintQuotes.hook("creating").unsubscribe(refuseRecord);
    expect(await h.database.onchainMintQuotes.count()).toBe(1);

    // A quote that comes after a profile change gives no address.
    h.changeProfileAfterNextQuote();
    await expect(openBrowserOnchainDeposit(MINT_URL, h.runtime)).rejects.toThrow(/profile changed/);
    expect(await h.database.onchainMintQuotes.count()).toBe(1);

    h.profile.changed = false;
    const fourth = await openBrowserOnchainDeposit(MINT_URL, h.runtime);
    const fourthRow = await h.database.onchainMintQuotes.get([SCOPE, fourth.quoteRecordId]);
    expect(fourthRow?.quote.quoteKeyCounter).toBe(3);
    expect(await h.database.nut20QuoteKeyCounters.get(SCOPE)).toEqual({ scopeId: SCOPE, next: 4 });
  });
});

describe("on-chain deposit mint", { timeout: FUNDS_TEST_TIMEOUT_MS }, () => {
  it.each([true, false])("guards the first deposit attempt (stale=%s)", async (stale) => {
    const h = await harness();
    const address = await openBrowserOnchainDeposit(MINT_URL, h.runtime);
    setActiveBrowserWalletProfile(MNEMONIC);
    activateBrowserWalletDatabase(SCOPE);
    await db.open();
    try {
      const key = deriveNut20QuoteKey(SEED, 3);
      const q = await h.wallet.createMintQuoteOnchain(key.pubkey);
      h.fake.pay(q.quote, 3000n);
      const preview = await h.wallet.prepareMint(
        "onchain",
        3000,
        await h.wallet.checkMintQuoteOnchain(q.quote),
        { privkey: key.privateKey },
      );
      if (stale) await h.wallet.completeMint(preview);
      h.fake.pay(address.quoteId, 3000n);
      await expect(
        mintBrowserOnchainDeposit(address.quoteRecordId, h.runtime),
      ).resolves.toMatchObject({ outcome: { kind: "settled", mintedMsat: "3000" } });
      expect(h.fake.calls.refusals).toEqual([]);
      expect(h.fake.calls.mintRequests).toBe(stale ? 2 : 1);
      const count = preview.outputData.length;
      expect(
        await h.database.walletCounterCursors.get([SCOPE, FAKE_ONCHAIN_KEYSET_ID]),
      ).toMatchObject({ next: count + (stale ? count + 150 : 0) });
      expect(await seedRestoreDatabase(SCOPE).resync.count()).toBe(stale ? 1 : 0);
    } finally {
      db.close();
      setActiveBrowserWalletProfile("");
      await deleteSeedRestoreDatabase(SCOPE);
    }
  });
  it("mints a paid deposit into wallet custody and stores no NUT-20 private key", async () => {
    const h = await harness();
    const address = await openBrowserOnchainDeposit(MINT_URL, h.runtime);
    h.fake.pay(address.quoteId, 12_000n);

    const result = await mintBrowserOnchainDeposit(address.quoteRecordId, h.runtime);

    expect(result).toMatchObject({
      kind: "outcome",
      outcome: { kind: "settled", mintedMsat: "12000" },
    });
    expect(await custodyMsat(h.database)).toBe(12_000);
    const operations = await getProofOperations({ kinds: ["wallet-mint"] }, h.database);
    expect(operations.map(({ state }) => state)).toEqual(["completed", "completed", "completed"]);
    for (const operation of operations) {
      expect(operation.metadata[DURABLE_ONCHAIN_MINT_QUOTE_OPERATION_METADATA_KEY]).toBe(
        address.quoteRecordId,
      );
    }
    const row = await h.database.onchainMintQuotes.get([SCOPE, address.quoteRecordId]);
    expect(row?.quote).toMatchObject({
      amountPaid: "12000",
      amountIssued: "12000",
      mintOperationCount: 3,
      activeMintOperation: null,
    });
    const stored = JSON.stringify(
      await Promise.all(h.database.tables.map((table) => table.toArray())),
      (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value),
    );
    expect(stored).not.toContain(deriveNut20QuoteKey(SEED, 0).privateKey);

    const again = await mintBrowserOnchainDeposit(address.quoteRecordId, h.runtime);
    expect(again).toMatchObject({ kind: "outcome", outcome: { mintedMsat: "0" } });
    expect(h.fake.calls.mintRequests).toBe(3);
    const rows = await readOnchainDeposits(h.database, "a".repeat(64));
    expect(new Set(rows.map((row) => row.id)).size).toBe(3);
    expect(rows.map((row) => row.amountSubunits)).toEqual([4000, 4000, 4000]);
  });

  it("mints on the open address after rotation, including recovery of the new counter", async () => {
    const h = await harness();
    const address = await openBrowserOnchainDeposit(MINT_URL, h.runtime);
    setActiveBrowserWalletProfile(MNEMONIC);
    activateBrowserWalletDatabase(SCOPE);
    await db.open();
    getWalletForUnit.mockResolvedValue(h.wallet);
    try {
      await h.database.walletCounterAssociations.delete([
        SCOPE,
        MINT_URL,
        "msat",
        FAKE_ONCHAIN_SECOND_KEYSET_ID,
      ]);
      h.fake.deactivateKeyset();
      h.fake.pay(address.quoteId, 3_000n);
      await expect(
        mintBrowserOnchainDeposit(address.quoteRecordId, h.runtime),
      ).resolves.toMatchObject({
        kind: "outcome",
        outcome: { kind: "settled", mintedMsat: "3000" },
      });
      expect(h.wallet.getKeyset().id).toBe(FAKE_ONCHAIN_SECOND_KEYSET_ID);
      expect(await custodyMsat(h.database)).toBe(3_000);
      expect(h.fake.calls.mintRequests).toBe(1);
    } finally {
      db.close();
      setActiveBrowserWalletProfile("");
    }
  });

  it("decodes a watched and resumed quote and rejects a corrupt record", async () => {
    const h = await harness();
    const address = await openBrowserOnchainDeposit(MINT_URL, h.runtime);
    const { quoteRecordId, issuedAtOpen } = address;
    const pending = { quoteRecordId, issuedAtOpen };
    activateBrowserWalletDatabase(SCOPE);
    await db.open();
    const { resume, watchQuote } = browserOnchainDepositController;
    const next = vi.fn();
    const stop = watchQuote(SCOPE, quoteRecordId, next);
    try {
      await vi.waitFor(() =>
        expect(next).toHaveBeenCalledWith({ amountPaid: "0", amountIssued: "0", active: false }),
      );
      expect(await resume(SCOPE, MINT_URL, pending)).toBeNull();
      h.fake.pay(address.quoteId, 3_000n);
      await checkBrowserOnchainDeposits(h.runtime);
      await vi.waitFor(() =>
        expect(next).toHaveBeenCalledWith({
          amountPaid: "3000",
          amountIssued: "3000",
          active: false,
        }),
      );
      expect(await resume(SCOPE, MINT_URL, pending)).toEqual(address);
      await h.database.onchainMintQuotes.update([SCOPE, quoteRecordId], {
        "quote.amountIssued": "4000",
      });
      await vi.waitFor(() => expect(next).toHaveBeenLastCalledWith(null));
      await expect(resume(SCOPE, MINT_URL, pending)).rejects.toThrow();
    } finally {
      stop();
      db.close();
    }
  });

  it("keeps a refused part active when the restore answer is malformed", async () => {
    const h = await harness();
    const address = await openBrowserOnchainDeposit(MINT_URL, h.runtime);
    h.fake.pay(address.quoteId, 3_000n);
    // The mint refuses a 3,000 msat part with 11006.
    h.fake.setLimits(1_000, 2_000);
    h.intercept.restore = () =>
      h.fake.calls.refusals.length === 0
        ? { outputs: [], signatures: [] }
        : {
            outputs: [{ amount: 2, id: FAKE_ONCHAIN_KEYSET_ID, B_: `02${"11".repeat(32)}` }],
            signatures: [{ amount: 2, id: FAKE_ONCHAIN_KEYSET_ID, C_: `02${"22".repeat(32)}` }],
          };

    const result = await mintBrowserOnchainDeposit(address.quoteRecordId, h.runtime);

    expect(result).toMatchObject({ kind: "outcome", outcome: { kind: "pending" } });
    expect(h.fake.calls.refusals).toEqual([11006]);
    const row = await h.database.onchainMintQuotes.get([SCOPE, address.quoteRecordId]);
    expect(row?.quote.activeMintOperation).not.toBeNull();
    expect(row?.quote.mintOperationCount).toBe(1);
  });

  it("refreshes the limits and backs off after a repeated refusal", async () => {
    const h = await harness();
    const address = await openBrowserOnchainDeposit(MINT_URL, h.runtime);
    h.fake.pay(address.quoteId, 3_000n);
    h.fake.setLimits(1_000, 2_000);

    const refused = await mintBrowserOnchainDeposit(address.quoteRecordId, h.runtime);

    // Two parts were refused, and the mint signed neither of them.
    expect(refused).toEqual({ kind: "refused", retryAtMs: NOW_MS + BACKOFF_MS });
    expect(h.fake.calls.refusals).toEqual([11006, 11006]);
    expect(h.forgotten).toEqual([MINT_URL]);
    // A paid amount that is not minted keeps the old wallet, also after the expiry and its grace.
    expect(await handoffAt(h.database, AFTER_CONFIRMATION_GRACE_MS)).toBe("active-wallet-work");

    // Inside the backoff, the wallet does not ask the mint again.
    h.clock.nowMs = NOW_MS + BACKOFF_MS - 1;
    const waiting = await mintBrowserOnchainDeposit(address.quoteRecordId, h.runtime);
    expect(waiting).toEqual({ kind: "refused", retryAtMs: NOW_MS + BACKOFF_MS });
    expect(h.fake.calls.mintRequests).toBe(2);

    // After the backoff, the refreshed limits split the deposit inside the new range.
    h.settings = { ...SETTINGS, limits: { state: "enabled", minSat: 1, maxSat: 2 } };
    h.clock.nowMs = NOW_MS + BACKOFF_MS;
    const minted = await mintBrowserOnchainDeposit(address.quoteRecordId, h.runtime);
    expect(minted).toMatchObject({
      kind: "outcome",
      outcome: { kind: "settled", mintedMsat: "3000" },
    });
    expect(await custodyMsat(h.database)).toBe(3_000);
    // The two refused parts stay prepared. The quote decides: it can get a credit until its grace ends.
    const parts = await getProofOperations({ kinds: ["wallet-mint"] }, h.database);
    expect(parts.filter(({ state }) => state === "prepared")).toHaveLength(2);
    expect(await handoffAt(h.database, BEFORE_EXPIRY_MS)).toBe("active-wallet-work");
    expect(await handoffAt(h.database, AFTER_CONFIRMATION_GRACE_MS)).toBe("passed");
  });

  it("finishes a mint whose answer was lost through the restore port, and counts it once", async () => {
    const h = await harness();
    const address = await openBrowserOnchainDeposit(MINT_URL, h.runtime);
    h.fake.pay(address.quoteId, 3_000n);
    h.fake.control.loseNextMintResponse = true;

    await expect(mintBrowserOnchainDeposit(address.quoteRecordId, h.runtime)).rejects.toThrow(
      /response was lost/,
    );
    expect(await custodyMsat(h.database)).toBe(0);
    expect(await readOnchainDeposits(h.database, "a".repeat(64))).toEqual([]);
    expect(await handoffAt(h.database, AFTER_CONFIRMATION_GRACE_MS)).toBe("active-wallet-work");

    // The mint refuses the replay of an issued quote. The restore port gives its signatures.
    h.database.close();
    await h.database.open();
    const finished = await mintBrowserOnchainDeposit(address.quoteRecordId, h.runtime);
    expect(finished).toMatchObject({
      kind: "outcome",
      outcome: { kind: "settled", mintedMsat: "3000" },
    });
    expect(h.fake.calls.refusals).toEqual([20002]);
    expect(await custodyMsat(h.database)).toBe(3_000);

    const again = await mintBrowserOnchainDeposit(address.quoteRecordId, h.runtime);
    expect(again).toMatchObject({ kind: "outcome", outcome: { mintedMsat: "0" } });
    expect(await custodyMsat(h.database)).toBe(3_000);
    expect(h.fake.calls.mintRequests).toBe(2);
    expect(await readOnchainDeposits(h.database, "a".repeat(64))).toMatchObject([
      { type: "deposit", onchain: true, status: "completed", amountSubunits: 3_000 },
    ]);
  });

  it("settles a stored mint result whose quote record still binds the operation, with no second credit", async () => {
    const h = await harness();
    const address = await openBrowserOnchainDeposit(MINT_URL, h.runtime);
    h.fake.pay(address.quoteId, 3_000n);
    // The tab stops after it stores the proofs and before the quote record lets the operation go.
    const stopBeforeSettle = (
      changes: Record<string, unknown>,
      _key: unknown,
      stored: { quote: { activeMintOperation: unknown } },
    ) => {
      const released =
        changes["quote.activeMintOperation"] === null ||
        (changes.quote as { activeMintOperation?: unknown } | undefined)?.activeMintOperation ===
          null;
      if (released && stored.quote.activeMintOperation !== null) {
        throw new Error("the tab stopped before the settle");
      }
    };
    h.database.onchainMintQuotes.hook("updating", stopBeforeSettle as never);
    await expect(mintBrowserOnchainDeposit(address.quoteRecordId, h.runtime)).rejects.toThrow(
      /stopped before the settle/,
    );
    h.database.onchainMintQuotes.hook("updating").unsubscribe(stopBeforeSettle as never);
    expect(await custodyMsat(h.database)).toBe(3_000);
    const bound = (await h.database.onchainMintQuotes.get([SCOPE, address.quoteRecordId]))!;
    expect(bound.quote.activeMintOperation).not.toBeNull();
    // A bound operation alone keeps the old wallet, after the grace and with nothing else to mint.
    await h.database.onchainMintQuotes.put({
      ...bound,
      quote: { ...bound.quote, amountIssued: bound.quote.amountPaid },
    });
    expect(await handoffAt(h.database, AFTER_CONFIRMATION_GRACE_MS)).toBe("active-wallet-work");

    const settled = await mintBrowserOnchainDeposit(address.quoteRecordId, h.runtime);

    expect(settled).toMatchObject({ kind: "outcome", outcome: { kind: "settled" } });
    expect(
      (await h.database.onchainMintQuotes.get([SCOPE, address.quoteRecordId]))?.quote
        .activeMintOperation,
    ).toBeNull();
    expect(await custodyMsat(h.database)).toBe(3_000);
    expect(h.fake.calls.mintRequests).toBe(1);
    expect(await handoffAt(h.database, AFTER_CONFIRMATION_GRACE_MS)).toBe("passed");
  });

  it("doubles the backoff after each refusal up to one hour", () => {
    const backoff = new BrowserOnchainRefusalBackoff();
    const delays = [0, 1, 2, 3, 4, 5].map(() => backoff.record(SCOPE, "record", 0));
    expect(delays).toEqual([5, 10, 20, 40, 60, 60].map((minutes) => minutes * 60 * 1_000));
    expect(backoff.retryAt(SCOPE, "record", 60 * 60 * 1_000 - 1)).toBe(60 * 60 * 1_000);
    expect(backoff.retryAt(SCOPE, "record", 60 * 60 * 1_000)).toBeNull();
    backoff.clear(SCOPE, "record");
    expect(backoff.record(SCOPE, "record", 0)).toBe(5 * 60 * 1_000);
  });
});

describe("on-chain deposit start check", { timeout: FUNDS_TEST_TIMEOUT_MS }, () => {
  it("keeps one wallet notice per increase across the start check and the view", async () => {
    const h = await harness();
    const bell = useNotificationsStore.getState;
    const address = await openBrowserOnchainDeposit(MINT_URL, h.runtime);
    h.fake.pay(address.quoteId, 3_000n);
    const database = new BitcasterDB(browserWalletDatabaseName(SCOPE));
    databases.push(database);
    await database.open();
    const tab = { ...h.runtime, context: { ...h.runtime.context, database } };
    // Both writers must reach the same deposit lock before either can issue.
    const name = `bitcaster:onchain-deposit:${SCOPE}:${MINT_URL}`;
    const { start, view } = await locks.manager.request(name, async () => {
      const first = locks.manager.nextRequest(name);
      const start = checkBrowserOnchainDeposits(h.runtime);
      await first;
      const second = locks.manager.nextRequest(name);
      const view = mintBrowserOnchainDeposit(address.quoteRecordId, tab);
      await second;
      return { start, view };
    });
    const [summary, result] = await Promise.all([start, view]);
    expect(summary.mintedMsat).toBe("3000");
    expect(result).toMatchObject({ kind: "outcome", outcome: { mintedMsat: "0" } });
    expect(h.fake.calls.mintRequests).toBe(1);
    expect(bell().items).toMatchObject([
      {
        id: `deposit:${address.quoteRecordId}:3000`,
        kind: "deposit_received",
        filledAmountSubunits: 3000,
      },
    ]);
    h.fake.pay(address.quoteId, 2_000n);
    await mintBrowserOnchainDeposit(address.quoteRecordId, h.runtime);
    bell().clearAccountNotices();
    expect(bell().items.map((item) => item.filledAmountSubunits)).toEqual([2000, 3000]);
  });

  it("looks at the backoff again after it waited for the lock", async () => {
    const h = await harness();
    const { quoteRecordId } = await openBrowserOnchainDeposit(MINT_URL, h.runtime);
    const readSettings = vi.spyOn(h.runtime, "readSettings");
    const name = `bitcaster:onchain-deposit:${SCOPE}:${MINT_URL}`;
    const { check } = await locks.manager.request(name, async () => {
      const queued = locks.manager.nextRequest(name);
      const check = checkBrowserOnchainDeposits(h.runtime);
      await queued;
      h.runtime.backoff.record(SCOPE, quoteRecordId, NOW_MS);
      return { check };
    });
    await check;
    expect(readSettings).not.toHaveBeenCalled();
    expect(h.fake.calls.batchChecks).toEqual([]);
    expect(h.runtime.backoff.retryAt(SCOPE, quoteRecordId, NOW_MS)).not.toBeNull();
  });

  it("mints a paid deposit beside a record that the mint does not know", async () => {
    const h = await harness();
    const stale = await openBrowserOnchainDeposit(MINT_URL, h.runtime);
    h.clock.nowMs += 13 * HOUR_MS;
    const paid = await openBrowserOnchainDeposit(MINT_URL, h.runtime);
    expect(paid.quoteId).not.toBe(stale.quoteId);
    h.fake.forget(stale.quoteId);
    h.fake.pay(paid.quoteId, 3_000n);

    const summary = await checkBrowserOnchainDeposits(h.runtime);

    expect(summary).toEqual({ mintedMsat: "3000" });
    // The mint refused the batch, so each record was read alone.
    expect(h.fake.calls.batchChecks.map((ids) => [...ids].sort())).toEqual([
      [stale.quoteId, paid.quoteId].sort(),
    ]);
    expect([...h.fake.calls.singleReads].sort()).toEqual(
      expect.arrayContaining([stale.quoteId, paid.quoteId]),
    );
    const staleRow = await h.database.onchainMintQuotes.get([SCOPE, stale.quoteRecordId]);
    expect(staleRow?.quote.mintState).toBe("unknown");
    expect(await custodyMsat(h.database)).toBe(3_000);
  });

  it("backs off a refused record, refreshes the limits, and skips the record until the backoff ends", async () => {
    const h = await harness();
    const address = await openBrowserOnchainDeposit(MINT_URL, h.runtime);
    h.fake.pay(address.quoteId, 3_000n);
    h.fake.setLimits(1_000, 2_000);

    expect(await checkBrowserOnchainDeposits(h.runtime)).toEqual({ mintedMsat: "0" });
    expect(h.forgotten).toEqual([MINT_URL]);
    expect(h.fake.calls.mintRequests).toBe(2);

    expect(await checkBrowserOnchainDeposits(h.runtime)).toEqual({ mintedMsat: "0" });
    expect(h.fake.calls.mintRequests).toBe(2);
  });
});

describe("on-chain payment notices", { timeout: FUNDS_TEST_TIMEOUT_MS }, () => {
  const outpoint = (index: number) => `${index.toString(16).padStart(64, "0")}:0`;
  const payment = (confirmations: number, changes = {}) => ({
    outpoint: outpoint(1),
    amount: 3_000,
    confirmations,
    eligible: true,
    ...changes,
  });

  async function deposit(confirmations: number | null = 3) {
    const h = await harness();
    h.settings = { ...SETTINGS, confirmations };
    const { quoteId, quoteRecordId } = await openBrowserOnchainDeposit(MINT_URL, h.runtime);
    // Record each notice. The bell alone would hide a second one with the same ID.
    const shown: Notification[] = [];
    const { add } = useNotificationsStore.getInitialState();
    useNotificationsStore.setState({
      add: (notice) => {
        shown.push(notice);
        add(notice);
      },
    });
    /** Another tab: its own database connection and bell, on the same locks and browser storage. */
    const secondTab = async (): Promise<BrowserOnchainDepositRuntime> => {
      const database = new BitcasterDB(browserWalletDatabaseName(SCOPE));
      databases.push(database);
      await database.open();
      return {
        ...h.runtime,
        backoff: new BrowserOnchainRefusalBackoff(),
        context: { ...h.runtime.context, database },
      };
    };
    return {
      ...h,
      quoteId,
      quoteRecordId,
      secondTab,
      /** One read of the open view, or of the loop after it closed. */
      read: (payments?: unknown, runtime = h.runtime) => {
        h.fake.detect(quoteId, payments);
        return mintBrowserOnchainDeposit(quoteRecordId, runtime);
      },
      kinds: () => shown.map(({ kind }) => kind),
      shown,
      waits: () => waitingDeposits(h.clock.nowMs).includes(quoteRecordId),
    };
  }

  it("shows a waiting payment once, through blocks, eviction, return, and Clear all", async () => {
    const h = await deposit();
    // The view showed the address. It waits also after a read without a payment.
    markDepositWait(h.quoteRecordId, NOW_MS);
    await h.read([]);
    expect(h.kinds()).toEqual([]);
    expect(h.waits()).toBe(true);
    await h.read([payment(0)]);
    expect(h.shown).toMatchObject([
      {
        id: `deposit-detected:${h.quoteRecordId}:${outpoint(1)}`,
        kind: "deposit_detected",
        filledAmountSubunits: 3_000,
        occurredAt: NOW_MS,
        read: false,
      },
    ]);
    expect(h.waits()).toBe(true);
    const bell = useNotificationsStore.getState;
    bell().clearAccountNotices();
    expect(bell().items).toHaveLength(1);
    await h.read([payment(1)]);
    await h.read([]);
    expect(bell().items).toHaveLength(1);
    bell().clear();
    await h.read([payment(0)]);
    await checkBrowserOnchainDeposits(h.runtime);
    expect(h.kinds()).toHaveLength(1);

    h.fake.pay(h.quoteId, 3_000n);
    await h.read([payment(3)]);
    expect(h.kinds()).toEqual(["deposit_detected", "deposit_received"]);
    expect(h.waits()).toBe(false);
  });

  it("shows one notice when two tabs read the payment at the same time", async () => {
    const h = await deposit();
    h.fake.detect(h.quoteId, [payment(0)]);
    const tab = await h.secondTab();
    await Promise.all([
      mintBrowserOnchainDeposit(h.quoteRecordId, h.runtime),
      checkBrowserOnchainDeposits(tab),
      mintBrowserOnchainDeposit(h.quoteRecordId, tab),
    ]);
    expect(h.fake.calls.singleReads).toHaveLength(2);
    expect(h.fake.calls.batchChecks).toHaveLength(1);
    expect(h.kinds()).toEqual(["deposit_detected"]);
  });

  it("names a payment below the minimum apart and does not wait for it", async () => {
    const h = await deposit();
    await h.read([payment(0, { eligible: false, amount: 1_000 })]);
    await h.read([payment(9, { eligible: false, amount: 1_000 })]);
    expect(h.shown).toMatchObject([{ kind: "deposit_below_minimum", filledAmountSubunits: 1_000 }]);
    expect(h.waits()).toBe(false);
  });

  it("leaves a payment that is credited at the first read to the notice of the credit", async () => {
    const h = await deposit();
    h.fake.pay(h.quoteId, 3_000n);
    h.fake.detect(h.quoteId, [payment(3)]);
    await checkBrowserOnchainDeposits(h.runtime);
    // A block reorganization can put the payment back in the mempool.
    await h.read([payment(0)]);
    expect(h.kinds()).toEqual(["deposit_received"]);
  });

  it("waits for the credit of a payment that has its confirmations, without a notice", async () => {
    const h = await deposit();
    await h.read([payment(3)]);
    expect(h.kinds()).toEqual([]);
    expect(h.waits()).toBe(true);
    // A second payment waits also when `amount_paid` covers its amount.
    h.fake.pay(h.quoteId, 3_000n);
    await h.read([payment(1, { outpoint: outpoint(2) })]);
    expect(h.kinds()).toEqual(["deposit_received", "deposit_detected"]);
    expect(h.waits()).toBe(true);
  });

  it.each(["pending", "blocked"])("a %s credit neither ends nor renews the wait", async (kind) => {
    const h = await deposit();
    markDepositWait(h.quoteRecordId, NOW_MS);
    h.fake.pay(h.quoteId, 3_000n);
    if (kind === "blocked")
      vi.spyOn(h.runtime, "readSettings").mockResolvedValue({
        ...SETTINGS,
        limits: { state: "enabled", minSat: 5, maxSat: 9 },
      });
    h.fake.setLimits(1_000, 2_000);
    // The wallet cannot tell if the mint signed the refused part.
    h.intercept.restore = () =>
      h.fake.calls.refusals.length === 0
        ? { outputs: [], signatures: [] }
        : { outputs: [], signatures: [{}] };
    h.clock.nowMs += HOUR_MS / 2;
    expect(await h.read([payment(3)])).toMatchObject({ outcome: { kind } });
    expect(h.waits()).toBe(true);
    h.clock.nowMs += HOUR_MS / 2 + 1;
    expect(h.waits()).toBe(false);
  });

  it("does not take a missing list for the end of a waiting payment", async () => {
    const h = await deposit();
    h.fake.pay(h.quoteId, 3_000n);
    await h.read([payment(3), payment(0, { outpoint: outpoint(2) })]);
    await h.read();
    expect(h.waits()).toBe(true);
    await h.read([payment(3)]);
    expect(h.waits()).toBe(false);
  });

  it("shows the next payments after a notice that failed", async () => {
    const h = await deposit();
    const { add } = useNotificationsStore.getState();
    const failing = vi.fn(add).mockImplementationOnce(() => {
      throw new Error("quota");
    });
    useNotificationsStore.setState({ add: failing });
    const payments = [payment(0), payment(0, { outpoint: outpoint(2) })];
    expect(await h.read(payments)).toMatchObject({ kind: "outcome" });
    await h.read(payments);
    expect(h.shown.map(({ id }) => id)).toEqual([
      `deposit-detected:${h.quoteRecordId}:${outpoint(2)}`,
    ]);
  });

  it("compares the amounts when the mint names no confirmation count", async () => {
    const h = await deposit(null);
    h.fake.pay(h.quoteId, 3_000n);
    await h.read([payment(0, { outpoint: outpoint(2) }), payment(2)]);
    expect(h.shown.filter(({ kind }) => kind === "deposit_detected")).toMatchObject([
      { id: `deposit-detected:${h.quoteRecordId}:${outpoint(2)}` },
    ]);
  });

  it("shows nothing for a missing or malformed list, and stores no payment with the quote", async () => {
    const h = await deposit();
    await h.read();
    await h.read([payment(0), { outpoint: "x" }]);
    expect(h.kinds()).toEqual([]);
    expect(h.waits()).toBe(false);
    // A listed payment authorizes nothing.
    await h.read([payment(50)]);
    expect(h.fake.calls.mintRequests).toBe(0);
    const row = await h.database.onchainMintQuotes.get([SCOPE, h.quoteRecordId]);
    expect(row?.quote.amountPaid).toBe("0");
    expect(JSON.stringify(row)).not.toContain(outpoint(1));
  });

  it.each(["logout", "another wallet"])("shows and stores nothing after %s", async (change) => {
    const h = await deposit();
    const setItem = vi.fn();
    const check = h.wallet.checkMintQuoteOnchain.bind(h.wallet);
    vi.spyOn(h.wallet, "checkMintQuoteOnchain").mockImplementation(async (id) => {
      const answer = await check(id);
      if (change === "another wallet") h.profile.changed = true;
      else vi.stubGlobal("localStorage", { getItem: () => null, setItem });
      return answer;
    });
    await h.read([payment(0)]);
    expect(h.kinds()).toEqual([]);
    expect(setItem).not.toHaveBeenCalled();
    expect(h.waits()).toBe(false);
  });

  it("keeps the refusal, and stores no wait, when the refusal arrives after the logout", async () => {
    const h = await deposit();
    const setItem = vi.fn();
    markDepositWait(h.quoteRecordId, NOW_MS);
    vi.spyOn(h.wallet, "checkMintQuoteOnchain").mockImplementation(async () => {
      vi.stubGlobal("localStorage", { getItem: () => null, setItem });
      throw new MintOperationError(11006, "refused");
    });
    const refused = { kind: "refused", retryAtMs: NOW_MS + BACKOFF_MS };
    expect(await h.read()).toEqual(refused);
    expect(await h.read()).toEqual(refused);
    expect(h.wallet.checkMintQuoteOnchain).toHaveBeenCalledOnce();
    expect(h.forgotten).toEqual([MINT_URL]);
    expect(setItem).not.toHaveBeenCalled();
  });

  it("returns the other credits of a check when the wait of a refused quote cannot be stored", async () => {
    const h = await deposit();
    h.clock.nowMs += 13 * HOUR_MS;
    const other = await openBrowserOnchainDeposit(MINT_URL, h.runtime);
    h.fake.pay(h.quoteId, 3_000n);
    h.fake.pay(other.quoteId, 2_000n);
    h.fake.setLimits(1_000, 2_000);
    const setItem = vi.fn();
    const record = h.runtime.backoff.record.bind(h.runtime.backoff);
    vi.spyOn(h.runtime.backoff, "record").mockImplementation((...refusal) => {
      vi.stubGlobal("localStorage", { getItem: () => null, setItem });
      return record(...refusal);
    });
    expect(await checkBrowserOnchainDeposits(h.runtime)).toEqual({ mintedMsat: "2000" });
    expect(h.forgotten).toEqual([MINT_URL]);
    expect(setItem).not.toHaveBeenCalled();
  });

  it.each(["single", "batch"])("a paid amount waits after a refused %s mint", async (read) => {
    const h = await deposit();
    h.fake.pay(h.quoteId, 3_000n);
    h.fake.setLimits(1_000, 2_000);
    if (read === "batch") await checkBrowserOnchainDeposits(h.runtime);
    else expect(await h.read()).toMatchObject({ kind: "refused" });
    expect(h.waits()).toBe(true);
  });

  it("starts no wait for an old address after a refusal, but renews a present wait", async () => {
    const h = await deposit();
    const refuse = async () => {
      throw new MintOperationError(50000, "Database error");
    };
    vi.spyOn(h.wallet, "checkMintQuoteOnchain").mockImplementation(refuse);
    vi.spyOn(h.wallet, "checkMintQuoteBatch").mockImplementation(refuse);
    // The mark of an old address can still be in storage.
    markDepositWait(h.quoteRecordId, NOW_MS - 2 * HOUR_MS);
    await checkBrowserOnchainDeposits(h.runtime);
    expect(h.waits()).toBe(false);
    h.clock.nowMs += HOUR_MS;
    expect(await h.read()).toMatchObject({ kind: "refused" });
    expect(h.waits()).toBe(false);

    markDepositWait(h.quoteRecordId, h.clock.nowMs);
    h.clock.nowMs += HOUR_MS / 2;
    await checkBrowserOnchainDeposits(h.runtime);
    h.clock.nowMs += HOUR_MS;
    expect(h.waits()).toBe(true);
  });

  it("keeps the wait through a failed and a refused read, and ends it for an unknown quote", async () => {
    const h = await deposit();
    await h.read([payment(0)]);
    vi.spyOn(h.wallet, "checkMintQuoteOnchain").mockRejectedValueOnce(new Error("offline"));
    await expect(h.read([payment(0)])).rejects.toThrow("offline");
    expect(h.waits()).toBe(true);
    // A refused credit still waits. It counts from the last refusal.
    h.fake.pay(h.quoteId, 3_000n);
    h.fake.setLimits(1_000, 2_000);
    h.clock.nowMs += HOUR_MS;
    expect(await h.read([payment(3)])).toMatchObject({ kind: "refused" });
    expect(h.waits()).toBe(true);
    h.clock.nowMs += HOUR_MS;
    await checkBrowserOnchainDeposits(h.runtime);
    expect(h.waits()).toBe(true);
    h.clock.nowMs += HOUR_MS;
    h.fake.forget(h.quoteId);
    await mintBrowserOnchainDeposit(h.quoteRecordId, h.runtime);
    expect(h.waits()).toBe(false);
  });

  it("shows at most one notice for each payment in random chain histories", async () => {
    for (let seed = 1; seed <= 12; seed += 1) {
      let state = seed;
      const random = (limit: number) => {
        state = (state * 48_271) % 2_147_483_647;
        return state % limit;
      };
      const h = await deposit();
      const readers = [h.runtime, await h.secondTab()];
      const outputs: Array<{
        id: string;
        amount: number;
        eligible: boolean;
        depth: number | null;
        credited: boolean;
      }> = [];
      const expected = new Map<string, string>();
      const first = new Set<string>();
      for (let step = 0; step < 25; step += 1) {
        const target = outputs.length ? outputs[random(outputs.length)] : undefined;
        const action = random(6);
        if (action === 0 && outputs.length < 6) {
          outputs.push({
            id: outpoint(outputs.length + 1),
            amount: 1_000 * (2 + random(3)),
            eligible: random(4) > 0,
            depth: random(5),
            credited: false,
          });
        } else if (action <= 2) {
          for (const output of outputs) if (output.depth !== null) output.depth += 1;
        } else if (action === 3 && target) target.depth = null;
        else if (action === 4 && target) target.depth ??= random(2);
        else if (action === 5) useNotificationsStore.getState().clear();
        for (const output of outputs) {
          if (!output.eligible || output.credited || (output.depth ?? 0) < 3) continue;
          // The credit can come some reads after the last confirmation.
          if (random(3) === 0) continue;
          output.credited = true;
          h.fake.pay(h.quoteId, BigInt(output.amount));
          h.fake.mintByOtherHolder(h.quoteId, BigInt(output.amount));
        }
        const listed = random(8) === 0 ? null : outputs.filter(({ depth }) => depth !== null);
        h.fake.detect(
          h.quoteId,
          listed?.map(({ id, amount, eligible, depth }) => ({
            outpoint: id,
            amount,
            eligible,
            confirmations: depth,
          })),
        );
        for (const { id, eligible, depth } of listed ?? []) {
          if (first.has(id)) continue;
          first.add(id);
          if (!eligible) expected.set(id, "deposit_below_minimum");
          else if (depth! < 3) expected.set(id, "deposit_detected");
        }
        const reader = readers[random(2)]!;
        const waited = h.waits();
        if (random(3) === 0) await checkBrowserOnchainDeposits(reader);
        else await mintBrowserOnchainDeposit(h.quoteRecordId, reader);

        const shown = h.shown.filter(({ kind }) => kind !== "deposit_received");
        const byOutpoint = shown.map(({ id, kind }) => [id.split(":").slice(2).join(":"), kind]);
        expect(byOutpoint.sort(), `seed ${seed}, step ${step}`).toEqual([...expected].sort());
        if (listed === null) expect(h.waits(), `seed ${seed}, step ${step}`).toBe(waited);
        if (listed?.some(({ eligible, depth }) => eligible && depth! < 3))
          expect(h.waits(), `seed ${seed}, step ${step}`).toBe(true);
      }
      for (const { context } of readers) context.database.close();
      await Dexie.delete(browserWalletDatabaseName(SCOPE));
      localStorage.setItem("bitcaster-onchain-deposit-waits", "{}");
      localStorage.setItem("bitcaster-onchain-deposit-notices", "[]");
      vi.restoreAllMocks();
    }
  });
});

describe("on-chain restore port", { timeout: FUNDS_TEST_TIMEOUT_MS }, () => {
  it("returns the proofs of every output, of some outputs, or of none", async () => {
    const h = await harness();
    const outputs = await preparedOutputs(h, 3_000);
    expect(await restoreSignedOnchainMintOutputs(h.wallet, restoreInput(outputs))).toEqual([]);

    await h.fake.customRequest({
      endpoint: `${MINT_URL}/v1/mint/onchain`,
      method: "POST",
      requestBody: h.lastMintRequest(),
    } as RequestOptions);
    const all = await restoreSignedOnchainMintOutputs(h.wallet, restoreInput(outputs));
    expect(all.map((proof) => proof.secret)).toEqual(outputs.map((output) => output.secret));

    const answer = await h.fake.customRequest<{ outputs: unknown[]; signatures: unknown[] }>({
      endpoint: `${MINT_URL}/v1/restore`,
      method: "POST",
      requestBody: { outputs: outputs.map((output) => output.blindedMessage) },
    } as RequestOptions);
    h.intercept.restore = () => ({
      outputs: answer.outputs.slice(1),
      signatures: answer.signatures.slice(1),
    });
    const some = await restoreSignedOnchainMintOutputs(h.wallet, restoreInput(outputs));
    expect(some.map((proof) => proof.secret)).toEqual(
      outputs.slice(1).map((output) => output.secret),
    );
  });

  it.each([202, null])("rejects empty status %s despite a concurrent 200", async (status) => {
    const h = await harness();
    const input = restoreInput(await preparedOutputs(h, 3000));
    h.intercept.status = status;
    h.intercept.restore = async () => {
      await h.wallet.mint.getKeys();
      return { outputs: [], signatures: [] };
    };
    await expect(restoreSignedOnchainMintOutputs(h.wallet, input)).rejects.toThrow();
  });

  it("throws on a malformed or a failed restore answer instead of reporting no signature", async () => {
    const h = await harness();
    const outputs = await preparedOutputs(h, 3_000);
    const requested = outputs.map((output) => output.blindedMessage);
    const signature = { amount: 2, id: FAKE_ONCHAIN_KEYSET_ID, C_: `02${"22".repeat(32)}` };
    const malformed: Array<() => unknown> = [
      // An output that the wallet did not ask for.
      () => ({
        outputs: [{ ...requested[0], B_: `02${"11".repeat(32)}` }],
        signatures: [signature],
      }),
      // One output twice.
      () => ({ outputs: [requested[0], requested[0]], signatures: [signature, signature] }),
      // A signature of another keyset.
      () => ({
        outputs: [requested[0]],
        signatures: [{ ...signature, id: FAKE_ONCHAIN_SECOND_KEYSET_ID }],
      }),
      // No signature list.
      () => ({ outputs: [] }),
      () => {
        throw new HttpResponseError("Bad gateway", 502);
      },
    ];
    for (const answer of malformed) {
      h.intercept.restore = answer;
      await expect(
        restoreSignedOnchainMintOutputs(h.wallet, restoreInput(outputs)),
      ).rejects.toThrow();
    }
  });
});

async function harness() {
  const fake = createFakeOnchainMint({
    minMsat: 2_000,
    maxMsat: 5_000,
    nowUnixSeconds: NOW_MS / 1_000,
  });
  const intercept: {
    status?: number | null;
    restore: ((body: unknown) => unknown) | null;
    afterQuote: (() => void) | null;
  } = { restore: null, afterQuote: null };
  let lastMintRequest: unknown = null;
  const customRequest = async <T>(args: RequestOptions): Promise<T> => {
    const path = new URL(args.endpoint).pathname;
    if (path === "/v1/restore" && intercept.restore !== null) {
      const { status = 200 } = intercept;
      if (status)
        args.onResponseMeta?.({ endpoint: args.endpoint, status, headers: new Headers() });
      return intercept.restore(args.requestBody) as T;
    }
    const answer = await fake.customRequest<T>(args);
    if (path === "/v1/mint/quote/onchain" && intercept.afterQuote !== null) {
      intercept.afterQuote();
      intercept.afterQuote = null;
    }
    return answer;
  };
  const walletWith = async (counterSource?: CounterSource) => {
    const wallet = new Wallet(new Mint(MINT_URL, { customRequest }), {
      unit: "msat",
      bip39seed: SEED,
      ...(counterSource === undefined ? {} : { counterSource }),
    });
    await wallet.loadMint();
    return wallet;
  };
  const database = new BitcasterDB(browserWalletDatabaseName(SCOPE));
  database.on("populate", (transaction) => {
    for (const keysetId of [FAKE_ONCHAIN_KEYSET_ID, FAKE_ONCHAIN_SECOND_KEYSET_ID]) {
      transaction.table("walletCounterAssociations").put({
        scopeId: SCOPE,
        normalizedMint: MINT_URL,
        unit: "msat",
        keysetId,
        recoveryComplete: true,
      });
    }
  });
  databases.push(database);
  await database.open();
  const wallet = await walletWith();
  const checkQuote = wallet.mint.checkMintQuoteOnchain.bind(wallet.mint);
  vi.spyOn(Mint.prototype, "checkMintQuoteOnchain").mockImplementation(checkQuote);
  const profile = { changed: false };
  const clock = { nowMs: NOW_MS };
  const forgotten: string[] = [];
  const state = { settings: SETTINGS as BrowserOnchainDepositSettings | null };
  const runtime: BrowserOnchainDepositRuntime = {
    context: {
      mnemonic: MNEMONIC,
      activeMintUrl: MINT_URL,
      database,
      seed: SEED,
      scopeId: SCOPE,
      requireCapturedProfile: () => {
        if (profile.changed) throw new Error("The wallet profile changed during mint recovery.");
      },
    },
    lockManager: locks.manager,
    backoff: new BrowserOnchainRefusalBackoff(),
    walletFor: async () => wallet,
    draftWalletFor: async (_mintUrl, counterSource) => {
      const draft = await walletWith(counterSource);
      const prepareMint = draft.prepareMint.bind(draft);
      draft.prepareMint = (async (...args: Parameters<typeof prepareMint>) => {
        const preview = await prepareMint(...args);
        lastMintRequest = preview.payload;
        return preview;
      }) as typeof draft.prepareMint;
      return draft;
    },
    readSettings: async () => state.settings,
    forgetSettings: (mintUrl) => {
      forgotten.push(mintUrl);
    },
    now: () => clock.nowMs,
  };
  return {
    fake,
    intercept,
    database,
    wallet,
    walletWith,
    profile,
    clock,
    forgotten,
    runtime,
    get settings() {
      return state.settings;
    },
    set settings(value: BrowserOnchainDepositSettings | null) {
      state.settings = value;
    },
    lastMintRequest: () => lastMintRequest,
    changeProfileAfterNextQuote() {
      intercept.afterQuote = () => {
        profile.changed = true;
      };
    },
  };
}

/** Exact NUT-20 signed outputs of one 3,000 msat part of a paid quote. */
async function preparedOutputs(h: Awaited<ReturnType<typeof harness>>, amountMsat: number) {
  const key = deriveNut20QuoteKey(SEED, 0);
  const quote = await h.wallet.createMintQuoteOnchain(key.pubkey);
  h.fake.pay(quote.quote, BigInt(amountMsat));
  const draft = await h.runtime.draftWalletFor(MINT_URL, createEphemeralCounterSource());
  const preview = await draft.prepareMint(
    "onchain",
    amountMsat,
    { quote: quote.quote, pubkey: key.pubkey },
    { privkey: key.privateKey },
  );
  return serializeDurableWalletMintOperation({
    operationId: "restore-port-test",
    mintUrl: MINT_URL,
    unit: "msat",
    preview,
  }).preview.outputData;
}

function restoreInput(outputs: Awaited<ReturnType<typeof preparedOutputs>>) {
  return { mintUrl: MINT_URL, unit: "msat", outputs };
}

/** The account removal wallet-work result at a browser time. */
async function handoffAt(database: BitcasterDB, nowMs: number): Promise<string> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(nowMs);
  try {
    return await removalWorkCheck(database, SCOPE);
  } finally {
    vi.useRealTimers();
  }
}

async function custodyMsat(database: BitcasterDB): Promise<number> {
  const proofs = await getCanonicalSelectableProofs(SCOPE, database);
  return (proofs ?? []).reduce((total, proof) => total + amountToNumber(proof.amount), 0);
}
