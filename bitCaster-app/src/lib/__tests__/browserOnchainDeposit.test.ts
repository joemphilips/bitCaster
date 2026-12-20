// @vitest-environment node
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { useNotificationsStore } from "@/stores/notifications";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createEphemeralCounterSource,
  HttpResponseError,
  Mint,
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
  vi.stubGlobal("localStorage", {
    getItem: (name: keyof typeof records) => JSON.stringify(records[name]) ?? null,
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
    h.intercept.restore = () => ({
      outputs: [{ amount: 2, id: FAKE_ONCHAIN_KEYSET_ID, B_: `02${"11".repeat(32)}` }],
      signatures: [{ amount: 2, id: FAKE_ONCHAIN_KEYSET_ID, C_: `02${"22".repeat(32)}` }],
    });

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
