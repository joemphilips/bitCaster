import { signedFirst } from "./interruptedRecovery";
import {
  mintDenominationKeys,
  mintDenominationPrivateKey,
} from "../../../../bitcaster-client-sdk/test/support/mintDenominationKeys.ts";
// @vitest-environment node
import "fake-indexeddb/auto";
import { interruptedRecovery } from "./interruptedRecovery";
import { bytesToHex } from "@noble/curves/utils.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import {
  Amount,
  CheckStateEnum,
  Keyset,
  MintOperationError,
  OutputData,
  type CounterSource,
  createBlindSignature,
  createDLEQProof,
  deriveConditionalKeysetId,
  deriveKeysetId,
  getEncodedTokenV4,
  hashToCurve,
  pointFromHex,
  type Proof,
  type SwapPreview,
  type ConditionalSwapPreview,
} from "@cashu/cashu-ts";
import { deriveRootCtfOutcomeCollectionId } from "@bitcaster/client-sdk/durableCtfRangeOperation";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { walletOperationErrorMessage } from "../walletOperationError";
import {
  abortPreparedBrowserDurableWalletReceive,
  bindPreparedBrowserDurableWalletReceiveOperation,
  prepareBrowserDurableWalletReceiveOperation,
  readBrowserCurrentCustodyProofPage,
  receiveBrowserDurableWalletToken,
  recoverBrowserDurableWalletReceives,
  type BrowserDurableWalletReceiveContext,
  type BrowserDurableWalletReceiveWallet,
} from "../browserDurableWalletReceive";
import {
  admitDurableOutgoingCashuToken,
  classifyDurableOutgoingBearerProofStates,
  completeDurableOutgoingCashuReclaim,
  createDurableOutgoingCashuTransfer,
  markDurableOutgoingCashuReclaimRecipientSpent,
  prepareDurableOutgoingCashuReclaim,
  type DurableOutgoingCashuTransfer,
} from "@bitcaster/client-sdk/durableOutgoingCashuTransfer";
import {
  deriveDurableWalletProofY,
  hydrateDurableWalletProof,
  serializeDurableWalletProof,
  serializeDurableWalletReceiveOperation,
  serializeDurableWalletSendOperation,
} from "@bitcaster/client-sdk/durableWalletOperation";
import {
  deriveDurableCustodyArtifactFingerprint,
  type DurableCustodyOwnerAuthorization,
} from "@bitcaster/client-sdk/durableCustody";
import { browserOutgoingCashuTransferRow } from "../browserDurableOutgoingCashuTransfer";
import {
  addProofs,
  addProofsIfMissing,
  BitcasterDB,
  type StoredProof,
} from "../../stores/proof-db";
import { admitBrowserReceivedProofsWithHeldProfileLock } from "../browserCustodyProofReceive";
import {
  BrowserDurableCustodyAdapter,
  createBrowserCustodyProofRow,
} from "../../stores/durable-custody-db";
import { browserWalletScope } from "../browserCtfRangeOrderSource";
import { browserWalletDatabaseName } from "../browserWalletProfile";
import { readBrowserRecoveryIndexLocalEntries } from "../browserRecoveryIndex";
import { BrowserWalletCounterDexieStore } from "../../stores/browser-wallet-counter-db";

const receiveDraftFactory = vi.hoisted(() => ({
  counterSource: undefined as CounterSource | undefined,
  wallet: undefined as BrowserDurableWalletReceiveWallet | undefined,
  afterPrepare: undefined as (() => Promise<void>) | undefined,
  reservedRanges: [] as Array<{ start: number; count: number }>,
}));

vi.mock("../../stores/wallet", () => ({
  createUncachedWalletForSeedUnit: async (input: { counterSource: CounterSource }) => {
    receiveDraftFactory.counterSource = input.counterSource;
    if (receiveDraftFactory.wallet === undefined) {
      throw new Error("test receive draft wallet is unavailable");
    }
    return receiveDraftFactory.wallet;
  },
}));

const MINT = "https://mint.example";
const PRIVATE_KEY = Uint8Array.from([...new Uint8Array(31), 7]);
const KEYS = { "1": bytesToHex(secp256k1.getPublicKey(PRIVATE_KEY, true)) };
const KEYSET_ID = deriveKeysetId(KEYS, { unit: "msat", versionByte: 1 });
const CONDITION_ID = "ab".repeat(32);
const OUTCOME_COLLECTION = "YES";
const OUTCOME_COLLECTION_ID = deriveRootCtfOutcomeCollectionId({
  conditionId: CONDITION_ID,
  outcomeCollection: OUTCOME_COLLECTION,
});
const CONDITIONAL_KEYS = mintDenominationKeys(PRIVATE_KEY, ["1", "2", "4", "8", "10"]);
const CONDITIONAL_KEYSET_ID = deriveConditionalKeysetId({
  keys: CONDITIONAL_KEYS,
  unit: "msat",
  input_fee_ppk: 100,
  conditionId: CONDITION_ID,
  outcomeCollectionId: OUTCOME_COLLECTION_ID,
});
const CONDITIONAL_METADATA = {
  conditionId: CONDITION_ID,
  outcomeCollection: OUTCOME_COLLECTION,
  outcomeCollectionId: OUTCOME_COLLECTION_ID,
  registeredAt: 1,
};
const seed = new Uint8Array(64).fill(1);
const databases: BitcasterDB[] = [];

afterEach(async () => {
  receiveDraftFactory.counterSource = undefined;
  receiveDraftFactory.wallet = undefined;
  receiveDraftFactory.afterPrepare = undefined;
  receiveDraftFactory.reservedRanges = [];
  for (const database of databases.splice(0)) {
    database.close();
    await database.delete();
  }
});

describe("browser durable ordinary receive", () => {
  function ordinaryImport(database: BitcasterDB, preview: SwapPreview) {
    return {
      token: "cashuB-token",
      mintUrl: MINT,
      unit: "msat" as const,
      wallet: wallet(preview, proofForOutput(preview.keepOutputs![0]!)),
      context: receiveContext(database),
    };
  }

  it("skips signed ordinary receive outputs", async () => {
    const database = createDatabase();
    await signedFirst(database);
    await receiveBrowserDurableWalletToken(ordinaryImport(database, receivePreview()));
    expect((await database.walletCounterCursors.toArray())[0]?.next).toBe(152);
  });
  it("ends each paste of a spent token and keeps the translated refusal", async () => {
    const database = createDatabase();
    const preview = receivePreview();
    const input = ordinaryImport(database, preview);
    const { wallet: mint, context } = input;
    const refusal = new MintOperationError(11001, "Token already spent");
    vi.mocked(mint.completeSwap).mockRejectedValue(refusal);
    vi.mocked(mint.checkProofsStates)
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(statesFor(preview, CheckStateEnum.SPENT) as never);
    vi.mocked(mint.mint.restore).mockResolvedValue({ outputs: [], signatures: [] });
    const walletForMint = vi.fn(async () => mint);
    for (const attempt of [1, 2]) {
      const error = await receiveBrowserDurableWalletToken(input).catch((e: unknown) => e);
      expect(error).toBe(refusal);
      expect(walletOperationErrorMessage(error, i18n.getFixedT("en"))).toBe(
        "This token was already redeemed.",
      );
      if (attempt === 1) {
        expect(await database.custodyActiveWork.count()).toBe(1);
        expect(mint.mint.restore).not.toHaveBeenCalled();
        const pass = await recoverBrowserDurableWalletReceives({ context, walletForMint });
        expect(pass.pending).toBe(0);
        walletForMint.mockClear();
      }
      const rows = await database.custodyOperations.toArray();
      expect(rows.map((row) => row.record.operation.state)).toEqual(Array(attempt).fill("aborted"));
      expect((await database.walletCounterCursors.toArray())[0]?.next).toBe(attempt);
      expect(await database.custodyActiveWork.count()).toBe(0);
      expect(await database.custodyProofs.count()).toBe(0);
      expect(await recoverBrowserDurableWalletReceives({ context, walletForMint })).toEqual({
        pending: 0,
        repaired: [],
        lastAttemptedOperationId: null,
      });
      expect(walletForMint).not.toHaveBeenCalled();
      expect(mint.mint.restore).toHaveBeenCalledTimes(attempt);
    }
  });

  it("ends an old active receive once when two tabs select it before the lock", async () => {
    const database = createDatabase();
    const preview = receivePreview();
    const input = ordinaryImport(database, preview);
    const { wallet: mint, context } = input;
    vi.mocked(mint.completeSwap).mockRejectedValueOnce(new Error("lost reply"));
    await expect(receiveBrowserDurableWalletToken(input)).rejects.toThrow("lost reply");
    expect(await database.custodyActiveWork.count()).toBe(1);
    expect(mint.checkProofsStates).not.toHaveBeenCalled();
    vi.mocked(mint.checkProofsStates).mockResolvedValue(
      statesFor(preview, CheckStateEnum.SPENT) as never,
    );
    vi.mocked(mint.mint.restore).mockResolvedValue({ outputs: [], signatures: [] });
    const walletForMint = vi.fn(async () => mint);
    const lockManager = {
      request: async (_name: string, _options: LockOptions, callback: () => Promise<unknown>) => {
        const first = await recoverBrowserDurableWalletReceives({ context, walletForMint });
        expect(first).toMatchObject({ pending: 0, repaired: [] });
        return callback();
      },
    } as Pick<LockManager, "request">;
    expect(
      await recoverBrowserDurableWalletReceives({
        context: { ...context, lockManager },
        walletForMint,
      }),
    ).toMatchObject({ pending: 0, repaired: [] });
    expect((await database.custodyOperations.toArray())[0]?.record.operation.state).toBe("aborted");
    expect(walletForMint).toHaveBeenCalledOnce();
    expect(mint.mint.restore).toHaveBeenCalledOnce();
  });

  it.each(["failed", "partial", "profile changed", "pending"] as const)(
    "keeps the receipt active with %s evidence until the mint confirms a final spend",
    async (uncertain) => {
      const database = createDatabase();
      const preview = { ...receivePreview(), amount: Amount.from(2) };
      preview.inputs.push(...receivePreview(1, "second").inputs);
      preview.keepOutputs!.push(...receivePreview(1).keepOutputs!);
      const input = ordinaryImport(database, preview);
      const { wallet: mint, context } = input;
      let current = true;
      context.requireCapturedProfile = () => {
        if (!current) throw new Error("profile changed");
      };
      vi.mocked(mint.completeSwap).mockRejectedValue(new MintOperationError(11001, "spent"));
      const states = statesFor(preview, CheckStateEnum.SPENT);
      if (uncertain === "pending") states[1]!.state = CheckStateEnum.PENDING;
      vi.mocked(mint.checkProofsStates).mockResolvedValue(states as never);
      vi.mocked(mint.mint.restore).mockImplementation(async ({ outputs }) => {
        if (uncertain === "failed") throw new Error("offline");
        if (uncertain === "partial") return { outputs: outputs.slice(0, 1), signatures: [{}] };
        if (uncertain === "profile changed") current = false;
        return { outputs: [], signatures: [] };
      });
      await expect(receiveBrowserDurableWalletToken(input)).rejects.toThrow();
      expect(await database.custodyActiveWork.count()).toBe(1);
      expect(mint.mint.restore).toHaveBeenCalledTimes(uncertain === "pending" ? 0 : 1);
      current = true;
      if (uncertain === "pending") states[1]!.state = CheckStateEnum.UNSPENT;
      vi.mocked(mint.mint.restore).mockResolvedValue({ outputs: [], signatures: [] });
      expect(
        await recoverBrowserDurableWalletReceives({ context, walletForMint: async () => mint }),
      ).toMatchObject({ pending: 0, repaired: [] });
      expect((await database.custodyOperations.toArray())[0]?.record.operation.state).toBe(
        "aborted",
      );
    },
  );

  it("keeps a conditional receipt after a keyset refusal and credits the same swap later", async () => {
    const database = createConditionalDatabase();
    const context = receiveContext(database);
    await markConditionalCounterReady(database);
    const proof = conditionalInputProof();
    const mint = conditionalWallet(proof);
    const refusal = new MintOperationError(12002, "inactive keyset");
    vi.mocked(mint.completeConditionalSwap!).mockRejectedValueOnce(refusal);
    await expect(
      receiveBrowserDurableWalletToken({
        token: "cashuB-conditional-token",
        mintUrl: MINT,
        unit: "msat",
        asset: "conditional",
        conditionalInputProofs: [proof],
        ensureConditionalCounterReady: async () => undefined,
        wallet: mint,
        context,
      }),
    ).rejects.toBe(refusal);
    expect(await database.custodyActiveWork.count()).toBe(1);
    expect(await database.custodyProofs.count()).toBe(0);
    const walletForMint = async () => mint;
    const recovered = await recoverBrowserDurableWalletReceives({ context, walletForMint });
    expect(recovered.repaired).toHaveLength(2);
    const swaps = vi.mocked(mint.completeConditionalSwap!).mock.calls;
    expect(swaps).toHaveLength(2);
    expect(swaps[1]).toEqual(swaps[0]);
    expect(await database.custodyProofs.count()).toBe(2);
    expect(await database.custodyActiveWork.count()).toBe(0);
  });

  it("continues an interrupted receive after an empty pass", async () => {
    const context = receiveContext(createDatabase());
    await new BrowserDurableCustodyAdapter(context.database!).ensureScope(
      browserWalletScope(seed),
      1,
    );
    const preview = receivePreview();
    const mint = wallet(preview, proofForOutput(preview.keepOutputs![0]!));
    const walletForMint = vi.fn(async () => mint);
    await interruptedRecovery(
      browserWalletScope(seed).scopeId,
      async () => (await recoverBrowserDurableWalletReceives({ context, walletForMint })).pending,
      async () => {
        expect(walletForMint).not.toHaveBeenCalled();
        vi.mocked(mint.completeSwap).mockRejectedValueOnce(new Error("lost reply"));
        vi.mocked(mint.checkProofsStates)
          .mockResolvedValueOnce(statesFor(preview, CheckStateEnum.PENDING) as never)
          .mockResolvedValue(statesFor(preview, CheckStateEnum.SPENT) as never);
        await expect(
          receiveBrowserDurableWalletToken({
            token: "cashuB-token",
            mintUrl: MINT,
            unit: "msat",
            wallet: mint,
            context,
          }),
        ).rejects.toThrow("lost reply");
      },
    );
    expect(mint.completeSwap).toHaveBeenCalledOnce();
    expect(mint.mint.restore).toHaveBeenCalledOnce();
    const { proofs } = await readBrowserCurrentCustodyProofPage({
      context,
      selectability: "selectable",
      cursor: null,
    });
    expect(proofs.map((p) => Number(p.amount))).toEqual([1]);
  });

  it("rejects a V3 conditional input before keyset loading or funds mutation", async () => {
    const database = createConditionalDatabase();
    const proof = { ...conditionalInputProof(), id: `02${"aa".repeat(32)}` };
    const receiveWallet = conditionalWallet(proof);
    const ensureCounterReady = vi.fn(async () => undefined);

    await expect(
      receiveBrowserDurableWalletToken({
        token: "cashuB-conditional-token",
        mintUrl: MINT,
        unit: "msat",
        asset: "conditional",
        conditionalInputProofs: [proof],
        ensureConditionalCounterReady: ensureCounterReady,
        wallet: receiveWallet,
        context: receiveContext(database),
      }),
    ).rejects.toThrow(/canonical NUT-02 V2 keyset id/);

    expect(receiveWallet.keyChain!.loadConditionalKeyset).not.toHaveBeenCalled();
    expect(receiveWallet.prepareConditionalSwap).not.toHaveBeenCalled();
    expect(receiveWallet.completeConditionalSwap).not.toHaveBeenCalled();
    expect(receiveWallet.checkProofsStates).not.toHaveBeenCalled();
    expect(ensureCounterReady).not.toHaveBeenCalled();
    expect(await database.custodyOperations.count()).toBe(0);
    expect(await database.custodyProofs.count()).toBe(0);
    expect(await database.walletCounterCursors.count()).toBe(0);
  });

  it.each([false, true])("conditional receipt, stale=%s", async (stale) => {
    const database = createConditionalDatabase();
    if (stale) await signedFirst(database);
    const inputProof = conditionalInputProof();
    const receiveWallet = conditionalWallet(inputProof);
    const context = receiveContext(database);
    await markConditionalCounterReady(database);
    const readiness = vi.fn(async () => {
      expect(await database.walletCounterCursors.count()).toBe(0);
    });

    const received = await receiveBrowserDurableWalletToken({
      token: "cashuB-conditional-token",
      mintUrl: MINT,
      unit: "msat",
      asset: "conditional",
      conditionalInputProofs: [inputProof],
      ensureConditionalCounterReady: readiness,
      wallet: receiveWallet,
      context,
    });

    expect(readiness).toHaveBeenCalledOnce();
    expect(receiveWallet.prepareConditionalSwap).toHaveBeenCalledOnce();
    expect(receiveWallet.completeConditionalSwap).toHaveBeenCalledOnce();
    expect(receiveWallet.completeSwap).not.toHaveBeenCalled();
    expect(received).toHaveLength(2);
    const rows = await database.custodyProofs.toArray();
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.assetKind === "conditional")).toBe(true);
    expect(rows.every((row) => row.conditionId === CONDITION_ID)).toBe(true);
    expect(rows.every((row) => row.outcomeCollection === OUTCOME_COLLECTION)).toBe(true);
    expect(await database.custodyConditionalKeysets.count()).toBe(1);
    const operations = await database.custodyOperations.toArray();
    expect(operations).toHaveLength(1);
    const receiveOperation = operations[0]!;
    expect(receiveOperation.record.operation.semanticKind).toBe("generic-receive");
    expect(receiveOperation.record.operation.proofStorage.pinReasons).toEqual([]);
    expect(receiveOperation.operationId).toBe(receiveOperation.record.operation.operationId);

    const receivedProofIds = new Set(rows.map((row) => row.proofId));
    const authorities = await database.custodyProofBackupAuthorities.toArray();
    expect(authorities).toHaveLength(2);
    expect(receivedProofIds.size).toBe(2);
    for (const authority of authorities) {
      if (!("backupState" in authority)) {
        throw new Error("received conditional proof authority is not a proof row");
      }
      expect(receivedProofIds.has(authority.proofId)).toBe(true);
      expect(authority.backupState).toBe("local-only");
      expect(authority.admissionOperationId).toBe(receiveOperation.operationId);
      expect(authority.derivationLocator).toMatchObject({
        kind: "nut13",
        keysetId: CONDITIONAL_KEYSET_ID,
      });
    }

    expect(
      await database.walletCounterCursors.get([
        browserWalletScope(seed).scopeId,
        CONDITIONAL_KEYSET_ID,
      ]),
    ).toMatchObject({ next: stale ? 153 : 2 });
  });

  it.each([
    ["missing", () => []],
    [
      "extra",
      (input: Proof, foreign: Proof) => [
        ...statesForProofs([input], CheckStateEnum.UNSPENT),
        ...statesForProofs([foreign], CheckStateEnum.UNSPENT),
      ],
    ],
    ["duplicate", (input: Proof) => statesForProofs([input, input], CheckStateEnum.UNSPENT)],
    [
      "conflicting duplicate",
      (input: Proof) => [
        ...statesForProofs([input], CheckStateEnum.UNSPENT),
        ...statesForProofs([input], CheckStateEnum.SPENT),
      ],
    ],
    [
      "foreign",
      (_input: Proof, foreign: Proof) => statesForProofs([foreign], CheckStateEnum.UNSPENT),
    ],
  ] as const)(
    "rejects a conditional receive before the swap when the input reading is %s",
    async (_name, read) => {
      const database = createConditionalDatabase();
      const inputProof = conditionalInputProof();
      const foreign = proofForOutput(
        OutputData.createSingleData(10, CONDITIONAL_KEYSET_ID, "conditional-foreign-input", 29n),
      );
      const receiveWallet = conditionalWallet(inputProof);
      vi.mocked(receiveWallet.checkProofsStates).mockResolvedValue(
        read(inputProof, foreign) as never,
      );
      await markConditionalCounterReady(database);
      const readiness = vi.fn(async () => undefined);

      await expect(
        receiveBrowserDurableWalletToken({
          token: "cashuB-conditional-token",
          mintUrl: MINT,
          unit: "msat",
          asset: "conditional",
          conditionalInputProofs: [inputProof],
          ensureConditionalCounterReady: readiness,
          wallet: receiveWallet,
          context: receiveContext(database),
        }),
      ).rejects.toThrow(/inputs are not exactly unspent/);

      expect(receiveWallet.checkProofsStates).toHaveBeenCalledOnce();
      expect(readiness).not.toHaveBeenCalled();
      expect(receiveWallet.prepareConditionalSwap).not.toHaveBeenCalled();
      expect(receiveWallet.completeConditionalSwap).not.toHaveBeenCalled();
      expect(await database.custodyOperations.count()).toBe(0);
      expect(await database.custodyProofs.count()).toBe(0);
      expect(await database.walletCounterCursors.count()).toBe(0);
    },
  );

  it("receives conditional proofs whose unspent reading lists the inputs in another order", async () => {
    const database = createConditionalDatabase();
    const inputs = [
      conditionalInputProof(),
      proofForOutput(
        OutputData.createSingleData(10, CONDITIONAL_KEYSET_ID, "conditional-import-input-2", 28n),
      ),
    ];
    const receiveWallet = conditionalWallet(inputs[0]!);
    vi.mocked(receiveWallet.checkProofsStates).mockResolvedValue(
      statesForProofs([...inputs].reverse(), CheckStateEnum.UNSPENT) as never,
    );
    await markConditionalCounterReady(database);

    await receiveBrowserDurableWalletToken({
      token: "cashuB-conditional-token",
      mintUrl: MINT,
      unit: "msat",
      asset: "conditional",
      conditionalInputProofs: inputs,
      ensureConditionalCounterReady: async () => undefined,
      wallet: receiveWallet,
      context: receiveContext(database),
    });

    expect(receiveWallet.completeConditionalSwap).toHaveBeenCalledOnce();
    expect(
      (await database.custodyOperations.toArray()).map(
        ({ record }) => record.operation.semanticKind,
      ),
    ).toEqual(["generic-receive"]);
  });

  it("lists a new conditional keyset in its conditional form before the swap admits a proof", async () => {
    const database = createConditionalDatabase();
    const inputProof = conditionalInputProof();
    const receiveWallet = conditionalWallet(inputProof);
    const scopeId = browserWalletScope(seed).scopeId;
    await markConditionalCounterReady(database);
    let entriesAtSwap: unknown = null;
    const completeSwap = receiveWallet.completeConditionalSwap!;
    receiveWallet.completeConditionalSwap = vi.fn(async (preview: ConditionalSwapPreview) => {
      // The counter commit is before the mint call. Custody admits the
      // outputs only after it, so the custody table cannot name the keyset.
      expect(await database.custodyConditionalKeysets.count()).toBe(0);
      entriesAtSwap = await readBrowserRecoveryIndexLocalEntries(database, scopeId);
      return completeSwap(preview);
    });

    await receiveBrowserDurableWalletToken({
      token: "cashuB-conditional-token",
      mintUrl: MINT,
      unit: "msat",
      asset: "conditional",
      conditionalInputProofs: [inputProof],
      ensureConditionalCounterReady: async () => undefined,
      wallet: receiveWallet,
      context: receiveContext(database),
    });

    expect(entriesAtSwap).toEqual([
      {
        kind: "conditional",
        mintUrl: MINT,
        keysetId: CONDITIONAL_KEYSET_ID,
        conditionId: CONDITION_ID,
        outcomeCollectionId: OUTCOME_COLLECTION_ID,
      },
    ]);
  });

  it("admits recovered counter proofs under the receive owner and completes the receive", async () => {
    const database = createConditionalDatabase();
    const inputProof = conditionalInputProof();
    const receiveWallet = conditionalWallet(inputProof);
    await markConditionalCounterReady(database);
    // Counter readiness can find unrecorded proofs, for example after a seed
    // restore. It admits them while the receive holds the profile lock and
    // the custody scope.
    const recovered: StoredProof = {
      ...proofForOutput(
        OutputData.createSingleData(8, CONDITIONAL_KEYSET_ID, "recovered-counter-proof", 29n),
      ),
      mintUrl: MINT,
      baseAsset: "sat",
      unit: "msat",
      conditionId: CONDITION_ID,
      outcomeCollection: OUTCOME_COLLECTION,
    };
    const readiness = vi.fn(
      async (_keyset: unknown, owner: DurableCustodyOwnerAuthorization | null) => {
        await admitBrowserReceivedProofsWithHeldProfileLock({
          seed,
          sourceOperationId: "counter-recovery:test",
          mintUrl: MINT,
          unit: "msat",
          wallet: receiveWallet as never,
          proofs: [recovered],
          derivationAuthority: null,
          database,
          ...(owner === null ? {} : { custodyOwner: owner }),
        });
      },
    );

    const received = await receiveBrowserDurableWalletToken({
      token: "cashuB-conditional-token",
      mintUrl: MINT,
      unit: "msat",
      asset: "conditional",
      conditionalInputProofs: [inputProof],
      ensureConditionalCounterReady: readiness,
      wallet: receiveWallet,
      context: receiveContext(database),
    });

    expect(readiness).toHaveBeenCalledOnce();
    expect(readiness.mock.calls[0]![1]).toMatchObject({
      incarnationId: expect.stringMatching(/^browser-wallet-receive:/),
    });
    expect(received).toHaveLength(2);
    expect(await database.custodyProofs.count()).toBe(3);
    const scopeRow = await database.custodyScopes.get(browserWalletScope(seed).scopeId);
    expect(scopeRow?.state.owner).toBeNull();
    expect(scopeRow?.state.fencingEpoch).toBe(1);
  });

  it("rejects a self-consistent conditional fee plan that conflicts with the verified keyset fee", async () => {
    const database = createConditionalDatabase();
    const inputProof = conditionalInputProof();
    const receiveWallet = conditionalWallet(inputProof);
    const output = OutputData.createSingleData(8, CONDITIONAL_KEYSET_ID, "wrong-fee-output", 31n);
    const preparedOperation = serializeDurableWalletReceiveOperation({
      operationId: "wallet-receive:wrong-conditional-fee",
      mintUrl: MINT,
      unit: "msat",
      asset: "conditional",
      inputFeePpk: 2_000,
      preview: {
        keysetId: CONDITIONAL_KEYSET_ID,
        inputs: [inputProof],
        outputDataByLabel: { receive: [output] },
      },
      derivationRange: {
        keysetId: CONDITIONAL_KEYSET_ID,
        counterStart: 0,
        counterCount: 1,
      },
    });

    await expect(
      receiveBrowserDurableWalletToken({
        token: "cashuB-conditional-token",
        mintUrl: MINT,
        unit: "msat",
        asset: "conditional",
        preparedOperation,
        wallet: receiveWallet,
        context: receiveContext(database),
      }),
    ).rejects.toThrow(/fee conflicts with keyset authority/);

    expect(receiveWallet.completeConditionalSwap).not.toHaveBeenCalled();
    expect(await database.custodyOperations.count()).toBe(0);
    expect(await database.custodyProofs.count()).toBe(0);
    expect(await database.walletCounterCursors.count()).toBe(0);
  });

  it.each([
    ["background", "empty"],
    ["background", "partial"],
    ["direct", "empty"],
    ["direct", "partial"],
  ] as const)(
    "ends conditional %s recovery only for an empty restore (got %s)",
    async (entryPoint, restoreShape) => {
      const database = createConditionalDatabase();
      const inputProof = conditionalInputProof();
      const first = conditionalWallet(inputProof);
      vi.mocked(first.completeConditionalSwap!).mockRejectedValueOnce(
        new Error("simulated conditional receive interruption"),
      );
      const context = receiveContext(database);
      await markConditionalCounterReady(database);
      const preparedOperation = await prepareBrowserDurableWalletReceiveOperation(
        {
          token: "cashuB-conditional-token",
          mintUrl: MINT,
          unit: "msat",
          asset: "conditional",
          conditionalInputProofs: [inputProof],
          ensureConditionalCounterReady: async () => undefined,
          wallet: first,
          context,
        },
        () => "conditional-recovery-entry-point",
      );
      await expect(
        receiveBrowserDurableWalletToken({
          token: "cashuB-conditional-token",
          mintUrl: MINT,
          unit: "msat",
          asset: "conditional",
          conditionalInputProofs: [inputProof],
          preparedOperation,
          ensureConditionalCounterReady: async () => undefined,
          wallet: first,
          context,
        }),
      ).rejects.toThrow("simulated conditional receive interruption");
      const operation = (await database.custodyOperations.toArray())[0];
      if (!operation) throw new Error("conditional receive operation was not persisted");
      expect(operation.record.operation.result.state).toBe("none");
      const restart = conditionalWallet(inputProof);
      vi.mocked(restart.checkProofsStates).mockResolvedValue(
        statesForProofs([inputProof], CheckStateEnum.SPENT) as never,
      );
      if (restoreShape === "empty") {
        vi.mocked(restart.mint.restore).mockResolvedValue({ outputs: [], signatures: [] });
      } else {
        vi.mocked(restart.mint.restore).mockImplementation(async ({ outputs }) => ({
          outputs: [outputs[0]!],
          signatures: [{ substituted: "partial" }],
        }));
      }

      if (entryPoint === "background") {
        const recovered = await recoverBrowserDurableWalletReceives({
          context,
          walletForMint: async () => restart,
        });
        expect(recovered).toMatchObject({
          pending: restoreShape === "empty" ? 0 : 1,
          repaired: [],
        });
      } else {
        await expect(
          receiveBrowserDurableWalletToken({
            token: "cashuB-conditional-token",
            mintUrl: MINT,
            unit: "msat",
            preparedOperation,
            skipBind: true,
            recoveryMode: "recover",
            wallet: restart,
            context,
          }),
        ).rejects.toThrow(
          restoreShape === "empty"
            ? "wallet receive inputs were spent elsewhere"
            : "wallet receive did not reach a terminal state",
        );
      }
      expect(restart.completeConditionalSwap).not.toHaveBeenCalled();
      expect((await database.custodyOperations.toArray())[0]?.record.operation.state).toBe(
        restoreShape === "empty" ? "aborted" : "dispatch-intent",
      );
      expect(await database.custodyOperations.count()).toBe(1);
      expect(await database.custodyProofs.count()).toBe(0);
      expect(await database.proofs.count()).toBe(0);
    },
  );

  it("rejects sat before mint, custody, or counter writes", async () => {
    const database = createDatabase();
    const preview = receivePreview();
    const receiveWallet = wallet(preview, proofForOutput(preview.keepOutputs![0]!));

    await expect(
      receiveBrowserDurableWalletToken({
        token: "cashuB-sat-token",
        mintUrl: MINT,
        unit: "sat",
        wallet: receiveWallet,
        context: receiveContext(database),
      }),
    ).rejects.toThrow(/requires msat/);
    expect(receiveWallet.prepareSwapToReceive).not.toHaveBeenCalled();
    expect(await database.custodyScopes.count()).toBe(0);
    expect(await database.custodyOperations.count()).toBe(0);
    expect(await database.custodyProofs.count()).toBe(0);
    expect(await database.walletCounterAssociations.count()).toBe(1);
    expect(await database.walletCounterCursors.count()).toBe(0);

    const prepared = await prepareBrowserDurableWalletReceiveOperation(
      {
        token: "cashuB-msat-token",
        mintUrl: MINT,
        unit: "msat",
        wallet: receiveWallet,
        context: receiveContext(database),
      },
      () => "prepared",
    );
    await expect(
      receiveBrowserDurableWalletToken({
        token: "cashuB-sat-token",
        mintUrl: MINT,
        unit: "msat",
        preparedOperation: { ...prepared, unit: "sat" },
        wallet: receiveWallet,
        context: receiveContext(database),
      }),
    ).rejects.toThrow(/requires msat/);
    expect(await database.custodyScopes.count()).toBe(0);
    expect(await database.custodyOperations.count()).toBe(0);
  });

  it("rejects sat during legacy cache repair before legacy proof writes", async () => {
    const database = createDatabase();
    const scopeId = browserWalletScope(seed).scopeId;
    await database.custodyProofs.put(
      createBrowserCustodyProofRow({
        scopeId,
        normalizedMint: MINT,
        unit: "sat",
        proof: {
          id: KEYSET_ID,
          amount: Amount.from(1),
          secret: "sat-cache-proof",
          C: "sat-cache-signature",
        },
        asset: { kind: "regular" },
        receivedAtMs: 1,
      }),
    );

    await expect(
      readBrowserCurrentCustodyProofPage({
        context: receiveContext(database),
        selectability: "selectable",
        cursor: null,
      }),
    ).rejects.toThrow(/requires msat/);
    expect(await database.proofs.count()).toBe(0);
  });

  it("persists the exact preview before mint completion and replays it after an all-UNSPENT restart", async () => {
    const database = createDatabase();
    const preview = receivePreview();
    const first = wallet(preview, proofForOutput(preview.keepOutputs![0]!));
    vi.mocked(first.completeSwap).mockRejectedValueOnce(new Error("simulated crash"));
    const context = receiveContext(database);

    await expect(
      receiveBrowserDurableWalletToken({
        token: "cashuB-token",
        mintUrl: MINT,
        unit: "msat",
        wallet: first,
        context,
      }),
    ).rejects.toThrow("simulated crash");
    expect(first.completeSwap).toHaveBeenCalledOnce();
    expect((await database.custodyOperations.toArray())[0]?.record.operation.result.state).toBe(
      "none",
    );

    const restarted = wallet(preview, proofForOutput(preview.keepOutputs![0]!));
    vi.mocked(restarted.checkProofsStates).mockResolvedValue(
      statesFor(preview, CheckStateEnum.UNSPENT) as never,
    );
    const recovered = await recoverBrowserDurableWalletReceives({
      context,
      walletForMint: async () => restarted,
    });

    expect(recovered.pending).toBe(0);
    expect(first.prepareSwapToReceive).toHaveBeenCalledOnce();
    expect(restarted.prepareSwapToReceive).not.toHaveBeenCalled();
    expect(restarted.completeSwap).toHaveBeenCalledWith(
      expect.objectContaining({
        keepOutputs: expect.arrayContaining([
          expect.objectContaining({ secret: preview.keepOutputs![0]!.secret }),
        ]),
      }),
    );
  });

  it("rebuilds a receive draft after a competing committed counter reservation", async () => {
    const database = createDatabase();
    const preview = receivePreview();
    const receiveWallet = wallet(preview, proofForOutput(preview.keepOutputs![0]!));
    const scopeId = browserWalletScope(seed).scopeId;
    receiveDraftFactory.afterPrepare = async () => {
      receiveDraftFactory.afterPrepare = undefined;
      const competingStore = new BrowserWalletCounterDexieStore({
        database,
        scopeId,
        isCurrentProfile: () => true,
      });
      const range = await competingStore.reserveInContext(
        { mintUrl: MINT, unit: "msat" },
        KEYSET_ID,
        2,
        true,
      );
      expect(range).toEqual({ start: 0, count: 2 });
    };
    const context = receiveContext(database);
    await receiveBrowserDurableWalletToken({
      operationId: "receive-counter-conflict",
      token: "cashuB-token",
      mintUrl: MINT,
      unit: "msat",
      wallet: receiveWallet,
      context,
    });
    expect(receiveWallet.prepareSwapToReceive).toHaveBeenCalledTimes(2);
    expect(receiveDraftFactory.reservedRanges).toEqual([
      { start: 0, count: 1 },
      { start: 2, count: 1 },
    ]);
    const completedPreview = vi.mocked(receiveWallet.completeSwap).mock.calls[0]?.[0];
    expect(completedPreview).toBeDefined();
    const page = await readBrowserCurrentCustodyProofPage({
      context,
      selectability: "selectable",
      cursor: null,
    });
    expect(page.proofs.map(({ secret }) => secret)).toEqual([
      outputSecret({ ...preview, keepOutputs: completedPreview!.keepOutputs } as SwapPreview),
    ]);
    expect(page.proofs[0]?.secret).toBe(
      outputSecret({
        ...preview,
        keepOutputs: [OutputData.createSingleDeterministicData(1, seed, 2, KEYSET_ID)],
      } as SwapPreview),
    );
    expect(await database.walletCounterCursors.get([scopeId, KEYSET_ID])).toMatchObject({
      next: 3,
    });
    expect(await database.custodyOperations.count()).toBe(1);
  });

  it("rolls back cursor and receive authority when atomic persistence fails after cursor advance", async () => {
    const database = createDatabase();
    const preview = receivePreview();
    const receiveWallet = wallet(preview, proofForOutput(preview.keepOutputs![0]!));
    const original = BrowserWalletCounterDexieStore.prototype.compareAndAdvanceInCurrentTransaction;
    const advance = vi
      .spyOn(BrowserWalletCounterDexieStore.prototype, "compareAndAdvanceInCurrentTransaction")
      .mockImplementation(async function (this: BrowserWalletCounterDexieStore, ...args) {
        await original.apply(this, args);
        throw new Error("injected after counter advance");
      });

    try {
      await expect(
        receiveBrowserDurableWalletToken({
          operationId: "receive-atomic-rollback",
          token: "cashuB-token",
          mintUrl: MINT,
          unit: "msat",
          wallet: receiveWallet,
          context: receiveContext(database),
        }),
      ).rejects.toThrow("injected after counter advance");
    } finally {
      advance.mockRestore();
    }

    expect(await database.walletCounterCursors.count()).toBe(0);
    expect(await database.custodyOperations.count()).toBe(0);
    expect(await database.custodyArtifacts.count()).toBe(0);
    expect(await database.custodyProofs.count()).toBe(0);
    expect(await database.outgoingCashuTransfers.count()).toBe(0);
  });

  it("recovers a receive in its bound database after the active profile changes during mint execution", async () => {
    const originalDatabase = createDatabase();
    const replacementSeed = new Uint8Array(64).fill(2);
    const replacementDatabase = new BitcasterDB(
      browserWalletDatabaseName(browserWalletScope(replacementSeed).scopeId),
    );
    databases.push(replacementDatabase);
    const scopeId = browserWalletScope(seed).scopeId;
    let activeProfile = "original";
    const context: BrowserDurableWalletReceiveContext = {
      ...receiveContext(originalDatabase),
      requireCapturedProfile: () => {
        if (activeProfile !== "original") {
          throw new Error("The wallet profile changed during mint recovery.");
        }
      },
    };
    const preview = receivePreview();
    const output = proofForOutput(preview.keepOutputs![0]!);
    const receivingWallet = wallet(preview, output);
    let exactAuthorityBoundBeforeMint = false;
    vi.mocked(receivingWallet.completeSwap).mockImplementation(async () => {
      const operation = (await originalDatabase.custodyOperations.toArray())[0];
      if (operation) {
        const privateArtifactId =
          operation.record.operation.privateMaterial.exactPrivateMaterial.artifactId;
        const authority = await originalDatabase.custodyArtifacts.get([
          scopeId,
          operation.operationId,
          privateArtifactId,
        ]);
        exactAuthorityBoundBeforeMint =
          operation.record.operation.result.state === "none" && authority !== undefined;
      }
      activeProfile = "replacement";
      return { keep: [output], send: [] };
    });

    await expect(
      receiveBrowserDurableWalletToken({
        token: "cashuB-token",
        mintUrl: MINT,
        unit: "msat",
        wallet: receivingWallet,
        context,
      }),
    ).rejects.toThrow("The wallet profile changed during mint recovery.");

    expect(exactAuthorityBoundBeforeMint).toBe(true);
    expect(await originalDatabase.custodyOperations.count()).toBe(1);
    expect(
      (await originalDatabase.custodyOperations.toArray())[0]?.record.operation.result.state,
    ).toBe("none");
    expect(await originalDatabase.custodyProofs.count()).toBe(0);
    expect(await replacementDatabase.custodyOperations.count()).toBe(0);
    expect(await replacementDatabase.custodyProofs.count()).toBe(0);

    activeProfile = "original";
    const restartedWallet = wallet(preview, output);
    vi.mocked(restartedWallet.checkProofsStates).mockResolvedValue(
      statesFor(preview, CheckStateEnum.SPENT) as never,
    );
    const recovered = await recoverBrowserDurableWalletReceives({
      context,
      walletForMint: async () => restartedWallet,
    });

    expect(recovered).toMatchObject({
      pending: 0,
      repaired: [expect.objectContaining({ secret: outputSecret(preview) })],
    });
    expect(restartedWallet.completeSwap).not.toHaveBeenCalled();
    expect(await originalDatabase.custodyProofs.count()).toBe(1);
    expect(await replacementDatabase.custodyOperations.count()).toBe(0);
    expect(await replacementDatabase.custodyProofs.count()).toBe(0);
  });

  it("does not mask a receive failure when scope release also fails", async () => {
    const database = createDatabase();
    const preview = receivePreview();
    const first = wallet(preview, proofForOutput(preview.keepOutputs![0]!));
    vi.mocked(first.completeSwap).mockRejectedValueOnce(new Error("simulated receive failure"));
    const release = vi
      .spyOn(BrowserDurableCustodyAdapter.prototype, "releaseScope")
      .mockRejectedValueOnce(new Error("simulated release failure"));

    try {
      await expect(
        receiveBrowserDurableWalletToken({
          token: "cashuB-token",
          mintUrl: MINT,
          unit: "msat",
          wallet: first,
          context: receiveContext(database),
        }),
      ).rejects.toThrow("simulated receive failure");
    } finally {
      release.mockRestore();
    }
  });

  it("restores only persisted outputs when every input is SPENT", async () => {
    const database = createDatabase();
    const preview = receivePreview();
    const first = wallet(preview, proofForOutput(preview.keepOutputs![0]!));
    vi.mocked(first.completeSwap).mockRejectedValueOnce(new Error("simulated crash"));
    const context = receiveContext(database);
    await expect(
      receiveBrowserDurableWalletToken({
        token: "cashuB-token",
        mintUrl: MINT,
        unit: "msat",
        wallet: first,
        context,
      }),
    ).rejects.toThrow();

    const restarted = wallet(preview, proofForOutput(preview.keepOutputs![0]!));
    vi.mocked(restarted.checkProofsStates).mockResolvedValue(
      statesFor(preview, CheckStateEnum.SPENT) as never,
    );
    const recovered = await recoverBrowserDurableWalletReceives({
      context,
      walletForMint: async () => restarted,
    });

    expect(recovered.pending).toBe(0);
    expect(restarted.completeSwap).not.toHaveBeenCalled();
    expect(restarted.mint.restore).toHaveBeenCalledWith(
      expect.objectContaining({
        outputs: [expect.objectContaining({ B_: preview.keepOutputs![0]!.blindedMessage.B_ })],
      }),
    );
  });

  it.each([CheckStateEnum.PENDING, "UNKNOWN"] as const)(
    "keeps %s recovery nonterminal",
    async (state) => {
      const database = createDatabase();
      const preview = receivePreview();
      const first = wallet(preview, proofForOutput(preview.keepOutputs![0]!));
      vi.mocked(first.completeSwap).mockRejectedValueOnce(new Error("simulated crash"));
      const context = receiveContext(database);
      await expect(
        receiveBrowserDurableWalletToken({
          token: "cashuB-token",
          mintUrl: MINT,
          unit: "msat",
          wallet: first,
          context,
        }),
      ).rejects.toThrow();
      const restarted = wallet(preview, proofForOutput(preview.keepOutputs![0]!));
      vi.mocked(restarted.checkProofsStates).mockResolvedValue(statesFor(preview, state) as never);

      await expect(
        recoverBrowserDurableWalletReceives({ context, walletForMint: async () => restarted }),
      ).resolves.toMatchObject({ pending: 1 });
      expect(restarted.completeSwap).not.toHaveBeenCalled();
      expect(restarted.mint.restore).not.toHaveBeenCalled();
    },
  );

  it("resumes a verified staged result without another mint call", async () => {
    const database = createDatabase();
    const preview = receivePreview();
    const first = wallet(preview, proofForOutput(preview.keepOutputs![0]!));
    await expect(
      receiveBrowserDurableWalletToken({
        token: "cashuB-token",
        mintUrl: MINT,
        unit: "msat",
        wallet: first,
        context: receiveContext(database, "before-commit"),
      }),
    ).rejects.toThrow("injected browser custody fault before commit");
    expect((await database.custodyOperations.toArray())[0]?.record.operation.result.state).toBe(
      "verified-staged",
    );
    expect(
      (await database.custodyOperations.toArray())[0]?.record.operation.proofStorage.pinReasons,
    ).toEqual(["active-reservation"]);
    expect(await database.custodyProofs.count()).toBe(0);

    const restarted = wallet(preview, proofForOutput(preview.keepOutputs![0]!));
    const recovered = await recoverBrowserDurableWalletReceives({
      context: receiveContext(database),
      walletForMint: async () => restarted,
    });

    expect(recovered).toMatchObject({
      pending: 0,
      repaired: [expect.objectContaining({ secret: outputSecret(preview) })],
    });
    expect(restarted.completeSwap).not.toHaveBeenCalled();
    expect(restarted.checkProofsStates).not.toHaveBeenCalled();
    expect(restarted.mint.restore).not.toHaveBeenCalled();
    expect((await database.custodyOperations.toArray())[0]?.record.operation.result.state).toBe(
      "applied",
    );
    expect(
      (await database.custodyOperations.toArray())[0]?.record.operation.proofStorage.pinReasons,
    ).toEqual([]);
    expect(await database.custodyProofs.count()).toBe(1);
  });

  it("repairs the display cache from current inventory after an after-commit failure", async () => {
    const database = createDatabase();
    const preview = receivePreview();
    const first = wallet(preview, proofForOutput(preview.keepOutputs![0]!));
    await expect(
      receiveBrowserDurableWalletToken({
        token: "cashuB-token",
        mintUrl: MINT,
        unit: "msat",
        wallet: first,
        context: receiveContext(database, "after-commit"),
      }),
    ).rejects.toThrow("injected browser custody fault after commit");
    expect((await database.custodyOperations.toArray())[0]?.record.operation.result.state).toBe(
      "applied",
    );
    expect(
      (await database.custodyOperations.toArray())[0]?.record.operation.proofStorage.pinReasons,
    ).toEqual([]);
    expect(await database.custodyProofs.count()).toBe(1);

    const restarted = wallet(preview, proofForOutput(preview.keepOutputs![0]!));
    const recovered = await recoverBrowserDurableWalletReceives({
      context: receiveContext(database),
      walletForMint: async () => restarted,
    });
    const page = await readBrowserCurrentCustodyProofPage({
      context: receiveContext(database),
      selectability: "selectable",
      cursor: null,
    });

    expect(recovered).toMatchObject({ pending: 0, repaired: [] });
    expect(page.proofs).toEqual([expect.objectContaining({ secret: outputSecret(preview) })]);
    expect(page.nextCursor).toBeNull();
    expect(restarted.completeSwap).not.toHaveBeenCalled();
    expect(restarted.checkProofsStates).not.toHaveBeenCalled();
    expect(restarted.mint.restore).not.toHaveBeenCalled();
  });

  it("commits bearer reclaim authority with the receive and resumes the exact operation", async () => {
    const database = createDatabase();
    const scopeId = browserWalletScope(seed).scopeId;
    const outgoing = admittedBearerTransfer(scopeId);
    const inputProof = outgoing.token!.proofs[0]!;
    const preview = receivePreviewForProof(inputProof);
    const successor = proofForOutput(preview.keepOutputs![0]!);
    const first = wallet(preview, successor, 21);
    await database.walletCounterCursors.put({
      scopeId,
      keysetId: KEYSET_ID,
      next: 21,
    });
    const faultContext = receiveContext(database, "after-commit", "reclaim");
    const token = outgoing.token!.encodedToken;
    const operation = await prepareBrowserDurableWalletReceiveOperation(
      {
        operationId: "bearer-reclaim:1",
        token,
        mintUrl: MINT,
        unit: "msat",
        wallet: first,
        context: faultContext,
      },
      () => "unused",
    );
    const { prepared } = bearerReclaimStates(outgoing, operation);
    const terminal = completedBearerReclaim(prepared, successor);

    await expect(
      receiveBrowserDurableWalletToken({
        operationId: operation.operationId,
        preparedOperation: operation,
        token,
        mintUrl: MINT,
        unit: "msat",
        wallet: first,
        context: faultContext,
        outgoingTransferOnPrepare: () =>
          browserOutgoingCashuTransferRow(scopeId, prepared, "consumed"),
        completeOutgoingTransfer: () =>
          browserOutgoingCashuTransferRow(scopeId, terminal, "consumed"),
      }),
    ).rejects.toThrow("injected browser custody fault after commit");

    expect((await database.custodyOperations.toArray())[0]?.record.operation.result.state).toBe(
      "applied",
    );
    expect((await database.outgoingCashuTransfers.toArray())[0]?.transfer.deliveryState).toBe(
      "reclaimed",
    );
    expect(await database.custodyProofs.count()).toBe(1);

    const restarted = wallet(preview, successor, 21);
    await expect(
      receiveBrowserDurableWalletToken({
        operationId: operation.operationId,
        skipBind: true,
        token,
        mintUrl: MINT,
        unit: "msat",
        wallet: restarted,
        context: receiveContext(database),
        completeOutgoingTransfer: () =>
          browserOutgoingCashuTransferRow(scopeId, terminal, "consumed"),
      }),
    ).resolves.toEqual([expect.objectContaining({ secret: successor.secret })]);
    expect(restarted.prepareSwapToReceive).not.toHaveBeenCalled();
    expect(restarted.completeSwap).not.toHaveBeenCalled();
    expect(restarted.checkProofsStates).not.toHaveBeenCalled();
  });

  it("returns the saved winner when a prepared reclaim is bound twice", async () => {
    const database = createDatabase();
    const scopeId = browserWalletScope(seed).scopeId;
    const outgoing = admittedBearerTransfer(scopeId);
    const preview = receivePreviewForProof(outgoing.token!.proofs[0]!);
    const receiveWallet = wallet(preview, proofForOutput(preview.keepOutputs![0]!), 21);
    await database.walletCounterCursors.put({ scopeId, keysetId: KEYSET_ID, next: 21 });
    const context = receiveContext(database);
    const operation = await prepareBrowserDurableWalletReceiveOperation(
      {
        operationId: "bearer-reclaim-saved-winner",
        token: outgoing.token!.encodedToken,
        mintUrl: MINT,
        unit: "msat",
        wallet: receiveWallet,
        context,
      },
      () => "unused",
    );
    const { prepared } = bearerReclaimStates(outgoing, operation);
    const outgoingTransfer = vi.fn(() =>
      browserOutgoingCashuTransferRow(scopeId, prepared, "consumed"),
    );
    const first = await bindPreparedBrowserDurableWalletReceiveOperation({
      operation,
      wallet: receiveWallet,
      outgoingTransfer,
      context,
    });
    expect(await database.custodyOperations.count()).toBe(1);
    const persisted = (await database.custodyOperations.toArray())[0];
    if (!persisted) throw new Error("bound operation row is unavailable");
    expect(persisted.operationId).not.toBe(operation.operationId);
    expect(persisted.scopeId).toBe(scopeId);
    expect(
      await new BrowserDurableCustodyAdapter(database).readOperationSnapshot(
        browserWalletScope(seed),
        persisted.operationId,
      ),
    ).toMatchObject({ record: { operation: { retainedOperationKey: operation.operationId } } });
    const second = await bindPreparedBrowserDurableWalletReceiveOperation({
      operation,
      wallet: receiveWallet,
      outgoingTransfer,
      context,
    });

    expect(second.operationId).toBe(first.operationId);
    expect(vi.mocked(receiveWallet.prepareSwapToReceive)).toHaveBeenCalledOnce();
    expect(outgoingTransfer).toHaveBeenCalledOnce();
    expect(await database.walletCounterCursors.get([scopeId, KEYSET_ID])).toMatchObject({
      next: 22,
    });
    expect(await database.custodyOperations.count()).toBe(1);
    expect(await database.outgoingCashuTransfers.count()).toBe(1);
  });

  it("atomically aborts a reclaim receive when the recipient spent every bearer proof", async () => {
    const database = createDatabase();
    const scopeId = browserWalletScope(seed).scopeId;
    const outgoing = admittedBearerTransfer(scopeId);
    const preview = receivePreviewForProof(outgoing.token!.proofs[0]!);
    const first = wallet(preview, proofForOutput(preview.keepOutputs![0]!), 31);
    await database.walletCounterCursors.put({
      scopeId,
      keysetId: KEYSET_ID,
      next: 31,
    });
    const context = receiveContext(database);
    const operation = await prepareBrowserDurableWalletReceiveOperation(
      {
        operationId: "bearer-reclaim:recipient-spent",
        token: outgoing.token!.encodedToken,
        mintUrl: MINT,
        unit: "msat",
        wallet: first,
        context,
      },
      () => "unused",
    );
    const { prepared } = bearerReclaimStates(outgoing, operation);
    await bindPreparedBrowserDurableWalletReceiveOperation({
      operation,
      wallet: first,
      outgoingTransfer: () => browserOutgoingCashuTransferRow(scopeId, prepared, "consumed"),
      context,
    });
    expect(await database.custodyOperations.count()).toBe(1);
    expect(await database.outgoingCashuTransfers.count()).toBe(1);
    vi.mocked(first.checkProofsStates).mockResolvedValue([
      { Y: deriveDurableWalletProofY(prepared.reclaim!.proofs[0]!), state: "SPENT" },
    ] as never);
    vi.mocked(first.mint.restore).mockResolvedValue({ outputs: [], signatures: [] });
    const token = getEncodedTokenV4({
      mint: MINT,
      unit: "msat",
      proofs: prepared.reclaim!.proofs.map(hydrateDurableWalletProof),
    });

    await expect(
      receiveBrowserDurableWalletToken({
        operationId: operation.operationId,
        preparedOperation: operation,
        skipBind: true,
        recoveryMode: "recover",
        token,
        mintUrl: MINT,
        unit: "msat",
        wallet: first,
        context,
        abortOutgoingTransfer: ({ custodyOperationId }) =>
          abortPreparedBrowserDurableWalletReceive({
            custodyOperationId,
            transferId: prepared.transferId,
            terminalOutgoingTransfer: browserOutgoingCashuTransferRow(
              scopeId,
              markDurableOutgoingCashuReclaimRecipientSpent(prepared),
              "consumed",
            ),
            context,
          }),
      }),
    ).resolves.toEqual([]);
    expect(await database.custodyOperations.count()).toBe(0);
    // Pasting that same bearer afterwards must end only the new receipt.
    vi.mocked(first.completeSwap).mockRejectedValueOnce(new MintOperationError(11001, "spent"));
    await expect(
      receiveBrowserDurableWalletToken({
        token,
        mintUrl: MINT,
        unit: "msat",
        wallet: first,
        context,
      }),
    ).rejects.toThrow("spent");
    expect((await database.custodyOperations.toArray())[0]?.record.operation.state).toBe("aborted");
    expect((await database.outgoingCashuTransfers.toArray())[0]?.transfer.deliveryState).toBe(
      "bearer-spent",
    );
    expect(await database.custodyProofs.count()).toBe(0);
  });

  it("keeps a substituted staged result nonterminal", async () => {
    const database = createDatabase();
    const preview = receivePreview();
    const first = wallet(preview, proofForOutput(preview.keepOutputs![0]!));
    await expect(
      receiveBrowserDurableWalletToken({
        token: "cashuB-token",
        mintUrl: MINT,
        unit: "msat",
        wallet: first,
        context: receiveContext(database, "before-commit"),
      }),
    ).rejects.toThrow();
    const result = (await database.custodyArtifacts.toArray()).find(({ reference }) =>
      reference.artifactId.endsWith(":result"),
    );
    if (!result) throw new Error("test result artifact is missing");
    await database.custodyArtifacts.put({
      ...result,
      artifact: { ...result.artifact, artifact: { substituted: true } },
    });

    const restarted = wallet(preview, proofForOutput(preview.keepOutputs![0]!));
    await expect(
      recoverBrowserDurableWalletReceives({
        context: receiveContext(database),
        walletForMint: async () => restarted,
      }),
    ).resolves.toMatchObject({ pending: 1, repaired: [] });
    expect(await database.custodyProofs.count()).toBe(0);
    expect(restarted.completeSwap).not.toHaveBeenCalled();
    expect(restarted.checkProofsStates).not.toHaveBeenCalled();
  });

  it("rejects substituted receive authority before any recovery mint call", async () => {
    const database = createDatabase();
    const preview = receivePreview();
    const first = wallet(preview, proofForOutput(preview.keepOutputs![0]!));
    vi.mocked(first.completeSwap).mockRejectedValueOnce(new Error("simulated crash"));
    const context = receiveContext(database);
    await expect(
      receiveBrowserDurableWalletToken({
        token: "cashuB-token",
        mintUrl: MINT,
        unit: "msat",
        wallet: first,
        context,
      }),
    ).rejects.toThrow("simulated crash");
    const operation = (await database.custodyOperations.toArray())[0];
    if (!operation) throw new Error("test operation is missing");
    const privateArtifactId =
      operation.record.operation.privateMaterial.exactPrivateMaterial.artifactId;
    const authority = await database.custodyArtifacts.get([
      operation.scopeId,
      operation.operationId,
      privateArtifactId,
    ]);
    if (!authority) throw new Error("test authority is missing");
    await database.custodyArtifacts.put({
      ...authority,
      artifact: { ...authority.artifact, artifact: { substituted: true } },
    });

    const restarted = wallet(preview, proofForOutput(preview.keepOutputs![0]!));
    await expect(
      recoverBrowserDurableWalletReceives({ context, walletForMint: async () => restarted }),
    ).resolves.toMatchObject({ pending: 1, repaired: [] });

    expect(restarted.completeSwap).not.toHaveBeenCalled();
    expect(restarted.checkProofsStates).not.toHaveBeenCalled();
    expect(restarted.mint.restore).not.toHaveBeenCalled();
  });

  it("advances past one invalid receive so a later receive can recover", async () => {
    const database = createDatabase();
    const firstPreview = receivePreview(0, "first-input");
    const secondPreview = receivePreview(1, "second-input");
    const first = wallet(firstPreview, proofForOutput(firstPreview.keepOutputs![0]!));
    const second = wallet(secondPreview, proofForOutput(secondPreview.keepOutputs![0]!), 1);
    vi.mocked(first.completeSwap).mockRejectedValueOnce(new Error("first crash"));
    vi.mocked(second.completeSwap).mockRejectedValueOnce(new Error("second crash"));
    await expect(
      receiveBrowserDurableWalletToken({
        token: "first-token",
        mintUrl: MINT,
        unit: "msat",
        wallet: first,
        context: receiveContext(database, undefined, "a"),
      }),
    ).rejects.toThrow("first crash");
    await expect(
      receiveBrowserDurableWalletToken({
        token: "second-token",
        mintUrl: MINT,
        unit: "msat",
        wallet: second,
        context: receiveContext(database, undefined, "b"),
      }),
    ).rejects.toThrow("second crash");
    const operations = (await database.custodyOperations.toArray()).sort((left, right) =>
      left.operationId.localeCompare(right.operationId),
    );
    const firstOperation = operations[0];
    if (!firstOperation) throw new Error("first test operation is missing");
    const authorityId =
      firstOperation.record.operation.privateMaterial.exactPrivateMaterial.artifactId;
    const authority = await database.custodyArtifacts.get([
      firstOperation.scopeId,
      firstOperation.operationId,
      authorityId,
    ]);
    if (!authority) throw new Error("first test authority is missing");
    await database.custodyArtifacts.put({
      ...authority,
      artifact: { ...authority.artifact, artifact: { substituted: true } },
    });
    const context = receiveContext(database, undefined, "recovery");
    const firstPass = await recoverBrowserDurableWalletReceives({
      context,
      walletForMint: async () => {
        throw new Error("invalid authority must fail before wallet creation");
      },
    });
    const restartedSecond = wallet(
      secondPreview,
      proofForOutput(secondPreview.keepOutputs![0]!),
      1,
    );
    vi.mocked(restartedSecond.checkProofsStates).mockResolvedValue(
      statesFor(secondPreview, CheckStateEnum.UNSPENT) as never,
    );

    const secondPass = await recoverBrowserDurableWalletReceives({
      context,
      afterOperationId: firstPass.lastAttemptedOperationId,
      walletForMint: async () => restartedSecond,
    });

    expect(firstPass).toMatchObject({ pending: 1, repaired: [] });
    expect(secondPass.lastAttemptedOperationId).toBe(operations[1]?.operationId);
    expect(restartedSecond.checkProofsStates).toHaveBeenCalledOnce();
    expect(secondPass).toMatchObject({
      pending: 1,
      repaired: [expect.objectContaining({ secret: outputSecret(secondPreview) })],
    });
    expect(restartedSecond.completeSwap).toHaveBeenCalledOnce();
  });

  it("pages current canonical proof cache repair without overlap", async () => {
    const database = createDatabase();
    const scopeId = browserWalletScope(seed).scopeId;
    await database.custodyProofs.bulkPut(
      Array.from({ length: 65 }, (_, index) =>
        createBrowserCustodyProofRow({
          scopeId,
          normalizedMint: MINT,
          unit: "msat",
          proof: {
            id: KEYSET_ID,
            amount: Amount.from(1),
            secret: `page-secret-${index.toString().padStart(2, "0")}`,
            C: `page-signature-${index}`,
          },
          asset: { kind: "regular" },
          receivedAtMs: index,
        }),
      ),
    );
    const context = receiveContext(database);

    const first = await readBrowserCurrentCustodyProofPage({
      context,
      selectability: "selectable",
      cursor: null,
    });
    const second = await readBrowserCurrentCustodyProofPage({
      context,
      selectability: "selectable",
      cursor: first.nextCursor,
    });

    expect(first.proofs).toHaveLength(64);
    expect(first.nextCursor).not.toBeNull();
    expect(second.proofs).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    expect(new Set([...first.proofs, ...second.proofs].map(({ secret }) => secret)).size).toBe(65);
  });

  it("keeps a real Dexie legacy reservation during canonical cache repair", async () => {
    const database = createDatabase();
    const proof = {
      id: KEYSET_ID,
      amount: Amount.from(1),
      secret: "locked-cache-proof",
      C: "locked-cache-signature",
    };
    const scopeId = browserWalletScope(seed).scopeId;
    await database.custodyProofs.put({
      ...createBrowserCustodyProofRow({
        scopeId,
        normalizedMint: MINT,
        unit: "msat",
        proof,
        asset: { kind: "regular" },
        receivedAtMs: 1,
      }),
      selectability: "locked",
      reservationOperationId: "order-1",
    });
    const legacy = { ...proof, mintUrl: MINT, baseAsset: "sat" as const, unit: "msat" as const };
    await addProofs([{ ...legacy, reservedBy: "order-1" }], database);

    await addProofsIfMissing([legacy], database);

    expect((await database.proofs.get(proof.secret))?.reservedBy).toBe("order-1");
    expect((await database.custodyProofs.toArray())[0]?.reservationOperationId).toBe("order-1");
  });
});

function createDatabase(): BitcasterDB {
  const database = new BitcasterDB(browserWalletDatabaseName(browserWalletScope(seed).scopeId));
  database.on("populate", (transaction) =>
    transaction.table("walletCounterAssociations").put({
      scopeId: browserWalletScope(seed).scopeId,
      normalizedMint: MINT,
      unit: "msat",
      keysetId: KEYSET_ID,
      recoveryComplete: true,
    }),
  );
  databases.push(database);
  return database;
}

function createConditionalDatabase(): BitcasterDB {
  const database = new BitcasterDB(browserWalletDatabaseName(browserWalletScope(seed).scopeId));
  databases.push(database);
  return database;
}

function receiveContext(
  database: BitcasterDB,
  injectFault?: "before-commit" | "after-commit",
  idPrefix = "id",
): BrowserDurableWalletReceiveContext {
  let time = 1_000;
  return {
    seed,
    database,
    now: () => ++time,
    randomId: (() => {
      let value = 0;
      return () => `${idPrefix}-${++value}`;
    })(),
    lockManager: {
      request: async (_name: string, _options: LockOptions, callback: () => Promise<unknown>) =>
        callback(),
    } as Pick<LockManager, "request">,
    requireCapturedProfile: () => undefined,
    ...(injectFault === undefined ? {} : { injectFault }),
  };
}

function conditionalInputProof(): Proof {
  return proofForOutput(
    OutputData.createSingleData(10, CONDITIONAL_KEYSET_ID, "conditional-import-input", 27n),
  );
}

function conditionalWallet(inputProof: Proof): BrowserDurableWalletReceiveWallet {
  const conditionalKeyset = Keyset.fromMintApi(
    {
      id: CONDITIONAL_KEYSET_ID,
      unit: "msat",
      active: true,
      input_fee_ppk: 100,
      conditional: CONDITIONAL_METADATA,
    },
    {
      id: CONDITIONAL_KEYSET_ID,
      unit: "msat",
      active: true,
      input_fee_ppk: 100,
      keys: CONDITIONAL_KEYS,
      conditional: CONDITIONAL_METADATA,
    },
  );
  const regularPreview = receivePreview();
  const regularWallet = wallet(regularPreview, proofForOutput(regularPreview.keepOutputs![0]!));
  return {
    ...regularWallet,
    prepareConditionalSwap: vi.fn(
      async ({ keysetId, inputs, outputs }: import("@cashu/cashu-ts").ConditionalSwapOptions) => ({
        keysetId: keysetId ?? inputs[0]!.id,
        inputs: inputs as Proof[],
        outputDataByLabel: Object.fromEntries(
          outputs.map((group) => [group.label, group.kind === "custom" ? [...group.data] : []]),
        ),
      }),
    ),
    completeConditionalSwap: vi.fn(async (preview: ConditionalSwapPreview) => ({
      receive: (preview.outputDataByLabel.receive ?? []).map(proofForOutput),
    })),
    checkProofsStates: vi.fn(
      async () => statesForProofs([inputProof], CheckStateEnum.UNSPENT) as never,
    ),
    keyChain: {
      loadConditionalKeyset: vi.fn(async () => conditionalKeyset),
      registerConditionalKeyset: vi.fn(() => conditionalKeyset),
    },
    getKeyset: vi.fn((keysetId?: string) => {
      if (keysetId !== undefined && keysetId !== CONDITIONAL_KEYSET_ID) {
        throw new Error("unexpected conditional receive keyset");
      }
      return conditionalKeyset;
    }),
    mint: {
      restore: vi.fn(async () => ({ outputs: [], signatures: [] })),
    },
  };
}

async function markConditionalCounterReady(database: BitcasterDB): Promise<void> {
  await database.walletCounterAssociations.put({
    scopeId: browserWalletScope(seed).scopeId,
    normalizedMint: MINT,
    unit: "msat",
    keysetId: CONDITIONAL_KEYSET_ID,
    recoveryComplete: true,
  });
}

function admittedBearerTransfer(scopeId: string): DurableOutgoingCashuTransfer {
  const sendOutput = OutputData.createSingleDeterministicData(1, seed, 20, KEYSET_ID);
  const prepared = createDurableOutgoingCashuTransfer({
    transferId: "bearer-withdrawal:1",
    walletScopeId: scopeId,
    requestedAmount: "1",
    walletSendOperation: serializeDurableWalletSendOperation({
      operationId: "wallet-send:bearer-withdrawal:1",
      mintUrl: MINT,
      unit: "msat",
      preview: {
        amount: Amount.from(1),
        fees: Amount.zero(),
        keysetId: KEYSET_ID,
        inputs: [
          {
            id: KEYSET_ID,
            amount: Amount.from(1),
            secret: "withdrawal-input",
            C: "02" + "1".repeat(64),
          },
        ],
        sendOutputs: [sendOutput],
        keepOutputs: [],
        unselectedProofs: [],
      },
    }),
    deliveryIntent: {
      policy: "bearer-spend-classification",
      tokenBytesLimit: 4_096,
      tokenProofLimit: 1,
    },
    dueAtMs: 1,
  });
  const proof = proofForOutput(sendOutput);
  const serialized = serializeDurableWalletProof(proof);
  const proofRevision = (entry: { id: string; secret: string; C: string }) => ({
    proofIdentity: deriveDurableCustodyArtifactFingerprint({
      id: entry.id,
      secret: entry.secret,
      C: entry.C,
    }),
    revision: 0,
  });
  return admitDurableOutgoingCashuToken({
    transfer: prepared,
    keepProofs: [],
    sendProofs: [serialized],
    encodedToken: getEncodedTokenV4({ mint: MINT, unit: "msat", proofs: [proof] }),
    custodyRevisions: [
      ...prepared.walletSendOperation.preview.inputs.map(proofRevision),
      proofRevision(serialized),
    ],
    dueAtMs: 2,
  });
}

function bearerReclaimStates(
  outgoing: DurableOutgoingCashuTransfer,
  operation: Awaited<ReturnType<typeof prepareBrowserDurableWalletReceiveOperation>>,
): { prepared: DurableOutgoingCashuTransfer } {
  const Y = deriveDurableWalletProofY(outgoing.token!.proofs[0]!);
  const unspent = [{ Y, state: "UNSPENT" as const }];
  const classified = classifyDurableOutgoingBearerProofStates({
    transfer: outgoing,
    states: unspent,
    dueAtMs: 3,
  }).transfer;
  const prepared = prepareDurableOutgoingCashuReclaim({
    transfer: classified,
    reclaimId: operation.operationId,
    states: unspent,
    dueAtMs: 4,
    walletReceiveOperation: operation,
  });
  return { prepared };
}

function completedBearerReclaim(
  prepared: DurableOutgoingCashuTransfer,
  successor: Proof,
): DurableOutgoingCashuTransfer {
  const { transferId, reclaim } = prepared;
  const { reclaimId, walletReceiveOperationAuthority, proofs } = reclaim!;
  const stored = serializeDurableWalletProof(successor);
  return completeDurableOutgoingCashuReclaim({
    transfer: prepared,
    successorProofs: [successor],
    evidence: {
      transferId,
      reclaimId,
      walletReceiveOperationAuthority,
      successorProofFingerprint: deriveDurableCustodyArtifactFingerprint([stored]),
      custodyRevisions: [...proofs, stored].map(({ id, secret, C }) => ({
        proofIdentity: deriveDurableCustodyArtifactFingerprint({ id, secret, C }),
        revision: 0,
      })),
    },
  });
}

function receivePreviewForProof(
  input: Parameters<typeof hydrateDurableWalletProof>[0],
): SwapPreview {
  return {
    ...receivePreview(21),
    inputs: [hydrateDurableWalletProof(input)],
  } as SwapPreview;
}

function receivePreview(counter = 0, inputSecret = "input-secret"): SwapPreview {
  const output = OutputData.createSingleDeterministicData(1, seed, counter, KEYSET_ID);
  return {
    amount: Amount.from(1),
    fees: Amount.zero(),
    keysetId: KEYSET_ID,
    inputs: [{ id: KEYSET_ID, amount: Amount.from(1), secret: inputSecret, C: "input-C" }],
    sendOutputs: [],
    keepOutputs: [output],
    unselectedProofs: [],
  } as SwapPreview;
}

function outputSecret(preview: SwapPreview): string {
  return new TextDecoder().decode(preview.keepOutputs![0]!.secret);
}

function wallet(
  preview: SwapPreview,
  _proof: Proof,
  counterStart = 0,
): BrowserDurableWalletReceiveWallet {
  const regularKeyset = Keyset.fromMintApi(
    { id: KEYSET_ID, unit: "msat", active: true },
    { id: KEYSET_ID, unit: "msat", active: true, keys: KEYS },
  );
  const result: BrowserDurableWalletReceiveWallet = {
    prepareSwapToReceive: vi.fn(async (_token, options) => {
      const allocation = await receiveDraftFactory.counterSource?.reserve(
        KEYSET_ID,
        preview.keepOutputs!.length,
      );
      const actualStart = allocation?.start ?? counterStart;
      options?.onCountersReserved?.({
        keysetId: KEYSET_ID,
        start: actualStart,
        count: preview.keepOutputs!.length,
        next: actualStart + preview.keepOutputs!.length,
      });
      receiveDraftFactory.reservedRanges.push({
        start: actualStart,
        count: preview.keepOutputs!.length,
      });
      const outputs = preview.keepOutputs!.map((output, index) =>
        OutputData.createSingleDeterministicData(
          output.blindedMessage.amount,
          seed,
          actualStart + index,
          KEYSET_ID,
        ),
      );
      await receiveDraftFactory.afterPrepare?.();
      return { ...preview, keepOutputs: outputs };
    }),
    completeSwap: vi.fn(async (prepared) => ({
      keep: [proofForOutput(prepared.keepOutputs![0]!)],
      send: [],
    })),
    checkProofsStates: vi.fn(),
    mint: {
      restore: vi.fn(
        async ({ outputs }: { outputs: Array<{ amount: Amount; id: string; B_: string }> }) => ({
          outputs,
          signatures: outputs.map((output) => signatureForRestoredOutput(output)),
        }),
      ),
    },
    getKeyset: vi.fn(() => regularKeyset),
  };
  receiveDraftFactory.wallet = result;
  return result;
}

function signatureForRestoredOutput(output: { amount: Amount; id: string; B_: string }) {
  const point = pointFromHex(output.B_);
  const privateKey = mintDenominationPrivateKey(PRIVATE_KEY, output.amount.toString());
  const signature = createBlindSignature(point, privateKey, output.id);
  const dleq = createDLEQProof(point, privateKey);
  return {
    id: output.id,
    amount: output.amount,
    C_: signature.C_.toHex(true),
    dleq: { e: bytesToHex(dleq.e), s: bytesToHex(dleq.s) },
  };
}

function signatureForOutput(output: OutputData) {
  const signature = createBlindSignature(
    pointFromHex(output.blindedMessage.B_),
    mintDenominationPrivateKey(PRIVATE_KEY, output.blindedMessage.amount.toString()),
    output.blindedMessage.id,
  );
  const dleq = createDLEQProof(
    pointFromHex(output.blindedMessage.B_),
    mintDenominationPrivateKey(PRIVATE_KEY, output.blindedMessage.amount.toString()),
  );
  return {
    id: output.blindedMessage.id,
    amount: output.blindedMessage.amount,
    C_: signature.C_.toHex(true),
    dleq: { e: bytesToHex(dleq.e), s: bytesToHex(dleq.s) },
  };
}

function proofForOutput(output: OutputData): Proof {
  return output.toProof(signatureForOutput(output), {
    id: output.blindedMessage.id,
    keys: output.blindedMessage.id === CONDITIONAL_KEYSET_ID ? CONDITIONAL_KEYS : KEYS,
  });
}

function statesFor(preview: SwapPreview, state: CheckStateEnum | "UNKNOWN") {
  return statesForProofs(preview.inputs, state);
}

function statesForProofs(proofs: readonly Proof[], state: CheckStateEnum | "UNKNOWN") {
  return proofs.map((proof) => ({
    Y: hashToCurve(new TextEncoder().encode(proof.secret)).toHex(true),
    state,
    witness: null,
  }));
}
vi.mock("../browserCtfRangeOrderOutputCheck", () => ({
  browserSeedCounterRestoreClient: () => ({ restore: async () => ({ outputs: [] }) }),
}));
