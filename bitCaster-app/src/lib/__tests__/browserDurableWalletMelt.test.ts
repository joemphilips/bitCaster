import { signedFirst } from "./interruptedRecovery";
// @vitest-environment node
import { selectWalletProofs } from "@bitcaster/client-sdk/walletProofSelection";
import "fake-indexeddb/auto";
import { interruptedRecovery } from "./interruptedRecovery";
import { NEW_WALLET_OPERATION_INPUT_LIMIT } from "@bitcaster/client-sdk/walletOperationSize";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Amount,
  MintOperationError,
  Wallet,
  Mint,
  type CounterSource,
  OutputData,
  createBlindSignature,
  createDLEQProof,
  deriveKeysetId,
  hashToCurve,
  pointFromHex,
  type MeltQuoteOnchainResponse,
  type MeltQuoteResponse,
  type Proof,
  type ProofState,
  type RequestFn,
  type RequestOptions,
} from "@cashu/cashu-ts";
import { bytesToHex } from "@noble/curves/utils.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import {
  checkBrowserDurableWalletOnchainMelt,
  walletMeltRecoveryDelayMs,
  meltBrowserDurableWallet,
  meltBrowserDurableWalletOnchain,
  hasBrowserWalletMeltInProgress,
  readOnchainWithdrawals,
  recoverBrowserDurableWalletMeltsInPass,
  type BrowserDurableWalletMeltContext,
  type BrowserDurableWalletMeltWallet,
} from "../browserDurableWalletMelt";
import {
  BitcasterDB,
  getBoundedCanonicalRegularProofs,
  getCanonicalSelectableProofs,
  storedProofRow,
} from "../../stores/proof-db";
import {
  createBrowserCustodyProofRow,
  BrowserDurableCustodyAdapter,
} from "../../stores/durable-custody-db";
import Dexie from "dexie";
import {
  DurableWalletMeltForeignQuoteError,
  DurableWalletMeltUnsettledError,
} from "@bitcaster/client-sdk/durableWalletMelt";
import { createSpeculativeCounterTranscript } from "@bitcaster/client-sdk/speculativeCounterTranscript";
import {
  serializeDurableWalletMeltOperation,
  toDurableCustodyProofOperationInput,
} from "@bitcaster/client-sdk/durableWalletOperation";
import {
  DurableCustodyMeltUnderpaymentError,
  prepareDurableCustodyMintOperationAuthority,
} from "@bitcaster/client-sdk/durableCustodyMintResult";
import {
  createDurableCustodyProofOperation,
  bindDurableCustodyProofOperation,
} from "@bitcaster/client-sdk/durableCustodyProofOperationRecord";
import { createBrowserProofBackupAuthorityRow } from "../../stores/browser-proof-backup-authority";
import { browserWalletScope } from "../browserCtfRangeOrderSource";

import { BrowserWalletCounterDexieStore } from "../../stores/browser-wallet-counter-db";
import { browserWalletDatabaseName } from "../browserWalletProfile";
import { useActivityLogStore } from "../../stores/activity-log";
import { removalWorkCheck } from "../../test/seedHandoff";
import { WalletUserError } from "../walletOperationError";
const privateDraft = vi.hoisted(() => ({
  create: undefined as
    | undefined
    | ((
        source: import("@cashu/cashu-ts").CounterSource,
      ) => BrowserDurableWalletMeltWallet | Promise<BrowserDurableWalletMeltWallet>),
}));
vi.mock("../../stores/wallet", () => ({
  createUncachedWalletForSeedUnit: async (input: {
    counterSource: import("@cashu/cashu-ts").CounterSource;
  }) => privateDraft.create!(input.counterSource),
}));

const MINT = "https://mint.example";
const PRIVATE_KEY = Uint8Array.from([...new Uint8Array(31), 7]);
const FOUR_PRIVATE_KEY = Uint8Array.from([...new Uint8Array(31), 9]);
const TWO_PRIVATE_KEY = Uint8Array.from([...new Uint8Array(31), 8]);
const KEYS = {
  "1": bytesToHex(secp256k1.getPublicKey(PRIVATE_KEY, true)),
  "2": bytesToHex(secp256k1.getPublicKey(TWO_PRIVATE_KEY, true)),
  "4": bytesToHex(secp256k1.getPublicKey(FOUR_PRIVATE_KEY, true)),
};
const KEYSET_ID = deriveKeysetId(KEYS, { unit: "msat", versionByte: 1, input_fee_ppk: 0 });
const SEED = new Uint8Array(64).fill(1);
const databases: BitcasterDB[] = [];
let testClock = Date.now();

afterEach(async () => {
  vi.unstubAllEnvs();
  useActivityLogStore.getState().clear();
  for (const database of databases.splice(0)) {
    database.close();
    await database.delete();
  }
});

describe("browser durable wallet melt", () => {
  it("continues an interrupted withdrawal after an empty pass", async () => {
    const database = createDatabase();
    const context = meltContext(database);
    const input = proofForOutput(OutputData.createSingleData(2, KEYSET_ID, "input", 7n));
    const change = proofForOutput(OutputData.createSingleData(1, KEYSET_ID, "change", 11n));
    await seedInput(database, input);
    const quote = meltQuote("quote-wake");
    await new BrowserDurableCustodyAdapter(database).ensureScope(browserWalletScope(SEED), 1);
    const wallet = meltWallet(meltPreview(quote, input, change), {
      state: "PAID",
      change: [change],
    });
    const walletForMint = vi.fn(async () => wallet);
    await interruptedRecovery(
      browserWalletScope(SEED).scopeId,
      async () =>
        (await recoverBrowserDurableWalletMeltsInPass({ walletForMint, context })).pending,
      async () => {
        expect(walletForMint).not.toHaveBeenCalled();
        vi.mocked(wallet.completeMelt).mockRejectedValueOnce(new Error("lost reply"));
        const pending = { quote: quote.quote, state: "PENDING" as const, change: [] };
        vi.mocked(wallet.checkMeltQuote)
          .mockResolvedValueOnce(pending)
          .mockResolvedValueOnce(pending);
        await expect(
          meltBrowserDurableWallet({ quote, mintUrl: MINT, proofs: [input], wallet, context }),
        ).rejects.toThrow("lost reply");
      },
    );
    expect(wallet.completeMelt).toHaveBeenCalledOnce();
    expect(wallet.createMeltChangeProofs).toHaveBeenCalledOnce();
    expect((await database.proofs.toArray()).map((p) => Number(p.amount))).toEqual([1]);
  });

  it("selects a canonical successor when a retired predecessor remains in the legacy cache", async () => {
    const database = createDatabase();
    const predecessor = proofForOutput(
      OutputData.createSingleData(2, KEYSET_ID, "retired-predecessor", 7n),
    );
    const successor = proofForOutput(
      OutputData.createSingleData(1, KEYSET_ID, "selectable-successor", 11n),
    );
    await seedInput(database, predecessor);
    const rolloverQuote = meltQuote("quote-rollover");
    const rolloverWallet = meltWallet(meltPreview(rolloverQuote, predecessor, successor), {
      state: "PAID",
      change: [successor],
    });
    await meltBrowserDurableWallet({
      quote: rolloverQuote,
      mintUrl: MINT,
      proofs: [predecessor],
      wallet: rolloverWallet,
      context: meltContext(database),
    });
    await database.proofs.put(
      storedProofRow({ ...predecessor, mintUrl: MINT, baseAsset: "sat", unit: "msat" }),
    );

    const selected = await getBoundedCanonicalRegularProofs(
      MINT,
      { scopeId: browserWalletScope(SEED).scopeId, unit: "msat" },
      database,
    );
    expect(selected.map(({ secret }) => secret)).toEqual([successor.secret]);
    expect(
      (await getCanonicalSelectableProofs(browserWalletScope(SEED).scopeId, database))?.map(
        ({ secret }) => secret,
      ),
    ).toEqual([successor.secret]);
    expect(await database.proofs.get(predecessor.secret)).toBeDefined();

    const quote = meltQuote("quote-successor");
    const wallet = meltWallet(meltPreview(quote, successor), { state: "PAID", change: [] });
    await expect(
      meltBrowserDurableWallet({
        quote,
        mintUrl: MINT,
        proofs: [predecessor],
        wallet,
        context: meltContext(database),
      }),
    ).rejects.toThrow("browser wallet melt predecessor custody proof is foreign");
    expect(wallet.prepareMelt).not.toHaveBeenCalled();
    await expect(
      meltBrowserDurableWallet({
        quote,
        mintUrl: MINT,
        proofs: selected,
        wallet,
        context: meltContext(database),
      }),
    ).resolves.toMatchObject({ paid: true });
    expect(wallet.prepareMelt).toHaveBeenCalledOnce();
  });

  it("retires canonical inputs and admits only paid change", async () => {
    const database = createDatabase();
    const input = proofForOutput(OutputData.createSingleData(2, KEYSET_ID, "input", 7n));
    const change = proofForOutput(OutputData.createSingleData(1, KEYSET_ID, "change", 11n));
    const inputProofId = await seedInput(database, input);
    const quote = meltQuote("quote-paid");
    const preview = meltPreview(quote, input, change);
    const wallet = meltWallet(preview, { state: "PAID", change: [change] });

    await expect(
      meltBrowserDurableWallet({
        quote,
        mintUrl: MINT,
        proofs: [input],
        wallet,
        context: meltContext(database),
      }),
    ).resolves.toEqual({ paid: true, change: [change] });

    const rows = await database.custodyProofs.toArray();
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.proofId === inputProofId)).toEqual(
      expect.objectContaining({ selectability: "spent" }),
    );
    expect(rows.find((row) => row.proofId !== inputProofId)).toEqual(
      expect.objectContaining({ selectability: "selectable", amount: 1 }),
    );
    expect(await database.proofs.get(input.secret)).toBeUndefined();
    expect(await database.proofs.get(change.secret)).toEqual(
      expect.objectContaining({ mintUrl: MINT, unit: "msat", amount: 1 }),
    );
    expect((await database.custodyOperations.toArray())[0]?.record.operation.state).toBe(
      "reconciled",
    );
    expect(wallet.completeMelt).toHaveBeenCalledOnce();
  });

  it("keeps a melt unsettled and reserved when its change is below the approved debit", async () => {
    const database = createDatabase();
    // 4 msat pay 1 msat with a 1 msat fee reserve, so at least 2 msat must return.
    const input = proofForOutput(OutputData.createSingleData(4, KEYSET_ID, "short-input", 7n));
    const short = proofForOutput(OutputData.createSingleData(1, KEYSET_ID, "short-change", 11n));
    const exact = proofForOutput(OutputData.createSingleData(2, KEYSET_ID, "short-change", 11n));
    const inputProofId = await seedInput(database, input);
    const quote = meltQuote("quote-short-change");
    const wallet = meltWallet(meltPreview(quote, input, short), {
      state: "PAID",
      change: [short],
    });

    const failure = await meltBrowserDurableWallet({
      quote,
      mintUrl: MINT,
      proofs: [input],
      wallet,
      context: meltContext(database),
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(DurableWalletMeltUnsettledError);
    expect((failure as Error).cause).toBeInstanceOf(DurableCustodyMeltUnderpaymentError);
    expect((failure as Error).cause).toMatchObject({
      inputAmount: 4,
      approvedDebit: 2,
      returnedChange: 1,
    });
    expect(await database.custodyProofs.toArray()).toEqual([
      expect.objectContaining({ proofId: inputProofId, selectability: "locked" }),
    ]);
    const [operation] = await database.custodyOperations.toArray();
    expect(["aborted", "reconciled"]).not.toContain(operation?.record.operation.state);
    expect(operation?.record.operation.result.state).toBe("none");

    // The record still holds the melt: a later exact answer settles it.
    vi.mocked(wallet.createMeltChangeProofs).mockReturnValue([exact]);
    await expect(
      recoverBrowserDurableWalletMeltsInPass({
        walletForMint: async () => wallet,
        context: meltContext(database),
      }),
    ).resolves.toMatchObject({ pending: 0 });
    expect(await database.proofs.get(exact.secret)).toEqual(expect.objectContaining({ amount: 2 }));
    expect(wallet.completeMelt).toHaveBeenCalledOnce();
  });

  it("pays with the selected proofs and leaves the rest of the wallet selectable", async () => {
    const database = createDatabase();
    const input = proofForOutput(OutputData.createSingleData(2, KEYSET_ID, "pays", 7n));
    const other = proofForOutput(OutputData.createSingleData(2, KEYSET_ID, "stays", 8n));
    await seedInput(database, input);
    await seedInput(database, other);
    const quote = meltQuote("quote-selected");
    const wallet = meltWallet(meltPreview(quote, input), { state: "PAID", change: [] });
    vi.mocked(wallet.selectProofsToSend).mockReturnValue({ send: [input] });
    await expect(
      meltBrowserDurableWallet({
        quote,
        mintUrl: MINT,
        proofs: [input, other],
        wallet,
        context: meltContext(database),
      }),
    ).resolves.toMatchObject({ paid: true });
    expect(
      (await getCanonicalSelectableProofs(browserWalletScope(SEED).scopeId, database))?.map(
        ({ secret }) => secret,
      ),
    ).toEqual([other.secret]);
  });

  it("refuses a payment with too many inputs before it reserves or pays", async () => {
    const database = createDatabase();
    const input = proofForOutput(OutputData.createSingleData(2, KEYSET_ID, "too-many", 7n));
    const inputProofId = await seedInput(database, input);
    const quote = meltQuote("quote-too-many");
    const wallet = meltWallet(meltPreview(quote, input), { state: "PAID", change: [] });
    vi.mocked(wallet.selectProofsToSend).mockReturnValue({
      send: Array<Proof>(NEW_WALLET_OPERATION_INPUT_LIMIT + 1).fill(input),
    });
    await expect(
      meltBrowserDurableWallet({
        quote,
        mintUrl: MINT,
        proofs: [input],
        wallet,
        context: meltContext(database),
      }),
    ).rejects.toMatchObject({ code: "wallet-operation-too-large" });
    expect(wallet.prepareMelt).not.toHaveBeenCalled();
    expect(wallet.completeMelt).not.toHaveBeenCalled();
    expect(await database.custodyOperations.count()).toBe(0);
    expect((await database.custodyProofs.toArray())[0]).toMatchObject({
      proofId: inputProofId,
      selectability: "selectable",
    });
  });

  it("keeps a lost-response reservation and retries the exact persisted preview", async () => {
    const database = createDatabase();
    const input = proofForOutput(OutputData.createSingleData(2, KEYSET_ID, "retry-input", 7n));
    const change = proofForOutput(OutputData.createSingleData(1, KEYSET_ID, "retry-change", 11n));
    await seedInput(database, input);
    const quote = meltQuote("quote-retry");
    const preview = meltPreview(quote, input, change);
    const wallet = meltWallet(preview, { state: "PAID", change: [change] });
    wallet.ensureOperableKeysets = vi.fn(async () => {});
    vi.mocked(wallet.completeMelt).mockRejectedValueOnce(new Error("lost melt response"));
    // The status read after the lost response finds the payment still pending.
    vi.mocked(wallet.checkMeltQuote).mockResolvedValueOnce({
      quote: quote.quote,
      state: "PENDING",
      change: [],
    });

    await expect(
      meltBrowserDurableWallet({
        quote,
        mintUrl: MINT,
        proofs: [input],
        wallet,
        context: meltContext(database),
      }),
    ).rejects.toThrow("lost melt response");
    expect((await database.custodyProofs.toArray())[0]?.selectability).toBe("locked");

    await expect(
      meltBrowserDurableWallet({
        quote,
        mintUrl: MINT,
        proofs: [],
        wallet,
        context: meltContext(database),
      }),
    ).resolves.toMatchObject({ paid: true, change: [change] });
    expect(wallet.prepareMelt).toHaveBeenCalledOnce();
    expect(wallet.completeMelt).toHaveBeenCalledOnce();
    expect(wallet.checkMeltQuote).toHaveBeenCalledTimes(2);
    expect(wallet.ensureOperableKeysets).toHaveBeenCalledWith([KEYSET_ID]);
    expect(wallet.createMeltChangeProofs).toHaveBeenCalledOnce();
  });

  it("keeps a paid melt pending when its change cannot be staged", async () => {
    const database = createDatabase();
    const input = proofForOutput(OutputData.createSingleData(2, KEYSET_ID, "stage-input", 7n));
    const change = proofForOutput(OutputData.createSingleData(1, KEYSET_ID, "stage-change", 11n));
    await seedInput(database, input);
    const quote = meltQuote("quote-stage-fault");
    const preview = meltPreview(quote, input, change);
    const wallet = meltWallet(preview, { state: "PAID", change: [change] });
    const faults: { value?: "before-commit"; phase?: "stage" } = {
      value: "before-commit",
      phase: "stage",
    };
    const run = () =>
      meltBrowserDurableWallet({
        quote,
        mintUrl: MINT,
        proofs: [input],
        wallet,
        context: meltContext(database, faults),
      });

    // The mint answered PAID. A local write failure must not read as a payment
    // that never started, because a second payment would pay twice.
    await expect(run()).rejects.toBeInstanceOf(DurableWalletMeltUnsettledError);
    expect((await database.custodyProofs.toArray())[0]?.selectability).toBe("locked");
    expect(await hasBrowserWalletMeltInProgress(browserWalletScope(SEED).scopeId, database)).toBe(
      true,
    );

    faults.value = undefined;
    await expect(run()).resolves.toEqual({ paid: true, change: [change] });
    expect(wallet.completeMelt).toHaveBeenCalledOnce();
  });

  it("keeps a persisted melt pending when its saved authority cannot be read", async () => {
    const database = createDatabase();
    const input = proofForOutput(OutputData.createSingleData(2, KEYSET_ID, "lost-input", 7n));
    await seedInput(database, input);
    const quote = meltQuote("quote-lost-authority");
    const wallet = meltWallet(meltPreview(quote, input), { state: "PENDING", change: [] });
    const run = () =>
      meltBrowserDurableWallet({
        quote,
        mintUrl: MINT,
        proofs: [input],
        wallet,
        context: meltContext(database),
      });
    await expect(run()).rejects.toBeInstanceOf(DurableWalletMeltUnsettledError);

    await database.custodyArtifacts.clear();
    await expect(run()).rejects.toBeInstanceOf(DurableWalletMeltUnsettledError);
    expect(wallet.completeMelt).toHaveBeenCalledOnce();
  });

  it("returns a final melt result when the owner lease release fails", async () => {
    const database = createDatabase();
    const input = proofForOutput(OutputData.createSingleData(2, KEYSET_ID, "lease-input", 7n));
    await seedInput(database, input);
    const quote = meltQuote("quote-lease");
    const wallet = meltWallet(meltPreview(quote, input), { state: "PAID", change: [] });
    const release = vi
      .spyOn(BrowserDurableCustodyAdapter.prototype, "releaseScope")
      .mockRejectedValueOnce(new Error("lease write failed"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await expect(
        meltBrowserDurableWallet({
          quote,
          mintUrl: MINT,
          proofs: [input],
          wallet,
          context: meltContext(database),
        }),
      ).resolves.toEqual({ paid: true, change: [] });
    } finally {
      release.mockRestore();
      warn.mockRestore();
    }
  });

  it("finishes a lost response from a paid quote status without a second request", async () => {
    const database = createDatabase();
    const input = proofForOutput(OutputData.createSingleData(2, KEYSET_ID, "status-input", 7n));
    const change = proofForOutput(OutputData.createSingleData(1, KEYSET_ID, "status-change", 11n));
    await seedInput(database, input);
    const quote = meltQuote("quote-status");
    const preview = meltPreview(quote, input, change);
    const wallet = meltWallet(preview, { state: "PAID", change: [change] });
    vi.mocked(wallet.completeMelt).mockRejectedValueOnce(new Error("lost melt response"));

    await expect(
      meltBrowserDurableWallet({
        quote,
        mintUrl: MINT,
        proofs: [input],
        wallet,
        context: meltContext(database),
      }),
    ).resolves.toEqual({ paid: true, change: [change] });
    expect(wallet.completeMelt).toHaveBeenCalledOnce();
    expect(wallet.checkMeltQuote).toHaveBeenCalledOnce();
    expect(await database.proofs.get(input.secret)).toBeUndefined();
  });

  it("releases once after a payment failure answer and never sends the melt again", async () => {
    const database = createDatabase();
    const input = proofForOutput(OutputData.createSingleData(2, KEYSET_ID, "failed-input", 7n));
    await seedInput(database, input);
    const quote = meltQuote("quote-failed");
    const preview = meltPreview(quote, input);
    const wallet = meltWallet(preview, { state: "UNPAID", change: [] });
    vi.mocked(wallet.completeMelt).mockRejectedValue(
      new MintOperationError(20004, "Lightning payment failed"),
    );

    await expect(
      meltBrowserDurableWallet({
        quote,
        mintUrl: MINT,
        proofs: [input],
        wallet,
        context: meltContext(database),
      }),
    ).resolves.toEqual({ paid: false, unpaidReason: "payment-failed", change: [] });
    expect((await database.custodyProofs.toArray())[0]?.selectability).toBe("selectable");
    expect((await database.custodyOperations.toArray())[0]?.record.operation.state).toBe("aborted");

    for (let pass = 0; pass < 2; pass += 1) {
      await expect(
        recoverBrowserDurableWalletMeltsInPass({
          walletForMint: async () => wallet,
          context: meltContext(database),
        }),
      ).resolves.toEqual({ pending: 0, waitingOnchain: 0, hasMore: false, nextCursor: null });
    }
    expect(wallet.completeMelt).toHaveBeenCalledOnce();
    expect(wallet.checkMeltQuote).toHaveBeenCalledOnce();
  });

  it("releases once after a stop that follows the failure answer, and sends no second request", async () => {
    const database = createDatabase();
    const input = proofForOutput(OutputData.createSingleData(2, KEYSET_ID, "stopped-input", 7n));
    await seedInput(database, input);
    const quote = meltQuote("quote-stopped");
    const preview = meltPreview(quote, input);
    const wallet = meltWallet(preview, { state: "UNPAID", change: [] });
    vi.mocked(wallet.completeMelt).mockRejectedValue(
      new MintOperationError(20004, "Lightning payment failed"),
    );
    // The app stops after the failure answer: the NUT-07 reading before the
    // release never returns.
    vi.mocked(wallet.checkProofsStates).mockRejectedValueOnce(new Error("the app stopped"));

    await expect(
      meltBrowserDurableWallet({
        quote,
        mintUrl: MINT,
        proofs: [input],
        wallet,
        context: meltContext(database),
      }),
    ).rejects.toBeInstanceOf(DurableWalletMeltUnsettledError);
    expect((await database.custodyProofs.toArray())[0]?.selectability).toBe("locked");

    // A reload resumes the stored melt.
    for (let pass = 0; pass < 2; pass += 1) {
      await expect(
        recoverBrowserDurableWalletMeltsInPass({
          walletForMint: async () => wallet,
          context: meltContext(database),
        }),
      ).resolves.toEqual({ pending: 0, waitingOnchain: 0, hasMore: false, nextCursor: null });
    }
    expect(wallet.completeMelt).toHaveBeenCalledOnce();
    expect(wallet.checkMeltQuote).toHaveBeenCalledTimes(2);
    expect((await database.custodyProofs.toArray())[0]?.selectability).toBe("selectable");
    const [operation] = await database.custodyOperations.toArray();
    expect(operation?.record.operation.state).toBe("aborted");
    expect(await database.walletMeltFailureAnswers.toArray()).toEqual([
      {
        scopeId: browserWalletScope(SEED).scopeId,
        operationId: operation?.record.operation.operationId,
        unpaidReason: "payment-failed",
      },
    ]);
  });

  it("reads an unsettled melt as in progress until recovery settles it", async () => {
    const database = createDatabase();
    const scopeId = browserWalletScope(SEED).scopeId;
    const input = proofForOutput(OutputData.createSingleData(2, KEYSET_ID, "progress-input", 7n));
    await seedInput(database, input);
    const quote = meltQuote("quote-progress");
    const preview = meltPreview(quote, input);
    const wallet = meltWallet(preview, { state: "UNPAID", change: [] });
    vi.mocked(wallet.completeMelt).mockRejectedValueOnce(new Error("lost melt response"));
    vi.mocked(wallet.checkMeltQuote).mockResolvedValueOnce({
      quote: quote.quote,
      state: "PENDING",
      change: [],
    });
    expect(await hasBrowserWalletMeltInProgress(scopeId, database)).toBe(false);

    await expect(
      meltBrowserDurableWallet({
        quote,
        mintUrl: MINT,
        proofs: [input],
        wallet,
        context: meltContext(database),
      }),
    ).rejects.toThrow("lost melt response");
    // A reload keeps only the durable operation.
    expect(await hasBrowserWalletMeltInProgress(scopeId, database)).toBe(true);
    expect(await hasBrowserWalletMeltInProgress("another-scope", database)).toBe(false);

    await recoverBrowserDurableWalletMeltsInPass({
      walletForMint: async () => wallet,
      context: meltContext(database),
    });
    expect(await hasBrowserWalletMeltInProgress(scopeId, database)).toBe(false);
  });

  it("releases canonical inputs only for a definite unpaid response", async () => {
    const database = createDatabase();
    const input = proofForOutput(OutputData.createSingleData(2, KEYSET_ID, "unpaid-input", 7n));
    await seedInput(database, input);
    const quote = meltQuote("quote-unpaid");
    const preview = meltPreview(quote, input);
    const wallet = meltWallet(preview, { state: "UNPAID", change: [] });

    await expect(
      meltBrowserDurableWallet({
        quote,
        mintUrl: MINT,
        proofs: [input],
        wallet,
        context: meltContext(database),
      }),
    ).resolves.toEqual({ paid: false, unpaidReason: "payment-failed", change: [] });
    expect((await database.custodyProofs.toArray())[0]?.selectability).toBe("selectable");
    expect((await database.custodyOperations.toArray())[0]?.record.operation.state).toBe("aborted");
  });

  it("releases canonical inputs after the mint refuses the melt for its limit", async () => {
    const database = createDatabase();
    const input = proofForOutput(OutputData.createSingleData(2, KEYSET_ID, "limit-input", 7n));
    await seedInput(database, input);
    const quote = meltQuote("quote-limit");
    const preview = meltPreview(quote, input);
    const wallet = meltWallet(preview, { state: "UNPAID", change: [] });
    vi.mocked(wallet.completeMelt).mockRejectedValue(
      new MintOperationError(11006, "Melt outflow budget exceeded; try again later"),
    );

    await expect(
      meltBrowserDurableWallet({
        quote,
        mintUrl: MINT,
        proofs: [input],
        wallet,
        context: meltContext(database),
      }),
    ).resolves.toEqual({ paid: false, unpaidReason: "mint-limit", change: [] });
    expect(wallet.checkMeltQuote).toHaveBeenCalledOnce();
    expect((await database.custodyProofs.toArray())[0]?.selectability).toBe("selectable");
    expect((await database.custodyOperations.toArray())[0]?.record.operation.state).toBe("aborted");
  });

  it("does not select again an input that NUT-07 reads spent after an already-spent refusal", async () => {
    const database = createDatabase();
    const spent = proofForOutput(OutputData.createSingleData(2, KEYSET_ID, "spent-input", 7n));
    const kept = proofForOutput(OutputData.createSingleData(2, KEYSET_ID, "kept-input", 8n));
    await seedInput(database, spent);
    await seedInput(database, kept);
    const quote = meltQuote("quote-spent");
    const preview = { ...meltPreview(quote, spent), inputs: [spent, kept] };
    quote.amount = Amount.from(4);
    const wallet = meltWallet(preview, { state: "UNPAID", change: [] });
    vi.mocked(wallet.completeMelt).mockRejectedValue(
      new MintOperationError(11001, "Token already spent"),
    );
    vi.mocked(wallet.checkProofsStates).mockImplementation(async (proofs) =>
      proofStates(proofs, (secret) => (secret === spent.secret ? "SPENT" : "UNSPENT")),
    );

    await expect(
      meltBrowserDurableWallet({
        quote,
        mintUrl: MINT,
        proofs: [spent, kept],
        wallet,
        context: meltContext(database),
      }),
    ).resolves.toEqual({ paid: false, unpaidReason: "mint-refused", change: [] });
    expect(
      (await getCanonicalSelectableProofs(browserWalletScope(SEED).scopeId, database))?.map(
        ({ secret }) => secret,
      ),
    ).toEqual([kept.secret]);
    expect(await database.proofs.get(spent.secret)).toBeUndefined();
    expect(await database.proofs.get(kept.secret)).toBeDefined();
    expect((await database.custodyOperations.toArray())[0]?.record.operation.state).toBe("aborted");
  });

  it("checks free proofs after 11001 without delaying refusal and pays the next withdrawal", async () => {
    const database = createDatabase();
    const context = meltContext(database);
    const scopeId = browserWalletScope(SEED).scopeId;
    const [first, stale, good] = ["first", "stale", "good"].map((name) =>
      proofForOutput(OutputData.createSingleData(2, KEYSET_ID, name, 7n)),
    ) as [Proof, Proof, Proof];
    for (const proof of [first, stale, good]) await seedInput(database, proof);
    const quote = meltQuote("refusal");
    const wallet = meltWallet(meltPreview(quote, first), { state: "UNPAID", change: [] });
    vi.mocked(wallet.completeMelt).mockRejectedValue(new MintOperationError(11001, "spent"));
    const gate = openableBarrier();
    vi.mocked(wallet.checkProofsStates).mockImplementation(async (proofs) => {
      if (proofs.some(({ secret }) => secret === stale.secret)) await gate.wait();
      return proofStates(proofs, (secret) =>
        secret === good.secret ? "UNSPENT" : "SPENT",
      ).reverse();
    });
    await expect(
      meltBrowserDurableWallet({ quote, mintUrl: MINT, proofs: [first], wallet, context }),
    ).resolves.toEqual({ paid: false, unpaidReason: "mint-refused", change: [] });
    gate.open();
    const balance = () => getCanonicalSelectableProofs(scopeId, database);
    await vi.waitFor(async () => expect(await balance()).toHaveLength(1));
    expect(await database.proofs.get(stale.secret)).toBeUndefined();
    const proofs = await getBoundedCanonicalRegularProofs(
      MINT,
      { scopeId, unit: "msat" },
      database,
    );
    expect(proofs.map((p) => p.secret)).toEqual([good.secret]);
    const next = meltQuote("retry");
    const paying = meltWallet(meltPreview(next, good), { state: "PAID", change: [] });
    await expect(
      meltBrowserDurableWallet({ quote: next, mintUrl: MINT, proofs, wallet: paying, context }),
    ).resolves.toMatchObject({ paid: true });
  });

  it("checks free proofs only at this mint and scope in wallet-sized batches", async () => {
    const database = createDatabase();
    const scopeId = browserWalletScope(SEED).scopeId;
    const proofs = ["a", "b", "c"].map((name) =>
      proofForOutput(OutputData.createSingleData(2, KEYSET_ID, name, 7n)),
    );
    for (const proof of proofs) await seedInput(database, proof);
    for (const [scope, mint] of [
      [browserWalletScope(new Uint8Array(64).fill(2)).scopeId, MINT],
      [scopeId, "https://elsewhere.example"],
    ] as const) {
      await database.custodyProofs.put(
        createBrowserCustodyProofRow({
          scopeId: scope,
          normalizedMint: mint,
          unit: "msat",
          asset: { kind: "regular" },
          proof: proofForOutput(OutputData.createSingleData(2, KEYSET_ID, "elsewhere", 7n)),
          receivedAtMs: 1,
        }),
      );
    }
    const wallet = await loadTestMintWallet({ maxArrayLength: 2 });
    const expected = proofStates(proofs, (secret) => (secret === "a" ? "SPENT" : "PENDING"));
    const batches: string[][] = [];
    vi.spyOn(wallet.mint, "check").mockImplementation(async ({ Ys }) => {
      batches.push(Ys);
      return { states: expected.filter(({ Y }) => Ys.includes(Y)) };
    });
    await new BrowserDurableCustodyAdapter(database).checkFreeProofsAfterMintRefusal(
      scopeId,
      MINT,
      new MintOperationError(11001, "spent"),
      (inputs) => wallet.checkProofsStates(inputs),
    );
    expect(batches.map((batch) => batch.length)).toEqual([2, 1]);
    expect(batches.flat().sort()).toEqual(expected.map(({ Y }) => Y).sort());
    expect(await database.proofs.get("a")).toBeUndefined();
    expect(await database.proofs.count()).toBe(2);
  });

  it("coalesces checks and skips a proof reserved during the reading", async () => {
    const database = createDatabase();
    const scopeId = browserWalletScope(SEED).scopeId;
    const reserved = proofForOutput(OutputData.createSingleData(2, KEYSET_ID, "reserved", 7n));
    const stale = proofForOutput(OutputData.createSingleData(2, KEYSET_ID, "stale", 8n));
    const locked = proofForOutput(OutputData.createSingleData(2, KEYSET_ID, "locked", 9n));
    const lockedId = await seedInput(database, locked);
    const id = await seedInput(database, reserved);
    await seedInput(database, stale);
    const check = vi.fn(async (proofs: Pick<Proof, "secret">[]) => {
      await database.custodyProofs.update([scopeId, lockedId], {
        selectability: "locked",
        reservationOperationId: "other",
        revision: 1,
      });
      // Also guard a separate reservation even if its proof row still reads selectable.
      await database.custodyReservations.put({
        scopeId,
        proofId: id,
        operationId: "other",
        reservationId: "lock",
        inputPosition: 0,
      });
      return proofStates(proofs, () => "SPENT");
    });
    const run = () =>
      new BrowserDurableCustodyAdapter(database).checkFreeProofsAfterMintRefusal(
        scopeId,
        MINT,
        new MintOperationError(11001, "spent"),
        check,
      );
    await Promise.all([run(), run()]);
    expect(check).toHaveBeenCalledOnce();
    expect(await database.custodyProofs.get([scopeId, lockedId])).toMatchObject({
      selectability: "locked",
      reservationOperationId: "other",
    });
    expect(await database.custodyReservations.get([scopeId, id])).toBeDefined();
    expect((await database.custodyProofs.get([scopeId, id]))?.selectability).toBe("selectable");
    expect(await database.proofs.get(reserved.secret)).toBeDefined();
    expect(await database.proofs.get(stale.secret)).toBeUndefined();
  });

  it.each(["pending", "missing", "foreign", "extra", "unknown", "offline", "other refusal"])(
    "leaves free proofs unchanged for %s",
    async (scenario) => {
      const database = createDatabase();
      const scopeId = browserWalletScope(SEED).scopeId;
      const proof = proofForOutput(OutputData.createSingleData(2, KEYSET_ID, "free", 7n));
      await seedInput(database, proof);
      const before = await database.custodyProofs.toArray();
      const check = vi.fn(async () => {
        const spent = proofStates([proof], () => "SPENT");
        const foreign = proofStates([{ secret: "other" }], () => "SPENT");
        switch (scenario) {
          case "pending":
            return proofStates([proof], () => "PENDING");
          case "missing":
            return [];
          case "foreign":
            return foreign;
          case "extra":
            return [...spent, ...foreign];
          case "unknown":
            return proofStates([proof], () => "spent" as ProofState["state"]);
          case "offline":
            throw new Error("offline");
          default:
            return spent;
        }
      });
      const other = scenario === "other refusal";
      await new BrowserDurableCustodyAdapter(database).checkFreeProofsAfterMintRefusal(
        scopeId,
        MINT,
        new MintOperationError(other ? 11003 : 11001, "refused"),
        check,
      );
      expect(check).toHaveBeenCalledTimes(other ? 0 : 1);
      expect(await database.custodyProofs.toArray()).toEqual(before);
      expect(await database.proofs.get(proof.secret)).toBeDefined();
    },
  );

  it("commits paid melts with no change without admitting a fabricated proof", async () => {
    const database = createDatabase();
    const input = proofForOutput(OutputData.createSingleData(2, KEYSET_ID, "zero-input", 7n));
    await seedInput(database, input);
    const quote = meltQuote("quote-zero");
    const preview = meltPreview(quote, input);
    const wallet = meltWallet(preview, { state: "PAID", change: [] });

    await expect(
      meltBrowserDurableWallet({
        quote,
        mintUrl: MINT,
        proofs: [input],
        wallet,
        context: meltContext(database),
      }),
    ).resolves.toEqual({ paid: true, change: [] });
    expect(await database.custodyProofs.count()).toBe(1);
    expect((await database.custodyProofs.toArray())[0]?.selectability).toBe("spent");
  });

  it("does not retire inputs for a paid response with a foreign quote", async () => {
    const database = createDatabase();
    const input = proofForOutput(
      OutputData.createSingleData(2, KEYSET_ID, "foreign-quote-input", 7n),
    );
    await seedInput(database, input);
    const quote = meltQuote("quote-authoritative");
    const preview = meltPreview(quote, input);
    const wallet = meltWallet(preview, {
      state: "PAID",
      change: [],
      quote: "quote-not-requested",
    });

    await expect(
      meltBrowserDurableWallet({
        quote,
        mintUrl: MINT,
        proofs: [input],
        wallet,
        context: meltContext(database),
      }),
    ).rejects.toThrow("foreign");
    expect((await database.custodyProofs.toArray())[0]?.selectability).toBe("locked");
    expect((await database.custodyOperations.toArray())[0]?.record.operation.result.state).toBe(
      "none",
    );
  });

  it("resumes an uncertain melt after a coordinator restart without preparing again", async () => {
    const database = createDatabase();
    const input = proofForOutput(OutputData.createSingleData(2, KEYSET_ID, "restart-input", 7n));
    const change = proofForOutput(OutputData.createSingleData(1, KEYSET_ID, "restart-change", 11n));
    await seedInput(database, input);
    const quote = meltQuote("quote-restart");
    const preview = meltPreview(quote, input, change);
    const firstWallet = meltWallet(preview, { state: "PAID", change: [change] });
    vi.mocked(firstWallet.completeMelt).mockRejectedValueOnce(new Error("lost melt response"));
    // The status read after the lost response finds the payment still pending.
    vi.mocked(firstWallet.checkMeltQuote).mockResolvedValueOnce({
      quote: quote.quote,
      state: "PENDING",
      change: [],
    });

    await expect(
      meltBrowserDurableWallet({
        quote,
        mintUrl: MINT,
        proofs: [input],
        wallet: firstWallet,
        context: meltContext(database),
      }),
    ).rejects.toThrow("lost melt response");

    const recoveredWallet = meltWallet(preview, { state: "PAID", change: [change] });
    await expect(
      recoverBrowserDurableWalletMeltsInPass({
        walletForMint: async () => recoveredWallet,
        context: meltContext(database),
      }),
    ).resolves.toEqual({ pending: 0, waitingOnchain: 0, hasMore: false, nextCursor: null });
    expect(recoveredWallet.prepareMelt).not.toHaveBeenCalled();
    expect(recoveredWallet.completeMelt).not.toHaveBeenCalled();
    expect(recoveredWallet.checkMeltQuote).toHaveBeenCalledOnce();
    expect(recoveredWallet.createMeltChangeProofs).toHaveBeenCalledOnce();
    expect(await database.proofs.get(input.secret)).toBeUndefined();
    expect(await database.proofs.get(change.secret)).toEqual(
      expect.objectContaining({ mintUrl: MINT, unit: "msat", amount: 1 }),
    );
  });

  it("creates a new attempt after unpaid, then resumes that attempt after uncertainty", async () => {
    const database = createDatabase();
    const input = proofForOutput(OutputData.createSingleData(2, KEYSET_ID, "suffix-input", 7n));
    const change = proofForOutput(OutputData.createSingleData(1, KEYSET_ID, "suffix-change", 11n));
    await seedInput(database, input);
    const quote = meltQuote("quote-suffix");
    const preview = meltPreview(quote, input, change);
    const unpaidWallet = meltWallet(preview, { state: "UNPAID", change: [] });

    await expect(
      meltBrowserDurableWallet({
        quote,
        mintUrl: MINT,
        proofs: [input],
        wallet: unpaidWallet,
        context: meltContext(database),
      }),
    ).resolves.toEqual({ paid: false, unpaidReason: "payment-failed", change: [] });

    const uncertainWallet = meltWallet(preview, { state: "PAID", change: [change] });
    vi.mocked(uncertainWallet.completeMelt).mockRejectedValueOnce(new Error("lost melt response"));
    // The status read after the lost response finds the payment still pending.
    vi.mocked(uncertainWallet.checkMeltQuote).mockResolvedValueOnce({
      quote: quote.quote,
      state: "PENDING",
      change: [],
    });
    await expect(
      meltBrowserDurableWallet({
        quote,
        mintUrl: MINT,
        proofs: [input],
        wallet: uncertainWallet,
        context: meltContext(database),
      }),
    ).rejects.toThrow("lost melt response");
    expect(uncertainWallet.prepareMelt).toHaveBeenCalledOnce();

    const retryWallet = meltWallet(preview, { state: "PAID", change: [change] });
    await expect(
      meltBrowserDurableWallet({
        quote,
        mintUrl: MINT,
        proofs: [input],
        wallet: retryWallet,
        context: meltContext(database),
      }),
    ).resolves.toEqual({ paid: true, change: [change] });
    expect(retryWallet.prepareMelt).not.toHaveBeenCalled();
    expect(retryWallet.completeMelt).not.toHaveBeenCalled();
    expect(retryWallet.checkMeltQuote).toHaveBeenCalledOnce();
    expect(retryWallet.createMeltChangeProofs).toHaveBeenCalledOnce();

    const terminalReplayWallet = meltWallet(preview, { state: "PAID", change: [change] });
    await expect(
      meltBrowserDurableWallet({
        quote,
        mintUrl: MINT,
        proofs: [input],
        wallet: terminalReplayWallet,
        context: meltContext(database),
      }),
    ).resolves.toEqual({ paid: true, change: [change] });
    expect(terminalReplayWallet.prepareMelt).not.toHaveBeenCalled();
    expect(terminalReplayWallet.completeMelt).not.toHaveBeenCalled();
  });

  it("keeps a pending recovery held and does not release on status alone", async () => {
    const database = createDatabase();
    const input = proofForOutput(OutputData.createSingleData(2, KEYSET_ID, "pending-input", 7n));
    await seedInput(database, input);
    const quote = meltQuote("quote-pending");
    const preview = meltPreview(quote, input);
    const firstWallet = meltWallet(preview, { state: "PAID", change: [] });
    vi.mocked(firstWallet.completeMelt).mockRejectedValueOnce(new Error("lost melt response"));
    // The status read after the lost response finds the payment still pending.
    vi.mocked(firstWallet.checkMeltQuote).mockResolvedValueOnce({
      quote: quote.quote,
      state: "PENDING",
      change: [],
    });
    await expect(
      meltBrowserDurableWallet({
        quote,
        mintUrl: MINT,
        proofs: [input],
        wallet: firstWallet,
        context: meltContext(database),
      }),
    ).rejects.toThrow("lost melt response");

    const recoveryWallet = meltWallet(preview, { state: "PENDING", change: [] });
    await expect(
      recoverBrowserDurableWalletMeltsInPass({
        walletForMint: async () => recoveryWallet,
        context: meltContext(database),
      }),
    ).resolves.toEqual({ pending: 1, waitingOnchain: 0, hasMore: false, nextCursor: null });
    expect(recoveryWallet.completeMelt).not.toHaveBeenCalled();
    expect((await database.custodyProofs.toArray())[0]?.selectability).toBe("locked");
  });

  it("resends an unpaid recovery and confirms paid after an ambiguous error", async () => {
    const database = createDatabase();
    const input = proofForOutput(OutputData.createSingleData(2, KEYSET_ID, "ambiguous-input", 7n));
    const change = proofForOutput(
      OutputData.createSingleData(1, KEYSET_ID, "ambiguous-change", 11n),
    );
    await seedInput(database, input);
    const quote = meltQuote("quote-ambiguous");
    const preview = meltPreview(quote, input, change);
    const firstWallet = meltWallet(preview, { state: "PAID", change: [change] });
    vi.mocked(firstWallet.completeMelt).mockRejectedValueOnce(new Error("already paid"));
    // The status read after the lost response finds the payment still pending.
    vi.mocked(firstWallet.checkMeltQuote).mockResolvedValueOnce({
      quote: quote.quote,
      state: "PENDING",
      change: [],
    });
    await expect(
      meltBrowserDurableWallet({
        quote,
        mintUrl: MINT,
        proofs: [input],
        wallet: firstWallet,
        context: meltContext(database),
      }),
    ).rejects.toThrow("already paid");

    const recoveryWallet = meltWallet(preview, { state: "PAID", change: [change] });
    vi.mocked(recoveryWallet.checkMeltQuote)
      .mockResolvedValueOnce({ quote: quote.quote, state: "UNPAID", change: [] })
      .mockResolvedValueOnce({ quote: quote.quote, state: "PAID", change: [] });
    vi.mocked(recoveryWallet.completeMelt).mockRejectedValueOnce(new Error("already paid"));
    await expect(
      recoverBrowserDurableWalletMeltsInPass({
        walletForMint: async () => recoveryWallet,
        context: meltContext(database),
      }),
    ).resolves.toEqual({ pending: 0, waitingOnchain: 0, hasMore: false, nextCursor: null });
    expect(recoveryWallet.checkMeltQuote).toHaveBeenCalledTimes(2);
    expect(recoveryWallet.completeMelt).toHaveBeenCalledOnce();
    expect(recoveryWallet.createMeltChangeProofs).toHaveBeenCalledOnce();
    // The payment settled through recovery. History gets exactly one row.
    const rows = useActivityLogStore.getState().items;
    expect(rows).toEqual([
      expect.objectContaining({
        walletId: browserWalletScope(SEED).walletId,
        type: "withdrawal",
        amountSubunits: 1,
        status: "completed",
        lightningInvoice: null,
      }),
    ]);
    await recoverBrowserDurableWalletMeltsInPass({
      walletForMint: async () => recoveryWallet,
      context: meltContext(database),
    });
    expect(useActivityLogStore.getState().items).toHaveLength(1);
    expect(await database.proofs.get(input.secret)).toBeUndefined();
    expect(await database.proofs.get(change.secret)).toEqual(
      expect.objectContaining({ mintUrl: MINT, unit: "msat", amount: 1 }),
    );
  });

  it("does not release when an unpaid status and safe resend remain unresolved", async () => {
    const database = createDatabase();
    const input = proofForOutput(
      OutputData.createSingleData(2, KEYSET_ID, "unpaid-held-input", 7n),
    );
    await seedInput(database, input);
    const quote = meltQuote("quote-unpaid-held");
    const preview = meltPreview(quote, input);
    const firstWallet = meltWallet(preview, { state: "PAID", change: [] });
    vi.mocked(firstWallet.completeMelt).mockRejectedValueOnce(new Error("lost melt response"));
    // The status read after the lost response finds the payment still pending.
    vi.mocked(firstWallet.checkMeltQuote).mockResolvedValueOnce({
      quote: quote.quote,
      state: "PENDING",
      change: [],
    });
    await expect(
      meltBrowserDurableWallet({
        quote,
        mintUrl: MINT,
        proofs: [input],
        wallet: firstWallet,
        context: meltContext(database),
      }),
    ).rejects.toThrow("lost melt response");

    const recoveryWallet = meltWallet(preview, { state: "UNPAID", change: [] });
    vi.mocked(recoveryWallet.checkMeltQuote)
      .mockResolvedValueOnce({ quote: quote.quote, state: "UNPAID", change: [] })
      .mockResolvedValueOnce({ quote: quote.quote, state: "UNPAID", change: [] });
    vi.mocked(recoveryWallet.completeMelt).mockRejectedValueOnce(new Error("ambiguous retry"));
    await expect(
      recoverBrowserDurableWalletMeltsInPass({
        walletForMint: async () => recoveryWallet,
        context: meltContext(database),
      }),
    ).resolves.toEqual({ pending: 1, waitingOnchain: 0, hasMore: false, nextCursor: null });
    expect(recoveryWallet.completeMelt).toHaveBeenCalledOnce();
    expect(recoveryWallet.checkMeltQuote).toHaveBeenCalledTimes(2);
    expect((await database.custodyProofs.toArray())[0]?.selectability).toBe("locked");
  });

  it.each(["before-commit", "after-commit"] as const)(
    "keeps canonical and legacy custody coupled across a %s fault",
    async (fault) => {
      const database = createDatabase();
      const input = proofForOutput(OutputData.createSingleData(2, KEYSET_ID, `fault-${fault}`, 7n));
      const change = proofForOutput(
        OutputData.createSingleData(1, KEYSET_ID, `fault-change-${fault}`, 11n),
      );
      const inputProofId = await seedInput(database, input);
      const quote = meltQuote(`quote-fault-${fault}`);
      const preview = meltPreview(quote, input, change);
      const faults: {
        value?: "before-commit" | "after-commit";
        phase?: "stage" | "apply";
      } = { value: fault, phase: "apply" };
      const context = meltContext(database, faults);
      const wallet = meltWallet(preview, { state: "PAID", change: [change] });

      await expect(
        meltBrowserDurableWallet({
          quote,
          mintUrl: MINT,
          proofs: [input],
          wallet,
          context,
        }),
      ).rejects.toThrow(`injected browser custody fault ${fault.replace("-", " ")}`);
      if (fault === "before-commit") {
        expect(await database.proofs.get(input.secret)).toEqual(
          expect.objectContaining({ mintUrl: MINT, unit: "msat", amount: 2 }),
        );
        expect(await database.proofs.get(change.secret)).toBeUndefined();
        expect(
          (await database.custodyProofs.get([browserWalletScope(SEED).scopeId, inputProofId]))
            ?.selectability,
        ).toBe("locked");
      } else {
        expect(await database.proofs.get(input.secret)).toBeUndefined();
        expect(await database.proofs.get(change.secret)).toEqual(
          expect.objectContaining({ mintUrl: MINT, unit: "msat", amount: 1 }),
        );
        expect(
          (await database.custodyProofs.get([browserWalletScope(SEED).scopeId, inputProofId]))
            ?.selectability,
        ).toBe("spent");
      }

      faults.value = undefined;
      await expect(
        meltBrowserDurableWallet({
          quote,
          mintUrl: MINT,
          proofs: [input],
          wallet,
          context,
        }),
      ).resolves.toEqual({ paid: true, change: [change] });
      expect(await database.proofs.get(input.secret)).toBeUndefined();
      expect(await database.proofs.get(change.secret)).toEqual(
        expect.objectContaining({ mintUrl: MINT, unit: "msat", amount: 1 }),
      );
    },
  );
});

describe("browser melt real private counter preparation", () => {
  it.each(["counter-written", "journal-bound"] as const)(
    "rolls back all authority at %s",
    async (phase) => {
      const f = await realMeltFixture();
      const before = await preparationFacts(f.database);
      f.context.injectPreparationFault = (at) => {
        if (at === phase) throw new Error("preparation rollback");
      };
      await expect(f.run()).rejects.toThrow("preparation rollback");
      expect(await preparationFacts(f.database)).toEqual(before);
      expect(f.complete).not.toHaveBeenCalled();
    },
  );

  it.each([23, 1047])(
    "checks empty Lightning change against the saved %i msat reserve",
    async (reserve) => {
      const keys = { "1024": KEYS["1"], "2048": KEYS["2"] };
      const id = deriveKeysetId(keys, { unit: "msat", versionByte: 1, input_fee_ppk: 1 });
      const sign = (output: OutputData, amount: number, key: Uint8Array) => {
        const point = pointFromHex(output.blindedMessage.B_);
        const { e, s } = createDLEQProof(point, key);
        return {
          id,
          amount: Amount.from(amount),
          C_: createBlindSignature(point, key, id).C_.toHex(true),
          dleq: { e: bytesToHex(e), s: bytesToHex(s) },
        };
      };
      const output = OutputData.createSingleData(2048, id, "fee-input", 7n);
      const input = output.toProof(sign(output, 2048, TWO_PRIVATE_KEY), { id, keys });
      const database = createDatabase();
      await seedInput(database, input);
      const quote = meltQuote("fee-test");
      quote.amount = Amount.from(1000);
      quote.fee_reserve = Amount.from(reserve);
      const create = (source?: CounterSource) => loadTestMintWallet({ keys, fee: 1, source });
      privateDraft.create = create;
      const wallet = await create();
      const complete = vi
        .spyOn(wallet, "completeMelt")
        .mockRejectedValue(new Error("lost response"));
      const status = vi.spyOn(wallet, "checkMeltQuote").mockRejectedValueOnce(new Error("offline"));
      const context = meltContext(database);
      const payment = { mintUrl: MINT, quote, proofs: [input], wallet, context };
      await expect(meltBrowserDurableWallet(payment)).rejects.toMatchObject({
        messageKey: "trade.feeConsentRequired",
        inputFeeMsat: 1,
      });
      expect(complete).not.toHaveBeenCalled();
      await expect(
        meltBrowserDurableWallet({ ...payment, shownInputFeeMsat: 1 }),
      ).rejects.toBeInstanceOf(DurableWalletMeltUnsettledError);
      database.close();
      await database.open();
      const recover = () =>
        recoverBrowserDurableWalletMeltsInPass({ walletForMint: async () => wallet, context });
      const result = async () =>
        (await database.custodyOperations.toArray())[0]!.record.operation.result.state;
      const paid = { ...quote, state: "PAID" as const, change: [] };
      status.mockResolvedValueOnce(paid);
      if (reserve === 23) {
        expect((await recover()).pending).toBe(1);
        expect(await result()).toBe("none");
        const blank = complete.mock.calls[0]![0].outputData[0] as OutputData;
        status.mockResolvedValueOnce({ ...paid, change: [sign(blank, 1024, PRIVATE_KEY)] });
      }
      expect((await recover()).pending).toBe(0);
      expect(await result()).toBe("applied");
      expect((await database.proofs.toArray()).map((p) => p.amount)).toEqual(
        reserve === 23 ? [1024] : [],
      );
      expect(complete).toHaveBeenCalledOnce();
    },
  );

  it("skips signed withdrawal change", async () => {
    const f = await realMeltFixture({ inputAmount: 4 });
    await signedFirst(f.database);
    expect((await f.run()).paid).toBe(true);
    expect(f.ranges).toEqual([{ keysetId: KEYSET_ID, start: 151, count: 2, next: 153 }]);
  });
  it("lets actual Cashu reserve exactly two blanks for overage3", async () => {
    const f = await realMeltFixture({ inputAmount: 4 });
    const result = await f.run();
    expect(result.paid).toBe(true);
    expect(f.complete).toHaveBeenCalledOnce();
    expect(f.drafts).toHaveLength(1);
    expect(
      f.drafts[0]!.map((output) => ({
        id: output.blindedMessage.id,
        amount: Amount.from(output.blindedMessage.amount).toString(),
      })),
    ).toEqual([
      { id: KEYSET_ID, amount: "0" },
      { id: KEYSET_ID, amount: "0" },
    ]);
    expect((await f.database.walletCounterCursors.toArray())[0]?.next).toBe(2);
    expect(result.change).toHaveLength(2);
    expect(f.ranges).toEqual([{ keysetId: KEYSET_ID, start: 0, count: 2, next: 2 }]);
  });

  it("commits real NUT08 blanks at counter0 and reuses saved bytes after lost COMMIT reply", async () => {
    const f = await realMeltFixture();
    f.context.injectPreparationFault = (phase) => {
      if (phase === "after-commit") throw new Error("lost commit reply");
    };
    const result = await f.run();
    expect(result.paid).toBe(true);
    expect(result.change).toHaveLength(1);
    expect(f.complete).not.toHaveBeenCalled();
    expect(f.status).toHaveBeenCalledOnce();
    expect(f.drafts).toHaveLength(1);
    expect(
      f.drafts[0]!.map((output) => Amount.from(output.blindedMessage.amount).toString()),
    ).toEqual(["0"]);
    expect((await f.database.walletCounterCursors.toArray())[0]?.next).toBe(1);
    expect(
      (await f.database.custodyProofs.toArray()).filter(
        (row) => row.selectability === "selectable",
      ),
    ).toHaveLength(1);
  });

  it("rebuilds only three typed conflicts without dispatching or changing the quote", async () => {
    const f = await realMeltFixture();
    const store = new BrowserWalletCounterDexieStore({
      database: f.database,
      scopeId: browserWalletScope(SEED).scopeId,
      isCurrentProfile: () => true,
    });
    let attempts = 0;
    f.context.observePrepared = async () => {
      attempts++;
      await store.reserveInContext({ mintUrl: MINT, unit: "msat" }, KEYSET_ID, 1, true);
    };
    await expect(f.run()).rejects.toThrow("counter snapshot changed");
    expect(attempts).toBe(3);
    expect(f.drafts).toHaveLength(3);
    expect(f.complete).not.toHaveBeenCalled();
    expect(await f.database.custodyOperations.count()).toBe(0);
    expect((await f.database.walletCounterCursors.toArray())[0]?.next).toBe(3);
  });

  it("refuses profile loss at the final preparation write and rolls back", async () => {
    const f = await realMeltFixture();
    const before = await preparationFacts(f.database);
    let current = true;
    f.context.requireCapturedProfile = () => {
      if (!current) throw new Error("profile lost");
    };
    f.context.injectPreparationFault = (phase) => {
      if (phase === "journal-bound") current = false;
    };
    await expect(f.run()).rejects.toThrow("profile lost");
    expect(await preparationFacts(f.database)).toEqual(before);
    expect(f.complete).not.toHaveBeenCalled();
  });

  it("recovers the exact differing committed winner before CAS", async () => {
    const f = await realMeltFixture();
    const store = new BrowserWalletCounterDexieStore({
      database: f.database,
      scopeId: browserWalletScope(SEED).scopeId,
      isCurrentProfile: () => true,
    });
    let winnerPoints: string[] = [];
    let loserPoints: string[] = [];
    f.context.observePrepared = async (draft) => {
      loserPoints = draft.preview.outputData.map((output) => output.blindedMessage.B_);
      await store.reserveInContext({ mintUrl: MINT, unit: "msat" }, KEYSET_ID, 7, true);
      const transcript = createSpeculativeCounterTranscript([
        await store.readSnapshotInContext({ mintUrl: MINT, unit: "msat" }, KEYSET_ID),
      ]);
      const wallet = await privateDraft.create!(transcript.counterSource);
      const preview = await wallet.prepareMelt("bolt11", f.quote, [f.input], {
        keysetId: KEYSET_ID,
        onCountersReserved: () => undefined,
      });
      const operation = serializeDurableWalletMeltOperation({
        operationId: draft.operationId,
        mintUrl: MINT,
        unit: "msat",
        preview,
      });
      winnerPoints = operation.preview.outputData.map((output) => output.blindedMessage.B_);
      const custody = toDurableCustodyProofOperationInput(operation);
      const authority = prepareDurableCustodyMintOperationAuthority({
        operation: custody,
        keysets: [
          {
            canonicalMintUrl: MINT,
            id: KEYSET_ID,
            unit: "msat",
            keys: KEYS,
            inputFeePpk: 0,
            finalExpiry: null,
            identity: { kind: "regular" },
          },
        ],
      });
      const scope = browserWalletScope(SEED);
      const record = createDurableCustodyProofOperation({
        scope,
        operation: custody,
        facts: authority.facts,
        inventoryAccountId: null,
        exactBoundary: {
          method: "POST",
          path: "/v1/melt/bolt11",
          idempotencyKey: operation.operationId,
          requestBody: authority.exactRequest,
          output: authority.exactOutput,
          privateMaterial: authority.exactAuthority,
        },
      });
      const artifacts = {
        requestBody: authority.exactRequest,
        output: authority.exactOutput,
        privateMaterial: authority.exactAuthority,
      };
      const state = (await f.database.custodyScopes.get(scope.scopeId))!.state;
      const predecessor = (await f.database.custodyProofs.toArray())[0]!;
      await f.database.transaction(
        "rw",
        [
          f.database.custodyScopes,
          f.database.custodyOperations,
          f.database.custodyArtifacts,
          f.database.custodyProofs,
          f.database.custodyReservations,
          f.database.custodyActiveWork,
          f.database.custodyProofBackupAuthorities,
          f.database.custodyConditionalKeysets,
          f.database.walletCounterAssociations,
          f.database.walletCounterCursors,
        ],
        async () => {
          await store.compareAndAdvanceInCurrentTransaction(
            Dexie.currentTransaction!,
            { mintUrl: MINT, unit: "msat" },
            transcript.changes()[0]!,
          );
          await new BrowserDurableCustodyAdapter(f.database).transactInCurrentTransaction(
            Dexie.currentTransaction!,
            {
              scope,
              owner: {
                incarnationId: state.owner!.incarnationId,
                fencingEpoch: state.fencingEpoch,
                observedAtMs: f.context.now!(),
              },
              operationRows: [
                { operationId: record.operation.operationId, expectedRevision: null },
              ],
            },
            (transaction) => bindDurableCustodyProofOperation(transaction, record, artifacts),
            { predecessorProofs: { [record.operation.operationId]: [predecessor] } },
          );
        },
      );
    };
    const beforeStatus = f.status.getMockImplementation()!;
    f.status.mockImplementation(async () => {
      expect(winnerPoints).not.toEqual(loserPoints);
      const row = (await f.database.custodyOperations.toArray())[0]!;
      const saved = await new BrowserDurableCustodyAdapter(f.database).readOperationSnapshot(
        browserWalletScope(SEED),
        row.operationId,
      );
      expect(saved).not.toBeNull();
      return beforeStatus();
    });
    const result = await f.run();
    expect(result.paid).toBe(true);
    expect(result.change[0]?.secret).toBe(new TextDecoder().decode(f.drafts[1]![0]!.secret));
    expect(result.change[0]?.secret).not.toBe(new TextDecoder().decode(f.drafts[0]![0]!.secret));
    expect(f.complete).not.toHaveBeenCalled();
    expect(f.status).toHaveBeenCalledOnce();
    expect((await f.database.walletCounterCursors.toArray())[0]?.next).toBe(8);
    expect(await f.database.custodyOperations.count()).toBe(1);
    const recovered = (await f.database.custodyProofs.toArray()).find(
      (row) => row.selectability === "selectable",
    )!;
    expect(recovered).toBeDefined();
  });

  it("refuses takeover on uncertain readback before status or completion I/O", async () => {
    const f = await realMeltFixture();
    f.context.injectPreparationFault = (phase) => {
      if (phase === "after-commit") throw new Error("lost reply");
    };
    const original = BrowserDurableCustodyAdapter.prototype.readOperationSnapshot;
    let takeover = false;
    const spy = vi
      .spyOn(BrowserDurableCustodyAdapter.prototype, "readOperationSnapshot")
      .mockImplementation(async function (this: BrowserDurableCustodyAdapter, scope, id) {
        const snapshot = await original.call(this, scope, id);
        if (!takeover && snapshot !== null && Dexie.currentTransaction === null) {
          takeover = true;
          const at = testClock + 20 * 60 * 1000;
          f.context.now = () => at + 1;
          // The melt passes its full wallet scope.
          const wallet = scope as Parameters<BrowserDurableCustodyAdapter["claimScope"]>[0];
          await this.claimScope(wallet, {
            incarnationId: "replacement-owner",
            observedAtMs: at,
            leaseExpiresAtMs: at + 600000,
          });
        }
        return snapshot;
      });
    try {
      await expect(f.run()).rejects.toThrow();
      expect(takeover).toBe(true);
      expect(f.status).not.toHaveBeenCalled();
      expect(f.complete).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("uses no counter association for inactive V2 no-change withdrawal", async () => {
    const f = await realMeltFixture({ noChange: true });
    f.quote.fee_reserve = Amount.from(0);
    await f.database.walletCounterAssociations.clear();
    await f.database.walletCounterCursors.clear();
    await expect(f.run()).resolves.toMatchObject({ paid: true, change: [] });
    expect(await f.database.walletCounterAssociations.count()).toBe(0);
    expect(await f.database.walletCounterCursors.count()).toBe(0);
    expect(f.drafts).toHaveLength(0);
    expect(f.complete).toHaveBeenCalledOnce();
  });

  it("rejects duplicate reservation callbacks without durable authority", async () => {
    const f = await realMeltFixture();
    const create = privateDraft.create!;
    privateDraft.create = async (source) => {
      const wallet = await create(source);
      const prepare = wallet.prepareMelt.bind(wallet);
      wallet.prepareMelt = async (method, quote, proofs, config) => {
        let range: import("@cashu/cashu-ts").OperationCounters | undefined;
        const preview = await prepare(method, quote, proofs, {
          keysetId: config!.keysetId,
          onCountersReserved: (value) => {
            range = value;
            config!.onCountersReserved(value);
          },
        });
        config!.onCountersReserved(range!);
        return preview;
      };
      return wallet;
    };
    const before = await preparationFacts(f.database);
    await expect(f.run()).rejects.toThrow("counter transcript conflicts");
    expect(await preparationFacts(f.database)).toEqual(before);
    expect(f.complete).not.toHaveBeenCalled();
  });

  it("does not turn corrupt committed artifacts into successful readback", async () => {
    const f = await realMeltFixture();
    f.context.injectPreparationFault = (phase) => {
      if (phase === "after-commit") throw new Error("lost reply");
    };
    const original = BrowserDurableCustodyAdapter.prototype.readOperationSnapshot;
    let corrupted = false;
    const spy = vi
      .spyOn(BrowserDurableCustodyAdapter.prototype, "readOperationSnapshot")
      .mockImplementation(async function (this: BrowserDurableCustodyAdapter, scope, id) {
        if (
          !corrupted &&
          Dexie.currentTransaction === null &&
          (await f.database.custodyOperations.count()) === 1
        ) {
          corrupted = true;
          await f.database.custodyArtifacts.clear();
        }
        return original.call(this, scope, id);
      });
    try {
      await expect(f.run()).rejects.toThrow();
      expect(corrupted).toBe(true);
      expect(f.complete).not.toHaveBeenCalled();
      expect(f.status).not.toHaveBeenCalled();
      expect((await f.database.walletCounterCursors.toArray())[0]?.next).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("selects inputs with the real selector and prepares the payment with cashu-ts", async () => {
    const f = await realMeltFixture();
    const others = Array.from({ length: 6 }, (_, index) =>
      proofForOutput(
        OutputData.createSingleData(2, KEYSET_ID, `real-${index}`, BigInt(20 + index)),
      ),
    );
    for (const other of others) await seedInput(f.database, other);
    // The payment needs 4 of the 14 msat that the wallet holds.
    f.quote.amount = Amount.from(3);
    const held = [f.input, ...others];
    const paid = await meltBrowserDurableWallet({
      mintUrl: MINT,
      quote: f.quote,
      proofs: held,
      wallet: f.wallet,
      context: f.context,
    });
    expect(paid.paid).toBe(true);
    const preview = f.complete.mock.calls[0]![0];
    expect(preview.inputs).toHaveLength(2);
    const spent = new Set(preview.inputs.map(({ secret }) => secret));
    const rows = await getCanonicalSelectableProofs(browserWalletScope(SEED).scopeId, f.database);
    const kept = rows!.map(({ secret }) => secret);
    for (const proof of held) expect(kept.includes(proof.secret)).toBe(!spent.has(proof.secret));
  });

  it("preserves the durable SDK legacy-keyset refusal for no-change", async () => {
    const f = await realMeltFixture({ noChange: true, legacy: true });
    await f.database.walletCounterAssociations.clear();
    await expect(f.run()).rejects.toThrow();
    expect(await f.database.custodyOperations.count()).toBe(0);
    expect(f.complete).not.toHaveBeenCalled();
  });

  it("refuses changed canonical signed input bytes before counter commit", async () => {
    const f = await realMeltFixture();
    f.context.observePrepared = async () => {
      const row = (await f.database.custodyProofs.toArray())[0]!;
      // Publish a valid replacement denomination and its matching backup authority.
      const replacement = createBrowserCustodyProofRow({
        scopeId: row.scopeId,
        normalizedMint: MINT,
        unit: "msat",
        asset: { kind: "regular" },
        receivedAtMs: 1,
        proof: proofForOutput(OutputData.createSingleData(1, KEYSET_ID, "real-input", 7n)),
      });
      const updated = { ...replacement, revision: row.revision + 1 };
      await f.database.custodyProofs.put(updated);
      await f.database.custodyProofBackupAuthorities.put(
        createBrowserProofBackupAuthorityRow(updated, 2, null, "initial-admission"),
      );
    };
    await expect(f.run()).rejects.toThrow("source material changed");
    expect(await f.database.custodyOperations.count()).toBe(0);
    expect((await f.database.walletCounterCursors.toArray())[0]?.next ?? 0).toBe(0);
    expect(f.complete).not.toHaveBeenCalled();
  });
});

describe("browser durable on-chain melt", () => {
  it("shows one pending withdrawal until restart recovery completes the same row", async () => {
    const f = await onchainMeltFixture("activity");
    const { scopeId, walletId } = browserWalletScope(SEED);
    await f.withdraw();
    const pending = await readOnchainWithdrawals(f.database, scopeId);
    expect(pending).toMatchObject([
      { type: "withdrawal", onchain: true, walletId, amountSubunits: 1, status: "pending" },
    ]);
    f.database.close();
    await f.database.open();
    f.mint.state = "PAID";
    await f.recover(meltContext(f.database));
    await f.recover(meltContext(f.database));
    expect(await readOnchainWithdrawals(f.database, scopeId)).toEqual([
      { ...pending[0], status: "completed" },
    ]);
  });

  it("sends the saved fee_index through cashu-ts and reads the outpoint while the payment is pending", async () => {
    const f = await onchainMeltFixture("fee-index");
    await expect(f.withdraw()).resolves.toEqual({ state: "pending", outpoint: null });
    expect(f.mint.melts).toEqual([expect.objectContaining({ quote: f.quote.quote, fee_index: 0 })]);
    expect(await f.inputState()).toBe("locked");
    const [operation] = await f.database.custodyOperations.toArray();
    expect(operation?.record.operation.exactRequest.path).toBe("/v1/melt/onchain");

    // The status read of the on-chain quote carries the transaction.
    await expect(f.check()).resolves.toEqual({ state: "pending", outpoint: OUTPOINT });
    expect(f.mint.melts).toHaveLength(1);
    expect(await f.inputState()).toBe("locked");
  });

  it("restores the change of a paid quote once and records no Lightning activity", async () => {
    const f = await onchainMeltFixture("paid");
    await f.withdraw();
    f.mint.state = "PAID";
    const paid = await f.check();
    if (paid.state !== "paid") throw new Error(`expected a paid melt, got ${paid.state}`);
    expect(paid.change.map(({ amount }) => Amount.from(amount).toString())).toEqual(["1"]);
    expect(await f.inputState()).toBe("spent");
    expect(await f.selectableSecrets()).toEqual(paid.change.map(({ secret }) => secret));
    await expect(f.check()).resolves.toMatchObject({ state: "paid" });
    expect(f.mint.melts).toHaveLength(1);
    expect(useActivityLogStore.getState().items).toEqual([]);
  });

  it("counts an on-chain melt that waits for confirmations apart from unsettled melts", async () => {
    const f = await onchainMeltFixture("waiting");
    await f.withdraw();

    await expect(f.recover(meltContext(f.database))).resolves.toEqual({
      pending: 0,
      waitingOnchain: 1,
      hasMore: false,
      nextCursor: null,
    });
    expect(f.mint.melts).toHaveLength(1);
  });

  it("keeps the PENDING answer after a reload, and releases without a second request when the quote reads unpaid", async () => {
    const f = await onchainMeltFixture("pending-fact");
    await f.withdraw();
    // The mint rolled the failed batch back: the quote reads unpaid, and the inputs are free.
    f.mint.state = "UNPAID";
    await expect(f.recover(meltContext(f.database))).resolves.toMatchObject({ pending: 0 });
    expect(f.mint.melts).toHaveLength(1);
    expect(await f.inputState()).toBe("selectable");
    expect((await f.database.custodyOperations.toArray())[0]?.record.operation.state).toBe(
      "aborted",
    );
    expect(
      await readOnchainWithdrawals(f.database, browserWalletScope(SEED).scopeId),
    ).toMatchObject([{ status: "Failed" }]);
  });

  it("runs one runner for each melt at a time, so a waiting check reads the PENDING fact", async () => {
    const f = await onchainMeltFixture("one-runner");
    const locks = mutexLockManager();
    const entered = openableBarrier();
    const answer = openableBarrier();
    // The mint answers PENDING, then rolls back: a status read finds the quote unpaid.
    f.mint.nextMelt = async () => {
      entered.open();
      await answer.wait();
      return { quote: f.quote.quote, amount: 1, unit: "msat", state: "PENDING", expiry: 2_000 };
    };
    const first = f.withdraw({ context: { ...meltContext(f.database), lockManager: locks } });
    await entered.wait();
    const second = f.check({ ...meltContext(f.database), lockManager: locks });
    answer.open();
    await expect(first).resolves.toEqual({ state: "pending", outpoint: null });
    await expect(second).resolves.toEqual({ state: "unpaid", unpaidReason: "payment-failed" });
    expect(f.mint.melts).toHaveLength(1);
    expect(await f.inputState()).toBe("selectable");
  });

  it("does not run a released melt again from a recovery page read before the release", async () => {
    const f = await onchainMeltFixture("released");
    // The request ends without a mint answer, so the melt stays in recovery.
    f.mint.nextMelt = async () => {
      throw new TypeError("network down");
    };
    await expect(f.withdraw()).rejects.toThrow(DurableWalletMeltUnsettledError);
    let release: (() => Promise<unknown>) | undefined = async () => {
      // Another runner sends the saved request again. The mint refuses it for its limit.
      f.mint.nextMelt = async () => {
        throw new MintOperationError(11006, "amount outside of limit range");
      };
      await expect(f.check()).resolves.toEqual({ state: "unpaid", unpaidReason: "mint-limit" });
    };
    const context = {
      ...meltContext(f.database),
      // The recovery page is read before this lock. The release happens in between.
      lockManager: {
        request: async (_name: string, _options: LockOptions, callback: () => Promise<unknown>) => {
          const before = release;
          release = undefined;
          await before?.();
          return callback();
        },
      } as Pick<LockManager, "request">,
    };
    await expect(f.recover(context)).resolves.toMatchObject({ pending: 0 });
    expect(release).toBeUndefined();
    expect(f.mint.melts).toHaveLength(2);
    const reads = f.mint.statusReads;
    await expect(f.check()).resolves.toEqual({ state: "unpaid", unpaidReason: "payment-failed" });
    expect(f.mint.statusReads).toBe(reads);
    expect(f.mint.melts).toHaveLength(2);
    expect(await f.inputState()).toBe("selectable");
  });

  it("refuses a quote for another withdrawal or with another fee before it reserves", async () => {
    const f = await onchainMeltFixture("mismatch");
    await expect(
      f.withdraw({ quote: onchainMeltQuote(f.quote.quote, "bc1qother") }),
    ).rejects.toThrow("on-chain melt quote does not match the withdrawal");
    await expect(f.withdraw({ shownFeeReserveMsat: 2 })).rejects.toThrow(
      "browser wallet melt fee reserve differs from the shown fee",
    );
    expect(await f.database.custodyOperations.count()).toBe(0);
    expect(f.mint.melts).toEqual([]);
    expect(await f.inputState()).toBe("selectable");
  });

  it("refuses another fee for a stored withdrawal and sends nothing", async () => {
    const f = await onchainMeltFixture("fee-choice");
    const quote = {
      ...f.quote,
      fee_options: [
        { fee_index: 0, fee_reserve: Amount.from(1), estimated_blocks: 6 },
        { fee_index: 1, fee_reserve: Amount.from(1), estimated_blocks: 1 },
      ],
    };
    // The mint answers for another quote: the first attempt stays stored and reserved.
    const complete = vi.spyOn(f.wallet, "completeMelt").mockImplementationOnce(async () => ({
      quote: { quote: "another-quote", state: "PENDING" },
      change: [],
    }));
    await expect(f.withdraw({ quote, feeIndex: 0 })).rejects.toBeInstanceOf(
      DurableWalletMeltForeignQuoteError,
    );
    expect(complete.mock.calls.map(([, , options]) => options?.extraPayload)).toEqual([
      { fee_index: 0 },
    ]);

    const refused = f.withdraw({ quote, feeIndex: 1 });

    await expect(refused).rejects.toBeInstanceOf(WalletUserError);
    await expect(refused).rejects.toMatchObject({
      messageKey: "deposit.onchainWithdrawal.feeChanged",
    });
    expect(complete).toHaveBeenCalledOnce();
    expect(f.mint.melts).toEqual([]);
    expect(f.mint.statusReads).toBe(0);
    expect(await f.inputState()).toBe("locked");
  });

  it("counts a waiting on-chain melt as a withdrawal in progress", async () => {
    const f = await onchainMeltFixture("in-progress");
    const scopeId = browserWalletScope(SEED).scopeId;
    await f.withdraw();
    expect(await hasBrowserWalletMeltInProgress(scopeId, f.database)).toBe(true);
    f.mint.state = "UNPAID";
    await f.check();
    expect(await hasBrowserWalletMeltInProgress(scopeId, f.database)).toBe(false);
  });
});

describe("wallet melt recovery schedule", () => {
  it("reads an unsettled melt again soon, and a melt that waits for blocks less often", () => {
    expect(walletMeltRecoveryDelayMs({ pending: 1, waitingOnchain: 2 })).toBe(15_000);
    expect(walletMeltRecoveryDelayMs({ pending: 0, waitingOnchain: 1 })).toBe(120_000);
    expect(walletMeltRecoveryDelayMs({ pending: 0, waitingOnchain: 0 })).toBeNull();
  });
});

describe("account removal and on-chain withdrawals", () => {
  it("keeps the old wallet while a stored on-chain melt waits, and releases it after PAID", async () => {
    const f = await onchainMeltFixture("handoff-paid");
    const scopeId = browserWalletScope(SEED).scopeId;
    await f.withdraw();
    expect(await removalWorkCheck(f.database, scopeId)).toBe("active-wallet-work");
    await f.check();
    expect(await removalWorkCheck(f.database, scopeId)).toBe("active-wallet-work");
    f.mint.state = "PAID";
    await f.check();
    expect(await removalWorkCheck(f.database, scopeId)).toBe("passed");
  });

  it("keeps the old wallet while a stored on-chain melt waits, and releases it after FAILED", async () => {
    const f = await onchainMeltFixture("handoff-failed");
    const scopeId = browserWalletScope(SEED).scopeId;
    await f.withdraw();
    expect(await removalWorkCheck(f.database, scopeId)).toBe("active-wallet-work");
    f.mint.state = "UNPAID";
    await f.check();
    expect(await removalWorkCheck(f.database, scopeId)).toBe("passed");
  });
});

async function preparationFacts(database: BitcasterDB) {
  const tables = [
    database.custodyOperations,
    database.custodyArtifacts,
    database.custodyProofs,
    database.custodyReservations,
    database.custodyActiveWork,
    database.custodyProofBackupAuthorities,
    database.custodyConditionalKeysets,
    database.walletCounterAssociations,
    database.walletCounterCursors,
  ];
  return Promise.all(tables.map((table) => table.orderBy(":id").toArray()));
}

async function realMeltFixture(
  options: { noChange?: boolean; legacy?: boolean; inputAmount?: 2 | 4 } = {},
) {
  const database = createDatabase();
  const input = proofForOutput(
    OutputData.createSingleData(options.inputAmount ?? 2, KEYSET_ID, "real-input", 7n),
  );
  await seedInput(database, input);
  const quote = meltQuote("real-quote");
  quote.amount = Amount.from(options.noChange ? (options.inputAmount ?? 2) : 1);
  const context: {
    -readonly [P in keyof BrowserDurableWalletMeltContext]: BrowserDurableWalletMeltContext[P];
  } = meltContext(database);
  const drafts: OutputData[][] = [];
  const ranges: import("@cashu/cashu-ts").OperationCounters[] = [];
  let change: Proof[] = [];
  const complete = vi.fn(
    async (preview: import("@cashu/cashu-ts").MeltPreview<Pick<MeltQuoteResponse, "quote">>) => {
      change = preview.outputData.map((output) => realBlankProof(output as OutputData));
      return {
        quote: { quote: quote.quote, state: "PAID" },
        change,
        outputData: preview.outputData,
      };
    },
  );
  const status = vi.fn(async () => ({
    quote: quote.quote,
    state: "PAID" as const,
    change: (drafts.at(-1) ?? []).map((output) => ({
      id: KEYSET_ID,
      amount: Amount.from(1),
      C_: createBlindSignature(
        pointFromHex(output.blindedMessage.B_),
        PRIVATE_KEY,
        KEYSET_ID,
      ).C_.toHex(true),
      dleq: (() => {
        const dleq = createDLEQProof(pointFromHex(output.blindedMessage.B_), PRIVATE_KEY);
        return { e: bytesToHex(dleq.e), s: bytesToHex(dleq.s) };
      })(),
    })),
  }));
  const create = async (source?: CounterSource) => {
    const wallet = await loadTestMintWallet({ ...options, source });
    const prepare = wallet.prepareMelt.bind(wallet);
    wallet.prepareMelt = async (...args) => {
      const callback = args[3]?.onCountersReserved;
      args[3] = {
        ...args[3],
        onCountersReserved: (range) => {
          ranges.push(range);
          callback?.(range);
        },
      };
      const preview = await prepare(...args);
      if (source) drafts.push(preview.outputData as OutputData[]);
      return preview;
    };
    wallet.completeMelt = complete as typeof wallet.completeMelt;
    wallet.checkMeltQuote = status as typeof wallet.checkMeltQuote;
    return wallet;
  };
  privateDraft.create = create;
  const wallet = await create();
  return {
    input,
    database,
    context,
    drafts,
    ranges,
    complete,
    status,
    wallet,
    quote,
    run: () => meltBrowserDurableWallet({ mintUrl: MINT, quote, proofs: [input], wallet, context }),
  };
}

/** A cashu-ts wallet over the test keyset. `request` answers the HTTP calls of the test mint. */
async function loadTestMintWallet(options: {
  keys?: Record<string, string>;
  fee?: number;
  source?: CounterSource;
  request?: RequestFn;
  maxArrayLength?: number;
  noChange?: boolean;
  legacy?: boolean;
}): Promise<Wallet> {
  const { keys = KEYS, fee = 0 } = options;
  const id = deriveKeysetId(keys, { unit: "msat", versionByte: 1, input_fee_ppk: fee });
  const selectedId = options.legacy ? deriveKeysetId(KEYS, { unit: "msat", versionByte: 0 }) : id;
  const mint = new Mint(MINT, options.request ? { customRequest: options.request } : undefined);
  mint.getInfo = async () => ({
    max_array_length: options.maxArrayLength,
    name: "test",
    pubkey: KEYS["1"],
    version: "test",
    contact: [],
    nuts: {
      "4": { methods: [], disabled: false },
      "5": {
        methods: [
          { method: "bolt11", unit: "msat", min_amount: 1, max_amount: 10000 },
          { method: "onchain", unit: "msat", min_amount: 1, max_amount: 10000 },
        ],
        disabled: false,
      },
    },
  });
  mint.getKeySets = async () => ({
    keysets: [
      { id, unit: "msat", active: !options.noChange, input_fee_ppk: fee },
      ...(options.legacy
        ? [{ id: selectedId, unit: "msat", active: false, input_fee_ppk: 0 }]
        : []),
    ],
  });
  mint.getKeys = async () => ({
    keysets: [
      { id, unit: "msat", keys },
      ...(options.legacy ? [{ id: selectedId, unit: "msat", keys: KEYS }] : []),
    ],
  });
  const wallet = new Wallet(mint, {
    unit: "msat",
    bip39seed: SEED,
    counterSource: options.source,
    keysetId: selectedId,
    selectProofs: selectWalletProofs,
  });
  await wallet.loadMint();
  return wallet;
}

const ONCHAIN_ADDRESS = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
const OUTPOINT = `${"ab".repeat(32)}:1`;

function onchainMeltQuote(quote: string, request = ONCHAIN_ADDRESS): MeltQuoteOnchainResponse {
  return {
    quote,
    amount: Amount.from(1),
    unit: "msat",
    state: "UNPAID",
    expiry: 2_000,
    request,
    fee_options: [{ fee_index: 0, fee_reserve: Amount.from(1), estimated_blocks: 1 }],
    selected_fee_index: null,
    outpoint: null,
  };
}

/**
 * An on-chain melt through the real cashu-ts wallet and a test mint. Like cdk,
 * the mint refuses a melt request without `fee_index` with code 50000.
 * `mint.state` is the quote state of a status read.
 */
async function onchainMeltFixture(name: string) {
  const database = createDatabase();
  const input = proofForOutput(OutputData.createSingleData(2, KEYSET_ID, `${name}-input`, 7n));
  const inputProofId = await seedInput(database, input);
  const quote = onchainMeltQuote(`${name}-quote`);
  const drafts: OutputData[][] = [];
  const mint = {
    state: "UNPAID" as "UNPAID" | "PENDING" | "PAID",
    melts: [] as Record<string, unknown>[],
    statusReads: 0,
    /** The answer to the next melt request. Without it the mint answers PENDING. */
    nextMelt: undefined as undefined | (() => Promise<unknown>),
  };
  const quoteFields = () => ({
    quote: quote.quote,
    amount: 1,
    unit: "msat",
    state: mint.state,
    expiry: 2_000,
  });
  const request = (async ({ endpoint, method, requestBody }: RequestOptions) => {
    if (method === "POST" && endpoint === `${MINT}/v1/melt/onchain`) {
      mint.melts.push(requestBody!);
      if (requestBody!.fee_index === undefined) {
        throw new MintOperationError(50000, "fee_index is required");
      }
      const answer = mint.nextMelt;
      mint.nextMelt = undefined;
      if (answer !== undefined) return answer();
      mint.state = "PENDING";
      return quoteFields();
    }
    if (method === "GET" && endpoint === `${MINT}/v1/melt/quote/onchain/${quote.quote}`) {
      mint.statusReads += 1;
      return {
        ...quoteFields(),
        request: ONCHAIN_ADDRESS,
        fee_options: [{ fee_index: 0, fee_reserve: 1, estimated_blocks: 1 }],
        selected_fee_index: mint.state === "UNPAID" ? null : 0,
        outpoint: mint.state === "UNPAID" ? null : OUTPOINT,
        ...(mint.state === "PAID" ? { change: (drafts.at(-1) ?? []).map(signBlank) } : {}),
      };
    }
    if (method === "POST" && endpoint === `${MINT}/v1/checkstate`) {
      // The mint frees the inputs of an unpaid quote.
      const { Ys } = requestBody as { Ys: string[] };
      return { states: Ys.map((Y) => ({ Y, state: "UNSPENT", witness: null })) };
    }
    throw new Error(`unexpected mint request ${method} ${endpoint}`);
  }) as RequestFn;
  const create = async (source?: CounterSource) => {
    const wallet = await loadTestMintWallet({ source, request });
    const prepare = wallet.prepareMelt.bind(wallet);
    wallet.prepareMelt = async (...args) => {
      const preview = await prepare(...args);
      if (source) drafts.push(preview.outputData as OutputData[]);
      return preview;
    };
    return wallet;
  };
  privateDraft.create = create;
  const wallet = (await create()) as unknown as BrowserDurableWalletMeltWallet;
  const context = meltContext(database);
  const scopeId = browserWalletScope(SEED).scopeId;
  return {
    database,
    quote,
    mint,
    wallet,
    withdraw: (overrides: Partial<Parameters<typeof meltBrowserDurableWalletOnchain>[0]> = {}) =>
      meltBrowserDurableWalletOnchain({
        quote,
        address: ONCHAIN_ADDRESS,
        amountMsat: 1,
        feeIndex: 0,
        shownFeeReserveMsat: 1,
        mintUrl: MINT,
        proofs: [input],
        wallet,
        context,
        ...overrides,
      }),
    check: (checkContext: BrowserDurableWalletMeltContext = context) =>
      checkBrowserDurableWalletOnchainMelt({ mintUrl: MINT, quote, wallet, context: checkContext }),
    recover: (recoverContext: BrowserDurableWalletMeltContext) =>
      recoverBrowserDurableWalletMeltsInPass({
        walletForMint: async () => wallet,
        context: recoverContext,
      }),
    inputState: async () =>
      (await database.custodyProofs.get([scopeId, inputProofId]))?.selectability,
    selectableSecrets: async () =>
      ((await getCanonicalSelectableProofs(scopeId, database)) ?? []).map(({ secret }) => secret),
  };
}

function signBlank(output: OutputData) {
  const dleq = createDLEQProof(pointFromHex(output.blindedMessage.B_), PRIVATE_KEY);
  return {
    id: KEYSET_ID,
    amount: 1,
    C_: createBlindSignature(
      pointFromHex(output.blindedMessage.B_),
      PRIVATE_KEY,
      KEYSET_ID,
    ).C_.toHex(true),
    dleq: { e: bytesToHex(dleq.e), s: bytesToHex(dleq.s) },
  };
}

/** An exclusive lock: each request runs after the one before it ends. */
function mutexLockManager(): Pick<LockManager, "request"> {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    request: async (_name: string, _options: LockOptions, callback: () => Promise<unknown>) => {
      const run = tail.then(callback);
      tail = run.catch(() => undefined);
      return run;
    },
  } as Pick<LockManager, "request">;
}

/** A test barrier that one step opens and another awaits, with a bounded wait. */
function openableBarrier() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return {
    open,
    wait: () =>
      Promise.race([
        opened,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("test barrier was not opened")), 5_000),
        ),
      ]),
  };
}

function realBlankProof(output: OutputData): Proof {
  const signature = createBlindSignature(
    pointFromHex(output.blindedMessage.B_),
    PRIVATE_KEY,
    KEYSET_ID,
  );
  const dleq = createDLEQProof(pointFromHex(output.blindedMessage.B_), PRIVATE_KEY);
  return output.toProof(
    {
      id: KEYSET_ID,
      amount: Amount.from(1),
      C_: signature.C_.toHex(true),
      dleq: { e: bytesToHex(dleq.e), s: bytesToHex(dleq.s) },
    },
    { id: KEYSET_ID, keys: KEYS },
  );
}

function createDatabase(): BitcasterDB {
  const database = new BitcasterDB(browserWalletDatabaseName(browserWalletScope(SEED).scopeId));
  databases.push(database);
  return database;
}

function meltContext(
  database: BitcasterDB,
  faults: {
    value?: "before-commit" | "after-commit";
    phase?: "stage" | "apply";
  } = {},
): BrowserDurableWalletMeltContext {
  return {
    seed: SEED,
    database,
    now: () => ++testClock,
    get injectFault() {
      return faults.value;
    },
    get injectFaultPhase() {
      return faults.phase;
    },
    randomId: (() => {
      let value = 0;
      return () => `melt-${++value}`;
    })(),
    lockManager: {
      request: async (_name: string, _options: LockOptions, callback: () => Promise<unknown>) =>
        callback(),
    } as Pick<LockManager, "request">,
    requireCapturedProfile: () => undefined,
  };
}

async function seedInput(database: BitcasterDB, proof: Proof): Promise<string> {
  await new BrowserWalletCounterDexieStore({
    database,
    scopeId: browserWalletScope(SEED).scopeId,
    isCurrentProfile: () => true,
  }).restoreInContext({ mintUrl: MINT, unit: "msat" }, proof.id, 0, false, () => undefined);
  const row = createBrowserCustodyProofRow({
    scopeId: browserWalletScope(SEED).scopeId,
    normalizedMint: MINT,
    unit: "msat",
    proof,
    asset: { kind: "regular" },
    receivedAtMs: 1,
  });
  await database.custodyProofs.put(row);
  await database.custodyProofBackupAuthorities.put(
    createBrowserProofBackupAuthorityRow(row, 1, null, "initial-admission"),
  );
  await database.proofs.put(
    storedProofRow({ ...proof, mintUrl: MINT, baseAsset: "sat", unit: "msat" }),
  );
  return row.proofId;
}

function meltQuote(quote: string): MeltQuoteResponse {
  return {
    quote,
    amount: Amount.from(1),
    unit: "msat",
    state: "UNPAID",
    expiry: 2_000,
    request: "lnbc-test",
    fee_reserve: Amount.from(1),
    payment_preimage: null,
  };
}

function meltPreview(quote: MeltQuoteResponse, input: Proof, change?: Proof) {
  quote.amount = Amount.from(change === undefined ? input.amount : 1);
  return {
    method: "bolt11",
    inputs: [input],
    outputData:
      change === undefined ? [] : [OutputData.createSingleData(0, KEYSET_ID, change.secret, 11n)],
    keysetId: KEYSET_ID,
    quote,
  };
}

function meltWallet(
  preview: ReturnType<typeof meltPreview>,
  response: { state: string; change: Proof[]; quote?: string },
): BrowserDurableWalletMeltWallet {
  const wallet: BrowserDurableWalletMeltWallet = {
    getFeesForProofs: () => Amount.zero(),
    selectProofsToSend: vi.fn((proofs: Proof[]) => ({ send: proofs })),
    prepareMelt: vi.fn(async () => preview),
    completeMelt: vi.fn(async () => ({
      quote: { quote: response.quote ?? preview.quote.quote, state: response.state },
      change: response.change,
    })),
    checkMeltQuote: vi.fn(async (_method: string, quote: string) => ({
      quote,
      state: response.state as MeltQuoteResponse["state"],
      change: response.change.map(() => ({
        id: KEYSET_ID,
        amount: Amount.from(1),
        C_: "02" + "11".repeat(32),
      })),
    })),
    createMeltChangeProofs: vi.fn(() => response.change),
    checkProofsStates: vi.fn(async (proofs: Array<Pick<Proof, "id" | "secret">>) =>
      proofStates(proofs, () => "UNSPENT"),
    ),
    getKeyset: vi.fn(() => ({
      id: KEYSET_ID,
      unit: "msat",
      keys: KEYS,
      fee: 0,
      verify: () => true,
    })),
  };
  privateDraft.create = (source) => ({
    ...wallet,
    prepareMelt: vi.fn(async (_method, _quote, _proofs, config) => {
      if (preview.outputData.length > 0) {
        const range = await source.reserve(KEYSET_ID, preview.outputData.length);
        config?.onCountersReserved({
          keysetId: KEYSET_ID,
          ...range,
          next: range.start + range.count,
        });
      }
      return wallet.prepareMelt(_method, _quote, _proofs, config);
    }),
  });
  return wallet;
}

/** A NUT-07 reading with one state for each proof. */
function proofStates(
  proofs: ReadonlyArray<Pick<Proof, "secret">>,
  state: (secret: string) => ProofState["state"],
): ProofState[] {
  return proofs.map(({ secret }) => ({
    Y: hashToCurve(new TextEncoder().encode(secret)).toHex(true),
    state: state(secret),
    witness: null,
  }));
}

function proofForOutput(output: OutputData): Proof {
  const amount = Amount.from(output.blindedMessage.amount).toBigInt();
  const privateKey =
    amount === 4n ? FOUR_PRIVATE_KEY : amount === 2n ? TWO_PRIVATE_KEY : PRIVATE_KEY;
  const signature = createBlindSignature(
    pointFromHex(output.blindedMessage.B_),
    privateKey,
    KEYSET_ID,
  );
  const dleq = createDLEQProof(pointFromHex(output.blindedMessage.B_), privateKey);
  return output.toProof(
    {
      id: KEYSET_ID,
      amount: output.blindedMessage.amount,
      C_: signature.C_.toHex(true),
      dleq: { e: bytesToHex(dleq.e), s: bytesToHex(dleq.s) },
    },
    { id: KEYSET_ID, keys: KEYS },
  );
}
vi.mock("../browserCtfRangeOrderOutputCheck", () => ({
  browserSeedCounterRestoreClient: () => ({ restore: async () => ({ outputs: [] }) }),
}));
