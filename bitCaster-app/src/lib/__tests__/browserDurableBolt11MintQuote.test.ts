import { signedFirst } from "./interruptedRecovery";
// @vitest-environment node
import "fake-indexeddb/auto";
import { REGULAR_KEYSET, signOutputs } from "./fixtures/browserCtfRedeemFixture";
import { interruptedRecovery } from "./interruptedRecovery";
import Dexie from "dexie";
import {
  OutputData,
  Keyset,
  MintOperationError,
  deriveKeysetId,
  Wallet as CashuWallet,
  Mint as CashuMint,
  type CounterSource,
} from "@cashu/cashu-ts";
import { isMintAmountOutsideLimitError } from "@bitcaster/client-sdk/mintPaymentLimits";
import {
  createDurableBolt11MintQuote,
  type DurableBolt11MintQuote,
} from "@bitcaster/client-sdk/durableBolt11MintQuote";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BitcasterDB, getProofOperation, prepareProofOperation } from "@/stores/proof-db";
import { BrowserWalletCounterDexieStore } from "@/stores/browser-wallet-counter-db";
import { browserWalletDatabaseName } from "../browserWalletProfile";
import { browserWalletScope } from "../browserCtfRangeOrderSource";
import { useActivityLogStore } from "@/stores/activity-log";
import { removalWorkCheck } from "@/test/seedHandoff";

const mocks = vi.hoisted(() => {
  const wallet = {
    mint: { mintUrl: "https://mint.test", restore: vi.fn(async () => ({ outputs: [] })) },
    createMintQuote: vi.fn(),
    prepareMint: vi.fn(),
    checkMintQuote: vi.fn(),
    completeMint: vi.fn(),
    getKeyset: vi.fn(),
  };
  let context: any;
  let source: CounterSource;
  const privateFactory = vi.fn(async (input: { counterSource: CounterSource }) => {
    source = input.counterSource;
    return wallet;
  });
  const restoreExactMintOutputs = vi.fn();
  const waitForMintQuotePaidForUnit = vi.fn();
  const browserDurableWalletMintStore = vi.fn((input: any) => ({
    loadOperation: async (operationId: string) => {
      const record = await input.context.database.proofOperations.get(operationId);
      if (!record) return null;
      const operation = record.metadata.durableWalletOperation;
      return {
        operation,
        state: record.state === "completed" ? "completed" : "prepared",
        result: record.resultProofs?.receive ? { receive: record.resultProofs.receive } : null,
      };
    },
    persistCompletedResult: async ({ operation, result }: any) => {
      await input.context.database.proofOperations.update(operation.operationId, {
        state: "completed",
        resultProofs: { receive: result.receive },
      });
      return "completed" as const;
    },
  }));
  return {
    wallet,
    privateFactory,
    source: () => source,
    attachSource: (value: CounterSource) => {
      source = value;
    },
    context: () => context,
    setContext: (value: unknown) => {
      context = value;
    },
    restoreExactMintOutputs,
    waitForMintQuotePaidForUnit,
    browserDurableWalletMintStore,
  };
});

vi.mock("@/stores/wallet", () => ({
  getWalletForMnemonicUnit: vi.fn(async () => mocks.wallet),
  createUncachedWalletForMnemonicUnit: mocks.privateFactory,
}));

vi.mock("@/lib/cashu", () => ({
  advanceWalletKeysetCounterPastSignedOutputs: vi.fn(),
  captureBrowserMintPersistenceContext: () => mocks.context(),
  browserDurableWalletMintStore: mocks.browserDurableWalletMintStore,
  restoreExactMintOutputs: mocks.restoreExactMintOutputs,
  waitForMintQuotePaidForUnit: mocks.waitForMintQuotePaidForUnit,
}));

import {
  BROWSER_BOLT11_MINT_RECOVERY_LIMIT,
  createBrowserDurableBolt11MintQuote,
  hasPaidUnmintedBrowserMintQuote,
  hideBrowserDurableBolt11MintQuote,
  recoverBrowserDurableBolt11MintQuotes,
  recoverBrowserDurableBolt11MintQuotesInPass,
  subscribeActiveBrowserDurableBolt11MintQuote,
  watchPendingBrowserDurableBolt11MintQuotes,
} from "../browserDurableBolt11MintQuote";

const { browserDurableWalletMintStore } =
  await vi.importActual<typeof import("../cashu")>("../cashu");
const SCOPE = browserWalletScope(new Uint8Array(64)).scopeId;
const MINT_URL = "https://mint.test";
const UNIT = "sat";
const KEYS = {
  "1": "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
  "4": "02c6047f9441ed7d6d3045406e95c07cd85aebdb516f55814a08a6e08c46b3e47d4",
  "32": "02f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9",
  "64": "02e493dbf1c10d80f3581e4904930b1404cc6c13900ee0758474fa94abe8c4cd13",
};
const KEYSET_ID = deriveKeysetId(KEYS, { unit: "sat", versionByte: 1 });
const FOREIGN_KEYSET_ID = `01${"22".repeat(32)}`;
const PROOFS = [{ id: KEYSET_ID, amount: 100, secret: "output-1", C: "proof-C" }] as never;
const databases: BitcasterDB[] = [];

beforeEach(async () => {
  useActivityLogStore.setState({ items: [] });
  mocks.privateFactory.mockClear();
  mocks.privateFactory.mockImplementation(async (input) => {
    mocks.attachSource(input.counterSource);
    return mocks.wallet;
  });
  const keyset = new Keyset(KEYSET_ID, UNIT, true, 0);
  keyset.keys = KEYS;
  mocks.wallet.getKeyset.mockReturnValue(keyset);
  mocks.wallet.createMintQuote.mockReset();
  mocks.wallet.prepareMint.mockReset();
  mocks.wallet.checkMintQuote.mockReset();
  mocks.wallet.completeMint.mockReset();
  mocks.restoreExactMintOutputs.mockReset();
  mocks.waitForMintQuotePaidForUnit.mockReset();
  mocks.waitForMintQuotePaidForUnit.mockResolvedValue(() => undefined);
  mocks.browserDurableWalletMintStore.mockReset();
  mocks.wallet.createMintQuote.mockResolvedValue({
    quote: "quote-1",
    request: "lnbc1invoice",
    expiry: 50,
  });
  mocks.wallet.prepareMint.mockImplementation(async (_method, _amount, _quote, options) => {
    const range = await mocks.source().reserve(KEYSET_ID, 1);
    options?.onCountersReserved?.({
      keysetId: KEYSET_ID,
      ...range,
      next: range.start + range.count,
    });
    return mintPreview("quote-1", "output-1");
  });
  mocks.wallet.checkMintQuote.mockResolvedValue({ state: "UNPAID" });
  mocks.wallet.completeMint.mockResolvedValue(PROOFS);
  mocks.restoreExactMintOutputs.mockResolvedValue(PROOFS);
  const database = new BitcasterDB(browserWalletDatabaseName(SCOPE));
  const counters = new BrowserWalletCounterDexieStore({ database, scopeId: SCOPE });
  await counters.restoreInContext(
    { mintUrl: MINT_URL, unit: UNIT },
    KEYSET_ID,
    7,
    false,
    () => undefined,
  );
  databases.push(database);
  let activeScope = SCOPE;
  mocks.setContext({
    activeMintUrl: MINT_URL,
    database,
    mnemonic: "seed words",
    scopeId: SCOPE,
    seed: new Uint8Array(32),
    lockManager: {
      request: async (_name: string, _options: LockOptions, action: () => Promise<unknown>) =>
        action(),
    },
    requireCapturedProfile: () => {
      if (activeScope !== SCOPE)
        throw new Error("The wallet profile changed during mint recovery.");
    },
    switchProfile: () => {
      activeScope = "scope-other";
    },
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    databases.splice(0).map(async (database) => {
      database.close();
      await database.delete();
    }),
  );
});

describe("browser durable BOLT11 mint quote coordinator", () => {
  it.each(["offline", "clean", "stale"])("guards invoice %s", async (mode) => {
    const { wallet } = mocks;
    const context = mocks.context();
    const database: BitcasterDB = context.database;
    context.seed = new Uint8Array(64);
    const unit = "msat";
    const id = REGULAR_KEYSET.id;
    const keyset = new Keyset(id, unit, true, 0);
    keyset.keys = REGULAR_KEYSET.keys;
    wallet.getKeyset.mockReturnValue(keyset);
    await new BrowserWalletCounterDexieStore({ database, scopeId: SCOPE }).restoreInContext(
      { mintUrl: MINT_URL, unit },
      id,
      0,
      false,
      () => undefined,
    );
    wallet.mint.restore.mockClear();
    const start = mode === "stale" ? 151 : 0;
    if (start) await signedFirst(database, SCOPE);
    const output = OutputData.createSingleDeterministicData(1, context.seed, start, id);
    wallet.prepareMint.mockImplementationOnce(async (_method, _amount, quote, options) => {
      const range = await mocks.source().reserve(id, 1);
      options.onCountersReserved({ keysetId: id, ...range, next: start + 1 });
      return {
        method: "bolt11",
        payload: { quote: quote.quote, outputs: [output.blindedMessage] },
        outputData: [output],
        keysetId: id,
        quote,
      };
    });
    if (mode === "offline") {
      const before = await quoteFacts();
      wallet.mint.restore.mockRejectedValueOnce(Error("offline"));
      await expect(
        createBrowserDurableBolt11MintQuote({ amount: 1, unit, mintUrl: MINT_URL }),
      ).rejects.toThrow("offline");
      expect(await quoteFacts()).toEqual(before);
      expect(await database.custodyReservations.count()).toBe(0);
      return;
    }
    mocks.browserDurableWalletMintStore.mockImplementation(browserDurableWalletMintStore);
    mocks.restoreExactMintOutputs.mockResolvedValueOnce(signOutputs([output]));
    vi.stubGlobal("navigator", { locks: context.lockManager });
    await interruptedRecovery(
      SCOPE,
      async () =>
        (
          await recoverBrowserDurableBolt11MintQuotesInPass({
            passCutoffMs: Date.now() + 1,
            watchingInvoices: true,
          })
        ).pending,
      async () => {
        expect(wallet.checkMintQuote).not.toHaveBeenCalled();
        const { quote } = await createBrowserDurableBolt11MintQuote({
          amount: 1,
          unit,
          mintUrl: MINT_URL,
        });
        const onResult = vi.fn();
        await subscribeActiveBrowserDurableBolt11MintQuote({ quote, onResult });
        wallet.completeMint
          .mockRejectedValueOnce(new Error("lost reply"))
          .mockRejectedValue(duplicateOutputError());
        wallet.checkMintQuote
          .mockRejectedValueOnce(new Error("offline"))
          .mockResolvedValue({ quote: "quote-1", state: "ISSUED" });
        await mocks.waitForMintQuotePaidForUnit.mock.calls[0]![1]({
          status: "PAID",
          quote: { state: "PAID" },
        });
        expect(onResult).toHaveBeenCalledWith(expect.objectContaining({ status: "ERROR" }));
      },
    );
    expect(wallet.mint.restore).toHaveBeenCalledOnce();
    expect((await database.walletCounterCursors.get([SCOPE, id]))?.next).toBe(start + 1);
    expect(mocks.restoreExactMintOutputs).toHaveBeenCalledOnce();
    expect(wallet.completeMint).toHaveBeenCalledTimes(2);
    expect((await database.mintQuotes.toArray()).map((r) => r.recoveryState)).toEqual([
      "completed",
    ]);
    expect(
      (await database.custodyProofs.toArray()).map((p) => [p.selectability, Number(p.amount)]),
    ).toEqual([["selectable", 1]]);
  });

  it("passes a mint refusal for an amount outside the limits to the caller unchanged", async () => {
    const refusal = new MintOperationError(
      11006,
      "Amount must be between `1000` and `200000000` is `300000000`",
    );
    mocks.wallet.createMintQuote.mockRejectedValueOnce(refusal);

    const failure = await createBrowserDurableBolt11MintQuote({
      amount: 300_000_000,
      mintUrl: MINT_URL,
      unit: UNIT,
    }).catch((error: unknown) => error);

    expect(failure).toBe(refusal);
    expect(isMintAmountOutsideLimitError(failure)).toBe(true);
    expect(mocks.wallet.prepareMint).not.toHaveBeenCalled();
    expect(await mocks.context().database.mintQuotes.count()).toBe(0);
    expect(await mocks.context().database.proofOperations.count()).toBe(0);
  });

  it("constructs real default NUT13 outputs at zero and nonzero without touching durable counters before commit", async () => {
    const database = mocks.context().database as BitcasterDB;
    await database.walletCounterCursors.clear();
    const drafts = useRealPrivateWallet();
    let next = 0;
    mocks.wallet.createMintQuote.mockImplementation(async () => ({
      quote: `actual-${++next}`,
      request: `invoice-${next}`,
      unit: UNIT,
      amount: 100,
      state: "UNPAID",
      expiry: 50,
    }));
    for (const expected of [3, 6]) {
      const result = await createBrowserDurableBolt11MintQuote({
        amount: 100,
        mintUrl: MINT_URL,
        unit: UNIT,
      });
      const record = await getProofOperation(result.quote.walletMintOperationId, database);
      expect(record!.metadata.counterStart).toBe(expected - 3);
      expect(record!.metadata.counterCount).toBe(3);
      expect((await database.walletCounterCursors.get([SCOPE, KEYSET_ID]))!.next).toBe(expected);
    }
    expect(drafts).toHaveLength(2);
    expect(drafts[0]).not.toEqual(drafts[1]);
  });

  it.each(["counter-written", "journal-bound"])(
    "rolls back complete quote/counter/desired authority after %s failure",
    async (phase) => {
      useRealPrivateWallet();
      const before = await quoteFacts();
      mocks.context().injectPreparationFault = (point: string) => {
        if (point === phase) throw new Error("atomic quote failure");
      };
      await expect(
        createBrowserDurableBolt11MintQuote({ amount: 100, mintUrl: MINT_URL, unit: UNIT }),
      ).rejects.toThrow("atomic quote failure");
      expect(await quoteFacts()).toEqual(before);
    },
  );

  it("aborts the final quote write when the captured profile changes during add", async () => {
    useRealPrivateWallet();
    const context = mocks.context();
    const before = await quoteFacts();
    const changeProfile = () => {
      context.switchProfile();
    };
    context.database.mintQuotes.hook("creating", changeProfile);
    try {
      await expect(
        createBrowserDurableBolt11MintQuote({ amount: 100, mintUrl: MINT_URL, unit: UNIT }),
      ).rejects.toThrow("profile changed");
      expect(await quoteFacts()).toEqual(before);
    } finally {
      context.database.mintQuotes.hook("creating").unsubscribe(changeProfile);
    }
  });

  it("refuses a missing recovery association without creating one or reserving outputs", async () => {
    const context = mocks.context();
    await context.database.walletCounterAssociations.clear();
    const before = await quoteFacts();
    await expect(
      createBrowserDurableBolt11MintQuote({ amount: 100, mintUrl: MINT_URL, unit: UNIT }),
    ).rejects.toMatchObject({ code: "recovery_incomplete" });
    expect(mocks.wallet.createMintQuote).not.toHaveBeenCalled();
    expect(await quoteFacts()).toEqual(before);
    expect(mocks.privateFactory).not.toHaveBeenCalled();
  });

  it("requests a quote only after recovery of the selected keyset completes", async () => {
    const { walletCounterAssociations } = mocks.context().database as BitcasterDB;
    const key: [string, string, typeof UNIT, string] = [SCOPE, MINT_URL, UNIT, KEYSET_ID];
    await walletCounterAssociations.update(key, { recoveryComplete: false });
    const create = () => createBrowserDurableBolt11MintQuote({ amount: 100, unit: UNIT });
    await expect(create()).rejects.toMatchObject({ code: "recovery_incomplete" });
    expect(mocks.wallet.createMintQuote).not.toHaveBeenCalled();
    await walletCounterAssociations.update(key, { recoveryComplete: true });
    await expect(create()).resolves.toMatchObject({ invoiceRequest: "lnbc1invoice" });
    expect(mocks.wallet.createMintQuote).toHaveBeenCalledOnce();
  });

  it.each(["quote", "journal"])(
    "refuses a partial %s pair during uncertain commit readback",
    async (missing) => {
      useRealPrivateWallet();
      const context = mocks.context();
      const database = context.database as BitcasterDB;
      let uncertain = false;
      context.injectPreparationFault = (point: string) => {
        if (point === "after-commit") {
          uncertain = true;
          throw new Error("uncertain partial pair");
        }
      };
      const original = database.transaction.bind(database);
      const intercepted = ((...args: unknown[]) => {
        if (uncertain && args[0] === "r") {
          uncertain = false;
          return Dexie.Promise.resolve().then(async () => {
            if (missing === "quote") await database.mintQuotes.clear();
            else await database.proofOperations.clear();
            return original(...(args as Parameters<typeof database.transaction>));
          });
        }
        return original(...(args as Parameters<typeof database.transaction>));
      }) as typeof database.transaction;
      database.transaction = intercepted;
      try {
        await expect(
          createBrowserDurableBolt11MintQuote({ amount: 100, mintUrl: MINT_URL, unit: UNIT }),
        ).rejects.toThrow(
          missing === "quote" ? "binding is incomplete" : "wallet operation is absent",
        );
        expect(mocks.wallet.createMintQuote).toHaveBeenCalledOnce();
        expect((await database.walletCounterCursors.get([SCOPE, KEYSET_ID]))!.next).toBe(10);
      } finally {
        database.transaction = original;
      }
    },
  );

  it("returns exact saved quote after lost COMMIT reply without a second range", async () => {
    useRealPrivateWallet();
    mocks.context().injectPreparationFault = (point: string) => {
      if (point === "after-commit") throw new Error("lost COMMIT reply");
    };
    const result = await createBrowserDurableBolt11MintQuote({
      amount: 100,
      mintUrl: MINT_URL,
      unit: UNIT,
    });
    expect((await mocks.context().database.walletCounterCursors.get([SCOPE, KEYSET_ID])).next).toBe(
      10,
    );
    expect(mocks.wallet.createMintQuote).toHaveBeenCalledOnce();
    expect(
      await getProofOperation(result.quote.walletMintOperationId, mocks.context().database),
    ).toBeDefined();
  });

  it("keeps one remote quote across exactly three real counter conflicts", async () => {
    useRealPrivateWallet();
    let attempts = 0;
    const counters = new BrowserWalletCounterDexieStore({
      database: mocks.context().database,
      scopeId: SCOPE,
    });
    mocks.context().observePrepared = async () => {
      attempts++;
      await counters.reserveInContext({ mintUrl: MINT_URL, unit: UNIT }, KEYSET_ID, 1, true);
    };
    await expect(
      createBrowserDurableBolt11MintQuote({ amount: 100, mintUrl: MINT_URL, unit: UNIT }),
    ).rejects.toBeInstanceOf(Error);
    expect(attempts).toBe(3);
    expect(mocks.wallet.createMintQuote).toHaveBeenCalledOnce();
    expect(await mocks.context().database.mintQuotes.count()).toBe(0);
    expect(await mocks.context().database.proofOperations.count()).toBe(0);
    expect((await mocks.context().database.walletCounterCursors.get([SCOPE, KEYSET_ID])).next).toBe(
      10,
    );
  });

  it("selects a differing committed quote winner before comparing the losing snapshot", async () => {
    const drafts = useRealPrivateWallet();
    const context = mocks.context();
    const counters = new BrowserWalletCounterDexieStore({
      database: context.database,
      scopeId: SCOPE,
    });
    let winner: Awaited<ReturnType<typeof createBrowserDurableBolt11MintQuote>> | undefined;
    context.observePrepared = async () => {
      context.observePrepared = undefined;
      await counters.reserveInContext({ mintUrl: MINT_URL, unit: UNIT }, KEYSET_ID, 1, true);
      winner = await createBrowserDurableBolt11MintQuote({
        amount: 100,
        mintUrl: MINT_URL,
        unit: UNIT,
      });
    };
    const result = await createBrowserDurableBolt11MintQuote({
      amount: 100,
      mintUrl: MINT_URL,
      unit: UNIT,
    });
    expect(result).toEqual(winner);
    expect(drafts).toHaveLength(2);
    expect(drafts[0]).not.toEqual(drafts[1]);
    const record = await getProofOperation(result.quote.walletMintOperationId, context.database);
    expect(
      (record!.metadata.durableWalletOperation as any).preview.outputData.map(
        (output: any) => output.blindedMessage.B_,
      ),
    ).toEqual(drafts[1]);
    expect((await context.database.walletCounterCursors.get([SCOPE, KEYSET_ID])).next).toBe(11);
  });

  it("commits the quote and its exact wallet operation before returning the invoice", async () => {
    const result = await createBrowserDurableBolt11MintQuote({
      amount: 100,
      mintUrl: MINT_URL,
      unit: UNIT,
    });
    const database = mocks.context().database as BitcasterDB;
    const row = await database.mintQuotes.get([SCOPE, "bolt11", result.quote.quoteRecordId]);
    const operation = await getProofOperation(result.quote.walletMintOperationId, database);

    expect(result.invoiceRequest).toBe("lnbc1invoice");
    expect(row?.quote.walletMintOperationAuthority).not.toBeNull();
    expect(row?.recoveryState).toBe("pending");
    expect(operation?.state).toBe("prepared");
    expect(operation?.metadata).toMatchObject({
      keysetId: KEYSET_ID,
      counterStart: 7,
      counterCount: 1,
    });
  });

  it("rolls back the quote when its exact operation conflicts", async () => {
    const quote = quoteRecord("quote-1");
    await prepareProofOperation(
      {
        operationId: quote.walletMintOperationId,
        kind: "wallet-mint",
        mintUrl: MINT_URL,
        inputs: [{ id: FOREIGN_KEYSET_ID }] as never,
        outputs: {},
      },
      mocks.context().database,
    );

    await expect(
      createBrowserDurableBolt11MintQuote({ amount: 100, mintUrl: MINT_URL, unit: UNIT }),
    ).rejects.toThrow("binding is incomplete");
    expect(await mocks.context().database.mintQuotes.count()).toBe(0);
  });

  it("selects a repeated quote saved output authority over a different private draft", async () => {
    const first = await createBrowserDurableBolt11MintQuote({
      amount: 100,
      mintUrl: MINT_URL,
      unit: UNIT,
    });
    mocks.wallet.prepareMint.mockImplementationOnce(async (_method, _amount, _quote, options) => {
      const range = await mocks.source().reserve(KEYSET_ID, 1);
      options?.onCountersReserved?.({
        keysetId: KEYSET_ID,
        ...range,
        next: range.start + range.count,
      });
      return mintPreview("quote-1", "output-conflict");
    });

    await expect(
      createBrowserDurableBolt11MintQuote({ amount: 100, mintUrl: MINT_URL, unit: UNIT }),
    ).resolves.toEqual({ quote: first.quote, invoiceRequest: first.invoiceRequest });
  });

  it("recovers PAID quotes through their exact stored output plan", async () => {
    const created = await createBrowserDurableBolt11MintQuote({
      amount: 100,
      mintUrl: MINT_URL,
      unit: UNIT,
    });
    mocks.wallet.checkMintQuote.mockResolvedValueOnce({ state: "PAID" });

    expect(await recoverBrowserDurableBolt11MintQuotes()).toEqual({ pending: 0, hasMore: false });
    expect(mocks.wallet.completeMint).toHaveBeenCalledOnce();
    const replayed = mocks.wallet.completeMint.mock.calls[0]?.[0];
    const persisted = await getProofOperation(
      created.quote.walletMintOperationId,
      mocks.context().database,
    );
    expect(replayed.payload.quote).toBe("quote-1");
    expect(replayed.payload.outputs[0].B_).toBe(
      (persisted?.metadata.durableWalletOperation as any).preview.payload.outputs[0].B_,
    );
    expect(
      (
        await mocks
          .context()
          .database.mintQuotes.get([SCOPE, "bolt11", created.quote.quoteRecordId])
      )?.recoveryState,
    ).toBe("completed");
  });

  it("uses restore only for an ISSUED quote with the exact bound operation", async () => {
    const created = await createBrowserDurableBolt11MintQuote({
      amount: 100,
      mintUrl: MINT_URL,
      unit: UNIT,
    });
    mocks.wallet.checkMintQuote
      .mockResolvedValueOnce({ quote: "quote-1", state: "ISSUED" })
      .mockResolvedValueOnce({ quote: "quote-1", state: "ISSUED" });
    mocks.wallet.completeMint.mockRejectedValueOnce(duplicateOutputError());

    expect(await recoverBrowserDurableBolt11MintQuotes()).toEqual({ pending: 0, hasMore: false });
    expect(mocks.restoreExactMintOutputs).toHaveBeenCalledOnce();
    const persisted = await getProofOperation(
      created.quote.walletMintOperationId,
      mocks.context().database,
    );
    expect(mocks.restoreExactMintOutputs.mock.calls[0]?.[1]?.outputs[0]?.blindedMessage.B_).toBe(
      (persisted?.metadata.durableWalletOperation as any).preview.payload.outputs[0].B_,
    );
    expect(
      (await getProofOperation(created.quote.walletMintOperationId, mocks.context().database))
        ?.state,
    ).toBe("completed");
  });

  it("uses PAID waiter evidence to admit the bound operation without another NUT-04 check", async () => {
    const created = await createBrowserDurableBolt11MintQuote({
      amount: 100,
      mintUrl: MINT_URL,
      unit: UNIT,
    });
    const onResult = vi.fn();
    await subscribeActiveBrowserDurableBolt11MintQuote({ quote: created.quote, onResult });
    const paid = mocks.waitForMintQuotePaidForUnit.mock.calls[0]?.[1];

    await paid({ status: "PAID", quote: { state: "PAID" } });

    const row = await mocks
      .context()
      .database.mintQuotes.get([SCOPE, "bolt11", created.quote.quoteRecordId]);
    expect(mocks.wallet.checkMintQuote).not.toHaveBeenCalled();
    expect(row?.quote.observedState).toBe("PAID");
    expect(row?.recoveryState).toBe("completed");
    expect(onResult).toHaveBeenCalledWith(expect.objectContaining({ status: "PAID" }));
  });

  it("ends an expired quote only after the grace and an UNPAID check under its lock", async () => {
    // The default fixture quote expired at Unix time 50, long before the 24 h grace.
    const created = await createBrowserDurableBolt11MintQuote({
      amount: 100,
      mintUrl: MINT_URL,
      unit: UNIT,
    });
    const lockedChecks: boolean[] = [];
    let locked = false;
    mocks.context().lockManager = {
      request: async (_name: string, _options: LockOptions, action: () => Promise<unknown>) => {
        locked = true;
        try {
          return await action();
        } finally {
          locked = false;
        }
      },
    };
    mocks.wallet.checkMintQuote.mockImplementation(async () => {
      lockedChecks.push(locked);
      return { state: "UNPAID" };
    });

    expect(await recoverBrowserDurableBolt11MintQuotesInPass({ passCutoffMs: 10 })).toEqual({
      pending: 0,
      hasMore: false,
    });
    expect(await recoverBrowserDurableBolt11MintQuotesInPass({ passCutoffMs: 11 })).toEqual({
      pending: 0,
      hasMore: false,
    });

    const row = await mocks
      .context()
      .database.mintQuotes.get([SCOPE, "bolt11", created.quote.quoteRecordId]);
    expect(row?.recoveryState).toBe("completed");
    expect(row?.quote.observedState).toBe("UNPAID");
    // The deciding check runs under the quote lock, just before the end write.
    expect(lockedChecks.at(-1)).toBe(true);
    expect(mocks.wallet.completeMint).not.toHaveBeenCalled();
    expect(useActivityLogStore.getState().items).toEqual([]);
  });

  it("lets the account removal go after an unpaid quote ends, and keeps it while the quote is pending", async () => {
    // The default fixture quote expired at Unix time 50, long before the 24 h grace.
    const created = await createBrowserDurableBolt11MintQuote({
      amount: 100,
      mintUrl: MINT_URL,
      unit: UNIT,
    });
    const database = mocks.context().database;
    expect(await removalWorkCheck(database, SCOPE)).toBe("active-wallet-work");

    await recoverBrowserDurableBolt11MintQuotesInPass({ passCutoffMs: 10 });
    await recoverBrowserDurableBolt11MintQuotesInPass({ passCutoffMs: 11 });

    const row = await database.mintQuotes.get([SCOPE, "bolt11", created.quote.quoteRecordId]);
    expect(row?.recoveryState).toBe("completed");
    // The ended quote keeps its operation prepared. The quote owns the decision.
    expect((await getProofOperation(created.quote.walletMintOperationId, database))?.state).toBe(
      "prepared",
    );
    expect(await removalWorkCheck(database, SCOPE)).toBe("passed");
  });

  it("mints an expired quote whose check under the lock reports PAID", async () => {
    const created = await createBrowserDurableBolt11MintQuote({
      amount: 100,
      mintUrl: MINT_URL,
      unit: UNIT,
    });
    // The pass check sees UNPAID. The payment lands before the deciding check.
    mocks.wallet.checkMintQuote
      .mockResolvedValueOnce({ state: "UNPAID" })
      .mockResolvedValue({ state: "PAID" });

    expect(await recoverBrowserDurableBolt11MintQuotesInPass({ passCutoffMs: 10 })).toEqual({
      pending: 0,
      hasMore: false,
    });

    const row = await mocks
      .context()
      .database.mintQuotes.get([SCOPE, "bolt11", created.quote.quoteRecordId]);
    expect(row?.recoveryState).toBe("completed");
    expect(row?.quote.observedState).toBe("PAID");
    expect(mocks.wallet.completeMint).toHaveBeenCalledOnce();
    expect(
      (await getProofOperation(created.quote.walletMintOperationId, mocks.context().database))
        ?.state,
    ).toBe("completed");
  });

  it("still mints a quote that the mint reports PAID after its browser-time expiry, within the grace", async () => {
    // The browser clock can run ahead of the mint. The quote looks expired here.
    mocks.wallet.createMintQuote.mockResolvedValueOnce({
      quote: "quote-1",
      request: "lnbc1invoice",
      expiry: Math.floor(Date.now() / 1000) - 23 * 60 * 60,
    });
    const created = await createBrowserDurableBolt11MintQuote({
      amount: 100,
      mintUrl: MINT_URL,
      unit: UNIT,
    });

    expect(await recoverBrowserDurableBolt11MintQuotes()).toEqual({ pending: 1, hasMore: false });
    expect(await quoteRecoveryState(created.quote.quoteRecordId)).toBe("pending");
    mocks.wallet.checkMintQuote.mockResolvedValue({ state: "PAID" });
    expect(await recoverBrowserDurableBolt11MintQuotes()).toEqual({ pending: 0, hasMore: false });

    expect(await quoteRecoveryState(created.quote.quoteRecordId)).toBe("completed");
    expect(mocks.wallet.completeMint).toHaveBeenCalledOnce();
  });

  it("retains UNPAID quotes after recording the current recovery pass", async () => {
    const created = await createUnexpiredQuote();

    expect(await recoverBrowserDurableBolt11MintQuotes()).toEqual({ pending: 1, hasMore: false });
    const row = await mocks
      .context()
      .database.mintQuotes.get([SCOPE, "bolt11", created.quote.quoteRecordId]);
    expect(row?.quote.observedState).toBe("UNPAID");
    expect(row?.recoveryState).toBe("pending");
    expect(row?.lastRecoveryAttemptAtMs).toBeGreaterThan(0);
    expect(
      await recoverBrowserDurableBolt11MintQuotesInPass({
        passCutoffMs: row.lastRecoveryAttemptAtMs + 1,
        watchingInvoices: true,
      }),
    ).toEqual({ pending: 0, hasMore: false });
    mocks.wallet.checkMintQuote.mockRejectedValueOnce(new Error("mint is gone"));
    expect(
      await recoverBrowserDurableBolt11MintQuotesInPass({
        passCutoffMs: row.lastRecoveryAttemptAtMs + 2,
        watchingInvoices: true,
      }),
    ).toEqual({ pending: 0, hasMore: false });
    expect(await quoteRecoveryState(created.quote.quoteRecordId)).toBe("pending");
    expect(mocks.wallet.completeMint).not.toHaveBeenCalled();
  });

  it("checks each pending quote once per pass and checks it again in a later pass", async () => {
    const created = await createUnexpiredQuote();

    expect(await recoverBrowserDurableBolt11MintQuotesInPass({ passCutoffMs: 10 })).toEqual({
      pending: 1,
      hasMore: false,
    });
    expect(await recoverBrowserDurableBolt11MintQuotesInPass({ passCutoffMs: 10 })).toEqual({
      pending: 0,
      hasMore: false,
    });
    expect(mocks.wallet.checkMintQuote).toHaveBeenCalledTimes(1);
    expect(
      (
        await mocks
          .context()
          .database.mintQuotes.get([SCOPE, "bolt11", created.quote.quoteRecordId])
      )?.lastRecoveryAttemptAtMs,
    ).toBe(10);

    expect(await recoverBrowserDurableBolt11MintQuotesInPass({ passCutoffMs: 11 })).toEqual({
      pending: 1,
      hasMore: false,
    });
    expect(mocks.wallet.checkMintQuote).toHaveBeenCalledTimes(2);
  });

  it("drains a paid quote after more than one page of earlier unpaid quotes", async () => {
    const created = await createBrowserDurableBolt11MintQuote({
      amount: 100,
      mintUrl: MINT_URL,
      unit: UNIT,
    });
    const before = pendingRowsBefore(created.quote.quoteRecordId, 65);
    await mocks.context().database.mintQuotes.bulkAdd(before);
    mocks.wallet.checkMintQuote.mockImplementation(async (quoteId) => ({
      state: quoteId === "quote-1" ? "PAID" : "UNPAID",
    }));

    expect(await recoverBrowserDurableBolt11MintQuotesInPass({ passCutoffMs: 20 })).toEqual({
      pending: BROWSER_BOLT11_MINT_RECOVERY_LIMIT,
      hasMore: true,
    });
    await recoverBrowserDurableBolt11MintQuotesInPass({ passCutoffMs: 20 });
    expect(
      (await getProofOperation(created.quote.walletMintOperationId, mocks.context().database))
        ?.state,
    ).toBe("completed");
  });

  it("completes quote recovery when the exact result was already admitted", async () => {
    const created = await createBrowserDurableBolt11MintQuote({
      amount: 100,
      mintUrl: MINT_URL,
      unit: UNIT,
    });
    await mocks.context().database.proofOperations.update(created.quote.walletMintOperationId, {
      state: "completed",
      resultProofs: { receive: PROOFS },
    });
    mocks.wallet.checkMintQuote.mockResolvedValueOnce({ state: "PAID" });

    expect(await recoverBrowserDurableBolt11MintQuotesInPass({ passCutoffMs: 30 })).toEqual({
      pending: 0,
      hasMore: false,
    });
    expect(mocks.wallet.completeMint).not.toHaveBeenCalled();
    expect(
      (
        await mocks
          .context()
          .database.mintQuotes.get([SCOPE, "bolt11", created.quote.quoteRecordId])
      )?.recoveryState,
    ).toBe("completed");
  });

  it("recovers a hidden paid quote without any UI continuation", async () => {
    const created = await createBrowserDurableBolt11MintQuote({
      amount: 100,
      mintUrl: MINT_URL,
      unit: UNIT,
    });
    await hideBrowserDurableBolt11MintQuote(created.quote.quoteRecordId);
    mocks.wallet.checkMintQuote.mockResolvedValueOnce({ state: "PAID" });

    await recoverBrowserDurableBolt11MintQuotes();
    const row = await mocks
      .context()
      .database.mintQuotes.get([SCOPE, "bolt11", created.quote.quoteRecordId]);
    expect(row?.quote.presentationState).toBe("hidden");
    expect(row?.recoveryState).toBe("completed");
    expect(mocks.wallet.completeMint).toHaveBeenCalledOnce();
  });

  it("does not persist a quote after a profile switch across quote creation", async () => {
    mocks.wallet.createMintQuote.mockImplementationOnce(async () => {
      mocks.context().switchProfile();
      return { quote: "quote-1", request: "lnbc1invoice" };
    });

    await expect(
      createBrowserDurableBolt11MintQuote({ amount: 100, mintUrl: MINT_URL, unit: UNIT }),
    ).rejects.toThrow("wallet profile changed");
    expect(await mocks.context().database.mintQuotes.count()).toBe(0);
    expect(await mocks.context().database.proofOperations.count()).toBe(0);
  });

  it("does not mutate an old profile quote after a recovery-time profile switch", async () => {
    const created = await createBrowserDurableBolt11MintQuote({
      amount: 100,
      mintUrl: MINT_URL,
      unit: UNIT,
    });
    mocks.wallet.checkMintQuote.mockImplementationOnce(async () => {
      mocks.context().switchProfile();
      return { state: "PAID" };
    });

    expect(await recoverBrowserDurableBolt11MintQuotes()).toEqual({ pending: 1, hasMore: false });
    const row = await mocks
      .context()
      .database.mintQuotes.get([SCOPE, "bolt11", created.quote.quoteRecordId]);
    expect(row?.quote.observedState).toBe("UNPAID");
    expect(row?.lastRecoveryAttemptAtMs).toBe(0);
    expect(mocks.wallet.completeMint).not.toHaveBeenCalled();
  });

  it("enumerates only one fair bounded page of pending current-scope rows", async () => {
    const database = mocks.context().database as BitcasterDB;
    await database.mintQuotes.bulkAdd(
      Array.from({ length: BROWSER_BOLT11_MINT_RECOVERY_LIMIT + 1 }, (_, index) =>
        pendingRow(index),
      ),
    );

    const result = await recoverBrowserDurableBolt11MintQuotes();

    expect(result).toEqual({ pending: BROWSER_BOLT11_MINT_RECOVERY_LIMIT, hasMore: true });
    expect(mocks.wallet.checkMintQuote).toHaveBeenCalledTimes(BROWSER_BOLT11_MINT_RECOVERY_LIMIT);
  });
});

describe("browser BOLT11 mint quote watch", () => {
  it("keeps watching a pending quote after the deposit sheet closes and completes it at once", async () => {
    const created = await createUnexpiredQuote();
    const waiter = waiterStarted();
    const stopWatching = watchPendingBrowserDurableBolt11MintQuotes();
    try {
      const background = await waiter.started;
      const closeSheet = await subscribeActiveBrowserDurableBolt11MintQuote({
        quote: created.quote,
        onResult: vi.fn(),
      });
      // The sheet joins the app-level watch. It does not start a second waiter.
      expect(mocks.waitForMintQuotePaidForUnit).toHaveBeenCalledOnce();
      closeSheet();
      await hideBrowserDurableBolt11MintQuote(created.quote.quoteRecordId);
      expect(waiter.stop).not.toHaveBeenCalled();

      await background.onResult({ status: "PAID", quote: { state: "PAID" } });

      expect(mocks.wallet.completeMint).toHaveBeenCalledOnce();
      expect(await quoteRecoveryState(created.quote.quoteRecordId)).toBe("completed");
      expect(
        (await getProofOperation(created.quote.walletMintOperationId, mocks.context().database))
          ?.state,
      ).toBe("completed");
    } finally {
      stopWatching();
    }
  });

  it("checks a background quote only while NUT-17 is unacknowledged and wakes checks for a visible invoice", async () => {
    const created = await createUnexpiredQuote();
    const waiter = waiterStarted();
    const stopWatching = watchPendingBrowserDurableBolt11MintQuotes();
    try {
      const { options } = await waiter.started;
      const wake = vi.fn();
      options.bindPollingControls({ resume: wake, checkNow: vi.fn() });
      expect(options.pollIntervalMs()).toBe(15_000);
      expect(options.pollWhileSubscribed()).toBe(false);

      const closeSheet = await subscribeActiveBrowserDurableBolt11MintQuote({
        quote: created.quote,
        onResult: vi.fn(),
      });
      expect(options.pollIntervalMs()).toBe(2_000);
      expect(options.pollWhileSubscribed()).toBe(true);
      expect(wake).toHaveBeenCalledOnce();

      closeSheet();
      expect(options.pollIntervalMs()).toBe(15_000);
      expect(options.pollWhileSubscribed()).toBe(false);
      expect(waiter.stop).not.toHaveBeenCalled();
    } finally {
      const stopped = new Promise<void>((resolve) => waiter.stop.mockImplementation(resolve));
      stopWatching();
      await stopped;
    }
    expect(waiter.stop).toHaveBeenCalledOnce();
  });

  it("checks every watched quote now when the browser comes online or the page becomes visible", async () => {
    const fakeWindow = new EventTarget();
    const fakeDocument = Object.assign(new EventTarget(), {
      visibilityState: "hidden" as DocumentVisibilityState,
    });
    vi.stubGlobal("window", fakeWindow);
    vi.stubGlobal("document", fakeDocument);
    let stopWatching = () => {};
    try {
      await createUnexpiredQuote();
      const waiter = waiterStarted();
      stopWatching = watchPendingBrowserDurableBolt11MintQuotes();
      const { options } = await waiter.started;
      const checkNow = vi.fn();
      options.bindPollingControls({ resume: vi.fn(), checkNow });

      fakeWindow.dispatchEvent(new Event("online"));
      expect(checkNow).toHaveBeenCalledOnce();
      fakeDocument.dispatchEvent(new Event("visibilitychange"));
      expect(checkNow).toHaveBeenCalledOnce();
      fakeDocument.visibilityState = "visible";
      fakeDocument.dispatchEvent(new Event("visibilitychange"));
      expect(checkNow).toHaveBeenCalledTimes(2);
    } finally {
      stopWatching();
      vi.unstubAllGlobals();
    }
  });

  it("stops the shared waiter after the quote watch settles", async () => {
    const created = await createUnexpiredQuote();
    const waiter = waiterStarted();
    const onResult = vi.fn();
    await subscribeActiveBrowserDurableBolt11MintQuote({ quote: created.quote, onResult });
    const { onResult: settle } = await waiter.started;

    await settle({ status: "PAID", quote: { state: "PAID" } });

    expect(onResult).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: "PAID" }));
    expect(waiter.stop).toHaveBeenCalledOnce();
  });

  it("keeps a new quote inside the watch window when many older quotes are pending", async () => {
    const created = await createUnexpiredQuote();
    await mocks
      .context()
      .database.mintQuotes.bulkAdd(
        olderPendingRowsBefore(
          created.quote.quoteRecordId,
          BROWSER_BOLT11_MINT_RECOVERY_LIMIT + 6,
          Math.floor(Date.now() / 1000) + 600,
        ),
      );
    let newQuoteWatched!: () => void;
    const watched = new Promise<void>((resolve) => {
      newQuoteWatched = resolve;
    });
    mocks.waitForMintQuotePaidForUnit.mockImplementation(async (quote: { quote: string }) => {
      if (quote.quote === "quote-1") newQuoteWatched();
      return () => undefined;
    });
    const stopWatching = watchPendingBrowserDurableBolt11MintQuotes();
    try {
      await watched;
      expect(mocks.waitForMintQuotePaidForUnit).toHaveBeenCalledTimes(
        BROWSER_BOLT11_MINT_RECOVERY_LIMIT,
      );
    } finally {
      stopWatching();
    }
  });

  it("retries a watch that failed to start after 5, 15 and 60 s", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const startsAtMs: number[] = [];
    let stopWatching = () => {};
    try {
      await createUnexpiredQuote();
      mocks.waitForMintQuotePaidForUnit.mockImplementation(async () => {
        startsAtMs.push(Date.now());
        if (startsAtMs.length <= 3) throw new Error("mint is unreachable");
        return () => undefined;
      });
      stopWatching = watchPendingBrowserDurableBolt11MintQuotes();
      for (let second = 0; second < 100; second += 1) await vi.advanceTimersByTimeAsync(1_000);

      expect(startsAtMs.map((at) => at - startsAtMs[0]!)).toEqual([0, 5_000, 20_000, 80_000]);
    } finally {
      stopWatching();
      vi.useRealTimers();
    }
  });

  it("writes one deposit activity from the durable completion", async () => {
    const created = await createUnexpiredQuote();
    const waiter = waiterStarted();
    const stopWatching = watchPendingBrowserDurableBolt11MintQuotes();
    try {
      const background = await waiter.started;
      await background.onResult({ status: "PAID", quote: { state: "PAID" } });
      // A sheet that sees ISSUED later finds the completed quote.
      const onResult = vi.fn();
      await subscribeActiveBrowserDurableBolt11MintQuote({ quote: created.quote, onResult });
      const issued = mocks.waitForMintQuotePaidForUnit.mock.calls.at(-1)?.[1];
      await issued({ status: "ERROR", error: new Error("issued"), quote: { state: "ISSUED" } });
      expect(onResult).toHaveBeenCalledWith(expect.objectContaining({ status: "PAID" }));
    } finally {
      stopWatching();
    }

    expect(useActivityLogStore.getState().items).toEqual([
      expect.objectContaining({
        id: `deposit:${created.quote.quoteRecordId}`,
        walletId: SCOPE.slice("custody:wallet:".length),
        type: "deposit",
        amountSubunits: 100_000,
        baseAsset: "sat",
        status: "completed",
        lightningInvoice: "lnbc1invoice",
      }),
    ]);
  });

  it("stops the app-level watch when another tab completes the quote", async () => {
    const created = await createUnexpiredQuote();
    const waiter = waiterStarted();
    const stopWatching = watchPendingBrowserDurableBolt11MintQuotes();
    try {
      await waiter.started;
      const stopped = new Promise<void>((resolve) => waiter.stop.mockImplementation(resolve));
      const database = mocks.context().database as BitcasterDB;
      const row = await database.mintQuotes.get([SCOPE, "bolt11", created.quote.quoteRecordId]);
      await database.mintQuotes.put({ ...row!, recoveryState: "completed" });

      await stopped;
      expect(mocks.wallet.completeMint).not.toHaveBeenCalled();
    } finally {
      stopWatching();
    }
  });

  it("reports a paid deposit that the wallet has not minted yet", async () => {
    const created = await createUnexpiredQuote();
    const database = mocks.context().database as BitcasterDB;
    const holds = (mintUrl: string) =>
      hasPaidUnmintedBrowserMintQuote({ scopeId: SCOPE, mintUrl, database });
    // An unpaid invoice holds no funds yet.
    await expect(holds(MINT_URL)).resolves.toBe(false);

    const row = await database.mintQuotes.get([SCOPE, "bolt11", created.quote.quoteRecordId]);
    await database.mintQuotes.put({
      ...row!,
      observedState: "PAID",
      quote: { ...row!.quote, observedState: "PAID" },
    });
    await expect(holds(MINT_URL)).resolves.toBe(true);
    await expect(holds("https://other-mint.example")).resolves.toBe(false);

    await database.mintQuotes.put({ ...row!, observedState: "PAID", recoveryState: "completed" });
    await expect(holds(MINT_URL)).resolves.toBe(false);
  });

  it("does not watch an expired quote", async () => {
    // The default fixture quote expired at Unix time 50.
    await createBrowserDurableBolt11MintQuote({ amount: 100, mintUrl: MINT_URL, unit: UNIT });
    const waiter = waiterStarted();
    const stopWatching = watchPendingBrowserDurableBolt11MintQuotes();
    try {
      // A quote without an expiry wakes the live query and is watched.
      await mocks.context().database.mintQuotes.bulkAdd([pendingRow(1)]);
      const { quote } = await waiter.started;

      expect(quote.quote).toBe("pending-1");
      expect(
        mocks.waitForMintQuotePaidForUnit.mock.calls.map(([watched]) => watched.quote),
      ).toEqual(["pending-1"]);
    } finally {
      stopWatching();
    }
  });

  it("recovers a quote once when a recovery pass and PAID evidence overlap", async () => {
    let signalSecondAttempt!: () => void;
    const secondAttempt = new Promise<void>((resolve) => {
      signalSecondAttempt = resolve;
    });
    // The second attempt either waits for a held lock or calls the mint again.
    mocks.context().lockManager = queuedLockManager(signalSecondAttempt);
    const created = await createUnexpiredQuote();
    const mint = barrier<typeof PROOFS>();
    mocks.wallet.completeMint
      .mockImplementationOnce(() => mint.promise)
      .mockImplementationOnce(async () => {
        signalSecondAttempt();
        return PROOFS;
      });
    mocks.wallet.checkMintQuote.mockResolvedValue({ state: "PAID" });
    const onResult = vi.fn();
    await subscribeActiveBrowserDurableBolt11MintQuote({ quote: created.quote, onResult });
    const paid = mocks.waitForMintQuotePaidForUnit.mock.calls[0]?.[1];

    const pass = recoverBrowserDurableBolt11MintQuotesInPass({ passCutoffMs: 40 });
    await mint.started;
    const evidence = paid({ status: "PAID", quote: { state: "PAID" } });
    await secondAttempt;
    mint.resolve(PROOFS);

    await expect(pass).resolves.toEqual({ pending: 0, hasMore: false });
    await evidence;
    expect(mocks.wallet.completeMint).toHaveBeenCalledOnce();
    expect(onResult).toHaveBeenCalledWith(expect.objectContaining({ status: "PAID" }));
    expect(await quoteRecoveryState(created.quote.quoteRecordId)).toBe("completed");
  });

  it("reports a quote that another tab already completed as paid when the mint says ISSUED", async () => {
    const created = await createUnexpiredQuote();
    const database = mocks.context().database as BitcasterDB;
    await database.proofOperations.update(created.quote.walletMintOperationId, {
      state: "completed",
      resultProofs: { receive: PROOFS },
    });
    const row = await database.mintQuotes.get([SCOPE, "bolt11", created.quote.quoteRecordId]);
    await database.mintQuotes.put({ ...row!, recoveryState: "completed" });
    const onResult = vi.fn();
    await subscribeActiveBrowserDurableBolt11MintQuote({ quote: created.quote, onResult });
    const settle = mocks.waitForMintQuotePaidForUnit.mock.calls[0]?.[1];

    await settle({
      status: "ERROR",
      error: new Error("Mint reports quote already issued"),
      quote: { state: "ISSUED" },
    });

    expect(onResult).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: "PAID" }));
    expect(mocks.wallet.completeMint).not.toHaveBeenCalled();
  });
});

async function createUnexpiredQuote() {
  mocks.wallet.createMintQuote.mockResolvedValueOnce({
    quote: "quote-1",
    request: "lnbc1invoice",
    expiry: Math.floor(Date.now() / 1000) + 3_600,
  });
  return createBrowserDurableBolt11MintQuote({ amount: 100, mintUrl: MINT_URL, unit: UNIT });
}

async function quoteRecoveryState(quoteRecordId: string) {
  return (await mocks.context().database.mintQuotes.get([SCOPE, "bolt11", quoteRecordId]))
    ?.recoveryState;
}

/** Resolve when the shared quote watch starts its NUT-17 and NUT-04 waiter. */
function waiterStarted() {
  const stop = vi.fn();
  const started = new Promise<{
    quote: { quote: string };
    onResult: (result: unknown) => Promise<void>;
    options: {
      pollIntervalMs: () => number;
      pollWhileSubscribed: () => boolean;
      bindPollingControls: (controls: { resume: () => void; checkNow: () => void }) => void;
    };
  }>((resolve) => {
    mocks.waitForMintQuotePaidForUnit.mockImplementation(async (quote, onResult, options) => {
      resolve({ quote, onResult, options });
      return stop;
    });
  });
  return { started, stop };
}

function barrier<T>() {
  let resolve!: (value: T) => void;
  let markStarted!: () => void;
  const started = new Promise<void>((done) => {
    markStarted = done;
  });
  const promise = new Promise<T>((done) => {
    resolve = done;
  }).finally(() => undefined);
  const gate = {
    started,
    resolve,
    get promise() {
      markStarted();
      return promise;
    },
  };
  return gate;
}

function queuedLockManager(onBlocked: () => void = () => {}): Pick<LockManager, "request"> {
  const tails = new Map<string, Promise<void>>();
  return {
    request: (async (name: string, _options: LockOptions, callback: (lock: Lock) => unknown) => {
      const held = tails.get(name);
      if (held !== undefined) onBlocked();
      const previous = held ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const tail = previous.then(() => gate);
      tails.set(name, tail);
      await previous;
      try {
        return await callback({ name, mode: "exclusive" } as Lock);
      } finally {
        release();
        if (tails.get(name) === tail) tails.delete(name);
      }
    }) as LockManager["request"],
  };
}

function mintPreview(quote: string, output: string) {
  const data = OutputData.createSingleData("100", KEYSET_ID, output, 3n);
  return {
    method: "bolt11",
    payload: { quote, outputs: [data.blindedMessage] },
    outputData: [data],
    keysetId: KEYSET_ID,
    quote: { quote, expiry: 50 },
  } as never;
}

function quoteRecord(quoteId: string): DurableBolt11MintQuote {
  return createDurableBolt11MintQuote({
    mintUrl: MINT_URL,
    unit: UNIT,
    requestedAmount: "100",
    quoteId,
    invoiceRequest: `lnbc1${quoteId}`,
  });
}

function pendingRow(index: number) {
  const quote = quoteRecord(`pending-${index}`);
  return {
    scopeId: SCOPE,
    paymentMethod: "bolt11" as const,
    quoteRecordId: quote.quoteRecordId,
    observedState: "UNPAID" as const,
    recoveryState: "pending" as const,
    lastRecoveryAttemptAtMs: 0,
    quote,
  };
}

function olderPendingRowsBefore(targetQuoteRecordId: string, count: number, expiry: number) {
  const rows = [];
  for (let index = 0; rows.length < count; index += 1) {
    const quote = createDurableBolt11MintQuote({
      mintUrl: MINT_URL,
      unit: UNIT,
      requestedAmount: "100",
      quoteId: `older-${index}`,
      invoiceRequest: `lnbc1older${index}`,
      expiryUnixSeconds: expiry,
    });
    if (quote.quoteRecordId >= targetQuoteRecordId) continue;
    rows.push({
      scopeId: SCOPE,
      paymentMethod: "bolt11" as const,
      quoteRecordId: quote.quoteRecordId,
      observedState: "UNPAID" as const,
      recoveryState: "pending" as const,
      lastRecoveryAttemptAtMs: 0,
      quote,
    });
  }
  return rows;
}

function pendingRowsBefore(targetQuoteRecordId: string, count: number) {
  const rows = [];
  for (let index = 0; rows.length < count; index += 1) {
    const row = pendingRow(index);
    if (row.quoteRecordId < targetQuoteRecordId) rows.push(row);
  }
  return rows;
}

function duplicateOutputError(): Error {
  return Object.assign(new Error("Blinded message already signed or pending"), {
    name: "MintOperationError",
    code: 11003,
    status: 400,
  });
}

async function quoteFacts() {
  const database = mocks.context().database as BitcasterDB;
  const tables = [
    database.mintQuotes,
    database.proofOperations,
    database.walletCounterAssociations,
    database.walletCounterCursors,
  ];
  return database.transaction("r", tables, async () =>
    Object.fromEntries(
      await Promise.all(
        tables.map(async (table) => [
          table.name,
          (await table.toArray()).map((row) => JSON.stringify(row)).sort(),
        ]),
      ),
    ),
  );
}

function useRealPrivateWallet() {
  const drafts: string[][] = [];
  mocks.privateFactory.mockImplementation(async (input) => {
    const mint = new CashuMint(MINT_URL);
    mint.getInfo = async () => ({
      name: "test",
      pubkey: KEYS["1"],
      version: "test",
      contact: [],
      nuts: {
        "4": {
          methods: [{ method: "bolt11", unit: UNIT, min_amount: 1, max_amount: 1000000 }],
          disabled: false,
        },
        "5": { methods: [], disabled: false },
      },
    });
    mint.getKeySets = async () => ({
      keysets: [{ id: KEYSET_ID, unit: UNIT, active: true, input_fee_ppk: 0 }],
    });
    mint.getKeys = async () => ({ keysets: [{ id: KEYSET_ID, unit: UNIT, keys: KEYS }] });
    const wallet = new CashuWallet(mint, {
      unit: UNIT,
      bip39seed: mocks.context().seed,
      counterSource: input.counterSource,
    });
    await wallet.loadMint();
    const prepare = wallet.prepareMint.bind(wallet);
    wallet.prepareMint = async (...args) => {
      const result = await prepare(...args);
      drafts.push(result.outputData.map((output) => output.blindedMessage.B_));
      return result;
    };
    return wallet as unknown as typeof mocks.wallet;
  });
  return drafts;
}
