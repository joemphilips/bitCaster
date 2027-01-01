import { signedFirst } from "./interruptedRecovery";
// @vitest-environment node
import en from "@/i18n/locales/en.json";
import "fake-indexeddb/auto";
import { createTestLockManager } from "@/test/webLocks";
import { orderPreparationLock } from "../browserCtfRangeOrderCoordinator";
import { admitBrowserReceivedProofs } from "../browserCustodyProofReceive";
import {
  createCtfRangePreparationIntent,
  createCounterCtfRangePreparation,
} from "@bitcaster/client-sdk/ctfRangeOrderCounterPreparation";
import {
  mintDenominationKeys,
  mintDenominationPrivateKey,
} from "../../../../bitcaster-client-sdk/test/support/mintDenominationKeys.ts";
import {
  numericMint,
  numericRegistration,
  numericPreviewRequest,
  pricedNumericPreview,
  NUMERIC_D,
  NUMERIC_KEYSET_KEYS,
  NUMERIC_CONDITION_ID,
  HI_KEYSET_ID,
  LO_KEYSET_ID,
} from "../../../../bitcaster-client-sdk/test/support/numericMarketFixture";
import { loadCtfRangeMintMetadata } from "@bitcaster/client-sdk/ctfRangeMintMetadata";
import { buildNumericTradeTicket } from "@bitcaster/client-sdk/tradeTicket";

import Dexie from "dexie";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { bytesToHex } from "@noble/curves/utils.js";
import * as cashu from "@cashu/cashu-ts";
import {
  Amount,
  HttpResponseError,
  MintOperationError,
  NetworkError,
  RateLimitError,
  createBlindSignature,
  createDLEQProof,
  deriveConditionalKeysetId,
  deriveKeysetId,
  hashToCurve,
  OutputData,
  pointFromHex,
  selectCtfRangeAmounts,
  type ConditionalSwapPreview,
  type Proof,
  type ProofState,
  type SerializedBlindedMessage,
  type SerializedBlindedSignature,
  type SwapPreview,
} from "@cashu/cashu-ts";
import { createSpeculativeCounterTranscript } from "@bitcaster/client-sdk/speculativeCounterTranscript";
import { deserializeDurableCustodyOutput } from "@bitcaster/client-sdk/durableCustodyProofOperation";
import { amountToNumber } from "@bitcaster/client-sdk/proofSelection";
import {
  CtfRangeRecoveryTransportError,
  restoreDurableCtfRangeRefundOutputs,
} from "@bitcaster/client-sdk/ctfRangeRecoveryTransport";
import { deserializeOutputGroups, type restoreOutputGroups } from "@bitcaster/client-sdk/ctfSplit";
import {
  deriveDurableCustodyScopeId,
  deriveDurableCustodyOperationId,
  deriveDurableCustodyWalletId,
} from "@bitcaster/client-sdk/durableCustody";
import { deriveDurableCustodyProofId } from "@bitcaster/client-sdk/durableCustody";
import { claimScopeForEndedPage } from "@/test/endedPageCustodyOwner";
import {
  createEncryptedWalletBackupV2AssetIdentity,
  encryptedWalletBackupV2LocalAssetKey,
} from "@bitcaster/client-sdk";
import { deriveDurableWalletProofSecret } from "@bitcaster/client-sdk/durableWalletProofDerivationLocator";
import {
  buildDurableCtfRangeRecoveryQuery,
  createDeterministicDurableCtfRangeRefundOutputsWithLocators,
  createDurableCtfRangeRefundOperation,
  prepareDurableSeedDerivedCtfRangeRefund,
  deriveDurableCtfRangeRefundRequestFingerprint,
  deriveDurableCtfRangeFeeBounds,
  createDurableCtfRangeResultEnvelope,
  deriveDurableCtfRangeRefundOperationId,
  deriveRootCtfOutcomeCollectionId,
  type DurableCtfRangeAllManifestRecovery,
  type DurableCtfRangeOperation,
} from "@bitcaster/client-sdk/durableCtfRangeOperation";
import {
  buildPersistedCtfRangeOrderPreparation,
  createCtfRangeOrderPreparationKeysetResolver,
  planPersistedCtfRangeOrderAuthorization,
  decodeCtfRangeOrderPreparationFromRecord,
  type CtfRangeOrderRequest,
  type PersistedCtfRangeOrderPreparation,
} from "@bitcaster/client-sdk/ctfRangeOrderProtocol";
import {
  encodeCtfRangeOrderFeeConsentArtifact,
  type CtfRangeOrderPreparationRecord,
} from "@bitcaster/client-sdk/ctfRangeOrderJournal";
import { composeCtfRangeOrderFeeFacts } from "@bitcaster/client-sdk/ctfRangeOrderFeeComposition";
import {
  decodeSettlementCapabilityArtifactBytes,
  deriveSettlementCapabilityArtifactDigest,
  encodeSettlementCapabilityArtifact,
} from "@bitcaster/client-sdk/settlementCapabilityArtifact";
import {
  BitcasterEngineClient,
  decodeOrderStatusResponse,
  EngineClientError,
  OrderQuoteRefreshWaitStopped,
  type CreateSettlementCapabilityRequest,
  type OrderStatusResponse,
  type SettlementCapabilityResponse,
  type SettlementCapabilityResultResponse,
  type OrderLookupResponse,
  type SubmitOrderRequest,
  type SubmitOrderResponse,
  type SubmitOrderOptions,
} from "@bitcaster/client-sdk/engineClient";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  BROWSER_RANGE_REFUND_CLOCK_MARGIN_MS,
  BrowserCtfRangeOrderCoordinator,
  readBrowserRangeResult,
  BrowserCtfRangeOrderError,
  buildBrowserCtfRangeOrderPreparation,
  type BrowserCtfRangeEngine,
  type BrowserCtfRangeOrderCoordinatorDependencies,
} from "../browserCtfRangeOrderCoordinator";
import { hasFundsMovingOrder, hasPendingWalletWork } from "../browserRecoveryIndex";
import {
  BROWSER_CTF_RANGE_RECOVERY_REFUSAL_LIMIT,
  BrowserCtfRangeRecoverySchedule,
} from "../browserCtfRangeRecoverySchedule";
import { buildBrowserRangeOrderRequest } from "../browserCtfRangeOrderSubmission";
import { reserveCheckedBrowserCtfRangePreparation } from "../browserCtfRangeOrderOutputCheck";
import { browserWalletDatabaseName } from "../browserWalletProfile";
import { readBrowserTradeRecoveryObservation } from "../browserTradeRecoveryObservation";
import {
  BrowserWalletCounterDexieStore,
  BrowserWalletCounterSource,
} from "../../stores/browser-wallet-counter-db";
import {
  browserRangeJournalIdentity,
  browserRangeOperationFromSnapshot,
  browserSourceOperationFromSnapshot,
  browserCustodySelection,
  browserWalletScope,
  decodeBrowserPersistedSourceResult,
} from "../browserCtfRangeOrderSource";
import {
  createBrowserCustodyProofRow,
  BrowserDurableCustodyAdapter,
} from "../../stores/durable-custody-db";
import {
  insertCtfRangePreparation,
  readCtfRangePreparation,
  readCtfRangePreparationConsolidations,
} from "../../stores/ctf-range-order-db";
import {
  BitcasterDB,
  getBoundedCanonicalRangeProofsForKeyset,
  getBoundedCanonicalRegularProofs,
  type StoredProof,
} from "../../stores/proof-db";
import type { BrowserProofBackupAuthorityRow } from "../../stores/browser-proof-backup-authority";
import {
  createBrowserProofBackupAuthorityRow,
  createBrowserCompletedProofRemovalMarkerRow,
  requireBrowserLiveProofBackupAuthorityTableRow,
} from "../../stores/browser-proof-backup-authority";

const CONDITION_ID = "ab".repeat(32);
const OUTCOME_COLLECTION = "YES";
const COMPLEMENT_COLLECTION = "NO";
const COORDINATOR_PUBLIC_KEY = "f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9";
const MINT_PRIVATE_KEY = Uint8Array.from([...new Uint8Array(31), 1]);
const MINT_PUBLIC_KEY = bytesToHex(secp256k1.getPublicKey(MINT_PRIVATE_KEY, true));
const KEYS = mintDenominationKeys(
  MINT_PRIVATE_KEY,
  Array.from({ length: 12 }, (_, index) => (1 << index).toString()),
);
const INPUT_FEE_PPK = 100;
const FINAL_EXPIRY = 1_000;
const MINT_URL = "https://mint.example";

function requireLiveProofBackupAuthority(
  value: unknown,
  key: readonly [string, string],
): BrowserProofBackupAuthorityRow {
  const authority = requireBrowserLiveProofBackupAuthorityTableRow(value, key);
  if (authority === undefined) throw new Error("test live proof backup authority is missing");
  return authority;
}

const OUTCOME_COLLECTION_ID = deriveRootCtfOutcomeCollectionId({
  conditionId: CONDITION_ID,
  outcomeCollection: OUTCOME_COLLECTION,
});
const COMPLEMENT_COLLECTION_ID = deriveRootCtfOutcomeCollectionId({
  conditionId: CONDITION_ID,
  outcomeCollection: COMPLEMENT_COLLECTION,
});
const REGULAR_KEYSET_ID = deriveKeysetId(KEYS, {
  unit: "msat",
  input_fee_ppk: INPUT_FEE_PPK,
  expiry: FINAL_EXPIRY,
  versionByte: 1,
});
const COMPLEMENT_KEYSET_ID = deriveConditionalKeysetId({
  keys: KEYS,
  unit: "msat",
  input_fee_ppk: INPUT_FEE_PPK,
  final_expiry: FINAL_EXPIRY,
  conditionId: CONDITION_ID,
  outcomeCollectionId: COMPLEMENT_COLLECTION_ID,
});
const SEED = new Uint8Array(64).fill(7);
const openDatabases: BitcasterDB[] = [];
let fixtureNow = 20_000;
beforeEach(() => {
  fixtureNow = 20_000;

  // Replaying a journal repeatedly re-blinds the same manifest and unblinds
  // the same signatures. Run the real checks once per distinct input per test.
  const commitments = new Map<string, string>();
  const commit = cashu.computeCtfManifestCommitment;
  vi.spyOn(cashu, "computeCtfManifestCommitment").mockImplementation((entries) => {
    const key = JSON.stringify(entries);
    const commitment = commitments.get(key) ?? commit(entries);
    commitments.set(key, commitment);
    return commitment;
  });

  const outputs = new Map<string, OutputData>();
  const deserialize = OutputData.deserialize;
  vi.spyOn(OutputData, "deserialize").mockImplementation((serialized) => {
    const key = JSON.stringify(serialized);
    const output = outputs.get(key) ?? deserialize(serialized);
    outputs.set(key, output);
    return new OutputData(
      { ...output.blindedMessage },
      output.blindingFactor,
      output.secret.slice(),
      output.ephemeralE,
    );
  });

  const proofs = new Map<string, Proof>();
  const toProof = OutputData.prototype.toProof;
  vi.spyOn(OutputData.prototype, "toProof").mockImplementation(function (
    this: OutputData,
    sig,
    keyset,
  ) {
    const key = JSON.stringify([OutputData.serialize(this), sig, keyset]);
    const proof = proofs.get(key) ?? toProof.call(this, sig, keyset);
    proofs.set(key, proof);
    return { ...proof, ...(proof.dleq && { dleq: { ...proof.dleq } }) };
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await closeDatabases();
});

async function closeDatabases() {
  for (const database of openDatabases.splice(0)) {
    database.close();
    await database.delete();
  }
}

describe("browser CTF range order coordinator", () => {
  it.each(["source", "consolidation"] as const)(
    "atomically rolls back %s counters with journal failures",
    async (family) => {
      const preparation = persistedPreparation(`atomic-${family}`);
      const inputs =
        family === "source"
          ? [sourceProof(preparation.offerKeyset.id, 16)]
          : ["a", "b", "c"].map((id) => sourceProof(preparation.offerKeyset.id, 2, id));
      const database = createDatabase(inputs.map((proof) => storedSourceProof(proof)));
      const engine = engineMock();
      let mintCalls = 0;
      let fault: "counter-written" | "journal-bound" | undefined = "counter-written";
      const coordinator = createCoordinator(
        database,
        sourceWallet({
          onComplete: async () => {
            mintCalls++;
          },
        }),
        engine,
        {
          injectSourcePreparationFault: (phase) => {
            if (phase === fault) throw new Error("test preparation fault");
          },
        },
      );
      const perform = () =>
        family === "source"
          ? coordinator.prepareAndSubmit({ seed: SEED, preparation, candidates: inputs })
          : coordinator.consolidateRound({
              seed: SEED,
              preparation,
              inputs,
              round: 0,
              plannedRound: { inputs: ["2", "2", "2"], outputs: ["4", "1"], fee: "1" },
              consentedFeeFacts: coordinatorFeeFacts(preparation),
            });
      for (const phase of ["counter-written", "journal-bound"] as const) {
        fault = phase;
        await expect(perform()).rejects.toMatchObject({ code: "custody-commit-failed" });
        expect(
          (await database.walletCounterCursors.get([walletScopeId(), preparation.offerKeyset.id]))
            ?.next,
        ).toBe(0);
        expect(await database.custodyOperations.count()).toBe(0);
        expect(await database.ctfRangePreparations.count()).toBe(0);
        expect(await database.ctfRangePreparationConsolidations.count()).toBe(0);
        expect(await database.custodyReservations.count()).toBe(0);
        expect(mintCalls).toBe(0);
      }
      fault = undefined;
      await perform();
      expect(
        (await database.walletCounterCursors.get([walletScopeId(), preparation.offerKeyset.id]))!
          .next,
      ).toBeGreaterThan(0);
      expect(mintCalls).toBe(1);
    },
  );

  it.each(["source", "consolidation"] as const)(
    "reconciles a lost %s commit and reuses exact saved counters",
    async (family) => {
      const preparation = persistedPreparation(`lost-atomic-${family}`);
      const inputs =
        family === "source"
          ? [sourceProof(preparation.offerKeyset.id, 16)]
          : ["a", "b", "c"].map((id) => sourceProof(preparation.offerKeyset.id, 2, id));
      const database = createDatabase(inputs.map((proof) => storedSourceProof(proof)));
      let drafts = 0;
      let mintCalls = 0;
      const coordinator = createCoordinator(
        database,
        sourceWallet({
          onComplete: async () => {
            mintCalls++;
          },
        }),
        engineMock(),
        {
          observeSourcePrepared: async () => {
            drafts++;
          },
          injectSourcePreparationFault: (phase) => {
            if (phase === "after-commit") throw new Error("lost commit reply");
          },
        },
      );
      const perform = () =>
        family === "source"
          ? coordinator.prepareAndSubmit({ seed: SEED, preparation, candidates: inputs })
          : coordinator.consolidateRound({
              seed: SEED,
              preparation,
              inputs,
              round: 0,
              plannedRound: { inputs: ["2", "2", "2"], outputs: ["4", "1"], fee: "1" },
              consentedFeeFacts: coordinatorFeeFacts(preparation),
            });
      await perform();
      const counters = await database.walletCounterCursors.toArray();
      if (family === "source")
        // The record left prepared, so a second submit never sends the order again.
        await expect(perform()).rejects.toMatchObject({ code: "order-submission-uncertain" });
      else await perform();
      expect(await database.walletCounterCursors.toArray()).toEqual(counters);
      expect(drafts).toBe(1);
      expect(mintCalls).toBe(1);
    },
  );

  it("rolls back the first mixed-source keyset on second-keyset conflict and rebuilds exact outputs", async () => {
    const preparation = persistedPreparation("atomic-mixed-counter", "FOK", { side: "Sell" });
    const held = [1024].map((amount, index) =>
      sourceProof(preparation.offerKeyset.id, amount, `mixed-${index}`),
    );
    const cash = sourceProof(preparation.receiveKeyset.id, 2, "mixed-cash");
    const database = createDatabase([
      ...held.map((proof) =>
        storedSourceProof(proof, { conditionId: CONDITION_ID, outcomeCollection: "YES" }),
      ),
      storedSourceProof(cash),
    ]);
    const drafts: Array<
      NonNullable<BrowserCtfRangeOrderCoordinatorDependencies["observeSourcePrepared"]> extends (
        draft: infer T,
      ) => unknown
        ? T
        : never
    > = [];
    let mintCalls = 0;
    const coordinator = createCoordinator(database, sourceWallet(), engineMock(), {
      observeSourcePrepared: async (draft) => {
        drafts.push(draft);
        expect(draft.changes).toHaveLength(2);
        const first = draft.changes[0]!;
        expect(
          (await database.walletCounterCursors.get([walletScopeId(), first.keysetId]))?.next,
        ).toBe(0);
        if (drafts.length === 1) {
          const second = draft.changes[1]!;
          const counters = new BrowserWalletCounterDexieStore({
            database,
            scopeId: walletScopeId(),
          });
          await counters.reserveInContext(
            { mintUrl: MINT_URL, unit: "msat" },
            second.keysetId,
            7,
            true,
          );
        }
      },
      executeSourceConvert: async (_mintUrl, request) => {
        mintCalls++;
        return {
          signatures: Object.fromEntries(
            Object.entries(request.outputs).map(([group, outputs]) => [
              group,
              outputs.map(signBlindedMessage),
            ]),
          ),
        };
      },
    });
    const fees = {
      ...coordinatorFeeFacts(preparation),
      sourceMode: "mixed-source-ctf-convert" as const,
      sourcePreparationAsset: { kind: "regular", unit: "msat" } as const,
      sourcePreparationFeeSubunits: "1",
    };
    await coordinator.prepareAndSubmit({
      seed: SEED,
      preparation,
      candidates: held,
      collateralCandidates: [cash],
      maxOutputs: 64,
      consentedFeeFacts: fees,
      currentFeeFacts: fees,
    });
    expect(drafts).toHaveLength(2);
    expect(drafts[1]!.changes[1]!.expectedNextCounter).toBe(7);
    const snapshot = await new BrowserDurableCustodyAdapter(database).readOperationSnapshot(
      walletScope(),
      sourceCustodyOperationId(preparation.sourceOperationId),
    );
    const saved = browserSourceOperationFromSnapshot(snapshot!.record, snapshot!.artifacts);
    expect(JSON.stringify(saved.outputs) === JSON.stringify(drafts[1]!.operation.outputs)).toBe(
      true,
    );
    expect(JSON.stringify(saved.outputs) === JSON.stringify(drafts[0]!.operation.outputs)).toBe(
      false,
    );
    expect(mintCalls).toBe(1);
    for (const change of drafts[1]!.changes)
      expect(
        (await database.walletCounterCursors.get([walletScopeId(), change.keysetId]))?.next,
      ).toBe(change.nextCounter);
  });

  it.each(["confirmed", "lost response", "missing cash", "missing holding", "output limit"])(
    "keeps full-share mixed preparation assets separate after %s",
    async (outcome) => {
      const preparation = persistedPreparation("range-mixed-full-exit", "FOK", { side: "Sell" });
      const held = [512, 256, 128, 64, 32, 8].map((amount) =>
        sourceProof(preparation.offerKeyset.id, amount, `held-${amount}`),
      );
      const cash = sourceProof(preparation.receiveKeyset.id, 4, "preparation-cash");
      let database = createDatabase([
        ...held.map((proof) =>
          storedSourceProof(proof, { conditionId: CONDITION_ID, outcomeCollection: "YES" }),
        ),
        storedSourceProof(cash),
      ]);
      const engine = engineMock();
      let conversions = 0;
      const coordinator = createCoordinator(database, sourceWallet(), engine, {
        executeSourceConvert: async (_mintUrl, request) => {
          conversions += 1;
          expect(request.inputs.YES?.length).toBe(6);
          expect(request.inputs["*"]?.length).toBe(1);
          if (outcome === "lost response") throw new Error("mint response lost");
          return {
            signatures: Object.fromEntries(
              Object.entries(request.outputs).map(([group, outputs]) => [
                group,
                outputs.map(signBlindedMessage),
              ]),
            ),
          };
        },
      });
      const fees = {
        ...coordinatorFeeFacts(preparation),
        sourceMode: "mixed-source-ctf-convert" as const,
        sourcePreparationAsset: { kind: "regular", unit: "msat" } as const,
      };
      const submitting = coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: outcome === "missing holding" ? [] : held,
        collateralCandidates: outcome === "missing cash" ? [] : [cash],
        maxOutputs: outcome === "output limit" ? 7 : 8,
        consentedFeeFacts: fees,
        currentFeeFacts: fees,
      });
      if (
        outcome === "missing cash" ||
        outcome === "missing holding" ||
        outcome === "output limit"
      ) {
        await expect(submitting).rejects.toMatchObject({ code: "source-preparation-failed" });
        expect(conversions).toBe(0);
        expect(engine.submitCalls).toBe(0);
        expect(await database.custodyOperations.count()).toBe(0);
        expect(
          (await database.proofs.toArray()).every(({ reservedBy }) => reservedBy === undefined),
        ).toBe(true);
        return;
      }
      if (outcome === "confirmed") {
        await expect(submitting).resolves.toMatchObject(submitResponse());
      } else {
        await expect(submitting).rejects.toMatchObject({ code: "mint-source-uncertain" });
        const name = database.name;
        database.close();
        database = createDatabase([], name);
        const restarted = createCoordinator(
          database,
          sourceWallet({ inputState: "SPENT" }),
          engine,
          { restoreOutputs: restoreSignedOutputGroups },
        );
        const recovered = await restarted.recoverPage({ seed: SEED, limit: 8 });
        expect(recovered.pending).toMatchObject([
          { operationId: preparation.operationId, code: "recovery-pending" },
        ]);
      }
      expect(conversions).toBe(1);
      expect(engine.submitCalls).toBe(outcome === "confirmed" ? 1 : 0);
      const rows = await database.proofs.toArray();
      expect(
        rows.some(({ secret }) => [...held, cash].some((input) => input.secret === secret)),
      ).toBe(false);
      const conditional = rows.filter(({ conditionId }) => conditionId === CONDITION_ID);
      expect(conditional.reduce((total, row) => total + row.amount, 0)).toBe(1000);
      expect(conditional.every(({ reservedBy }) => reservedBy !== undefined)).toBe(true);
      const regular = rows.filter(({ conditionId }) => conditionId === undefined);
      expect(regular.reduce((total, row) => total + row.amount, 0)).toBe(3);
      expect(regular.every(({ reservedBy }) => reservedBy === undefined)).toBe(true);
    },
  );

  // The mint observes at 20 and advertises a 86,400-second ceiling, far above
  // five minutes. The SDK subtracts a 300-second refund margin from the
  // earlier of that ceiling and the conditional keyset final expiry.
  it.each([
    { conditionalFinalExpiry: null, expectedExpiry: 100 + 300 },
    { conditionalFinalExpiry: 500, expectedExpiry: 500 - 300 },
  ])(
    "caps a browser FOK authorization at now + 300 seconds (conditional final expiry $conditionalFinalExpiry)",
    ({ conditionalFinalExpiry, expectedExpiry }) => {
      const reviewed = reviewedMintFacts(conditionalFinalExpiry);

      const preparation = buildBrowserCtfRangeOrderPreparation({
        request: rangeRequest("FOK"),
        policy: { coordinatorPubkey: COORDINATOR_PUBLIC_KEY },
        mintFacts: {
          ...reviewed,
          observation: { ...reviewed.observation, maxExpirySeconds: 86_400 },
        },
        market: {
          outcomes: [
            { id: "yes-id", label: "YES" },
            { id: "no-id", label: "NO" },
          ],
        },
        nowUnixSeconds: 100,
        randomId: sequentialId("range-browser-lifetime", "range-browser-lifetime:authorization"),
      });

      expect(preparation.expiry).toBe(expectedExpiry);
    },
  );

  it("accepts a conditional keyset without final expiry", async () => {
    const preparation = persistedPreparation(
      "range-missing-final-expiry",
      "FOK",
      {},
      reviewedMintFacts(null),
    );
    expect(preparation.expiry).toBe(720);
    let mintCalls = 0;
    const engine = engineMock();
    const database = createDatabase([storedSourceProof(sourceProof(preparation.offerKeyset.id))]);
    const coordinator = createCoordinator(
      database,
      sourceWallet({
        onComplete: async () => {
          mintCalls += 1;
        },
      }),
      engine,
    );

    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id)],
      }),
    ).resolves.toMatchObject(submitResponse());

    expect(mintCalls).toBe(1);
    expect(await database.custodyOperations.count()).toBeGreaterThan(0);
  });

  it.each([false, true])("consolidates a fragmented page, stale=%s", async (stale) => {
    const preparation = persistedPreparation("range-consolidation");
    const inputs = [
      sourceProof(preparation.offerKeyset.id, 2, "fragment-a"),
      sourceProof(preparation.offerKeyset.id, 2, "fragment-b"),
      sourceProof(preparation.offerKeyset.id, 2, "fragment-c"),
    ];
    const database = createDatabase(inputs.map((proof) => storedSourceProof(proof)));
    const contexts: [string, string, string][] = [];
    const coordinator = createCoordinator(database, sourceWallet(), engineMock(), {
      observeSourcePrepared: async ({ operation }) => {
        contexts.push([walletScopeId(), operation.mintUrl, "msat"]);
      },
    });

    if (stale) await signedFirst(database);
    await coordinator.consolidateRound({
      seed: SEED,
      preparation,
      round: 0,
      inputs,
      plannedRound: { inputs: ["2", "2", "2"], outputs: ["4", "1"], fee: "1" },
      consentedFeeFacts: coordinatorFeeFacts(preparation),
    });

    expect((await database.walletCounterCursors.toArray())[0]?.next).toBe(stale ? 153 : 2);
    const retainedOperationKey = `${preparation.sourceOperationId}:consolidation:0`;
    const operationId = consolidationCustodyOperationId(retainedOperationKey);
    expect(await database.proofOperations.get(retainedOperationKey)).toBeUndefined();
    expect(
      await readCtfRangePreparationConsolidations(
        walletScopeId(),
        preparation.operationId,
        database,
      ),
    ).toEqual([
      expect.objectContaining({
        round: 0,
        operationId,
        reservationId: operationId,
      }),
    ]);
    expect(
      (await database.proofs.toArray())
        .map(({ amount }) => amountToNumber(amount))
        .sort((left, right) => right - left),
    ).toEqual([4, 1]);
    const custodyProofs = await database.custodyProofs.toArray();
    expect(custodyProofs.filter(({ selectability }) => selectability === "spent")).toHaveLength(3);
    expect(
      custodyProofs.filter(({ selectability }) => selectability === "selectable"),
    ).toHaveLength(2);
    const backupAuthorities = await database.custodyProofBackupAuthorities.toArray();
    expect(
      backupAuthorities
        .map((row) => requireLiveProofBackupAuthority(row, [row.scopeId, row.proofId]))
        .filter(({ proofState }) => proofState === "selectable")
        .every(({ derivationLocator }) => derivationLocator?.kind === "nut13"),
    ).toBe(true);
    expect(contexts).toEqual([
      [walletScopeId(), preparation.mintUrl, preparation.offerKeyset.unit],
    ]);
  });

  it("fails closed and preserves a completed-removal marker before consolidation commit", async () => {
    const preparation = persistedPreparation("range-consolidation-completed-removal");
    const inputs = [
      sourceProof(preparation.offerKeyset.id, 2, "fragment-a"),
      sourceProof(preparation.offerKeyset.id, 2, "fragment-b"),
      sourceProof(preparation.offerKeyset.id, 2, "fragment-c"),
    ];
    const database = createDatabase(inputs.map((proof) => storedSourceProof(proof)));
    let marker: ReturnType<typeof createBrowserCompletedProofRemovalMarkerRow> | undefined;
    const authorityTable = database.custodyProofBackupAuthorities;
    const originalBulkGet = authorityTable.bulkGet.bind(authorityTable);
    vi.spyOn(authorityTable, "bulkGet").mockImplementation((keys) => {
      return Dexie.Promise.resolve(database.custodyOperations.toArray()).then((operations) => {
        if (
          marker !== undefined ||
          !operations.some((row) => row.record.operation.result.state === "verified-staged")
        )
          return originalBulkGet(keys);
        return Dexie.Promise.resolve(database.custodyProofs.toArray()).then((rows) => {
          const target = rows.find(({ selectability }) => selectability === "locked");
          if (target === undefined) throw new Error("test locked consolidation proof is missing");
          marker = completedRemovalMarkerForProof(target);
          return Dexie.Promise.resolve(authorityTable.put(marker)).then(() =>
            originalBulkGet(keys),
          );
        });
      });
    });
    const coordinator = createCoordinator(database, sourceWallet(), engineMock());

    await expect(
      coordinator.consolidateRound({
        seed: SEED,
        preparation,
        round: 0,
        inputs,
        plannedRound: { inputs: ["2", "2", "2"], outputs: ["4", "1"], fee: "1" },
        consentedFeeFacts: coordinatorFeeFacts(preparation),
      }),
    ).rejects.toThrow("browser CTF consolidation encountered a completed-removal marker");

    expect(marker).toBeDefined();
    expect(await authorityTable.get([marker!.scopeId, marker!.proofId])).toEqual(marker);
    expect(
      (await database.custodyOperations.toArray()).some(
        ({ record }) => record.operation.result.state === "verified-staged",
      ),
    ).toBe(true);
    expect(
      (await database.custodyProofs.toArray()).every(
        ({ selectability }) => selectability === "locked",
      ),
    ).toBe(true);
  });

  it("uses canonical successors as the exact inputs of the next consolidation round", async () => {
    const preparation = persistedPreparation("range-consolidation-chain");
    const consentedFeeFacts = {
      ...coordinatorFeeFacts(preparation),
      consolidationFeeSubunits: "2",
    };
    const inputs = [
      sourceProof(preparation.offerKeyset.id, 2, "fragment-a"),
      sourceProof(preparation.offerKeyset.id, 2, "fragment-b"),
      sourceProof(preparation.offerKeyset.id, 2, "fragment-c"),
    ];
    const database = createDatabase(inputs.map((proof) => storedSourceProof(proof)));
    const coordinator = createCoordinator(database, sourceWallet(), engineMock(), {});

    await coordinator.consolidateRound({
      seed: SEED,
      preparation,
      round: 0,
      inputs,
      plannedRound: { inputs: ["2", "2", "2"], outputs: ["4", "1"], fee: "1" },
      consentedFeeFacts,
    });
    const firstSuccessors = await getBoundedCanonicalRangeProofsForKeyset(
      preparation.mintUrl,
      {
        scopeId: walletScopeId(),
        unit: "msat",
        keysetId: preparation.offerKeyset.id,
        asset: { kind: "regular" },
      },
      database,
    );
    await coordinator.consolidateRound({
      seed: SEED,
      preparation,
      round: 1,
      inputs: firstSuccessors,
      plannedRound: { inputs: ["4", "1"], outputs: ["4"], fee: "1" },
      consentedFeeFacts,
    });

    const rows = await database.custodyProofs.toArray();
    expect(rows.filter(({ selectability }) => selectability === "spent")).toHaveLength(5);
    expect(rows.filter(({ selectability }) => selectability === "selectable")).toHaveLength(1);
    const finalProofs = await getBoundedCanonicalRangeProofsForKeyset(
      preparation.mintUrl,
      {
        scopeId: walletScopeId(),
        unit: "msat",
        keysetId: preparation.offerKeyset.id,
        asset: { kind: "regular" },
      },
      database,
    );
    expect(finalProofs.map(({ amount }) => amountToNumber(amount))).toEqual([4]);
    const journal = await readCtfRangePreparation(
      walletScopeId(),
      preparation.operationId,
      database,
    );
    expect(journal?.feeConsentBytes && bytesToHex(sha256(journal.feeConsentBytes))).toBe(
      bytesToHex(sha256(encodeCtfRangeOrderFeeConsentArtifact(consentedFeeFacts))),
    );
    const recovered = await createCoordinator(database, sourceWallet(), engineMock()).recoverPage({
      seed: SEED,
      limit: 8,
    });
    expect(recovered.recoveredOperationIds).toEqual([preparation.operationId]);
    const recoveredJournal = await readCtfRangePreparation(
      walletScopeId(),
      preparation.operationId,
      database,
    );
    expect(
      recoveredJournal?.feeConsentBytes && bytesToHex(sha256(recoveredJournal.feeConsentBytes)),
    ).toBe(bytesToHex(sha256(encodeCtfRangeOrderFeeConsentArtifact(consentedFeeFacts))));
  });

  it.each(["quote", "fees"] as const)(
    "refuses changed %s consent before the next consolidation mint call",
    async (change) => {
      const preparation = persistedPreparation("range-immutable-" + change);
      const consentedFeeFacts = {
        ...coordinatorFeeFacts(preparation),
        consolidationFeeSubunits: "2",
      };
      const inputs = [2, 2, 2].map((amount, index) =>
        sourceProof(preparation.offerKeyset.id, amount, "fragment-" + index),
      );
      const database = createDatabase(inputs.map((proof) => storedSourceProof(proof)));
      let mintCalls = 0;
      const coordinator = createCoordinator(
        database,
        sourceWallet({
          onComplete: async () => {
            mintCalls += 1;
          },
        }),
        engineMock(),
        {},
      );
      await coordinator.consolidateRound({
        seed: SEED,
        preparation,
        round: 0,
        inputs,
        plannedRound: { inputs: ["2", "2", "2"], outputs: ["4", "1"], fee: "1" },
        consentedFeeFacts,
      });
      const successors = await getBoundedCanonicalRangeProofsForKeyset(
        preparation.mintUrl,
        {
          scopeId: walletScopeId(),
          unit: "msat",
          keysetId: preparation.offerKeyset.id,
          asset: { kind: "regular" },
        },
        database,
      );
      await expect(
        coordinator.consolidateRound({
          seed: SEED,
          preparation:
            change === "quote"
              ? { ...preparation, request: { ...preparation.request, maxQuotePaymentSubunits: 3 } }
              : preparation,
          round: 1,
          inputs: successors,
          plannedRound: { inputs: ["4", "1"], outputs: ["4"], fee: "1" },
          consentedFeeFacts:
            change === "fees"
              ? { ...consentedFeeFacts, consolidationFeeSubunits: "3" }
              : consentedFeeFacts,
        }),
      ).rejects.toMatchObject({ code: "custody-commit-failed" });
      expect(mintCalls).toBe(1);
      expect(await database.custodyReservations.count()).toBe(0);
      const retained = await readCtfRangePreparation(
        walletScopeId(),
        preparation.operationId,
        database,
      );
      expect(
        retained &&
          decodeCtfRangeOrderPreparationFromRecord(retained).request.maxQuotePaymentSubunits,
      ).toBe(2);
      expect(retained?.feeConsentBytes && bytesToHex(sha256(retained.feeConsentBytes))).toBe(
        bytesToHex(sha256(encodeCtfRangeOrderFeeConsentArtifact(consentedFeeFacts))),
      );
      expect(successors.map(({ amount }) => amountToNumber(amount))).toEqual([4, 1]);
    },
  );

  it("recovers a staged consolidation after canonical admission rolls back", async () => {
    const preparation = persistedPreparation("range-consolidation-rollback");
    const inputs = [
      sourceProof(preparation.offerKeyset.id, 2, "fragment-a"),
      sourceProof(preparation.offerKeyset.id, 2, "fragment-b"),
      sourceProof(preparation.offerKeyset.id, 2, "fragment-c"),
    ];
    const database = createDatabase(inputs.map((proof) => storedSourceProof(proof)));
    let mintCalls = 0;
    const wallet = sourceWallet({
      onComplete: async () => {
        mintCalls += 1;
      },
    });
    const coordinator = createCoordinator(database, wallet, engineMock());
    let injectFailure = true;
    database.proofs.hook("deleting", () => {
      if (!injectFailure) return;
      injectFailure = false;
      throw new Error("injected legacy consolidation replacement failure");
    });

    await expect(
      coordinator.consolidateRound({
        seed: SEED,
        preparation,
        round: 0,
        inputs,
        plannedRound: { inputs: ["2", "2", "2"], outputs: ["4", "1"], fee: "1" },
        consentedFeeFacts: coordinatorFeeFacts(preparation),
      }),
    ).rejects.toMatchObject({ code: "custody-commit-failed" });

    const custodyRows = await database.custodyProofs.toArray();
    expect(custodyRows.filter(({ selectability }) => selectability === "locked")).toHaveLength(3);
    expect(custodyRows.some(({ selectability }) => selectability === "spent")).toBe(false);
    expect(custodyRows.some(({ selectability }) => selectability === "selectable")).toBe(false);
    expect(
      (await database.proofs.toArray()).every(({ reservedBy }) => reservedBy !== undefined),
    ).toBe(true);
    expect(
      await database.proofOperations.get(`${preparation.sourceOperationId}:consolidation:0`),
    ).toBeUndefined();
    expect(mintCalls).toBe(1);

    const restarted = createCoordinator(database, wallet, engineMock());
    await expect(restarted.recoverPage({ seed: SEED, limit: 8 })).resolves.toMatchObject({
      recoveredOperationIds: [preparation.operationId],
      pending: [],
    });

    expect(mintCalls).toBe(1);
    const recoveredCustody = await database.custodyProofs.toArray();
    expect(recoveredCustody.filter(({ selectability }) => selectability === "spent")).toHaveLength(
      3,
    );
    expect(
      recoveredCustody.filter(({ selectability }) => selectability === "selectable"),
    ).toHaveLength(2);
    expect(
      (await database.proofs.toArray())
        .map(({ amount }) => amountToNumber(amount))
        .sort((left, right) => right - left),
    ).toEqual([4, 1]);
    expect(
      (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
        ?.lifecycleState,
    ).toBe("terminal");
  });

  it("restores an exact committed consolidation after local completion is interrupted", async () => {
    const preparation = persistedPreparation("range-consolidation-recovery");
    const inputs = [
      sourceProof(preparation.offerKeyset.id, 2, "fragment-a"),
      sourceProof(preparation.offerKeyset.id, 2, "fragment-b"),
      sourceProof(preparation.offerKeyset.id, 2, "fragment-c"),
    ];
    const database = createDatabase(inputs.map((proof) => storedSourceProof(proof)));
    const interrupted = createCoordinator(
      database,
      sourceWallet({ onComplete: async () => Promise.reject(new Error("local crash")) }),
      engineMock(),
    );

    await expect(
      interrupted.consolidateRound({
        seed: SEED,
        preparation,
        round: 0,
        inputs,
        plannedRound: { inputs: ["2", "2", "2"], outputs: ["4", "1"], fee: "1" },
        consentedFeeFacts: coordinatorFeeFacts(preparation),
      }),
    ).rejects.toMatchObject({ code: "mint-source-uncertain" });

    const incomplete = createCoordinator(
      database,
      sourceWallet({ inputState: "SPENT" }),
      engineMock(),
      { restoreOutputs: async () => ({}) },
    );
    await expect(incomplete.recoverPage({ seed: SEED, limit: 8 })).resolves.toMatchObject({
      recoveredOperationIds: [],
      pending: [expect.objectContaining({ operationId: preparation.operationId })],
    });
    expect(
      await database.proofOperations.get(`${preparation.sourceOperationId}:consolidation:0`),
    ).toBeUndefined();
    expect((await database.proofs.toArray()).filter(({ reservedBy }) => reservedBy).length).toBe(3);

    const recovered = createCoordinator(
      database,
      sourceWallet({ inputState: "SPENT" }),
      engineMock(),
      {
        restoreOutputs: async (_mintUrl, groups) =>
          Object.fromEntries(
            Object.entries(deserializeOutputGroups(groups)).map(([label, outputs]) => [
              label,
              outputs.map(signOutput),
            ]),
          ),
      },
    );
    await expect(recovered.recoverPage({ seed: SEED, limit: 8 })).resolves.toMatchObject({
      recoveredOperationIds: [preparation.operationId],
      pending: [],
    });
    expect(
      (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
        ?.lifecycleState,
    ).toBe("terminal");
    expect(
      (await database.proofs.toArray())
        .map(({ amount }) => amountToNumber(amount))
        .sort((left, right) => right - left),
    ).toEqual([4, 1]);
    const custodyRows = await database.custodyProofs.toArray();
    expect(custodyRows.filter(({ selectability }) => selectability === "spent")).toHaveLength(3);
    expect(custodyRows.filter(({ selectability }) => selectability === "selectable")).toHaveLength(
      2,
    );
  });

  it("persists exact source authority before mint I/O and submits one verified capability", async () => {
    const database = createDatabase();
    const custody = new BrowserDurableCustodyAdapter(database);
    const preparation = persistedPreparation("range-success");
    const scopeId = walletScopeId();
    const calls: string[] = [];
    const wallet = sourceWallet({
      onComplete: async () => {
        calls.push("mint-source");
        const source = await custody.readOperation(
          walletScope(),
          sourceCustodyOperationId(preparation.sourceOperationId),
        );
        expect(source?.operation.state).toBe("transport-attempted");
        expect(
          (await readCtfRangePreparation(scopeId, preparation.operationId, database))
            ?.lifecycleState,
        ).toBe("prepared");
        expect(await database.proofs.get("source-proof")).toMatchObject({
          reservedBy: sourceCustodyOperationId(preparation.sourceOperationId),
        });
      },
    });
    const engine = engineMock({
      onSubmit: async (request) => {
        calls.push("submit");
        expect(request.walletId).toBe(walletScope().walletId);
      },
    });
    const contexts: [string, string, string][] = [];
    const coordinator = createCoordinator(database, wallet, engine, {
      observeSourcePrepared: async ({ operation }) => {
        contexts.push([walletScopeId(), operation.mintUrl, "msat"]);
      },
    });

    const response = await coordinator.prepareAndSubmit({
      seed: SEED,
      preparation,
      candidates: [sourceProof(preparation.offerKeyset.id)],
    });

    expect(response.orderId).toBe("44444444-4444-4444-8444-444444444444");
    // The one-step path sends the capability with the order.
    expect(calls).toEqual(["mint-source", "submit"]);
    expect(contexts).toEqual([
      [walletScopeId(), preparation.mintUrl, preparation.offerKeyset.unit],
    ]);
    expect(
      (
        await custody.readOperation(
          walletScope(),
          sourceCustodyOperationId(preparation.sourceOperationId),
        )
      )?.operation.state,
    ).toBe("reconciled");
    expect(
      (await custody.readOperation(walletScope(), custodyOperationId(preparation.operationId)))
        ?.operation.state,
    ).toBe("dispatch-intent");
    const journal = await readCtfRangePreparation(scopeId, preparation.operationId, database);
    expect(journal?.lifecycleState).toBe("order-submitted");
    expect(journal && decodeCtfRangeOrderPreparationFromRecord(journal).request).toEqual(
      preparation.request,
    );
    expect(journal?.feeConsentBytes && bytesToHex(sha256(journal.feeConsentBytes))).toBe(
      bytesToHex(sha256(encodeCtfRangeOrderFeeConsentArtifact(coordinatorFeeFacts(preparation)))),
    );
    expect(journal?.capability?.artifactDigest).toMatch(/^[0-9a-f]{64}$/);
    const mirroredProofs = await database.proofs.toArray();
    expect(mirroredProofs.some(({ secret }) => secret === "source-proof")).toBe(false);
    expect(mirroredProofs.length).toBeGreaterThan(0);
    expect(
      mirroredProofs.every(
        ({ reservedBy }) => reservedBy === custodyOperationId(preparation.operationId),
      ),
    ).toBe(true);
  });

  it("rejects a changed source fee before persisting or attempting the mint source", async () => {
    const database = createDatabase();
    const preparation = persistedPreparation("range-source-fee-changed");
    const consentedFeeFacts = {
      ...coordinatorFeeFacts(preparation),
      sourcePreparationFeeSubunits: "0",
    };
    const coordinator = createCoordinator(database, sourceWallet(), engineMock());

    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id)],
        consentedFeeFacts,
        paidConsolidationFeeSubunits: "0",
        currentFeeFacts: coordinatorFeeFacts(preparation),
      }),
    ).rejects.toMatchObject({ code: "source-preparation-failed" });

    expect(await database.custodyOperations.count()).toBe(0);
    expect(await database.ctfRangePreparations.count()).toBe(0);
  });

  it("rejects authorization fee facts that differ from persisted preparation", async () => {
    const database = createDatabase();
    const preparation = persistedPreparation("range-authorization-fee-changed");
    const persistedFeeFacts = coordinatorFeeFacts(preparation);
    const invalidFeeFacts = {
      ...persistedFeeFacts,
      settlementInputFeeSubunits: "0",
    };
    const coordinator = createCoordinator(database, sourceWallet(), engineMock());

    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id)],
        consentedFeeFacts: invalidFeeFacts,
        paidConsolidationFeeSubunits: "0",
        currentFeeFacts: invalidFeeFacts,
      }),
    ).rejects.toMatchObject({ code: "source-preparation-failed" });

    expect(await database.custodyOperations.count()).toBe(0);
    expect(await database.ctfRangePreparations.count()).toBe(0);
  });

  it("funds the exact capability tariff before the one order request", async () => {
    const database = createDatabase();
    const preparation = persistedPreparation("range-score-tariff");
    const calls: string[] = [];
    let fundedScore = 0;
    let expectedScore = 0;
    const engine = engineMock({
      onSubmit: async (request) => {
        const artifact = decodeSettlementCapabilityArtifactBytes(
          base64Bytes(request.settlementCapabilityAdmission.artifact),
        );
        if (artifact.authorizationMode !== "pool") throw new Error("expected pool artifact");
        // settlement-capability-v2: a tenth of the v1 work sum, rounded up.
        const v1 =
          1 +
          artifact.inputs.length +
          Math.ceil(artifact.manifest.entries.length / 16) +
          Math.ceil(encodeSettlementCapabilityArtifact(artifact).byteLength / 4_096);
        expectedScore = Math.max(1, Math.ceil(v1 / 10));
        calls.push("order-request");
      },
    });
    const coordinator = createCoordinator(database, sourceWallet(), engine, {
      beforeCreateCapability: async ({ requiredScore }) => {
        fundedScore = requiredScore;
        calls.push("score");
      },
    });

    await coordinator.prepareAndSubmit({
      seed: SEED,
      preparation,
      candidates: [sourceProof(preparation.offerKeyset.id)],
    });

    expect(fundedScore).toBe(expectedScore);
    expect(calls).toEqual(["score", "order-request"]);
  });

  it("reserves the order source before Score funding reads the regular balance", async () => {
    vi.spyOn(Date, "now").mockReturnValue(20_000);
    const database = createDatabase([], browserWalletDatabaseName(walletScopeId()));
    const preparation = persistedPreparation("range-score-payable-balance");
    const seeded = await admitDeterministicRegularProof(database, 8);
    await new BrowserWalletCounterDexieStore({
      database,
      scopeId: walletScopeId(),
    }).restoreInContext(
      { mintUrl: MINT_URL, unit: "msat" },
      REGULAR_KEYSET_ID,
      1,
      false,
      () => undefined,
    );
    let regularAmountsAtScore: number[] | null = null;
    let now = 20_000;
    const coordinator = createCoordinator(database, sourceWallet(), engineMock(), {
      now: () => ++now,
      beforeCreateCapability: async ({ mintUrl }) => {
        const regular = await getBoundedCanonicalRegularProofs(
          mintUrl,
          { scopeId: walletScopeId(), unit: "msat" },
          database,
        );
        regularAmountsAtScore = regular.map(({ amount }) => amountToNumber(amount));
      },
    });

    await coordinator.prepareAndSubmit({ seed: SEED, preparation, candidates: [seeded] });

    // The 8 msat input paid a 1 msat fee and locked 3 msat for the order.
    // Only the 4 msat change can fund a Score top-up.
    expect(regularAmountsAtScore).toEqual([4]);
  });

  it("does not re-enter the profile lock while funding Score", async () => {
    const database = createDatabase();
    const preparation = persistedPreparation("range-score-lock");
    let active = false;
    const lockManager: Pick<LockManager, "request"> = {
      request: (async (name, _options, callback) => {
        if (active) throw new Error("wallet profile lock was re-entered");
        active = true;
        try {
          return await callback({ name, mode: "exclusive" } as Lock);
        } finally {
          active = false;
        }
      }) as LockManager["request"],
    };
    const coordinator = createCoordinator(database, sourceWallet(), engineMock(), {
      lockManager,
      beforeCreateCapability: async () => {
        await lockManager.request(
          `bitcaster:wallet-profile:${walletScopeId()}`,
          { mode: "exclusive" },
          async () => undefined,
        );
      },
    });

    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id)],
      }),
    ).resolves.toMatchObject({ orderId: "44444444-4444-4444-8444-444444444444" });
  });

  it("loads source inputs outside a queued exclusive profile lock", async () => {
    const database = createDatabase();
    const preparation = persistedPreparation("range-source-loader-lock");
    const lockManager = queuedLockManager();
    const loaderLockEntered: string[] = [];
    const coordinator = createCoordinator(database, sourceWallet(), engineMock(), { lockManager });

    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        consentedFeeFacts: coordinatorFeeFacts(preparation),
        loadSourceInputs: async () => {
          await lockManager.request(
            `bitcaster:wallet-profile:${walletScopeId()}`,
            { mode: "exclusive" },
            async () => {
              loaderLockEntered.push("entered");
            },
          );
          return {
            candidates: [sourceProof(preparation.offerKeyset.id)],
            collateralCandidates: [],
            maxOutputs: 64,
            paidConsolidationFeeSubunits: "0",
            currentFeeFacts: coordinatorFeeFacts(preparation),
          };
        },
      }),
    ).resolves.toMatchObject({ orderId: "44444444-4444-4444-8444-444444444444" });
    expect(loaderLockEntered).toEqual(["entered"]);
  }, 5_000);

  it("rechecks durable source state after unlocked loading races another submit", async () => {
    const database = createDatabase();
    const preparation = persistedPreparation("range-source-loader-race");
    const lockManager = queuedLockManager();
    const sourcePreparationCalls: number[] = [];
    const stopBeforeCapability = new Error("source was durably prepared");
    let releaseLoader!: () => void;
    let loaderStarted!: () => void;
    const loaderGate = new Promise<void>((resolve) => {
      releaseLoader = resolve;
    });
    const started = new Promise<void>((resolve) => {
      loaderStarted = resolve;
    });
    const coordinator = createCoordinator(
      database,
      sourceWallet({ onPrepare: () => sourcePreparationCalls.push(1) }),
      engineMock(),
      {
        lockManager,
        beforeCreateCapability: async () => {
          throw stopBeforeCapability;
        },
      },
    );
    const first = coordinator.prepareAndSubmit({
      seed: SEED,
      preparation,
      consentedFeeFacts: coordinatorFeeFacts(preparation),
      loadSourceInputs: async () => {
        loaderStarted();
        await loaderGate;
        return {
          candidates: [sourceProof(preparation.offerKeyset.id)],
          collateralCandidates: [],
          maxOutputs: 64,
          paidConsolidationFeeSubunits: "0",
          currentFeeFacts: coordinatorFeeFacts(preparation),
        };
      },
    });
    await started;
    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id)],
        consentedFeeFacts: coordinatorFeeFacts(preparation),
      }),
    ).rejects.toBe(stopBeforeCapability);
    releaseLoader();
    await expect(first).rejects.toBe(stopBeforeCapability);
    expect(sourcePreparationCalls).toHaveLength(1);
  }, 10_000);

  it("keeps the source prepared when Score funding fails and never creates during recovery", async () => {
    const database = createDatabase();
    const preparation = persistedPreparation("range-score-funding-failed");
    const engine = engineMock();
    const coordinator = createCoordinator(database, sourceWallet(), engine, {
      beforeCreateCapability: async () => {
        throw new Error("Score funding unavailable");
      },
    });

    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id)],
      }),
    ).rejects.toThrow("Score funding unavailable");
    expect(
      (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
        ?.lifecycleState,
    ).toBe("prepared");

    await coordinator.recoverPage({ seed: SEED, limit: 8 }).catch(() => undefined);
  });

  it("rolls back the composed source journal, custody, and legacy reservation", async () => {
    const database = createDatabase();
    const preparation = persistedPreparation("range-source-composed-rollback");
    const coordinator = createCoordinator(database, sourceWallet(), engineMock());
    database.proofs.hook("updating", () => {
      throw new Error("injected legacy source reservation failure");
    });

    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id)],
      }),
    ).rejects.toMatchObject({ code: "custody-commit-failed" });

    expect(await database.ctfRangePreparations.count()).toBe(0);
    expect(await database.custodyOperations.count()).toBe(0);
    expect(await database.custodyReservations.count()).toBe(0);
    expect(await database.custodyProofs.count()).toBe(0);
    expect(await database.proofs.get("source-proof")).not.toHaveProperty("reservedBy");
  });

  it("keeps complementary Sell change selectable with multi-input authorization", async () => {
    const preparation = persistedPreparation("range-sell-complement", "FOK", {
      side: "Sell",
      tokenSide: "Complement",
    });
    expect(preparation.offerKeyset.id).toBe(COMPLEMENT_KEYSET_ID);
    const sourceProofs = [
      sourceProof(preparation.offerKeyset.id, 501, "sell-source-a"),
      sourceProof(preparation.offerKeyset.id, 501, "sell-source-b"),
    ];
    const database = createDatabase(
      sourceProofs.map((proof) =>
        storedSourceProof(proof, {
          conditionId: CONDITION_ID,
          outcomeCollection: COMPLEMENT_COLLECTION,
        }),
      ),
    );
    const coordinator = createCoordinator(database, sourceWallet(), engineMock());

    await coordinator.prepareAndSubmit({ seed: SEED, preparation, candidates: sourceProofs });

    const outerOperationId = custodyOperationId(preparation.operationId);
    const legacyProofs = await database.proofs.toArray();
    expect(legacyProofs.some(({ reservedBy }) => reservedBy === outerOperationId)).toBe(true);
    expect(legacyProofs.some(({ reservedBy }) => reservedBy === undefined)).toBe(true);
    expect(
      legacyProofs.every(
        ({ conditionId, outcomeCollection }) =>
          conditionId === CONDITION_ID && outcomeCollection === COMPLEMENT_COLLECTION,
      ),
    ).toBe(true);
    expect(legacyProofs.map(({ secret }) => secret)).not.toContain("sell-source-a");
    expect(legacyProofs.map(({ secret }) => secret)).not.toContain("sell-source-b");
    const custodyProofs = await database.custodyProofs.toArray();
    const backupAuthorities = new Map(
      (await database.custodyProofBackupAuthorities.toArray()).map((row) => [row.proofId, row]),
    );
    expect(custodyProofs.filter(({ selectability }) => selectability === "spent")).toHaveLength(2);
    expect(custodyProofs.some(({ selectability }) => selectability === "locked")).toBe(true);
    expect(custodyProofs.some(({ selectability }) => selectability === "selectable")).toBe(true);
    expect(
      custodyProofs
        .filter(({ selectability }) => selectability === "locked")
        .every(({ proofId }) => {
          const authority = requireLiveProofBackupAuthority(backupAuthorities.get(proofId), [
            walletScopeId(),
            proofId,
          ]);
          return authority?.derivationLocator === null;
        }),
    ).toBe(true);
    expect(
      custodyProofs
        .filter(({ selectability }) => selectability === "selectable")
        .every(({ proofId }) => {
          const authority = requireLiveProofBackupAuthority(backupAuthorities.get(proofId), [
            walletScopeId(),
            proofId,
          ]);
          return (
            authority?.derivationLocator?.kind === "nut13" &&
            authority.derivationLocator.keysetId === preparation.offerKeyset.id &&
            Number.isSafeInteger(authority.derivationLocator.counter)
          );
        }),
    ).toBe(true);
  });

  it.each(["missing", "restored"] as const)(
    "characterizes complementary Sell preparation with %s conditional counter readiness",
    async (readiness) => {
      const seed = new Uint8Array(64).fill(readiness === "missing" ? 7 : 8);
      const scopeId = browserWalletScope(seed).scopeId;
      const preparation = persistedPreparation(`range-sell-counter-${readiness}`, "FOK", {
        side: "Sell",
        tokenSide: "Complement",
        amountSubunits: 1_000,
        minimumFillAmountSubunits: 1_000,
      });
      expect(preparation.offerKeyset.id).toBe(COMPLEMENT_KEYSET_ID);
      const proof = sourceProof(
        preparation.offerKeyset.id,
        2_048,
        `sell-counter-${readiness}-input`,
      );
      const database = new BitcasterDB(browserWalletDatabaseName(scopeId));
      openDatabases.push(database);
      await database.open();
      await database.proofs.add({
        ...storedSourceProof(proof, {
          conditionId: CONDITION_ID,
          outcomeCollection: COMPLEMENT_COLLECTION,
        }),
        amount: amountToNumber(proof.amount),
      });

      const context = { mintUrl: MINT_URL, unit: "msat" };
      const counterStore = new BrowserWalletCounterDexieStore({ database, scopeId });
      if (readiness === "restored") {
        // This new profile and keyset have no prior outputs, so its test high-water mark is zero.
        await counterStore.restoreInContext(
          context,
          preparation.offerKeyset.id,
          0,
          false,
          () => {},
        );
      }
      expect(await counterStore.isRecoveryComplete(context, preparation.offerKeyset.id)).toBe(
        readiness === "restored",
      );
      const counterSource = new BrowserWalletCounterSource({ database, scopeId }, context);
      const mintCalls: string[] = [];
      const wallet = sourceWallet({
        onCheck: () => {
          mintCalls.push("check-proof-states");
        },
        onComplete: async () => {
          mintCalls.push("complete-conditional-swap");
        },
      });
      const prepareConditionalSwap = vi.spyOn(wallet, "prepareConditionalSwap");
      const engine = engineMock();
      const coordinator = createCoordinator(database, wallet, engine, {});

      expect(database.name).toBe(browserWalletDatabaseName(scopeId));
      const submit = coordinator.prepareAndSubmit({ seed, preparation, candidates: [proof] });
      if (readiness === "missing") {
        await expect(submit).rejects.toMatchObject({ code: "source-preparation-failed" });
        expect(mintCalls).toEqual([]);
        expect(prepareConditionalSwap).not.toHaveBeenCalled();
        expect(engine.submitCalls).toBe(0);
        expect(await database.custodyReservations.count()).toBe(0);
        expect(await database.custodyOperations.count()).toBe(0);
        expect(await database.walletCounterCursors.count()).toBe(0);
        expect(await database.walletCounterAssociations.count()).toBe(0);
        expect((await database.proofs.get(proof.secret))?.reservedBy).toBeUndefined();
        return;
      }

      await expect(submit).resolves.toMatchObject({
        orderId: "44444444-4444-4444-8444-444444444444",
      });
      expect(mintCalls).toEqual(["complete-conditional-swap"]);
      expect(prepareConditionalSwap).toHaveBeenCalledTimes(1);
      const sourceRequest = prepareConditionalSwap.mock.calls[0]?.[0];
      expect(sourceRequest?.inputs.map(({ secret }) => secret)).toEqual([proof.secret]);
      const keepOutput = sourceRequest?.outputs.find(
        (output) => output.label === "keep" && output.kind === "custom",
      );
      expect(
        keepOutput?.kind === "custom"
          ? keepOutput.data.reduce(
              (total, output) => total + amountToNumber(output.blindedMessage.amount),
              0,
            )
          : 0,
      ).toBe(1_047);
      expect(await counterSource.snapshot()).toEqual({
        [preparation.offerKeyset.id]: 5,
      });
      expect(engine.submitCalls).toBe(1);
    },
  );

  it("keeps Buy source authorization out of the selectable locatored proofs", async () => {
    vi.spyOn(Date, "now").mockReturnValue(20_000);
    const database = createDatabase([], browserWalletDatabaseName(walletScopeId()));
    const preparation = persistedPreparation("range-buy-local-custody-count");
    const seeded = await admitDeterministicRegularProof(database, 8);
    const counterStore = new BrowserWalletCounterDexieStore({ database, scopeId: walletScopeId() });
    await counterStore.restoreInContext(
      { mintUrl: MINT_URL, unit: "msat" },
      REGULAR_KEYSET_ID,
      1,
      false,
      () => undefined,
    );
    const sourcePlans: Array<{
      inputTotal: number;
      sendAmount: number;
      sourceFee: number;
      keepAmount: number;
    }> = [];
    let now = 20_000;
    const coordinator = createCoordinator(
      database,
      sourceWallet({ onPrepare: (plan) => sourcePlans.push(plan) }),
      engineMock(),
      {
        now: () => ++now,
        beforeCreateCapability: async () => {
          const rows = await database.custodyProofs.toArray();
          const authorities = new Map(
            (await database.custodyProofBackupAuthorities.toArray()).map((row) => [
              row.proofId,
              row,
            ]),
          );
          const activeRows = rows.filter(
            ({ selectability }) => selectability === "selectable" || selectability === "locked",
          );
          const aggregate = {
            activeRows: activeRows.length,
            lockedNullLocator: activeRows.filter(
              ({ proofId, selectability }) =>
                selectability === "locked" &&
                requireLiveProofBackupAuthority(authorities.get(proofId), [
                  walletScopeId(),
                  proofId,
                ]).derivationLocator === null,
            ).length,
            selectableLocatored: activeRows.filter(
              ({ proofId, selectability }) =>
                selectability === "selectable" &&
                requireLiveProofBackupAuthority(authorities.get(proofId), [
                  walletScopeId(),
                  proofId,
                ]).derivationLocator !== null,
            ).length,
            selectableNullLocator: activeRows.filter(
              ({ proofId, selectability }) =>
                selectability === "selectable" &&
                requireLiveProofBackupAuthority(authorities.get(proofId), [
                  walletScopeId(),
                  proofId,
                ]).derivationLocator === null,
            ).length,
          };
          expect(aggregate).toEqual({
            activeRows: 3,
            lockedNullLocator: 2,
            selectableLocatored: 1,
            selectableNullLocator: 0,
          });
          expect(await database.walletCounterCursors.toArray()).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ keysetId: preparation.offerKeyset.id, next: 2 }),
            ]),
          );
        },
      },
    );

    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [seeded],
      }),
    ).resolves.toMatchObject({ orderId: "44444444-4444-4444-8444-444444444444" });
    expect(sourcePlans).toEqual([{ inputTotal: 8, sendAmount: 3, sourceFee: 1, keepAmount: 4 }]);
  });

  it("repairs a missing legacy proof mirror from canonical custody authority", async () => {
    const database = createDatabase();
    await database.open();
    await database.proofs.clear();
    const preparation = persistedPreparation("range-missing-proof-mirror");
    const engine = engineMock();
    const coordinator = createCoordinator(database, sourceWallet(), engine);

    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id)],
      }),
    ).resolves.toMatchObject({ status: "filled" });

    expect(await database.custodyOperations.count()).toBeGreaterThan(0);
    expect(await database.custodyProofs.count()).toBeGreaterThan(0);
    expect((await database.proofs.toArray()).length).toBeGreaterThan(0);
    expect(engine.submitCalls).toBe(1);
  });

  it("repairs a stale legacy reservation without rejecting canonical source proofs", async () => {
    const database = createDatabase([
      {
        ...storedSourceProof(sourceProof(REGULAR_KEYSET_ID)),
        reservedBy: "stale-legacy-operation",
      },
    ]);
    const preparation = persistedPreparation("range-stale-proof-mirror");
    const engine = engineMock();
    const coordinator = createCoordinator(database, sourceWallet(), engine);

    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id)],
      }),
    ).resolves.toMatchObject({ status: "filled" });

    expect(
      (await database.proofs.toArray()).every(
        ({ reservedBy }) => reservedBy !== "stale-legacy-operation",
      ),
    ).toBe(true);
    expect(engine.submitCalls).toBe(1);
  });

  it("rolls back durable source application when legacy proof replacement fails", async () => {
    const database = createDatabase();
    const preparation = persistedPreparation("range-proof-replacement-fault");
    database.proofs.hook("deleting", () => {
      throw new Error("injected legacy proof deletion failure");
    });
    const engine = engineMock();
    const coordinator = createCoordinator(database, sourceWallet(), engine);

    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id)],
      }),
    ).rejects.toMatchObject({ code: "custody-commit-failed" });

    const custody = new BrowserDurableCustodyAdapter(database);
    expect(
      (
        await custody.readOperation(
          walletScope(),
          sourceCustodyOperationId(preparation.sourceOperationId),
        )
      )?.operation.result.state,
    ).toBe("verified-staged");
    expect(
      await custody.readOperation(walletScope(), custodyOperationId(preparation.operationId)),
    ).toBeNull();
    expect(await database.proofs.get("source-proof")).toMatchObject({
      reservedBy: sourceCustodyOperationId(preparation.sourceOperationId),
    });
    expect(
      (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
        ?.lifecycleState,
    ).toBe("prepared");
    expect(engine.submitCalls).toBe(0);
  });

  it("recovers an exact uncertain mint source without creating or submitting a capability", async () => {
    const preparation = persistedPreparation("range-uncertain");
    const candidate = sourceProof(preparation.offerKeyset.id, 16);
    const database = createDatabase([storedSourceProof(candidate)]);
    let completeCalls = 0;
    const wallet = sourceWallet({
      onComplete: async () => {
        completeCalls += 1;
        if (completeCalls === 1) throw new Error(`lost response ${sourceProof("x").secret}`);
      },
    });
    const engine = engineMock();
    let reservations = 0;
    const coordinator = createCoordinator(database, wallet, engine, {
      observeSourcePrepared: async () => {
        reservations += 1;
      },
    });

    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [candidate],
      }),
    ).rejects.toMatchObject({ code: "mint-source-uncertain" });
    expect(engine.submitCalls).toBe(0);
    expect(reservations).toBe(1);

    const recovered = await coordinator.recoverPage({ seed: SEED, limit: 8 });

    expect(recovered.recoveredOperationIds).toEqual([]);
    expect(recovered.pending).toMatchObject([
      { operationId: preparation.operationId, code: "recovery-pending" },
    ]);
    expect(completeCalls).toBe(2);
    expect(engine.submitCalls).toBe(0);
    expect(reservations).toBe(1);
    const custody = new BrowserDurableCustodyAdapter(database);
    expect(
      (
        await custody.readOperation(
          walletScope(),
          sourceCustodyOperationId(preparation.sourceOperationId),
        )
      )?.operation.state,
    ).toBe("reconciled");
    expect(
      (await custody.readOperation(walletScope(), custodyOperationId(preparation.operationId)))
        ?.operation.state,
    ).toBe("dispatch-intent");
    expect(
      (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
        ?.lifecycleState,
    ).toBe("prepared");
  });

  it("does not persist a source operation before counter recovery is ready", async () => {
    const database = createDatabase();
    const preparation = persistedPreparation("range-counter-recovery-pending");
    const engine = engineMock();
    refundCounterFixtureDatabases.delete(database);
    const coordinator = createCoordinator(database, sourceWallet(), engine);

    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id, 16)],
      }),
    ).rejects.toMatchObject({ code: "source-preparation-failed" });

    expect(await database.ctfRangePreparations.count()).toBe(0);
    expect(await database.custodyOperations.count()).toBe(0);
    expect(engine.submitCalls).toBe(0);
  });

  it("restores exact persisted outputs when uncertain source inputs are spent", async () => {
    const database = createDatabase();
    const preparation = persistedPreparation("range-source-restore");
    let completeCalls = 0;
    const wallet = sourceWallet({
      inputState: "SPENT",
      onComplete: async () => {
        completeCalls += 1;
        throw new Error("lost mint response");
      },
    });
    const engine = engineMock();
    const coordinator = createCoordinator(database, wallet, engine, {
      restoreOutputs: restoreSignedOutputGroups,
    });

    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id)],
      }),
    ).rejects.toMatchObject({ code: "mint-source-uncertain" });

    const recovery = await coordinator.recoverPage({ seed: SEED, limit: 8 });

    expect(recovery.recoveredOperationIds).toEqual([]);
    expect(recovery.pending).toMatchObject([
      { operationId: preparation.operationId, code: "recovery-pending" },
    ]);
    expect(completeCalls).toBe(1);
    expect(engine.submitCalls).toBe(0);
    const custody = new BrowserDurableCustodyAdapter(database);
    expect(
      (
        await custody.readOperation(
          walletScope(),
          sourceCustodyOperationId(preparation.sourceOperationId),
        )
      )?.operation.state,
    ).toBe("reconciled");
    expect(
      (await custody.readOperation(walletScope(), custodyOperationId(preparation.operationId)))
        ?.operation.state,
    ).toBe("dispatch-intent");
  });

  it("releases uncertain source proofs at expiry after a final mint refusal on retry", async () => {
    const database = createDatabase();
    const preparation = persistedPreparation("range-source-expired-final");
    let now = 20_000;
    const engine = engineMock();
    const coordinator = createCoordinator(
      database,
      sourceWallet({
        onComplete: async () => {
          if (now >= preparation.expiry * 1_000) {
            throw new MintOperationError(11008, "Duplicate outputs");
          }
          throw new Error("response lost");
        },
      }),
      engine,
      { now: () => now },
    );
    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id)],
      }),
    ).rejects.toMatchObject({ code: "mint-source-uncertain" });

    now = preparation.expiry * 1_000;
    const recovery = await coordinator.recoverPage({ seed: SEED, limit: 8 });

    expect(recovery.recoveredOperationIds).toEqual([preparation.operationId]);
    expect(recovery.pending).toEqual([]);
    expect(recovery.refused).toMatchObject([
      { operationId: preparation.operationId, mintError: { code: 11008 } },
    ]);
    expect(
      (
        await new BrowserDurableCustodyAdapter(database).readOperation(
          walletScope(),
          sourceCustodyOperationId(preparation.sourceOperationId),
        )
      )?.operation.state,
    ).toBe("aborted");
    expect(await database.custodyReservations.count()).toBe(0);
    expect((await database.custodyProofs.toArray()).map((proof) => proof.selectability)).toEqual([
      "selectable",
    ]);
    expect(
      (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
        ?.lifecycleState,
    ).toBe("terminal");
    expect((await database.proofs.get("source-proof"))?.reservedBy).toBeUndefined();
    expect(engine.submitCalls).toBe(0);
  });

  it("keeps uncertain source proofs reserved at expiry after a non-final refusal on retry", async () => {
    const database = createDatabase();
    const preparation = persistedPreparation("range-source-expired");
    let now = 20_000;
    const engine = engineMock();
    const coordinator = createCoordinator(
      database,
      sourceWallet({
        onComplete: async () => {
          if (now >= preparation.expiry * 1_000) {
            // 11001 can follow this request's own lost commit, so it does not prove a refusal.
            throw new MintOperationError(11001, "source retry rejected");
          }
          throw new Error("response lost");
        },
      }),
      engine,
      { now: () => now },
    );
    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id)],
      }),
    ).rejects.toMatchObject({ code: "mint-source-uncertain" });

    now = preparation.expiry * 1_000;
    const recovery = await coordinator.recoverPage({ seed: SEED, limit: 8 });

    expect(recovery.recoveredOperationIds).toEqual([]);
    expect(recovery.pending).toMatchObject([
      {
        operationId: preparation.operationId,
        code: "mint-source-uncertain",
        mintError: { code: 11001, detail: "source retry rejected" },
      },
    ]);
    expect(
      (
        await new BrowserDurableCustodyAdapter(database).readOperation(
          walletScope(),
          sourceCustodyOperationId(preparation.sourceOperationId),
        )
      )?.operation.state,
    ).toBe("transport-attempted");
    expect(await database.custodyReservations.count()).toBe(1);
    expect((await database.custodyProofs.toArray()).map((proof) => proof.selectability)).toEqual([
      "locked",
    ]);
    expect(
      (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
        ?.lifecycleState,
    ).toBe("prepared");
    expect(await database.proofs.get("source-proof")).toMatchObject({
      reservedBy: sourceCustodyOperationId(preparation.sourceOperationId),
    });
    expect(engine.submitCalls).toBe(0);
  });

  it("recovers a late source result after restart and refunds without engine admission", async () => {
    const database = createRefundDatabase();
    const preparation = persistedPreparation("range-source-late-result");
    let now = 20_000;
    const coordinator = createCoordinator(
      database,
      sourceWallet({ onComplete: async () => Promise.reject(new Error("uncertain")) }),
      engineMock(),
      { now: () => now },
    );
    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id)],
      }),
    ).rejects.toMatchObject({ code: "mint-source-uncertain" });
    now = preparation.expiry * 1_000;
    const engine = engineMock();
    let sourceCommitted = false;
    const mintState: Parameters<typeof sourceWallet>[0] = {
      onComplete: async () => {
        throw new MintOperationError(11001, "retry lost the race with the original request");
      },
    };
    const wallet = sourceWallet(mintState);
    answerInputStates(wallet, (Y) =>
      Y === inputY({ secret: "source-proof" }) && sourceCommitted ? "SPENT" : "UNSPENT",
    );
    const resumed = createCoordinator(database, wallet, engine, {
      now: () => now,
      restoreOutputs: restoreSignedOutputGroups,
      createMintRecovery: refundableRecovery(preparation),
      executeRefundSwap: async (_mintUrl, request) => ({
        signatures: request.outputs.map(signBlindedMessage),
      }),
    });
    expect(await resumed.recoverPage({ seed: SEED, limit: 8 })).toMatchObject({
      recoveredOperationIds: [],
      pending: [{ operationId: preparation.operationId, code: "mint-source-uncertain" }],
    });
    expect(await database.custodyReservations.count()).toBe(1);
    sourceCommitted = true;
    expect(await resumed.recoverPage({ seed: SEED, limit: 8 })).toMatchObject({
      recoveredOperationIds: [preparation.operationId],
      pending: [],
    });

    const custody = new BrowserDurableCustodyAdapter(database);
    expect(
      (
        await custody.readOperation(
          walletScope(),
          sourceCustodyOperationId(preparation.sourceOperationId),
        )
      )?.operation.state,
    ).toBe("reconciled");
    expect(await database.custodyReservations.count()).toBe(0);
    expect(await database.proofs.get("source-proof")).toBeUndefined();
    expect(
      (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
        ?.lifecycleState,
    ).toBe("terminal");
    expect(
      await database.proofOperations.get(
        deriveDurableCtfRangeRefundOperationId(preparation.operationId),
      ),
    ).toMatchObject({ state: "completed" });
    expect(engine.submitCalls).toBe(0);
    expect(await resumed.recoverPage({ seed: SEED, limit: 8 })).toMatchObject({
      recoveredOperationIds: [],
      pending: [],
    });
  });

  it("keeps requested funds recoverable and never resends after the user stops waiting", async () => {
    const database = createDatabase();
    const preparation = persistedPreparation("range-stop-quote-wait");
    const controller = new AbortController();
    const roll = {
      row: {} as import("@bitcaster/client-sdk/numericRoll").Roll,
      rollDeadline: 42000,
      retryReady: async () => true,
    };
    const onWaiting = vi.fn(() => controller.abort());
    const engine = engineMock({
      onSubmit: async (_request, options) => {
        expect(options?.signal).toBe(controller.signal);
        expect(options?.quoteRefreshRetry?.rollDeadline).toBe(roll.rollDeadline);
        expect(options?.quoteRefreshRetry?.retryReady).toBe(roll.retryReady);
        expect(options?.quoteRefreshRetry?.authorizationExpiresAtUnixSeconds).toBe(
          preparation.expiry,
        );
        options?.quoteRefreshRetry?.onWaiting?.({ attempt: 1, remainingMs: 50_000 });
        options?.signal?.throwIfAborted();
      },
    });
    const coordinator = createCoordinator(database, sourceWallet(), engine);
    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id)],
        signal: controller.signal,
        onQuotesRefreshing: onWaiting,
        roll,
      }),
    ).rejects.toMatchObject({ code: "order-submission-uncertain" });
    expect(onWaiting).toHaveBeenCalledTimes(1);
    const requested = await readCtfRangePreparation(
      walletScopeId(),
      preparation.operationId,
      database,
    );
    expect(requested?.lifecycleState).toBe("order-requested");
    expect(
      (await database.proofs.toArray()).every(
        ({ reservedBy }) => reservedBy === custodyOperationId(preparation.operationId),
      ),
    ).toBe(true);
    const recovery = await coordinator.recoverPage({ seed: SEED, limit: 8 });
    expect(recovery.pending).toMatchObject([
      { operationId: preparation.operationId, code: "awaiting-order-confirmation" },
    ]);
    expect(engine.lookupCalls).toBe(1);
    expect(engine.submitCalls).toBe(1);
  });

  it.each([
    [
      "only non-committing refusals",
      true,
      "order-request-rejected",
      "order-submission-rejected",
      "cancelled",
      "user-cancelled",
    ],
    [
      "an attempt in flight",
      false,
      "order-requested",
      "order-submission-uncertain",
      "cancelled",
      null,
    ],
    [
      "budget exhaustion",
      true,
      "order-request-rejected",
      "order-submission-rejected",
      "budget",
      null,
    ],
    [
      "authorization expiry",
      true,
      "order-request-rejected",
      "order-submission-rejected",
      "expired",
      null,
    ],
  ] as const)(
    "records a stopped resend after %s",
    async (_label, allAttemptsRefused, lifecycle, code, reason, stopCause) => {
      const database = createDatabase();
      const preparation = persistedPreparation(`range-stopped-${lifecycle}`);
      const engine = engineMock({
        onSubmit: async () => {
          throw new OrderQuoteRefreshWaitStopped(reason, allAttemptsRefused, null);
        },
      });
      const coordinator = createCoordinator(database, sourceWallet(), engine);
      await expect(
        coordinator.prepareAndSubmit({
          seed: SEED,
          preparation,
          candidates: [sourceProof(preparation.offerKeyset.id)],
        }),
      ).rejects.toMatchObject({ code, stopCause });
      expect(
        (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
          ?.lifecycleState,
      ).toBe(lifecycle);
      await coordinator.recoverPage({ seed: SEED, limit: 8 });
      // A refusal reads no engine order; an uncertain stop reads the lookup. Neither resends.
      expect(engine.lookupCalls).toBe(allAttemptsRefused ? 0 : 1);
      expect(engine.submitCalls).toBe(1);
    },
  );

  it("never resends the order after a lost acknowledgement and binds it from the lookup", async () => {
    const database = createDatabase();
    const preparation = persistedPreparation("range-submit-lost");
    const wallet = sourceWallet();
    let sent: CreateSettlementCapabilityRequest | undefined;
    const engine = engineMock({
      onSubmit: async (request) => {
        sent = request.settlementCapabilityAdmission;
      },
      submitFailure: true,
      orderStatus: discoveredOrderStatus(),
      lookup: () => orderLookup(sent!),
    });
    const coordinator = createCoordinator(database, wallet, engine);

    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id)],
      }),
    ).rejects.toMatchObject({ code: "order-submission-uncertain" });
    expect(engine.submitCalls).toBe(1);
    expect(engine.lookupCalls).toBe(0);
    expect(
      (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
        ?.lifecycleState,
    ).toBe("order-requested");

    const recovery = await coordinator.recoverPage({ seed: SEED, limit: 8 });

    expect(recovery.pending).toMatchObject([
      { operationId: preparation.operationId, code: "recovery-pending" },
    ]);
    expect(engine.submitCalls).toBe(1);
    expect(engine.lookupCalls).toBe(1);
    expect(
      (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
        ?.lifecycleState,
    ).toBe("order-submitted");
    expect(
      (await database.proofs.toArray()).every(
        ({ reservedBy }) => reservedBy === custodyOperationId(preparation.operationId),
      ),
    ).toBe(true);
  });

  it("keeps order-requested when the found order holds another artifact digest", async () => {
    const database = createDatabase();
    const preparation = persistedPreparation("range-lookup-mismatch");
    let sent: CreateSettlementCapabilityRequest | undefined;
    const engine = engineMock({
      onSubmit: async (request) => {
        sent = request.settlementCapabilityAdmission;
      },
      submitFailure: true,
      lookup: () => orderLookup(sent!, "ff".repeat(32)),
    });
    const coordinator = createCoordinator(database, sourceWallet(), engine);
    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id)],
      }),
    ).rejects.toMatchObject({ code: "order-submission-uncertain" });

    const recovery = await coordinator.recoverPage({ seed: SEED, limit: 8 });
    expect(recovery.pending).toMatchObject([
      { operationId: preparation.operationId, code: "awaiting-order-confirmation" },
    ]);
    const journal = await readCtfRangePreparation(
      walletScopeId(),
      preparation.operationId,
      database,
    );
    expect(journal?.lifecycleState).toBe("order-requested");
    expect(journal?.capability).toBeNull();
    expect(engine.lookupCalls).toBe(1);
    expect(engine.submitCalls).toBe(1);
  });

  // An order that the lookup finds after a lost response has no submit notice,
  // so no order notice wakes its recovery. While its settlement can still give
  // a result, a pass asks for the normal retry and not the expiry wake. The mint
  // still waits for expiry: one observation, then engine reads only.
  it("keeps a found order with a pending settlement on the normal retry, then applies its result", async () => {
    let now = 20_000;
    const database = createDatabase();
    const fixture = foundSettlingOrder(database, "range-found-order-settling", () => now);
    await fixture.submitWithLostResponse();
    const refundAtMs = fixture.preparation.expiry * 1_000 + BROWSER_RANGE_REFUND_CLOCK_MARGIN_MS;

    // The lookup finds the order. The engine has no result yet, the mint reads
    // every input UNSPENT, and the engine order is still settling.
    expect(await fixture.coordinator.recoverPage({ seed: SEED, limit: 8 })).toMatchObject({
      recoveredOperationIds: [],
      pending: [
        {
          operationId: fixture.preparation.operationId,
          code: "awaiting-settlement-result",
          retryAtMs: null,
        },
      ],
    });
    expect(fixture.mintObservations()).toBe(1);
    expect(fixture.schedule.state(walletScopeId(), fixture.preparation.operationId, now)).toEqual({
      kind: "waiting",
      nextAttemptAtMs: refundAtMs,
    });
    expect(
      (await readCtfRangePreparation(walletScopeId(), fixture.preparation.operationId, database))
        ?.lifecycleState,
    ).toBe("order-submitted");

    // The next pass reads the engine again and sends no mint request.
    now += 15_000;
    expect(await fixture.coordinator.recoverPage({ seed: SEED, limit: 8 })).toMatchObject({
      pending: [
        {
          operationId: fixture.preparation.operationId,
          code: "awaiting-settlement-result",
          retryAtMs: null,
        },
      ],
    });
    expect(fixture.mintObservations()).toBe(1);

    // The settlement confirms. The next pass, well before expiry, applies it.
    fixture.settle();
    now += 15_000;
    expect(await fixture.coordinator.recoverPage({ seed: SEED, limit: 8 })).toMatchObject({
      recoveredOperationIds: [fixture.preparation.operationId],
      pending: [],
    });
    expect(now).toBeLessThan(fixture.preparation.expiry * 1_000);
    expect(fixture.mintObservations()).toBe(1);
    expect(
      (await readCtfRangePreparation(walletScopeId(), fixture.preparation.operationId, database))
        ?.lifecycleState,
    ).toBe("terminal");
    expect(fixture.engine.submitCalls).toBe(1);
  });

  // The clock margin holds also for a settling order: a pass in the margin
  // after expiry sends no mint request, so no refund starts early.
  it("sends no mint request for a settling found order inside the clock margin after expiry", async () => {
    let now = 20_000;
    const database = createDatabase();
    const fixture = foundSettlingOrder(database, "range-found-order-margin", () => now);
    await fixture.submitWithLostResponse();
    await fixture.coordinator.recoverPage({ seed: SEED, limit: 8 });
    expect(fixture.mintObservations()).toBe(1);

    now = fixture.preparation.expiry * 1_000 + BROWSER_RANGE_REFUND_CLOCK_MARGIN_MS - 1;
    expect(await fixture.coordinator.recoverPage({ seed: SEED, limit: 8 })).toMatchObject({
      recoveredOperationIds: [],
      pending: [
        { operationId: fixture.preparation.operationId, code: "awaiting-settlement-result" },
      ],
    });
    expect(fixture.mintObservations()).toBe(1);
  });

  // The status read only chooses the pass cadence. An unavailable or foreign
  // status keeps the normal pass and records no mint failure, so the mint
  // schedule still waits exactly for expiry and the operation has no error.
  it.each(["unavailable", "foreign"] as const)(
    "keeps the normal pass for a found order whose status read is %s",
    async (read) => {
      const now = 20_000;
      const database = createDatabase();
      const fixture = foundSettlingOrder(
        database,
        `range-found-order-status-${read}`,
        () => now,
        read === "unavailable"
          ? { orderStatusFailure: true }
          : {
              orderStatus: {
                ...discoveredOrderStatus(),
                orderId: "55555555-5555-4555-8555-555555555555",
              },
            },
      );
      await fixture.submitWithLostResponse();

      expect(await fixture.coordinator.recoverPage({ seed: SEED, limit: 8 })).toEqual({
        recoveredOperationIds: [],
        pending: [
          {
            operationId: fixture.preparation.operationId,
            revision: expect.any(Number),
            code: "awaiting-settlement-result",
            retryAtMs: null,
          },
        ],
        attention: [],
        refused: [],
        nextCursor: null,
      });
      expect(fixture.schedule.state(walletScopeId(), fixture.preparation.operationId, now)).toEqual(
        {
          kind: "waiting",
          nextAttemptAtMs:
            fixture.preparation.expiry * 1_000 + BROWSER_RANGE_REFUND_CLOCK_MARGIN_MS,
        },
      );
      expect(fixture.engine.statusCalls).toBe(1);
    },
  );

  // Each active or filled order can still give a settlement result, also
  // without a settlement group in its status.
  it.each(["resting", "partially_filled", "filled"] as const)(
    "keeps the normal pass for a found %s order",
    async (status) => {
      const database = createDatabase();
      const fixture = foundSettlingOrder(database, `range-found-order-${status}`, () => 20_000, {
        orderStatus: { ...discoveredOrderStatus(), status },
      });
      await fixture.submitWithLostResponse();

      expect(await fixture.coordinator.recoverPage({ seed: SEED, limit: 8 })).toMatchObject({
        pending: [
          {
            operationId: fixture.preparation.operationId,
            code: "awaiting-settlement-result",
            retryAtMs: null,
          },
        ],
      });
    },
  );

  // The order cannot settle any more: it ended without a fill, or the engine
  // does not know it. Its inputs stay UNSPENT until expiry, so the pass waits
  // for expiry.
  it.each([
    "cancelled",
    "expired",
    "evicted_capacity",
    "rejected_capacity",
    "failed",
    "unknown",
  ] as const)("waits for expiry for a found %s order without a fill", async (status) => {
    const database = createDatabase();
    const preparation = persistedPreparation(`range-found-order-${status}`);
    let sent: CreateSettlementCapabilityRequest | undefined;
    const engine = engineMock({
      onSubmit: async (request) => {
        sent = request.settlementCapabilityAdmission;
      },
      submitFailure: true,
      lookup: () => orderLookup(sent!),
      orderStatus: status === "unknown" ? null : { ...discoveredOrderStatus(), status },
    });
    const coordinator = createCoordinator(database, sourceWallet(), engine, {
      now: () => 20_000,
      createMintRecovery: refundableRecovery(preparation),
    });
    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id)],
      }),
    ).rejects.toMatchObject({ code: "order-submission-uncertain" });

    expect(await coordinator.recoverPage({ seed: SEED, limit: 8 })).toMatchObject({
      pending: [
        {
          operationId: preparation.operationId,
          code: "awaiting-authorization-expiry",
          retryAtMs: preparation.expiry * 1_000 + BROWSER_RANGE_REFUND_CLOCK_MARGIN_MS,
        },
      ],
    });
  });

  // The engine no longer serves the stage route or the reference form of the
  // order request (ADR-037, amendment of 2026-11-20). A stored release 4 record
  // still reads, makes only engine reads, waits for authorization expiry, and
  // then refunds (ADR-049 rule 2).
  it.each([
    ["capability-requested", null],
    ["capability-bound", RELEASE4_BOUND_CAPABILITY],
  ] as const)(
    "a release 4 %s record sends no creating request, waits for expiry, then refunds",
    async (lifecycleState, capability) => {
      const database = createRefundDatabase();
      const preparation = persistedPreparation(`range-release4-${lifecycleState}`);
      let now = 20_000;
      const engine = recordedEngine(engineMock({ submitFailure: true }));
      const coordinator = createCoordinator(database, sourceWallet(), engine.engine, {
        now: () => now,
        createMintRecovery: refundableRecovery(preparation),
        executeRefundSwap: async (_mintUrl, request) => ({
          signatures: request.outputs.map(signBlindedMessage),
        }),
      });
      await expect(
        coordinator.prepareAndSubmit({
          seed: SEED,
          preparation,
          candidates: [sourceProof(preparation.offerKeyset.id)],
        }),
      ).rejects.toMatchObject({ code: "order-submission-uncertain" });
      await rewriteAsRelease4Journal(database, preparation.operationId, lifecycleState, capability);
      engine.calls.length = 0;

      // Before expiry the mint reports every authorization input UNSPENT.
      expect(await coordinator.recoverPage({ seed: SEED, limit: 8 })).toMatchObject({
        recoveredOperationIds: [],
        pending: [{ operationId: preparation.operationId, code: "awaiting-authorization-expiry" }],
      });
      expect(
        (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
          ?.lifecycleState,
      ).toBe(lifecycleState);

      now = preparation.expiry * 1_000 + BROWSER_RANGE_REFUND_CLOCK_MARGIN_MS;
      expect(await coordinator.recoverPage({ seed: SEED, limit: 8 })).toMatchObject({
        recoveredOperationIds: [preparation.operationId],
        pending: [],
      });
      expect(
        (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
          ?.lifecycleState,
      ).toBe("terminal");
      expect(await database.custodyReservations.count()).toBe(0);
      // Recovery read the engine only: no stage request and no order request.
      expect(engine.calls.filter((name) => !ENGINE_READS.has(name))).toEqual([]);
    },
  );

  it.each(["source-completion", "order-requested", "capability-requested"] as const)(
    "refunds expired %s without a creating request",
    async (stage) => {
      const database = createRefundDatabase();
      const preparation = persistedPreparation(`range-expired-${stage}`);
      let now = preparation.expiry * 1_000 - 1_000;
      const engine = engineMock({ submitFailure: true });
      const wallet = sourceWallet({
        onComplete: async () => {
          if (stage === "source-completion") now = preparation.expiry * 1_000;
        },
      });
      const beforeCreateCapability = vi.fn(async () => {});
      const coordinator = createCoordinator(database, wallet, engine, {
        now: () => now,
        beforeCreateCapability,
        createMintRecovery: refundableRecovery(preparation),
        executeRefundSwap: async (_mintUrl, request) => ({
          signatures: request.outputs.map(signBlindedMessage),
        }),
      });
      await expect(
        coordinator.prepareAndSubmit({
          seed: SEED,
          preparation,
          candidates: [sourceProof(preparation.offerKeyset.id)],
        }),
      ).rejects.toMatchObject({
        code: stage === "source-completion" ? "order-attempt-ended" : "order-submission-uncertain",
      });
      if (stage === "capability-requested")
        await rewriteAsRelease4Journal(database, preparation.operationId, stage, null);

      now = preparation.expiry * 1_000;
      expect(await coordinator.recoverPage({ seed: SEED, limit: 8 })).toMatchObject({
        recoveredOperationIds: [preparation.operationId],
        pending: [],
      });
      // At expiry, recovery does not read the lookup.
      expect(engine.lookupCalls).toBe(0);
      expect(beforeCreateCapability).toHaveBeenCalledTimes(stage === "source-completion" ? 0 : 1);
      expect(engine.submitCalls).toBe(stage === "source-completion" ? 0 : 1);
      expect(await database.custodyReservations.count()).toBe(0);
      expect(
        (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
          ?.lifecycleState,
      ).toBe("terminal");
    },
  );

  it("sends the signed pair once and never replaces a rejected note with a plain comment", async () => {
    const database = createDatabase();
    const preparation = persistedPreparation("range-note-refusal");
    const event = {
      id: "11".repeat(32),
      pubkey: "22".repeat(32),
      createdAt: 20,
      sig: "33".repeat(64),
    };
    const orderComment = {
      comment: null,
      nostrNote: {
        ...event,
        kind: 1 as const,
        tags: [
          ["r", "https://example.test"],
          ["t", "bitcaster"],
        ],
        content: "Reason",
      },
      nostrNoteDeletion: {
        ...event,
        id: "44".repeat(32),
        kind: 5 as const,
        tags: [
          ["e", event.id],
          ["k", "1"],
        ],
        content: "",
      },
    };
    const engine = engineMock({
      onSubmit: async (request) => {
        expect(request).toMatchObject(orderComment);
        throw new EngineClientError(400, "refused", "order-invalid-note");
      },
    });
    const coordinator = createCoordinator(database, sourceWallet(), engine);
    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        orderComment,
        candidates: [sourceProof(preparation.offerKeyset.id)],
      }),
    ).rejects.toMatchObject({ code: "order-invalid-note" });
    await coordinator.recoverPage({ seed: SEED, limit: 8 });
    expect(engine.submitCalls).toBe(1);
    expect(engine.lookupCalls).toBe(0);
  });

  it("refunds a definitively refused order request after expiry", async () => {
    const database = createRefundDatabase();
    const preparation = singleInput.preparation;
    let now = 20_000;
    const engine = engineMock({
      onSubmit: async () => {
        throw new EngineClientError(
          400,
          "controlled settlement capability policy refusal",
          "settlement-capability-policy-rejected",
        );
      },
    });
    const recoveryOptions = {
      now: () => now,
      createMintRecovery: refundableRecovery(preparation),
      executeRefundSwap: async (_mintUrl, request) => ({
        signatures: request.outputs.map(signBlindedMessage),
      }),
    } satisfies Parameters<typeof createCoordinator>[3];
    const coordinator = createCoordinator(database, sourceWallet(), engine, recoveryOptions);

    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id)],
      }),
    ).rejects.toMatchObject({ code: "settlement-capability-policy-rejected" });
    expect(
      (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
        ?.lifecycleState,
    ).toBe("order-request-rejected");
    expect(engine.submitCalls).toBe(1);

    const beforeExpiry = await coordinator.recoverPage({ seed: SEED, limit: 8 });
    expect(beforeExpiry.pending).toMatchObject([
      { operationId: preparation.operationId, code: "awaiting-authorization-expiry" },
    ]);
    expect(engine.submitCalls).toBe(1);
    expect(engine.lookupCalls).toBe(0);
    expect(
      (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
        ?.lifecycleState,
    ).toBe("order-request-rejected");
    expect(await database.custodyReservations.count()).toBeGreaterThan(0);
    expect(
      (await database.custodyProofs.toArray()).some(
        ({ selectability }) => selectability === "locked",
      ),
    ).toBe(true);

    now = preparation.expiry * 1_000;
    const afterExpiry = await coordinator.recoverPage({ seed: SEED, limit: 8 });
    expect(afterExpiry).toEqual({
      recoveredOperationIds: [preparation.operationId],
      pending: [],
      attention: [],
      refused: [],
      nextCursor: null,
    });
    expect(engine.submitCalls).toBe(1);
    expect(await database.custodyReservations.count()).toBe(0);

    const outerOperationId = custodyOperationId(preparation.operationId);
    const outerCustody = await new BrowserDurableCustodyAdapter(database).readOperation(
      walletScope(),
      outerOperationId,
    );
    expect(outerCustody?.operation.state).toBe("aborted");
    const predecessorIds = outerCustody?.operation.proofStorage.lineage.predecessorProofIds ?? [];
    expect(predecessorIds.length).toBeGreaterThan(0);

    const refundId = deriveDurableCtfRangeRefundOperationId(preparation.operationId);
    const refund = await database.proofOperations.get(refundId);
    expect(refund).toMatchObject({
      kind: "ctf-range-refund",
      state: "completed",
      metadata: { rangeOperationId: preparation.operationId },
    });
    const refundProofs = refund?.resultProofs?.refund ?? [];
    expect(refundProofs.length).toBeGreaterThan(0);
    const refundProofIds = refundProofs.map((proof) =>
      deriveDurableCustodyProofId({
        scopeId: walletScopeId(),
        normalizedMint: preparation.mintUrl,
        unit: "msat",
        keysetId: proof.id,
        secret: proof.secret,
      }),
    );
    expect(new Set(refundProofIds).size).toBe(refundProofs.length);
    expect(refundProofIds.some((proofId) => predecessorIds.includes(proofId))).toBe(false);

    const custodyProofs = await database.custodyProofs.toArray();
    const predecessorProofs = custodyProofs.filter(({ proofId }) =>
      predecessorIds.includes(proofId),
    );
    expect(predecessorProofs).toHaveLength(predecessorIds.length);
    expect(predecessorProofs.every(({ selectability }) => selectability === "spent")).toBe(true);
    expect(custodyProofs.filter(({ selectability }) => selectability === "locked")).toHaveLength(0);

    const selectableRefundProofs = custodyProofs.filter(({ proofId }) =>
      refundProofIds.includes(proofId),
    );
    expect(selectableRefundProofs).toHaveLength(refundProofs.length);
    expect(
      selectableRefundProofs.every(({ selectability }) => selectability === "selectable"),
    ).toBe(true);
    const verifiedRefundValue = refundProofs.reduce(
      (total, proof) => total + amountToNumber(proof.amount),
      0,
    );
    const selectableRefundValue = selectableRefundProofs.reduce(
      (total, proof) => total + proof.amount,
      0,
    );
    expect(verifiedRefundValue).toBeGreaterThan(0);
    expect(selectableRefundValue).toBe(verifiedRefundValue);
    expect(
      (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
        ?.lifecycleState,
    ).toBe("terminal");
  });

  it.each(MISMATCHED_REFUND_READINGS)(
    "keeps an expired refund pending without a swap when its input reading is %s",
    async (name, read) => {
      const outcome = await refundRefusedOrderAfterExpiry(`mismatch-${name}`, read);

      expect(outcome.page.recoveredOperationIds).toEqual([]);
      expect(outcome.page.pending).toMatchObject([
        { operationId: outcome.preparation.operationId, code: "recovery-pending" },
      ]);
      expect(outcome.swaps).toBe(0);
      expect(await outcome.database.custodyReservations.count()).toBeGreaterThan(0);
      expect(
        (
          await readCtfRangePreparation(
            walletScopeId(),
            outcome.preparation.operationId,
            outcome.database,
          )
        )?.lifecycleState,
      ).toBe("order-request-rejected");
    },
  );

  it("refunds an expired request whose unspent reading lists the inputs in another order", async () => {
    const outcome = await refundRefusedOrderAfterExpiry("reordered", (proofs) =>
      proofs.map((proof) => inputState(proof, "UNSPENT")).reverse(),
    );

    expect(outcome.page.recoveredOperationIds).toEqual([outcome.preparation.operationId]);
    expect(outcome.swaps).toBe(1);
    expect(
      (
        await readCtfRangePreparation(
          walletScopeId(),
          outcome.preparation.operationId,
          outcome.database,
        )
      )?.lifecycleState,
    ).toBe("terminal");
  });

  it("isolates a transient outer recovery failure from the next page record", async () => {
    const first = persistedPreparation("range-page-first");
    const second = persistedPreparation("range-page-second");
    const firstProof = sourceProof(first.offerKeyset.id, 4, "page-source-first");
    const secondProof = sourceProof(second.offerKeyset.id, 4, "page-source-second");
    const database = createDatabase([
      storedSourceProof(firstProof),
      storedSourceProof(secondProof),
    ]);
    const preparations = new Map([
      [first.operationId, first],
      [second.operationId, second],
    ]);
    const coordinator = createCoordinator(database, sourceWallet(), engineMock(), {
      createMintRecovery: (operation) => {
        const preparation = preparations.get(operation.operationId);
        if (preparation === undefined) throw new Error("unexpected range operation");
        const resolveKeyset = createCtfRangeOrderPreparationKeysetResolver(preparation);
        return {
          async loadUncertainRecoveryObservation(input) {
            if (operation.operationId === first.operationId) {
              throw new CtfRangeRecoveryTransportError(
                "injected NUT-09 transport failure",
                new Error("offline"),
              );
            }
            const allManifestRecovery = {
              queriedOutputs: buildDurableCtfRangeRecoveryQuery(operation, null).outputs,
              restoredOutputs: [],
              signatures: [],
              queryCompleted: false,
            };
            return {
              allManifestRecovery,
              resolveKeyset,
              observation: {
                selection: input.selection,
                inputStates: [],
                ...allManifestRecovery,
                now: input.now,
              },
            };
          },
        };
      },
    });
    await coordinator.prepareAndSubmit({
      seed: SEED,
      preparation: first,
      candidates: [firstProof],
    });
    await coordinator.prepareAndSubmit({
      seed: SEED,
      preparation: second,
      candidates: [secondProof],
    });

    const recovery = await coordinator.recoverPage({ seed: SEED, limit: 8 });

    expect(recovery.recoveredOperationIds).toEqual([]);
    expect(recovery.pending).toMatchObject([
      { operationId: first.operationId, code: "recovery-pending" },
      { operationId: second.operationId, code: "recovery-pending" },
    ]);
  });

  it("does not bind the foreign capability of an accepted response", async () => {
    const database = createDatabase();
    const preparation = persistedPreparation("range-foreign-capability");
    const engine = engineMock({ foreignCapability: true });
    const coordinator = createCoordinator(database, sourceWallet(), engine);

    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id)],
      }),
    ).rejects.toMatchObject({ code: "order-submission-uncertain" });

    expect(engine.submitCalls).toBe(1);
    const journal = await readCtfRangePreparation(
      walletScopeId(),
      preparation.operationId,
      database,
    );
    expect(journal?.lifecycleState).toBe("order-requested");
    expect(journal?.capability).toBeNull();
    // The lookup finds no order with the local artifact; the record waits.
    await expect(coordinator.recoverPage({ seed: SEED, limit: 8 })).resolves.toMatchObject({
      recoveredOperationIds: [],
      pending: [
        {
          operationId: preparation.operationId,
          revision: 1,
          code: "awaiting-order-confirmation",
        },
      ],
    });
    expect(engine.submitCalls).toBe(1);
    expect(
      (await database.proofs.toArray()).every(
        ({ reservedBy }) => reservedBy === custodyOperationId(preparation.operationId),
      ),
    ).toBe(true);
  });

  it("keeps a curated capability rejection code without exposing provider detail", async () => {
    const database = createDatabase();
    const preparation = persistedPreparation("range-capability-coded-rejection");
    const engine = engineMock({
      onSubmit: async () => {
        throw new EngineClientError(
          400,
          "provider response contains a secret",
          "settlement-capability-invalid-artifact",
          "provider detail contains a secret",
        );
      },
    });
    const coordinator = createCoordinator(database, sourceWallet(), engine);

    const rejection = await coordinator
      .prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id)],
      })
      .catch((error: unknown) => error);
    expect(rejection).toMatchObject({
      code: "settlement-capability-invalid-artifact",
      message: en.walletRecovery.errors["settlement-capability-invalid-artifact"],
    });
    expect(String(rejection)).not.toContain("secret");
    expect((rejection as { cause?: unknown }).cause).toBeUndefined();
    expect(engine.submitCalls).toBe(1);
    expect(
      (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
        ?.lifecycleState,
    ).toBe("order-request-rejected");
  });

  it.each([
    [403, "market-closed"],
    [404, "order-capability-not-found"],
    [409, "order-capability-route-mismatch"],
    [409, "order-capability-not-current"],
  ] as const)(
    "keeps order-requested after %s %s, which a replay of a committed order can answer",
    async (status, code) => {
      const database = createDatabase();
      const preparation = persistedPreparation(`range-replay-${code}`);
      const engine = engineMock({
        onSubmit: async () => {
          throw new EngineClientError(status, "{}", code);
        },
      });
      const coordinator = createCoordinator(database, sourceWallet(), engine);
      await expect(
        coordinator.prepareAndSubmit({
          seed: SEED,
          preparation,
          candidates: [sourceProof(preparation.offerKeyset.id)],
        }),
      ).rejects.toMatchObject({ code: "order-submission-uncertain" });
      expect(
        (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
          ?.lifecycleState,
      ).toBe("order-requested");
    },
  );

  it("records only a documented definitive refusal as order-request-rejected", async () => {
    const database = createDatabase();
    const preparation = persistedPreparation("range-definitive-rejection");
    const engine = engineMock({
      onSubmit: async () => {
        throw new EngineClientError(409, "{}", "order-processing-conflict");
      },
    });
    const coordinator = createCoordinator(database, sourceWallet(), engine);

    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id)],
      }),
    ).rejects.toMatchObject({ code: "order-processing-conflict" });

    expect(engine.submitCalls).toBe(1);
    expect(
      (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
        ?.lifecycleState,
    ).toBe("order-request-rejected");
    // Nothing was committed, so recovery uses only the mint and reads no engine order.
    expect(await coordinator.recoverPage({ seed: SEED, limit: 8 })).toMatchObject({
      pending: [{ operationId: preparation.operationId, code: "recovery-pending" }],
    });
    expect(engine.lookupCalls).toBe(0);
    expect(engine.submitCalls).toBe(1);
    expect(
      (await database.proofs.toArray()).every(
        ({ reservedBy }) => reservedBy === custodyOperationId(preparation.operationId),
      ),
    ).toBe(true);
  });

  it.each([
    [409, "order-market-closed", "This market is closed. No order was placed."],
    [403, "numeric-market-ended", "Trading in this market has ended."],
    [
      409,
      "numeric-near-bound",
      "No new orders now, because the index is close to the end of this range. Try again later.",
    ],
    [409, "numeric-position-limit", "This amount is too large right now. Try a smaller amount."],
    [409, "numeric-order-too-small", "This amount is too small. Try a larger amount."],
    [
      409,
      "numeric-flow-limit",
      "Too many orders are open right now. No order was placed. Try a smaller amount, or wait a minute.",
    ],
    [503, "order-price-unavailable", "No price arrived in time. No order was placed. Try again."],
  ])(
    "keeps the reason of a refusal, not provider detail (%i %s)",
    async (status, code, message) => {
      const database = createDatabase();
      const preparation = persistedPreparation("range-coded-submission-rejection");
      const engine = engineMock({
        onSubmit: async () => {
          // The client sends these two again. The last refusal arrives after the wait.
          if (code === "numeric-flow-limit" || code === "order-price-unavailable")
            throw new OrderQuoteRefreshWaitStopped("budget", true, code);
          throw new EngineClientError(
            status,
            "provider response contains a secret",
            code,
            "provider detail contains a secret",
          );
        },
      });
      const coordinator = createCoordinator(database, sourceWallet(), engine);

      const rejection = await coordinator
        .prepareAndSubmit({
          seed: SEED,
          preparation,
          candidates: [sourceProof(preparation.offerKeyset.id)],
        })
        .catch((error: unknown) => error);
      expect(rejection).toMatchObject({ code, message });
      expect(String(rejection)).not.toContain("secret");
      expect((rejection as { cause?: unknown }).cause).toBeUndefined();
    },
  );

  it("does not classify a foreign submit response as a definitive rejection", async () => {
    const database = createDatabase();
    const preparation = persistedPreparation("range-foreign-submit");
    const engine = engineMock({ foreignOrderResponse: true });
    const coordinator = createCoordinator(database, sourceWallet(), engine);

    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id)],
      }),
    ).rejects.toMatchObject({ code: "order-submission-uncertain" });

    expect(
      (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
        ?.lifecycleState,
    ).toBe("order-requested");
  });

  it("keeps a matching but resting immediate-order response uncertain", async () => {
    const database = createDatabase();
    const preparation = persistedPreparation("range-resting-submit");
    const coordinator = createCoordinator(
      database,
      sourceWallet(),
      engineMock({ restingOrderResponse: true }),
    );

    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id)],
      }),
    ).rejects.toMatchObject({ code: "order-submission-uncertain" });

    expect(
      (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
        ?.lifecycleState,
    ).toBe("order-requested");
  });

  it.each([
    ["partial FOK", "FOK", { status: "partially_filled" }],
    ["foreign divisibility", "FOK", { divisibility: 1_000_000 }],
  ] as const)("keeps a %s response uncertain", async (_label, timeInForce, submitResponse) => {
    const database = createDatabase();
    const preparation = persistedPreparation(`range-${timeInForce}-invalid-submit`, timeInForce);
    const coordinator = createCoordinator(database, sourceWallet(), engineMock({ submitResponse }));

    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id)],
      }),
    ).rejects.toMatchObject({ code: "order-submission-uncertain" });
  });

  // The fixture FOK requests 1,000 face subunits. The engine refuses a FOK
  // as cancelled, or as failed when it cannot process the order.
  it.each([
    { status: "cancelled", remainingAmountSubunits: 1_000, expected: "order-submitted" },
    { status: "cancelled", remainingAmountSubunits: 400, expected: "order-submission-uncertain" },
    { status: "cancelled", remainingAmountSubunits: 0, expected: "order-submission-uncertain" },
    { status: "failed", remainingAmountSubunits: 1_000, expected: "order-submitted" },
    { status: "failed", remainingAmountSubunits: 0, expected: "order-submission-uncertain" },
  ] as const)(
    "classifies a $status FOK acknowledgement with $remainingAmountSubunits remaining as $expected",
    async ({ status, remainingAmountSubunits, expected }) => {
      const database = createDatabase();
      const preparation = persistedPreparation(`range-${status}-${remainingAmountSubunits}`);
      const coordinator = createCoordinator(
        database,
        sourceWallet(),
        engineMock({ submitResponse: { status, remainingAmountSubunits } }),
      );

      const submitted = coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id)],
      });

      if (expected === "order-submitted") {
        await expect(submitted).resolves.toMatchObject({
          status,
          remainingAmountSubunits,
        });
      } else {
        await expect(submitted).rejects.toMatchObject({ code: expected });
      }
      expect(
        (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
          ?.lifecycleState,
      ).toBe(expected === "order-submitted" ? "order-submitted" : "order-requested");
    },
  );

  it("does not classify a post-submit journal failure as a definitive rejection", async () => {
    const database = createDatabase();
    const preparation = persistedPreparation("range-journal-failure");
    const engine = engineMock({
      onSubmit: async () => {
        database.ctfRangePreparations.hook("updating", () => {
          throw new Error("injected journal failure");
        });
      },
    });
    const coordinator = createCoordinator(database, sourceWallet(), engine);

    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id)],
      }),
    ).rejects.toMatchObject({ code: "order-submission-uncertain" });

    expect(
      (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
        ?.lifecycleState,
    ).toBe("order-requested");
  });

  it("propagates durable preparation corruption instead of hiding it as pending", async () => {
    const database = createDatabase();
    const preparation = persistedPreparation("range-corrupt");
    const coordinator = createCoordinator(
      database,
      sourceWallet({ onComplete: async () => Promise.reject(new Error("uncertain")) }),
      engineMock(),
    );
    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id)],
      }),
    ).rejects.toMatchObject({ code: "mint-source-uncertain" });
    await database.ctfRangePreparations.update([walletScopeId(), preparation.operationId], {
      preparationBytes: new Uint8Array([0]),
    });

    await expect(coordinator.recoverPage({ seed: SEED, limit: 8 })).rejects.toThrow();
  });

  it("propagates a foreign discovered order status of a release 4 record", async () => {
    const database = createDatabase();
    const preparation = persistedPreparation("range-foreign-status");
    const foreignStatus = { ...discoveredOrderStatus(), marketId: `${CONDITION_ID}-NO` };
    const engine = engineMock({ submitFailure: true, orderStatus: foreignStatus });
    const coordinator = createCoordinator(database, sourceWallet(), engine);
    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id)],
      }),
    ).rejects.toMatchObject({ code: "order-submission-uncertain" });
    await rewriteAsRelease4Journal(database, preparation.operationId, "capability-bound", {
      artifactId: "11111111-1111-4111-8111-111111111111",
      bindingDigest: "22".repeat(32),
      artifactDigest: "33".repeat(32),
      orderId: "44444444-4444-4444-8444-444444444444",
    });

    await expect(coordinator.recoverPage({ seed: SEED, limit: 8 })).rejects.toThrow(
      "foreign range order status",
    );
  });

  it("accepts FOK and acquires the exact exclusive profile lock", async () => {
    const database = createDatabase();
    const preparation = persistedPreparation("range-fok", "FOK");
    const locks: Array<{ name: string; mode: LockMode | undefined }> = [];
    const coordinator = createCoordinator(database, sourceWallet(), engineMock(), {
      lockManager: recordingLockManager(locks),
    });

    await coordinator.prepareAndSubmit({
      seed: SEED,
      preparation,
      candidates: [sourceProof(preparation.offerKeyset.id)],
    });

    expect(locks).toEqual([
      { name: `bitcaster:wallet-profile:${walletScopeId()}`, mode: "exclusive" },
      { name: `bitcaster:wallet-profile:${walletScopeId()}`, mode: "exclusive" },
      { name: `bitcaster:wallet-profile:${walletScopeId()}`, mode: "exclusive" },
    ]);
  });

  it("recovers after a page ended while it owned the custody scope", async () => {
    const database = createDatabase();
    // A page that reloads or navigates while it owns the scope never releases
    // it. The browser then releases the page's profile Web Lock only. The
    // scope row keeps the owner that the ended page wrote.
    // The fixture clock starts at 20 000 ms, inside the lease.
    const observedAtMs = 19_000;
    const ended = await claimScopeForEndedPage(database, walletScope(), {
      incarnationId: "browser-range:ended-page",
      observedAtMs,
      leaseExpiresAtMs: observedAtMs + 600_000,
    });
    const coordinator = createCoordinator(database, sourceWallet(), engineMock());

    await expect(coordinator.recoverPage({ seed: SEED, limit: 8 })).resolves.toMatchObject({
      recoveredOperationIds: [],
      pending: [],
      nextCursor: null,
    });

    const scopeRow = await database.custodyScopes.get(walletScopeId());
    expect(scopeRow?.state.owner).toBeNull();
    expect(scopeRow?.state.fencingEpoch).toBe(ended.fencingEpoch + 1);
  });

  it("rejects an invalid recovery page limit", async () => {
    const coordinator = createCoordinator(createDatabase(), sourceWallet(), engineMock());
    await expect(coordinator.recoverPage({ seed: SEED, limit: 0 })).rejects.toThrow();
  });

  it("recovers only the preparation bound to the notified engine order", async () => {
    const database = createDatabase();
    const engine = engineMock();
    const coordinator = createCoordinator(database, sourceWallet(), engine);
    const target = persistedPreparation("range-targeted-recovery");
    const other = {
      ...persistedPreparation("range-other-recovery"),
      request: {
        ...persistedPreparation("range-other-recovery").request,
        clientOrderId: "client-other-recovery",
      },
    };
    await bindJournalCapability(database, target, "44444444-4444-4444-8444-444444444444");
    await bindJournalCapability(database, other, "55555555-5555-4555-8555-555555555555");
    await expect(
      coordinator.recoverClientOrder({
        seed: SEED,
        clientOrderId: target.request.clientOrderId,
      }),
    ).resolves.toMatchObject({
      recoveredOperationIds: [],
      pending: [{ operationId: target.operationId, code: "recovery-pending" }],
    });
    expect(engine.statusCalls).toBe(1);
    expect(
      await readCtfRangePreparation(walletScopeId(), other.operationId, database),
    ).toMatchObject({ lifecycleState: "capability-bound" });
  });

  it("does nothing when no active preparation has the pending client order ID", async () => {
    const database = createDatabase();
    const engine = engineMock();
    const coordinator = createCoordinator(database, sourceWallet(), engine);

    await expect(
      coordinator.recoverClientOrder({ seed: SEED, clientOrderId: "client-missing" }),
    ).resolves.toEqual({ recoveredOperationIds: [], pending: [], attention: [], refused: [] });
    expect(engine.statusCalls).toBe(0);
  });

  it("rejects an aggregate source result above 512 proofs before decoding", () => {
    const proof = { id: "invalid", amount: 1, secret: "s", C: "c" };
    expect(() =>
      decodeBrowserPersistedSourceResult({
        schemaVersion: 1,
        authorization: Array<unknown>(257).fill(proof),
        keep: Array<unknown>(256).fill(proof),
      }),
    ).toThrow("aggregate proof limit");
  });

  it("refunds the exact outer authorization after expiry and makes it selectable", async () => {
    const { database, preparation } = exactBuy.copy();
    const now = preparation.expiry * 1_000;
    let refundTransportUnavailable = true;
    const wallet = sourceWallet();
    const engine = engineMock({ resultFailure: true });
    const recoveryOptions = {
      now: () => now,
      createMintRecovery: refundableRecovery(preparation),
      executeRefundSwap: async (_mintUrl, request) => ({
        signatures: (() => {
          if (refundTransportUnavailable) {
            refundTransportUnavailable = false;
            throw new Error("refund transport is offline");
          }
          return request.outputs.map(signBlindedMessage);
        })(),
      }),
    } satisfies Parameters<typeof createCoordinator>[3];

    const restarted = createCoordinator(database, wallet, engine, recoveryOptions);
    expect(await restarted.recoverPage({ seed: SEED, limit: 8 })).toMatchObject({
      recoveredOperationIds: [],
      pending: [{ operationId: preparation.operationId, code: "recovery-pending" }],
    });
    const recovery = await restarted.recoverPage({ seed: SEED, limit: 8 });

    expect(recovery).toEqual({
      recoveredOperationIds: [preparation.operationId],
      pending: [],
      attention: [],
      refused: [],
      nextCursor: null,
    });
    const outerOperationId = custodyOperationId(preparation.operationId);
    const custody = await new BrowserDurableCustodyAdapter(database).readOperation(
      walletScope(),
      outerOperationId,
    );
    expect(custody?.operation.state).toBe("aborted");
    expect(await database.custodyReservations.count()).toBe(0);
    expect(
      (await database.custodyProofs.toArray()).filter(
        ({ selectability }) => selectability === "selectable",
      ),
    ).toHaveLength(1);
    const refundId = deriveDurableCtfRangeRefundOperationId(preparation.operationId);
    expect(await database.proofOperations.get(refundId)).toMatchObject({
      kind: "ctf-range-refund",
      state: "completed",
      metadata: { rangeOperationId: preparation.operationId },
    });
    const legacyProofs = await database.proofs.toArray();
    expect(legacyProofs).toHaveLength(1);
    expect(legacyProofs[0]).not.toHaveProperty("reservedBy");
    expect(
      (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
        ?.lifecycleState,
    ).toBe("terminal");
  });

  it.each([
    { field: "maximum", maxQuotePaymentSubunits: 3, minQuotePaymentSubunits: null },
    { field: "minimum", maxQuotePaymentSubunits: 2, minQuotePaymentSubunits: 1 },
  ])(
    "retains recovery authority when order status changes the accepted $field bound",
    async (bounds) => {
      const preparation = persistedPreparation("range-status-bound-" + bounds.field);
      const database = createDatabase();
      let now = 20_000;
      let refundCalls = 0;
      const engine = engineMock({
        submitResponse: { status: "cancelled", remainingAmountSubunits: 1_000 },
        orderStatus: { ...discoveredOrderStatus(), ...bounds, status: "cancelled" },
      });
      const coordinator = createCoordinator(database, sourceWallet(), engine, {
        now: () => now,
        createMintRecovery: refundableRecovery(preparation),
        executeRefundSwap: async (_mintUrl, request) => {
          refundCalls += 1;
          return { signatures: request.outputs.map(signBlindedMessage) };
        },
      });
      await coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id)],
      });
      now = preparation.expiry * 1_000;
      expect(await coordinator.recoverPage({ seed: SEED, limit: 8 })).toMatchObject({
        recoveredOperationIds: [],
        pending: [{ operationId: preparation.operationId, code: "recovery-pending" }],
      });
      expect(refundCalls).toBe(0);
      expect(engine.submitCalls).toBe(1);
      expect(await database.custodyReservations.count()).toBeGreaterThan(0);
      expect(
        (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
          ?.lifecycleState,
      ).toBe("order-submitted");
    },
  );

  it.each(["Buy", "Sell"] as const)(
    "refunds a cancelled %s when status omits the inapplicable bound",
    async (side) => {
      const preparation = await numericPreparation("HI", 1, side);
      const buy = side === "Buy";
      const amount = buy ? 4 : 1_048_576;
      const proof = sourceProof(preparation.offerKeyset.id, amount);
      const conditional = { conditionId: NUMERIC_CONDITION_ID, outcomeCollection: "HI" };
      const database = createDatabase([storedSourceProof(proof, buy ? undefined : conditional)]);
      const status = {
        ...discoveredOrderStatus(),
        status: "cancelled",
        side,
        marketId: preparation.request.marketId,
        outcomeId: "HI",
        amountSubunits: NUMERIC_D,
        remainingAmountSubunits: NUMERIC_D,
        divisibility: NUMERIC_D,
      };
      if (buy) delete status.minQuotePaymentSubunits;
      else {
        delete status.maxQuotePaymentSubunits;
        status.minQuotePaymentSubunits = 2;
      }
      const engine = engineMock({
        submitResponse: {
          status: "cancelled",
          remainingAmountSubunits: NUMERIC_D,
          divisibility: NUMERIC_D,
        },
        orderStatus: decodeOrderStatusResponse(status),
      });
      let now = 20_000;
      const coordinator = createCoordinator(database, sourceWallet(), engine, {
        now: () => now,
        createMintRecovery: refundableRecovery(preparation),
        executeRefundSwap: async (_url, request) => ({
          signatures: request.outputs.map(signBlindedMessage),
        }),
      });
      await coordinator.prepareAndSubmit({ seed: SEED, preparation, candidates: [proof] });
      now = preparation.expiry * 1000 + BROWSER_RANGE_REFUND_CLOCK_MARGIN_MS;
      expect(
        (await coordinator.recoverPage({ seed: SEED, limit: 8 })).recoveredOperationIds,
      ).toEqual([preparation.operationId]);
      expect(engine.statusCalls).toBeGreaterThan(0);
      expect(
        await database.proofOperations.get(
          deriveDurableCtfRangeRefundOperationId(preparation.operationId),
        ),
      ).toMatchObject({ state: "completed" });
      const available = await getBoundedCanonicalRangeProofsForKeyset(
        MINT_URL,
        {
          scopeId: walletScopeId(),
          unit: "msat",
          keysetId: preparation.offerKeyset.id,
          asset: buy ? { kind: "regular" } : { kind: "conditional", ...conditional },
        },
        database,
      );
      expect(available.reduce((sum, proof) => sum + amountToNumber(proof.amount), 0)).toBe(
        amount - 2,
      );
      expect(await database.custodyReservations.count()).toBe(0);
    },
  );

  it("returns the outcome tokens of a cancelled sell after expiry", async () => {
    const preparation = persistedPreparation("range-cancelled-sell", "FOK", { side: "Sell" });
    const conditional = { conditionId: CONDITION_ID, outcomeCollection: "YES" };
    const held = sourceProof(preparation.offerKeyset.id, 1_024);
    const database = createDatabase([storedSourceProof(held, conditional)]);
    let now = 20_000;
    let refundSwaps = 0;
    const coordinator = createCoordinator(
      database,
      answerInputStates(sourceWallet(), () => (refundSwaps > 0 ? "SPENT" : "UNSPENT")),
      engineMock({
        submitResponse: { status: "cancelled", remainingAmountSubunits: 1_000 },
        orderStatus: {
          ...discoveredOrderStatus(),
          status: "cancelled",
          side: "Sell",
          maxQuotePaymentSubunits: null,
          minQuotePaymentSubunits: 2,
        },
      }),
      {
        now: () => now,
        createMintRecovery: refundableRecovery(preparation),
        restoreRefundOutputs: restoreSignedRefundOutputs,
        executeRefundSwap: async (_mintUrl, request) => {
          refundSwaps += 1;
          return { signatures: request.outputs.map(signBlindedMessage) };
        },
      },
    );
    await coordinator.prepareAndSubmit({ seed: SEED, preparation, candidates: [held] });

    now = preparation.expiry * 1_000 + BROWSER_RANGE_REFUND_CLOCK_MARGIN_MS;
    // The mint made the refund, but the browser could not store it. A later page load continues.
    const store = vi
      .spyOn(
        BrowserDurableCustodyAdapter.prototype,
        "retireAbortedInputsAndAdmitRefundsInCurrentTransaction",
      )
      .mockRejectedValueOnce(new Error("refund was not stored"));
    await coordinator.recoverPage({ seed: SEED, limit: 8 }).catch(() => undefined);
    store.mockRestore();
    expect(await coordinator.recoverPage({ seed: SEED, limit: 8 })).toMatchObject({
      recoveredOperationIds: [preparation.operationId],
      pending: [],
      attention: [],
    });
    expect(refundSwaps).toBe(1);

    const tokens = await getBoundedCanonicalRangeProofsForKeyset(
      MINT_URL,
      {
        scopeId: walletScopeId(),
        unit: "msat",
        keysetId: preparation.offerKeyset.id,
        asset: { kind: "conditional", ...conditional },
      },
      database,
    );
    // The source swap and the refund swap each cost 1 msat.
    expect(tokens.reduce((sum, proof) => sum + amountToNumber(proof.amount), 0)).toBe(1_022);
    expect(await database.custodyReservations.count()).toBe(0);
  }, 20_000);

  it("reports a cancelled FOK as awaiting authorization expiry, then refunds it", async () => {
    const database = createRefundDatabase();
    const preparation = persistedPreparation("range-cancelled-fok-wait");
    let now = 20_000;
    const wallet = sourceWallet();
    const engine = engineMock({
      submitResponse: { status: "cancelled", remainingAmountSubunits: 1_000 },
      orderStatus: { ...discoveredOrderStatus(), status: "cancelled" },
    });
    const coordinator = createCoordinator(database, wallet, engine, {
      now: () => now,
      createMintRecovery: refundableRecovery(preparation),
      executeRefundSwap: async (_mintUrl, request) => ({
        signatures: request.outputs.map(signBlindedMessage),
      }),
    });
    await coordinator.prepareAndSubmit({
      seed: SEED,
      preparation,
      candidates: [sourceProof(preparation.offerKeyset.id)],
    });

    // Before expiry the mint reports every authorization input UNSPENT.
    expect(await coordinator.recoverPage({ seed: SEED, limit: 8 })).toEqual({
      recoveredOperationIds: [],
      pending: [
        {
          operationId: preparation.operationId,
          revision: expect.any(Number),
          code: "awaiting-authorization-expiry",
          retryAtMs: preparation.expiry * 1_000 + BROWSER_RANGE_REFUND_CLOCK_MARGIN_MS,
        },
      ],
      attention: [],
      refused: [],
      nextCursor: null,
    });

    now = preparation.expiry * 1_000;
    expect(await coordinator.recoverPage({ seed: SEED, limit: 8 })).toEqual({
      recoveredOperationIds: [preparation.operationId],
      pending: [],
      attention: [],
      refused: [],
      nextCursor: null,
    });
    expect(
      (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
        ?.lifecycleState,
    ).toBe("terminal");
    expect(engine.submitCalls).toBe(1);
  });

  // Every input stays UNSPENT until expiry, so an earlier mint check cannot
  // make progress. The engine result read still runs on every pass. The mint
  // refuses a refund before expiry by its own clock, so the wallet waits a
  // margin after expiry for a browser clock that runs a little ahead.
  it("checks a cancelled FOK at the mint again only after expiry and the clock margin", async () => {
    const database = createRefundDatabase();
    const preparation = persistedPreparation("range-cancelled-fok-expiry-wake");
    const expiryMs = preparation.expiry * 1_000;
    const refundAtMs = expiryMs + BROWSER_RANGE_REFUND_CLOCK_MARGIN_MS;
    let now = 20_000;
    let mintChecks = 0;
    const unspentAtMint = refundableRecovery(preparation);
    const engine = engineMock({
      submitResponse: { status: "cancelled", remainingAmountSubunits: 1_000 },
      orderStatus: { ...discoveredOrderStatus(), status: "cancelled" },
    });
    const coordinator = createCoordinator(database, sourceWallet(), engine, {
      now: () => now,
      recoverySchedule: new BrowserCtfRangeRecoverySchedule({ random: () => 1 }),
      createMintRecovery: (operation) => {
        const mint = unspentAtMint(operation);
        return {
          async loadUncertainRecoveryObservation(input) {
            mintChecks += 1;
            return mint.loadUncertainRecoveryObservation(input);
          },
        };
      },
      executeRefundSwap: async (_mintUrl, request) => ({
        signatures: request.outputs.map(signBlindedMessage),
      }),
    });
    await coordinator.prepareAndSubmit({
      seed: SEED,
      preparation,
      candidates: [sourceProof(preparation.offerKeyset.id)],
    });
    // The first backoff step ends long before expiry.
    expect(expiryMs - now).toBeGreaterThan(2 * 15_000);

    expect(await coordinator.recoverPage({ seed: SEED, limit: 8 })).toMatchObject({
      pending: [
        {
          operationId: preparation.operationId,
          code: "awaiting-authorization-expiry",
          retryAtMs: refundAtMs,
        },
      ],
    });
    expect(mintChecks).toBe(1);

    for (const beforeRefund of [expiryMs - 1, expiryMs, refundAtMs - 1]) {
      now = beforeRefund;
      expect(await coordinator.recoverPage({ seed: SEED, limit: 8 })).toMatchObject({
        pending: [
          {
            operationId: preparation.operationId,
            code: "awaiting-mint-retry",
            retryAtMs: refundAtMs,
          },
        ],
      });
      expect(mintChecks).toBe(1);
    }

    now = refundAtMs;
    expect(await coordinator.recoverPage({ seed: SEED, limit: 8 })).toMatchObject({
      recoveredOperationIds: [preparation.operationId],
      pending: [],
    });
    expect(mintChecks).toBe(2);
  });

  it("ends a paused capability attempt after another tab refunds it at expiry", async () => {
    const database = createRefundDatabase();
    const preparation = persistedPreparation("range-expiry-race");
    let now = 20_000;
    let releaseCapability: () => void = () => {};
    let enterCapability: () => void = () => {};
    const capabilityEntered = new Promise<void>((resolve) => {
      enterCapability = resolve;
    });
    const capabilityMayContinue = new Promise<void>((resolve) => {
      releaseCapability = resolve;
    });
    const wallet = sourceWallet();
    const engineA = engineMock();
    const coordinatorA = createCoordinator(database, wallet, engineA, {
      now: () => now,
      beforeCreateCapability: async () => {
        enterCapability();
        await capabilityMayContinue;
      },
    });
    const attempt = coordinatorA.prepareAndSubmit({
      seed: SEED,
      preparation,
      candidates: [sourceProof(preparation.offerKeyset.id)],
    });
    await capabilityEntered;

    now = preparation.expiry * 1_000;
    let refundCalls = 0;
    const engineB = engineMock();
    const coordinatorB = createCoordinator(database, wallet, engineB, {
      now: () => now,
      createMintRecovery: refundableRecovery(preparation),
      executeRefundSwap: async (_mintUrl, request) => {
        refundCalls += 1;
        return { signatures: request.outputs.map(signBlindedMessage) };
      },
    });
    await expect(coordinatorB.recoverPage({ seed: SEED, limit: 8 })).resolves.toMatchObject({
      recoveredOperationIds: [preparation.operationId],
      pending: [],
    });

    releaseCapability();
    await expect(attempt).rejects.toMatchObject({
      code: "order-attempt-ended",
      message: en.walletRecovery.errors["order-attempt-ended"],
    });
    expect(engineA.submitCalls).toBe(0);
    expect(engineB.submitCalls).toBe(0);
    expect(refundCalls).toBe(1);
    expect(await database.custodyReservations.count()).toBe(0);
    expect(
      (await database.custodyProofs.toArray()).filter(
        ({ selectability }) => selectability === "selectable",
      ),
    ).toHaveLength(1);
    expect(
      await database.proofOperations.get(
        deriveDurableCtfRangeRefundOperationId(preparation.operationId),
      ),
    ).toMatchObject({
      kind: "ctf-range-refund",
      state: "completed",
      metadata: { rangeOperationId: preparation.operationId },
    });
    expect(
      (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
        ?.lifecycleState,
    ).toBe("terminal");
  });

  it.each(["resting", "matched", "partially_filled", "cancelled"] as const)(
    "keeps a submitted %s FOK out of new and resumed refund recovery",
    async (status) => {
      const { database, preparation } = exactBuy.copy();
      const now = preparation.expiry * 1_000;
      let newRefundCalls = 0;
      let newCheckCalls = 0;
      const engine = engineMock({ resultFailure: true, orderStatus: activeFokOrderStatus(status) });
      const coordinator = createCoordinator(
        database,
        sourceWallet({ onCheck: () => (newCheckCalls += 1) }),
        engine,
        {
          now: () => now,
          createMintRecovery: refundableRecovery(preparation),
          executeRefundSwap: async () => {
            newRefundCalls += 1;
            throw new Error("active FOK must not start a refund");
          },
        },
      );

      expect(await coordinator.recoverPage({ seed: SEED, limit: 8 })).toMatchObject({
        recoveredOperationIds: [],
        pending: [{ operationId: preparation.operationId, code: "recovery-pending" }],
      });
      expect(engine.statusCalls).toBe(1);
      expect(newCheckCalls).toBe(0);
      expect(newRefundCalls).toBe(0);
      expect(
        await database.proofOperations.get(
          deriveDurableCtfRangeRefundOperationId(preparation.operationId),
        ),
      ).toBeUndefined();
      expect(
        (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
          ?.lifecycleState,
      ).toBe("order-submitted");

      database.close();
      await database.delete();
      const { database: existingDatabase, preparation: existingPreparation } = exactBuy.copy();
      const existingNow = existingPreparation.expiry * 1_000;
      const initial = createCoordinator(
        existingDatabase,
        sourceWallet(),
        engineMock({ resultFailure: true }),
        {
          now: () => existingNow,
          createMintRecovery: refundableRecovery(existingPreparation),
          executeRefundSwap: async () => {
            throw new Error("initial refund response lost");
          },
        },
      );
      await expect(initial.recoverPage({ seed: SEED, limit: 8 })).resolves.toMatchObject({
        recoveredOperationIds: [],
        pending: [{ operationId: existingPreparation.operationId, code: "recovery-pending" }],
      });
      const refundId = deriveDurableCtfRangeRefundOperationId(existingPreparation.operationId);
      expect(await existingDatabase.proofOperations.get(refundId)).toMatchObject({
        state: "prepared",
      });

      let resumedRefundCalls = 0;
      let resumedCheckCalls = 0;
      const resumedEngine = engineMock({
        resultFailure: true,
        orderStatus: activeFokOrderStatus(status),
      });
      const resumed = createCoordinator(
        existingDatabase,
        sourceWallet({ onCheck: () => (resumedCheckCalls += 1) }),
        resumedEngine,
        {
          now: () => existingNow,
          createMintRecovery: refundableRecovery(existingPreparation),
          executeRefundSwap: async () => {
            resumedRefundCalls += 1;
            throw new Error("active FOK must not resume a refund");
          },
        },
      );
      expect(await resumed.recoverPage({ seed: SEED, limit: 8 })).toMatchObject({
        recoveredOperationIds: [],
        pending: [{ operationId: existingPreparation.operationId, code: "recovery-pending" }],
      });
      expect(resumedEngine.statusCalls).toBe(1);
      expect(resumedCheckCalls).toBe(0);
      expect(resumedRefundCalls).toBe(0);
      expect(await existingDatabase.proofOperations.get(refundId)).toMatchObject({
        state: "prepared",
      });
      expect(
        (
          await readCtfRangePreparation(
            walletScopeId(),
            existingPreparation.operationId,
            existingDatabase,
          )
        )?.lifecycleState,
      ).toBe("order-submitted");
    },
  );

  it("uses exact mint recovery after expiry when the engine result is malformed", async () => {
    const database = createRefundDatabase();
    const preparation = persistedPreparation("range-malformed-engine-result");
    let now = 20_000;
    const engine = engineMock({
      result: () => ({ resultId: "foreign" }) as SettlementCapabilityResultResponse,
    });
    const coordinator = createCoordinator(database, sourceWallet(), engine, {
      now: () => now,
      createMintRecovery: refundableRecovery(preparation),
      executeRefundSwap: async (_mintUrl, request) => ({
        signatures: request.outputs.map(signBlindedMessage),
      }),
    });
    await coordinator.prepareAndSubmit({
      seed: SEED,
      preparation,
      candidates: [sourceProof(preparation.offerKeyset.id)],
    });

    now = preparation.expiry * 1_000;
    expect(await coordinator.recoverPage({ seed: SEED, limit: 8 })).toMatchObject({
      recoveredOperationIds: [preparation.operationId],
      pending: [],
    });
    expect(
      (
        await new BrowserDurableCustodyAdapter(database).readOperation(
          walletScope(),
          custodyOperationId(preparation.operationId),
        )
      )?.operation.state,
    ).toBe("aborted");
  });

  it.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ])(
    "classifies a settlement that wins the race against its refund swap: engineEnvelope=%s partialRefund=%s",
    async (engineEnvelope, partialRefund) => {
      const { database, preparation } = refundRace.copy();
      let now = preparation.expiry * 1_000;
      let settled = false;
      let refundCalls = 0;
      let restoredPlanSize = 0;
      const wallet = sourceWallet();
      answerInputStates(wallet, () => (settled ? "SPENT" : "UNSPENT"));
      const engine = engineMock({
        result: () => (engineEnvelope && settled ? refundRace.engineResult() : null),
      });
      const unspentAtMint = refundableRecovery(preparation);
      const coordinator = createCoordinator(database, wallet, engine, {
        now: () => now,
        createMintRecovery: (operation) => {
          return {
            async loadUncertainRecoveryObservation(input) {
              if (!settled) return unspentAtMint(operation).loadUncertainRecoveryObservation(input);
              const settledRecovery = refundRace.recovery();
              return {
                allManifestRecovery: settledRecovery.allManifestRecovery,
                resolveKeyset: settledRecovery.resolveKeyset,
                observation: {
                  selection: input.selection,
                  inputStates: operation.inputs.map(({ secret }) => ({
                    Y: hashToCurve(new TextEncoder().encode(secret)).toHex(true),
                    state: "SPENT" as const,
                    witness: null,
                  })),
                  ...settledRecovery.allManifestRecovery,
                  now: input.now,
                },
              };
            },
          };
        },
        executeRefundSwap: async () => {
          refundCalls += 1;
          // The settlement commits first, so the mint refuses the refund inputs.
          settled = true;
          throw new MintOperationError(11001, "Token already spent");
        },
        // A valid partial plan is not an atomic refund result. It admits no proofs.
        restoreRefundOutputs: (input) =>
          restoreDurableCtfRangeRefundOutputs({
            ...input,
            mint: {
              async restore({ outputs: planned }) {
                restoredPlanSize = planned.length;
                const outputs = partialRefund ? planned.slice(0, 1) : [];
                return { outputs, signatures: outputs.map(signBlindedMessage) };
              },
              async check() {
                throw new Error("unexpected refund proof-state request");
              },
              async getKeys() {
                throw new Error("refund recovery must not fetch fresh mint keys");
              },
            },
          }),
      });
      expect(await coordinator.recoverPage({ seed: SEED, limit: 8 })).toMatchObject({
        recoveredOperationIds: [],
        pending: [{ operationId: preparation.operationId, code: "recovery-pending" }],
      });
      expect(refundCalls).toBe(1);
      const refundId = deriveDurableCtfRangeRefundOperationId(preparation.operationId);
      expect((await database.proofOperations.get(refundId))?.state).toBe("prepared");
      const outerOperationId = custodyOperationId(preparation.operationId);
      const custody = new BrowserDurableCustodyAdapter(database);
      expect(
        (await custody.readOperation(walletScope(), outerOperationId))?.operation.result.state,
      ).toBe("none");
      expect(await removalRefusal(database)).toBe("active-wallet-work");

      now += 60 * 60 * 1_000;
      const recovered = await coordinator.recoverPage({ seed: SEED, limit: 8 });
      if (partialRefund) expect(restoredPlanSize).toBeGreaterThan(1);
      expect(recovered).toMatchObject({
        recoveredOperationIds: [preparation.operationId],
        pending: [],
      });
      expect(refundCalls).toBe(1);
      expect(engine.acknowledgeCalls).toBe(engineEnvelope ? 1 : 0);
      expect(
        (await custody.readOperation(walletScope(), outerOperationId))?.operation.result.state,
      ).toBe("applied");
      expect(
        (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
          ?.lifecycleState,
      ).toBe("terminal");
      // The settlement result retires the refund. It credits nothing, and it
      // no longer blocks a seed handoff.
      expect(await database.proofOperations.get(refundId)).toMatchObject({
        state: "Failed",
        lastError: "range settlement spent the refund inputs",
      });
      expect((await database.proofOperations.get(refundId))?.resultProofs).toBeUndefined();
      expect(await removalRefusal(database)).toBe("passed-wallet-work-checks");
    },
  );

  it("rolls back outer refund completion and restores the exact refund after restart", async () => {
    const { database, preparation } = singleInput.copy();
    const now = preparation.expiry * 1_000;
    const coordinator = createCoordinator(database, sourceWallet(), engineMock(), {
      now: () => now,
      createMintRecovery: refundableRecovery(preparation),
      executeRefundSwap: async (_mintUrl, request) => ({
        signatures: request.outputs.map(signBlindedMessage),
      }),
    });
    let injectFailure = true;
    database.proofs.hook("deleting", () => {
      if (!injectFailure) return;
      injectFailure = false;
      throw new Error("injected outer refund mirror failure");
    });

    await expect(coordinator.recoverPage({ seed: SEED, limit: 8 })).rejects.toThrow(
      "injected outer refund mirror failure",
    );

    const outerOperationId = custodyOperationId(preparation.operationId);
    expect(
      (
        await new BrowserDurableCustodyAdapter(database).readOperation(
          walletScope(),
          outerOperationId,
        )
      )?.operation.state,
    ).toBe("dispatch-intent");
    expect(await database.custodyReservations.count()).toBeGreaterThan(0);
    const refundOperationId = deriveDurableCtfRangeRefundOperationId(preparation.operationId);
    const preparedRefund = await database.proofOperations.get(refundOperationId);
    expect(preparedRefund).toMatchObject({ state: "prepared" });
    if (preparedRefund === undefined) throw new Error("prepared refund is missing");
    expect(
      (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
        ?.lifecycleState,
    ).toBe("order-submitted");

    const mutatedRefund = structuredClone(preparedRefund);
    mutatedRefund.inputs[0] = {
      ...mutatedRefund.inputs[0]!,
      witness: { signatures: ["00".repeat(64)] },
    };
    await database.proofOperations.put(mutatedRefund);
    await expect(coordinator.recoverPage({ seed: SEED, limit: 8 })).rejects.toThrow(
      "refund differs from persisted authority",
    );
    await database.proofOperations.put(preparedRefund);

    const restarted = createCoordinator(
      database,
      sourceWallet({ inputState: "SPENT" }),
      engineMock(),
      { now: () => now, restoreRefundOutputs: restoreSignedRefundOutputs },
    );
    expect(await restarted.recoverPage({ seed: SEED, limit: 8 })).toMatchObject({
      recoveredOperationIds: [preparation.operationId],
      pending: [],
    });
    expect(await database.proofOperations.get(refundOperationId)).toMatchObject({
      state: "completed",
    });
    expect(
      (
        await new BrowserDurableCustodyAdapter(database).readOperation(
          walletScope(),
          outerOperationId,
        )
      )?.operation.state,
    ).toBe("aborted");
  });

  it.each([false, true])(
    "recovers a lost result acknowledgement and backs up settlement (ordinary=%s)",
    async (ordinary) => {
      const database = createDatabase(undefined, browserWalletDatabaseName(walletScopeId()));
      const base = singleInput.preparation;
      const preparation = ordinary
        ? createCounterCtfRangePreparation({
            preparation: base,
            intent: createCtfRangePreparationIntent({
              scopeId: walletScopeId(),
              request: base.request,
              feeConsentBytes: encodeCtfRangeOrderFeeConsentArtifact(coordinatorFeeFacts(base)),
              consolidateProofs: false,
            }).intent,
            seed: SEED,
            offerCounterStart: 23,
            receiveCounterStart: 11,
          })
        : base;
      if (preparation.version === 3) {
        const counters = new BrowserWalletCounterDexieStore({ database, scopeId: walletScopeId() });
        for (const [keysetId, next] of [
          [
            preparation.offerKeyset.id,
            preparation.offerCounterStart + preparation.offerCounterCount,
          ],
          [
            preparation.receiveKeyset.id,
            preparation.receiveCounterStart + preparation.receiveCounterCount,
          ],
        ] as const) {
          await counters.restoreInContext(
            { mintUrl: MINT_URL, unit: "msat" },
            keysetId,
            next,
            false,
            () => {},
          );
        }
      }
      let confirmed: ReturnType<typeof confirmedRangeRecovery> | undefined;
      let mintRecoveryCalls = 0;
      const engine = engineMock({
        acknowledgeFailureOnce: true,
        result: () => {
          if (confirmed === undefined) throw new Error("confirmed fixture was not initialized");
          return confirmedEngineResult(
            confirmed.operation,
            confirmed.selection,
            confirmed.signatures,
          );
        },
      });
      const coordinator = createCoordinator(database, sourceWallet(), engine, {
        createMintRecovery: (operation) => {
          confirmed ??= confirmedRangeRecovery(operation, preparation);
          return {
            async loadUncertainRecoveryObservation() {
              mintRecoveryCalls += 1;
              throw new Error("unexpected uncertain recovery");
            },
          };
        },
      });
      await coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id)],
      });

      const trade = {
        walletId: walletScope().walletId,
        clientOrderId: preparation.request.clientOrderId,
        marketId: preparation.request.marketId,
        orderId: submitResponse().orderId,
      };
      expect(await readBrowserTradeRecoveryObservation(walletScope(), trade, database)).toEqual({
        lifecycleState: "order-submitted",
        resultState: "none",
      });
      expect(
        await readBrowserTradeRecoveryObservation(
          walletScope(),
          {
            ...trade,
            clientOrderId: "unrelated-client-order",
          },
          database,
        ),
      ).toBeNull();
      expect(
        await readBrowserTradeRecoveryObservation(
          walletScope(),
          {
            ...trade,
            walletId: "f".repeat(64),
          },
          database,
        ),
      ).toBeNull();
      await expect(
        readBrowserTradeRecoveryObservation(
          walletScope(),
          {
            ...trade,
            marketId: `${CONDITION_ID}-NO`,
          },
          database,
        ),
      ).rejects.toThrow("identity is inconsistent");
      await expect(
        readBrowserTradeRecoveryObservation(
          walletScope(),
          {
            ...trade,
            orderId: "55555555-5555-4555-8555-555555555555",
          },
          database,
        ),
      ).rejects.toThrow("identity is inconsistent");
      await expect(
        readBrowserTradeRecoveryObservation(
          {
            ...walletScope(),
            scopeId: deriveDurableCustodyScopeId({ scopeKind: "wallet", walletId: "f".repeat(64) }),
          },
          trade,
          database,
        ),
      ).rejects.toThrow("scope is inconsistent");
      // The submitted order can still move funds, so account removal stays blocked.
      expect(await removalRefusal(database)).toBe("active-wallet-work");
      expect(await hasFundsMovingOrder(database, walletScope(), [trade])).toBe(true);

      expect(await coordinator.recoverPage({ seed: SEED, limit: 8 })).toMatchObject({
        recoveredOperationIds: [],
        pending: [{ operationId: preparation.operationId, code: "recovery-pending" }],
      });
      expect(
        (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
          ?.lifecycleState,
      ).toBe("order-submitted");
      expect(
        (
          await new BrowserDurableCustodyAdapter(database).readOperation(
            walletScope(),
            custodyOperationId(preparation.operationId),
          )
        )?.operation.state,
      ).toBe("reconciled");
      expect(
        (await database.proofs.toArray()).every(({ reservedBy }) => reservedBy === undefined),
      ).toBe(true);

      expect(await readBrowserTradeRecoveryObservation(walletScope(), trade, database)).toEqual({
        lifecycleState: "order-submitted",
        resultState: "applied",
      });
      // Only the engine acknowledgement waits. ADR-034 permits account removal.
      expect(await removalRefusal(database)).toBe("passed-wallet-work-checks");
      expect(await hasFundsMovingOrder(database, walletScope(), [trade])).toBe(false);
      // An order with no applied result still blocks.
      expect(
        await hasFundsMovingOrder(database, walletScope(), [
          trade,
          { ...trade, clientOrderId: "unrelated-client-order" },
        ]),
      ).toBe(true);
      const recovery = await coordinator.recoverPage({ seed: SEED, limit: 8 });

      expect(recovery.recoveredOperationIds).toEqual([preparation.operationId]);
      expect(recovery.pending).toEqual([]);
      expect(engine.acknowledgeCalls).toBe(2);
      expect(mintRecoveryCalls).toBe(0);
      const outer = await new BrowserDurableCustodyAdapter(database).readOperation(
        walletScope(),
        custodyOperationId(preparation.operationId),
      );
      expect(outer?.operation.state).toBe("reconciled");
      expect(await database.custodyReservations.count()).toBe(0);
      expect(
        (await database.proofs.toArray()).every(({ reservedBy }) => reservedBy === undefined),
      ).toBe(true);
      expect(
        (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
          ?.lifecycleState,
      ).toBe("terminal");
      expect(await readBrowserTradeRecoveryObservation(walletScope(), trade, database)).toBeNull();
      const successorIds = outer!.operation.proofStorage.lineage.successorAdmission!.proofRows.map(
        (row) => row.proofId,
      );
      for (const id of successorIds) {
        const authority = (await database.custodyProofBackupAuthorities.toArray()).find(
          (row) => row.proofId === id,
        );
        expect(
          requireLiveProofBackupAuthority(authority, [walletScopeId(), id]).derivationLocator?.kind,
        ).toBe(ordinary ? "nut13" : "ctf-range-manifest");
      }
    },
  );

  it("applies a partial FOK result but keeps its journal pending and unacknowledged", async () => {
    const database = createDatabase();
    const preparation = persistedPreparation("range-partial-fok-result", "FOK", {
      amountSubunits: 2_000,
      minimumFillAmountSubunits: 2_000,
    });
    let partial: ReturnType<typeof partialRangeRecovery> | undefined;
    const engine = engineMock({
      result: () => {
        if (partial === undefined) throw new Error("partial fixture was not initialized");
        return confirmedEngineResult(partial.operation, partial.selection, partial.signatures);
      },
    });
    const coordinator = createCoordinator(database, sourceWallet(), engine, {
      createMintRecovery: (operation) => {
        partial = partialRangeRecovery(operation, preparation);
        return {
          async loadUncertainRecoveryObservation() {
            throw new Error("partial engine result must not use mint recovery");
          },
        };
      },
    });
    await coordinator.prepareAndSubmit({
      seed: SEED,
      preparation,
      candidates: [sourceProof(preparation.offerKeyset.id, 8)],
    });

    expect(await coordinator.recoverPage({ seed: SEED, limit: 8 })).toMatchObject({
      recoveredOperationIds: [],
      pending: [{ operationId: preparation.operationId, code: "recovery-pending" }],
    });
    expect(engine.acknowledgeCalls).toBe(0);
    expect(
      (
        await new BrowserDurableCustodyAdapter(database).readOperation(
          walletScope(),
          custodyOperationId(preparation.operationId),
        )
      )?.operation.state,
    ).toBe("reconciled");
    expect(
      (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
        ?.lifecycleState,
    ).toBe("order-submitted");
    // A partial result is no exact settlement, so account removal stays blocked (ADR-034).
    expect(await removalRefusal(database)).toBe("active-wallet-work");
    const trade = {
      walletId: walletScope().walletId,
      clientOrderId: preparation.request.clientOrderId,
      marketId: preparation.request.marketId,
      orderId: submitResponse().orderId,
    };
    const observed = await readBrowserTradeRecoveryObservation(walletScope(), trade, database);
    expect(observed?.resultState).toBe("applied");
    expect(await hasFundsMovingOrder(database, walletScope(), [trade])).toBe(true);
  });
});

/*
 * A refusal that outputs are already signed (11003, 11008) settles a request
 * after the wallet checks the inputs again: unspent inputs are released.
 * Every other coded refusal settles only a mixed reading. With every input
 * unspent, it keeps the request reserved and uncertain.
 */
const OUTPUT_REUSE_REFUSALS = [
  [11003, "Blinded message already signed or pending"],
  [11008, "Duplicate outputs"],
] as const;
const CODED_REFUSALS = [
  [10001, "Token not verified"],
  [11001, "Token already spent"],
  [11002, "Token pending"],
  [11005, "Transaction unbalanced"],
  [11007, "Duplicate inputs"],
  [11014, "Maximum inputs exceeded"],
  [12001, "Keyset is not known"],
  [12002, "Keyset is inactive"],
  [13041, "Convert payoff fee violation"],
  [50000, "Database error"],
] as const;

describe("browser CTF range final mint refusal", () => {
  it.each(OUTPUT_REUSE_REFUSALS)(
    "releases a partial sell refused with %s at submit and keeps its record",
    async (code, detail) => {
      const fixture = partialSellFixture(`refused-partial-sell-${code}`);
      const bodies: string[] = [];
      const counterRecoveries: Array<{
        keysetIds: string[];
        fromCounters: Readonly<Record<string, number>>;
        journal: string | undefined;
      }> = [];
      const coordinator = createCoordinator(fixture.database, sourceWallet(), fixture.engine, {
        executeSourceConvert: async (_mintUrl, request) => {
          bodies.push(JSON.stringify(request));
          throw new MintOperationError(code, detail);
        },
        recoverOutputCounters: async ({ keysets, fromCounters }) => {
          counterRecoveries.push({
            keysetIds: keysets.map(({ id }) => id).sort(),
            fromCounters,
            journal: (
              await readCtfRangePreparation(
                walletScopeId(),
                fixture.preparation.operationId,
                fixture.database,
              )
            )?.lifecycleState,
          });
        },
      });

      const error = await fixture.submit(coordinator).catch((value: unknown) => value);

      expect(error).toBeInstanceOf(BrowserCtfRangeOrderError);
      expect(error).toMatchObject({
        code: "order-attempt-ended",
        released: true,
        mintError: { code, detail },
      });
      expect(bodies).toHaveLength(1);
      // A partial sell sends authorization and offered change on the held keyset.
      expect(Object.keys(JSON.parse(bodies[0]!).outputs).sort()).toEqual(["*", "YES"]);
      await expectReleasedPartialSell(fixture, { spentSecrets: [] });
      expect(counterRecoveries).toEqual([
        {
          keysetIds: [
            fixture.preparation.offerKeyset.id,
            fixture.preparation.receiveKeyset.id,
          ].sort(),
          // A fresh wallet planned both change outputs from counter 0. The
          // refused outputs lie below the advanced cursors, so a later pass
          // scans from these counters (ADR-033).
          fromCounters: {
            [fixture.preparation.offerKeyset.id]: 0,
            [fixture.preparation.receiveKeyset.id]: 0,
          },
          journal: "prepared",
        },
      ]);

      const page = await coordinator.recoverPage({ seed: SEED, limit: 8 });
      expect(page).toMatchObject({ recoveredOperationIds: [], pending: [], refused: [] });
      expect(bodies).toHaveLength(1);
    },
  );

  it.each(CODED_REFUSALS)(
    "keeps an unspent partial sell refused with %s reserved and uncertain",
    async (code, detail) => {
      const fixture = partialSellFixture(`kept-partial-sell-${code}`);
      const counterRecoveries: unknown[] = [];
      const coordinator = createCoordinator(fixture.database, sourceWallet(), fixture.engine, {
        executeSourceConvert: async () => {
          throw new MintOperationError(code, detail);
        },
        recoverOutputCounters: async (input) => {
          counterRecoveries.push(input);
        },
      });

      await expect(fixture.submit(coordinator)).rejects.toMatchObject({
        code: "mint-source-uncertain",
        released: false,
        mintError: { code, detail },
      });

      expect(counterRecoveries).toEqual([]);
      await expectStuckPartialSell(fixture);
    },
  );

  it.each(CODED_REFUSALS)(
    "releases a mixed partial sell refused with %s and retires the spent input",
    async (code, detail) => {
      const fixture = partialSellFixture(`mixed-refused-partial-sell-${code}`);
      // Another client with the same seed spent the fee input. This request
      // did not commit and can never commit.
      const states = new Map<string, ProofState["state"]>([[fixture.cash.secret, "SPENT"]]);
      const counterRecoveries: unknown[] = [];
      const coordinator = createCoordinator(fixture.database, stateWallet(states), fixture.engine, {
        executeSourceConvert: async () => {
          throw new MintOperationError(code, detail);
        },
        recoverOutputCounters: async (input) => {
          counterRecoveries.push(input);
        },
      });

      await expect(fixture.submit(coordinator)).rejects.toMatchObject({
        code: "order-attempt-ended",
        released: true,
        mintError: { code, detail },
      });

      expect(counterRecoveries).toEqual([]);
      await expectReleasedPartialSell(fixture, { spentSecrets: [fixture.cash.secret] });
    },
  );

  it("releases a mixed stuck source when the replay meets a rotated keyset", async () => {
    const fixture = partialSellFixture("mixed-rotated-keyset");
    const states = new Map<string, ProofState["state"]>();
    let rotated = false;
    let converts = 0;
    const coordinator = createCoordinator(fixture.database, stateWallet(states), fixture.engine, {
      executeSourceConvert: async () => {
        converts += 1;
        if (!rotated) throw new NetworkError("connection reset");
        throw new MintOperationError(12002, "Keyset is inactive");
      },
    });
    await expect(fixture.submit(coordinator)).rejects.toMatchObject({
      code: "mint-source-uncertain",
    });
    await expectStuckPartialSell(fixture);
    // The mint rotated the output keyset, and another client spent the fee input.
    rotated = true;
    states.set(fixture.cash.secret, "SPENT");

    const page = await coordinator.recoverPage({ seed: SEED, limit: 8 });

    expect(page.recoveredOperationIds).toEqual([fixture.preparation.operationId]);
    expect(page.refused).toEqual([
      {
        operationId: fixture.preparation.operationId,
        revision: 1,
        mintError: { code: 12002, detail: "Keyset is inactive" },
      },
    ]);
    expect(converts).toBe(2);
    await expectReleasedPartialSell(fixture, { spentSecrets: [fixture.cash.secret] });
  });

  it("releases both production attempts: a spent fee input, then reused outputs", async () => {
    // Attempt A (105 shares): another client spent the fee input, so the mint
    // answers 11001. Attempt B (104 shares) then uses outputs that the other
    // client already signed, so the mint answers 11008 on every replay.
    const fixture = partialSellFixture("production-attempt-a");
    const states = new Map<string, ProofState["state"]>([[fixture.cash.secret, "SPENT"]]);
    const counterRecoveries: string[][] = [];
    let attempt: "a" | "b" = "a";
    const coordinator = createCoordinator(fixture.database, stateWallet(states), fixture.engine, {
      executeSourceConvert: async () => {
        if (attempt === "a") throw new MintOperationError(11001, "Token already spent");
        throw new MintOperationError(11008, "Duplicate outputs");
      },
      recoverOutputCounters: async ({ keysets }) => {
        counterRecoveries.push(keysets.map(({ id }) => id).sort());
      },
    });

    await expect(fixture.submit(coordinator)).rejects.toMatchObject({
      code: "order-attempt-ended",
      released: true,
      // The consolidation rounds commit before the refused source swap.
      message: en.walletRecovery.fundsReleased,
      mintError: { code: 11001 },
    });
    await expectReleasedPartialSell(fixture, { spentSecrets: [fixture.cash.secret] });
    expect(counterRecoveries).toEqual([]);

    attempt = "b";
    const cash = sourceProof(fixture.preparation.receiveKeyset.id, 8, "production-cash-b");
    const second = persistedPreparation("production-attempt-b", "FOK", {
      side: "Sell",
      clientOrderId: "client-attempt-b",
    });
    const fees = {
      ...coordinatorFeeFacts(second),
      sourceMode: "mixed-source-ctf-convert" as const,
      sourcePreparationAsset: { kind: "regular", unit: "msat" } as const,
      sourcePreparationFeeSubunits: "1",
    };
    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation: second,
        candidates: [fixture.held],
        collateralCandidates: [cash],
        maxOutputs: 64,
        consentedFeeFacts: fees,
        currentFeeFacts: fees,
      }),
    ).rejects.toMatchObject({
      code: "order-attempt-ended",
      released: true,
      mintError: { code: 11008 },
    });

    expect(counterRecoveries).toEqual([[second.offerKeyset.id, second.receiveKeyset.id].sort()]);
    expect(
      (await readCtfRangePreparation(walletScopeId(), second.operationId, fixture.database))
        ?.lifecycleState,
    ).toBe("terminal");
    // The held shares are selectable again after both attempts.
    expect(
      (await fixture.database.custodyProofs.toArray())
        .filter(({ amount }) => amount === 1024)
        .map(({ selectability }) => selectability),
    ).toEqual(["selectable"]);
  });

  it.each([
    { operation: "937257e4", spentFee: true },
    { operation: "9ca618bc", spentFee: false },
  ])(
    "releases stuck production operation $operation after the condition is attested",
    async ({ operation, spentFee }) => {
      // The market resolved before the fix loaded. Every convert replay now
      // gets 13042 before the mint checks any input.
      const fixture = partialSellFixture(`attested-${operation}`);
      const states = new Map<string, ProofState["state"]>();
      let attested = false;
      let converts = 0;
      const counterRecoveries: unknown[] = [];
      const coordinator = createCoordinator(fixture.database, stateWallet(states), fixture.engine, {
        executeSourceConvert: async () => {
          converts += 1;
          if (!attested) throw new NetworkError("connection reset");
          throw new MintOperationError(13042, "Convert not permitted");
        },
        recoverOutputCounters: async (input) => {
          counterRecoveries.push(input);
        },
      });
      await expect(fixture.submit(coordinator)).rejects.toMatchObject({
        code: "mint-source-uncertain",
      });
      await expectStuckPartialSell(fixture);
      if (spentFee) states.set(fixture.cash.secret, "SPENT");
      attested = true;

      const page = await coordinator.recoverPage({ seed: SEED, limit: 8 });

      expect(page.recoveredOperationIds).toEqual([fixture.preparation.operationId]);
      expect(page.refused).toMatchObject([
        { operationId: fixture.preparation.operationId, mintError: { code: 13042 } },
      ]);
      expect(converts).toBe(2);
      // An attested condition is not an output reuse, so no counter scan runs.
      expect(counterRecoveries).toEqual([]);
      await expectReleasedPartialSell(fixture, {
        spentSecrets: spentFee ? [fixture.cash.secret] : [],
      });
    },
  );

  it("releases a stuck production-shape partial sell on the first refused replay", async () => {
    const fixture = partialSellFixture("upgrade-stuck-partial-sell");
    let refused = false;
    const bodies: string[] = [];
    const counterRecoveries: string[][] = [];
    const coordinator = createCoordinator(fixture.database, sourceWallet(), fixture.engine, {
      executeSourceConvert: async (_mintUrl, request) => {
        bodies.push(JSON.stringify(request));
        if (!refused) throw new NetworkError("connection reset");
        throw new MintOperationError(11008, "Duplicate outputs");
      },
      recoverOutputCounters: async ({ keysets }) => {
        counterRecoveries.push(keysets.map(({ id }) => id).sort());
      },
    });
    // The current production build persists this stuck shape for every source
    // failure: an attempted source operation, locked inputs, and a prepared journal.
    await expect(fixture.submit(coordinator)).rejects.toMatchObject({
      code: "mint-source-uncertain",
      mintError: null,
    });
    await expectStuckPartialSell(fixture);

    refused = true;
    const page = await coordinator.recoverPage({ seed: SEED, limit: 8 });

    expect(page.recoveredOperationIds).toEqual([fixture.preparation.operationId]);
    expect(page.pending).toEqual([]);
    expect(page.refused).toEqual([
      {
        operationId: fixture.preparation.operationId,
        revision: 1,
        mintError: { code: 11008, detail: "Duplicate outputs" },
      },
    ]);
    expect(bodies).toHaveLength(2);
    expect(new Set(bodies).size).toBe(1);
    expect(counterRecoveries).toEqual([
      [fixture.preparation.offerKeyset.id, fixture.preparation.receiveKeyset.id].sort(),
    ]);
    await expectReleasedPartialSell(fixture, { spentSecrets: [] });
  });

  it("replays a mixed stuck source once and releases it on the spent-input refusal", async () => {
    const fixture = partialSellFixture("mixed-partial-sell");
    const states = new Map<string, ProofState["state"]>();
    let converts = 0;
    const coordinator = createCoordinator(fixture.database, stateWallet(states), fixture.engine, {
      executeSourceConvert: async () => {
        converts += 1;
        if (converts === 1) throw new NetworkError("connection reset");
        throw new MintOperationError(11001, "Token already spent");
      },
    });
    await expect(fixture.submit(coordinator)).rejects.toMatchObject({
      code: "mint-source-uncertain",
    });
    // Another client with the same seed spent the fee input. This request can never commit.
    states.set(fixture.cash.secret, "SPENT");

    const page = await coordinator.recoverPage({ seed: SEED, limit: 8 });

    expect(page.recoveredOperationIds).toEqual([fixture.preparation.operationId]);
    expect(page.refused).toEqual([
      {
        operationId: fixture.preparation.operationId,
        revision: 1,
        mintError: { code: 11001, detail: "Token already spent" },
      },
    ]);
    expect(converts).toBe(2);
    await expectReleasedPartialSell(fixture, { spentSecrets: [fixture.cash.secret] });
  });

  it("keeps a refused source reserved while the recheck observes a pending input", async () => {
    const fixture = partialSellFixture("pending-partial-sell");
    const states = new Map<string, ProofState["state"]>([[fixture.held.secret, "PENDING"]]);
    const counterRecoveries: unknown[] = [];
    const coordinator = createCoordinator(fixture.database, stateWallet(states), fixture.engine, {
      executeSourceConvert: async () => {
        throw new MintOperationError(11008, "Duplicate outputs");
      },
      recoverOutputCounters: async (input) => {
        counterRecoveries.push(input);
      },
    });

    await expect(fixture.submit(coordinator)).rejects.toMatchObject({
      code: "mint-source-uncertain",
      released: false,
      mintError: { code: 11008, detail: "Duplicate outputs" },
    });

    expect(counterRecoveries).toEqual([]);
    await expectStuckPartialSell(fixture);
  });

  it("checks free outcome proofs after 11001 on a sell order", async () => {
    const fixture = partialSellFixture("spent-spare");
    const { database, spare, cash, held } = fixture;
    const scopeId = walletScopeId();
    const asset = {
      kind: "conditional",
      conditionId: CONDITION_ID,
      outcomeCollection: "YES",
    } as const;
    const row = createBrowserCustodyProofRow({
      scopeId,
      normalizedMint: MINT_URL,
      proof: spare,
      unit: "msat",
      asset,
      receivedAtMs: 1,
    });
    await database.custodyProofs.put(row);
    await database.custodyProofBackupAuthorities.put(
      createBrowserProofBackupAuthorityRow(row, 1, null, "initial-admission"),
    );
    const wallet = stateWallet(
      new Map([
        [cash.secret, "SPENT"],
        [spare.secret, "SPENT"],
      ]),
    );
    const coordinator = createCoordinator(database, wallet, fixture.engine, {
      executeSourceConvert: async () => {
        throw new MintOperationError(11001, "spent");
      },
    });
    await expect(fixture.submit(coordinator)).rejects.toMatchObject({ released: true });
    await vi.waitFor(async () => expect(await database.proofs.get(spare.secret)).toBeUndefined());
    const candidates = await getBoundedCanonicalRangeProofsForKeyset(
      MINT_URL,
      { scopeId, unit: "msat", keysetId: spare.id, asset },
      database,
    );
    expect(candidates.map((proof) => proof.secret)).toEqual([held.secret]);
    const preparation = persistedPreparation("retry-sell", "FOK", {
      side: "Sell",
      clientOrderId: "client-retry-sell",
    });
    await expect(
      coordinator.prepareAndSubmit({ seed: SEED, preparation, candidates }),
    ).resolves.toMatchObject({ orderId: "44444444-4444-4444-8444-444444444444" });
  });

  it("retires the spent input by its Y when the refusal recheck answers in another order", async () => {
    const fixture = partialSellFixture("reordered-refused-partial-sell");
    // Another client spent the fee input. The mint lists the states in reverse input order.
    const coordinator = createCoordinator(
      fixture.database,
      readingWallet((Ys) =>
        Ys.map((Y) => mintState(Y, Y === inputY(fixture.cash) ? "SPENT" : "UNSPENT")).reverse(),
      ),
      fixture.engine,
      {
        executeSourceConvert: async () => {
          throw new MintOperationError(11001, "Token already spent");
        },
      },
    );

    await expect(fixture.submit(coordinator)).rejects.toMatchObject({
      code: "order-attempt-ended",
      released: true,
      mintError: { code: 11001 },
    });
    await expectReleasedPartialSell(fixture, { spentSecrets: [fixture.cash.secret] });
  });

  it.each(MISMATCHED_PARTIAL_SELL_READINGS)(
    "keeps a refused source reserved when the recheck reading is %s",
    async (name, read) => {
      const fixture = partialSellFixture(`mismatched-refused-partial-sell-${name}`);
      let rechecked = false;
      const counterRecoveries: unknown[] = [];
      const coordinator = createCoordinator(
        fixture.database,
        readingWallet((Ys) => (rechecked ? read(fixture) : Ys.map((Y) => mintState(Y, "UNSPENT")))),
        fixture.engine,
        {
          executeSourceConvert: async () => {
            rechecked = true;
            throw new MintOperationError(11008, "Duplicate outputs");
          },
          recoverOutputCounters: async (input) => {
            counterRecoveries.push(input);
          },
        },
      );

      await expect(fixture.submit(coordinator)).rejects.toMatchObject({
        code: "mint-source-uncertain",
        released: false,
        mintError: { code: 11008, detail: "Duplicate outputs" },
      });

      expect(counterRecoveries).toEqual([]);
      await expectStuckPartialSell(fixture);
    },
  );

  it.each(MISMATCHED_PARTIAL_SELL_READINGS)(
    "keeps an uncertain source pending without replay or restore when its reading is %s",
    async (name, read) => {
      const fixture = partialSellFixture(`mismatched-uncertain-partial-sell-${name}`);
      let lost = false;
      let converts = 0;
      let restores = 0;
      const coordinator = createCoordinator(
        fixture.database,
        readingWallet((Ys) => (lost ? read(fixture) : Ys.map((Y) => mintState(Y, "UNSPENT")))),
        fixture.engine,
        {
          executeSourceConvert: async () => {
            converts += 1;
            lost = true;
            throw new NetworkError("connection reset");
          },
          restoreOutputs: async (mintUrl, groups) => {
            restores += 1;
            return restoreSignedOutputGroups(mintUrl, groups);
          },
        },
      );
      await expect(fixture.submit(coordinator)).rejects.toMatchObject({
        code: "mint-source-uncertain",
      });

      const page = await coordinator.recoverPage({ seed: SEED, limit: 8 });

      expect(page.recoveredOperationIds).toEqual([]);
      expect(page.refused).toEqual([]);
      expect(page.pending).toMatchObject([
        { operationId: fixture.preparation.operationId, code: "recovery-pending" },
      ]);
      expect(converts).toBe(1);
      expect(restores).toBe(0);
      await expectStuckPartialSell(fixture);
    },
  );

  it("restores exact outputs when the refusal recheck observes every input spent", async () => {
    const fixture = partialSellFixture("spent-partial-sell");
    const states = new Map<string, ProofState["state"]>([
      [fixture.held.secret, "SPENT"],
      [fixture.cash.secret, "SPENT"],
    ]);
    const coordinator = createCoordinator(fixture.database, stateWallet(states), fixture.engine, {
      // An earlier attempt committed. This replay is refused because its outputs are signed.
      executeSourceConvert: async () => {
        throw new MintOperationError(11008, "Duplicate outputs");
      },
      restoreOutputs: restoreSignedOutputGroups,
    });

    await expect(fixture.submit(coordinator)).resolves.toMatchObject({
      orderId: "44444444-4444-4444-8444-444444444444",
    });
    expect(
      (
        await new BrowserDurableCustodyAdapter(fixture.database).readOperation(
          walletScope(),
          sourceCustodyOperationId(fixture.preparation.sourceOperationId),
        )
      )?.operation.state,
    ).toBe("reconciled");
  });

  it("keeps a refused source reserved when output counter recovery fails", async () => {
    const fixture = partialSellFixture("counter-recovery-failure");
    const coordinator = createCoordinator(fixture.database, sourceWallet(), fixture.engine, {
      executeSourceConvert: async () => {
        throw new MintOperationError(11008, "Duplicate outputs");
      },
      recoverOutputCounters: async () => {
        throw new Error("mint restore is offline");
      },
    });

    await expect(fixture.submit(coordinator)).rejects.toMatchObject({
      code: "mint-source-uncertain",
      released: false,
      mintError: { code: 11008 },
    });
    await expectStuckPartialSell(fixture);
  });

  it("releases a consolidation round refused at submit and ends its order attempt", async () => {
    const preparation = persistedPreparation("refused-consolidation");
    const inputs = ["a", "b", "c"].map((id) => sourceProof(preparation.offerKeyset.id, 2, id));
    const database = createDatabase(inputs.map((proof) => storedSourceProof(proof)));
    const counterRecoveries: Array<{
      keysetIds: string[];
      fromCounters: Readonly<Record<string, number>>;
    }> = [];
    const coordinator = createCoordinator(
      database,
      sourceWallet({
        onComplete: async () => {
          throw new MintOperationError(11008, "Duplicate outputs");
        },
      }),
      engineMock(),
      {
        recoverOutputCounters: async ({ keysets, fromCounters }) => {
          counterRecoveries.push({ keysetIds: keysets.map(({ id }) => id), fromCounters });
        },
      },
    );

    const error = await coordinator
      .consolidateRound({
        seed: SEED,
        preparation,
        inputs,
        round: 0,
        plannedRound: { inputs: ["2", "2", "2"], outputs: ["4", "1"], fee: "1" },
        consentedFeeFacts: coordinatorFeeFacts(preparation),
      })
      .catch((value: unknown) => value);

    expect(error).toMatchObject({
      code: "order-attempt-ended",
      released: true,
      mintError: { code: 11008 },
    });
    // A fresh wallet planned the consolidation outputs from counter 0.
    expect(counterRecoveries).toEqual([
      {
        keysetIds: [preparation.offerKeyset.id],
        fromCounters: { [preparation.offerKeyset.id]: 0 },
      },
    ]);
    expect(
      (
        await new BrowserDurableCustodyAdapter(database).readOperation(
          walletScope(),
          consolidationCustodyOperationId(`${preparation.sourceOperationId}:consolidation:0`),
        )
      )?.operation.state,
    ).toBe("aborted");
    expect(await database.custodyReservations.count()).toBe(0);
    expect(
      (await database.custodyProofs.toArray()).map(({ selectability }) => selectability),
    ).toEqual(["selectable", "selectable", "selectable"]);
    expect((await database.proofs.toArray()).map(({ reservedBy }) => reservedBy)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(
      (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
        ?.lifecycleState,
    ).toBe("terminal");
  });

  it("releases a stuck consolidation on its first refused replay", async () => {
    const preparation = persistedPreparation("refused-consolidation-replay");
    const inputs = ["a", "b", "c"].map((id) => sourceProof(preparation.offerKeyset.id, 2, id));
    const database = createDatabase(inputs.map((proof) => storedSourceProof(proof)));
    let refused = false;
    const coordinator = createCoordinator(
      database,
      sourceWallet({
        onComplete: async () => {
          if (!refused) throw new NetworkError("connection reset");
          throw new MintOperationError(11008, "Duplicate outputs");
        },
      }),
      engineMock(),
    );
    await expect(
      coordinator.consolidateRound({
        seed: SEED,
        preparation,
        inputs,
        round: 0,
        plannedRound: { inputs: ["2", "2", "2"], outputs: ["4", "1"], fee: "1" },
        consentedFeeFacts: coordinatorFeeFacts(preparation),
      }),
    ).rejects.toMatchObject({ code: "mint-source-uncertain" });

    refused = true;
    const page = await coordinator.recoverPage({ seed: SEED, limit: 8 });

    expect(page.recoveredOperationIds).toEqual([preparation.operationId]);
    expect(page.refused).toMatchObject([
      { operationId: preparation.operationId, mintError: { code: 11008 } },
    ]);
    expect(
      (await database.custodyProofs.toArray()).map(({ selectability }) => selectability),
    ).toEqual(["selectable", "selectable", "selectable"]);
    expect(
      (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
        ?.lifecycleState,
    ).toBe("terminal");
  });
});

describe("browser CTF range exact input readings", () => {
  it.each([
    ["duplicate", (inputs: readonly Proof[]) => inputs.map(() => inputState(inputs[0]!, "SPENT"))],
    [
      "conflicting duplicate",
      (inputs: readonly Proof[]) => [
        inputState(inputs[0]!, "UNSPENT"),
        inputState(inputs[0]!, "SPENT"),
        inputState(inputs[1]!, "UNSPENT"),
      ],
    ],
    [
      "foreign",
      (inputs: readonly Proof[]) => [
        inputState(inputs[0]!, "UNSPENT"),
        inputState(inputs[1]!, "UNSPENT"),
        inputState({ secret: "foreign-consolidation-input" }, "UNSPENT"),
      ],
    ],
  ] as const)(
    "keeps an uncertain consolidation pending without replay or restore when its reading is %s",
    async (name, read) => {
      const preparation = persistedPreparation(`mismatched-consolidation-${name}`);
      const inputs = ["a", "b", "c"].map((id) => sourceProof(preparation.offerKeyset.id, 2, id));
      const database = createDatabase(inputs.map((proof) => storedSourceProof(proof)));
      let lost = false;
      let completes = 0;
      let restores = 0;
      const coordinator = createCoordinator(
        database,
        {
          ...sourceWallet({
            onComplete: async () => {
              completes += 1;
              lost = true;
              throw new NetworkError("connection reset");
            },
          }),
          mint: {
            async check({ Ys }: { Ys: string[] }) {
              return { states: lost ? read(inputs) : Ys.map((Y) => mintState(Y, "UNSPENT")) };
            },
          },
        },
        engineMock(),
        {
          restoreOutputs: async (mintUrl, groups) => {
            restores += 1;
            return restoreSignedOutputGroups(mintUrl, groups);
          },
        },
      );
      await expect(
        coordinator.consolidateRound({
          seed: SEED,
          preparation,
          inputs,
          round: 0,
          plannedRound: { inputs: ["2", "2", "2"], outputs: ["4", "1"], fee: "1" },
          consentedFeeFacts: coordinatorFeeFacts(preparation),
        }),
      ).rejects.toMatchObject({ code: "mint-source-uncertain" });

      const page = await coordinator.recoverPage({ seed: SEED, limit: 8 });

      expect(page.recoveredOperationIds).toEqual([]);
      expect(page.pending).toMatchObject([
        { operationId: preparation.operationId, code: "recovery-pending" },
      ]);
      expect(completes).toBe(1);
      expect(restores).toBe(0);
      expect(
        (await database.custodyProofs.toArray()).map(({ selectability }) => selectability),
      ).toEqual(["locked", "locked", "locked"]);
      expect(
        (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
          ?.lifecycleState,
      ).toBe("prepared");
    },
  );
});

describe("browser CTF range output reuse and second sells", () => {
  it("advances counters and plans new refund outputs after an output reuse refusal", async () => {
    const { database, preparation } = singleInput.copy();
    const now = preparation.expiry * 1_000;
    let refused = true;
    const swapOutputs: string[][] = [];
    const counterRecoveries: Array<{
      keysetIds: string[];
      fromCounters: Readonly<Record<string, number>>;
    }> = [];
    const coordinator = createCoordinator(
      database,
      sourceWallet(),
      engineMock({ resultFailure: true }),
      {
        now: () => now,
        createMintRecovery: refundableRecovery(preparation),
        recoverOutputCounters: async ({ keysets, fromCounters }) => {
          counterRecoveries.push({ keysetIds: keysets.map(({ id }) => id), fromCounters });
        },
        executeRefundSwap: async (_mintUrl, request) => {
          swapOutputs.push(request.outputs.map(({ B_ }) => B_));
          if (refused) {
            refused = false;
            throw new MintOperationError(11008, "Duplicate outputs");
          }
          return { signatures: request.outputs.map(signBlindedMessage) };
        },
      },
    );
    const refundId = deriveDurableCtfRangeRefundOperationId(preparation.operationId);

    const recovery = await coordinator.recoverPage({ seed: SEED, limit: 8 });

    expect(recovery.recoveredOperationIds).toEqual([preparation.operationId]);
    expect(counterRecoveries.map(({ keysetIds }) => keysetIds)).toEqual([
      [preparation.offerKeyset.id],
    ]);
    expect(swapOutputs).toHaveLength(2);
    expect(swapOutputs[1]!.some((output) => swapOutputs[0]!.includes(output))).toBe(false);
    const refund = await database.proofOperations.get(refundId);
    expect(refund).toMatchObject({ state: "completed" });
    // The replaced plan stays, so a delayed old copy can still be restored.
    expect(
      (
        refund?.metadata.replacedRefundOutputPlans as Array<{
          outputs: Array<{ blindedMessage: { B_: string } }>;
        }>
      ).map(({ outputs }) => outputs.map(({ blindedMessage }) => blindedMessage.B_)),
    ).toEqual([swapOutputs[0]]);
    // A later pass scans from the first counter of the refused refund plan.
    const [replaced] = refund?.metadata.replacedRefundOutputPlans as Array<{
      counterStart: number;
    }>;
    expect(counterRecoveries[0]!.fromCounters).toEqual({
      [preparation.offerKeyset.id]: replaced!.counterStart,
    });
    expect(
      (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
        ?.lifecycleState,
    ).toBe("terminal");
  });

  it("keeps a refused refund pending without new outputs when its recheck reading is foreign", async () => {
    const database = createDatabase(undefined, browserWalletDatabaseName(walletScopeId()));
    const preparation = persistedPreparation("range-refund-output-reuse-foreign");
    await initializeRefundCounterFixture(database, preparation);
    let now = 20_000;
    let refused = false;
    const swapOutputs: string[][] = [];
    const counterRecoveries: unknown[] = [];
    const wallet = sourceWallet();
    const unspent = wallet.checkProofsStates;
    // After the refusal, the mint answers for one foreign Y in place of an input.
    wallet.checkProofsStates = async (proofs) =>
      refused
        ? [
            ...proofs.slice(1).map((proof) => inputState(proof, "UNSPENT")),
            inputState({ secret: "foreign-refund-input" }, "UNSPENT"),
          ]
        : unspent(proofs);
    const coordinator = createCoordinator(database, wallet, engineMock({ resultFailure: true }), {
      now: () => now,
      createMintRecovery: refundableRecovery(preparation),
      recoverOutputCounters: async (input) => {
        counterRecoveries.push(input);
      },
      executeRefundSwap: async (_mintUrl, request) => {
        swapOutputs.push(request.outputs.map(({ B_ }) => B_));
        refused = true;
        throw new MintOperationError(11008, "Duplicate outputs");
      },
    });
    await coordinator.prepareAndSubmit({
      seed: SEED,
      preparation,
      candidates: [sourceProof(preparation.offerKeyset.id)],
    });

    now = preparation.expiry * 1_000;
    const recovery = await coordinator.recoverPage({ seed: SEED, limit: 8 });

    expect(recovery.recoveredOperationIds).toEqual([]);
    expect(recovery.pending).toMatchObject([
      { operationId: preparation.operationId, code: "recovery-pending" },
    ]);
    expect(swapOutputs).toHaveLength(1);
    expect(counterRecoveries).toEqual([]);
    const refund = await database.proofOperations.get(
      deriveDurableCtfRangeRefundOperationId(preparation.operationId),
    );
    expect(refund?.state).not.toBe("completed");
    expect(refund?.metadata.replacedRefundOutputPlans ?? []).toEqual([]);
  });

  it("stops planning new refund outputs after eight replaced plans", async () => {
    const { database, preparation } = singleInput.copy();
    const now = preparation.expiry * 1_000;
    // Each pass checks every older plan. Derive each distinct counter range once.
    const plans = new Map<string, ReturnType<typeof OutputData.serialize>[]>();
    const derive = OutputData.createDeterministicData;
    vi.spyOn(OutputData, "createDeterministicData").mockImplementation((...args) => {
      const key = JSON.stringify(args);
      const plan = plans.get(key) ?? derive(...args).map(OutputData.serialize);
      plans.set(key, plan);
      return plan.map(OutputData.deserialize);
    });
    // Re-checking a saved plan reconstructs the same signed request.
    const sign = cashu.signPayToUnlockRefund;
    const signed = new Map<string, ReturnType<typeof sign>>();
    vi.spyOn(cashu, "signPayToUnlockRefund").mockImplementation((...args) => {
      const key = JSON.stringify(args);
      const request = signed.get(key) ?? sign(...args);
      signed.set(key, request);
      return request;
    });
    const swapOutputs: string[][] = [];
    const coordinator = createCoordinator(
      database,
      sourceWallet(),
      engineMock({ resultFailure: true }),
      {
        now: () => now,
        createMintRecovery: refundableRecovery(preparation),
        executeRefundSwap: async (_mintUrl, request) => {
          swapOutputs.push(request.outputs.map(({ B_ }) => B_));
          throw new MintOperationError(11008, "Duplicate outputs");
        },
      },
    );
    const refundId = deriveDurableCtfRangeRefundOperationId(preparation.operationId);

    // Each pass replays the current plan, plans once more, and replays the new plan.
    for (let pass = 0; pass < 8; pass++) {
      await expect(coordinator.recoverPage({ seed: SEED, limit: 8 })).resolves.toMatchObject({
        pending: [{ operationId: preparation.operationId, code: "recovery-pending" }],
      });
    }
    expect(swapOutputs).toHaveLength(16);
    const replaced = (await database.proofOperations.get(refundId))?.metadata
      .replacedRefundOutputPlans as unknown[];
    expect(replaced).toHaveLength(8);

    await expect(coordinator.recoverPage({ seed: SEED, limit: 8 })).resolves.toMatchObject({
      pending: [
        {
          operationId: preparation.operationId,
          code: "recovery-pending",
          mintError: { code: 11008 },
        },
      ],
    });
    // At the bound, the pass replays the current plan once and plans nothing new.
    expect(swapOutputs).toHaveLength(17);
    expect(
      (await database.proofOperations.get(refundId))?.metadata.replacedRefundOutputPlans,
    ).toEqual(replaced);
  }, 20_000);

  it("halts a refund whose spent inputs match only a replaced output plan, and admits nothing", async () => {
    // Backlog "Refund restore from a replaced output plan": another client
    // with the same seed signed every output of the replaced plan, and the
    // refund inputs then read SPENT. The current plan has no signature. A
    // replaced-plan hit does not prove that this refund committed with it.
    const { database, preparation } = singleInput.copy();
    let now = preparation.expiry * 1_000;
    let refundSwaps = 0;
    let refundRestores = 0;
    let inputsSpent = false;
    const swapOutputs: string[][] = [];
    const base = sourceWallet();
    const wallet = {
      ...base,
      async checkProofsStates(proofs: Array<Pick<Proof, "id" | "secret">>) {
        return proofs.map((proof) => inputState(proof, inputsSpent ? "SPENT" : "UNSPENT"));
      },
    };
    const schedule = new BrowserCtfRangeRecoverySchedule({ random: () => 1 });
    const coordinator = createCoordinator(database, wallet, engineMock({ resultFailure: true }), {
      now: () => now,
      recoverySchedule: schedule,
      createMintRecovery: refundableRecovery(preparation),
      executeRefundSwap: async (_mintUrl, request) => {
        refundSwaps += 1;
        swapOutputs.push(request.outputs.map(({ B_ }) => B_));
        if (refundSwaps === 1) throw new MintOperationError(11008, "Duplicate outputs");
        throw new NetworkError("connection reset");
      },
      // Only the first plan's outputs are signed.
      restoreRefundOutputs: async (input) => {
        refundRestores += 1;
        const requested = input.outputs.map((output) => output.blindedMessage.B_);
        if (!requested.every((output) => swapOutputs[0]!.includes(output))) {
          throw new Error("refund outputs are not signed");
        }
        return restoreSignedRefundOutputs(input);
      },
    });
    await expect(coordinator.recoverPage({ seed: SEED, limit: 8 })).resolves.toMatchObject({
      recoveredOperationIds: [],
      pending: [{ operationId: preparation.operationId, code: "recovery-pending" }],
    });
    const refundId = deriveDurableCtfRangeRefundOperationId(preparation.operationId);
    const refundBefore = await database.proofOperations.get(refundId);

    inputsSpent = true;
    now += 3_600_000;
    const recovery = await coordinator.recoverPage({ seed: SEED, limit: 8 });

    // The refund halts at once with the alert and Retry. It admits nothing.
    expect(recovery.recoveredOperationIds).toEqual([]);
    expect(recovery.pending).toEqual([]);
    expect(recovery.attention).toEqual([
      { operationId: preparation.operationId, revision: expect.any(Number), mintError: null },
    ]);
    expect(refundRestores).toBe(2);
    expect(await database.proofOperations.get(refundId)).toEqual(refundBefore);
    expect(
      (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
        ?.lifecycleState,
    ).not.toBe("terminal");

    // The halted refund stays visible on every pass, without a mint request.
    now += 86_400_000;
    expect(await coordinator.recoverPage({ seed: SEED, limit: 8 })).toMatchObject({
      attention: [{ operationId: preparation.operationId, mintError: null }],
    });
    expect(refundRestores).toBe(2);

    // A manual retry reads the mint once more, and the same evidence halts it again.
    schedule.resume(walletScopeId(), preparation.operationId);
    const retried = await coordinator.recoverPage({ seed: SEED, limit: 8 });
    expect(retried.attention).toMatchObject([
      { operationId: preparation.operationId, mintError: null },
    ]);
    expect(refundRestores).toBe(4);
    expect(await database.proofOperations.get(refundId)).toEqual(refundBefore);
  });

  it.each(["Buy", "Sell"] as const)(
    "checks every %s output with the mint and reserves past the outputs that another browser signed",
    async (side) => {
      const database = createDatabase();
      const preparation = persistedPreparation(`checked-${side}-preparation`, "FOK", { side });
      if (preparation.version !== 2) throw new Error("expected a new preparation");
      await initializeRefundCounterFixture(database, preparation);
      const counterStore = new BrowserWalletCounterDexieStore({
        database,
        scopeId: walletScopeId(),
      });
      const context = { mintUrl: preparation.mintUrl, unit: "msat" } as const;
      const receive = preparation.receiveKeyset.id;
      const offer = preparation.offerKeyset.id;
      const receiveStart =
        (await counterStore.readSnapshotInContext(context, receive)).nextCounter ?? 0;
      const offerStart =
        (await counterStore.readSnapshotInContext(context, offer)).nextCounter ?? 0;
      // Another browser of this seed already signed the next 41 receive outputs.
      const signed = new Set(
        Array.from(
          { length: 41 },
          (_, offset) =>
            OutputData.createSingleDeterministicData(1, SEED, receiveStart + offset, receive)
              .blindedMessage.B_,
        ),
      );
      const restores: string[][] = [];
      const mint = {
        restore: async ({ outputs }: { outputs: Array<{ B_: string }> }) => {
          restores.push(outputs.map(({ B_ }) => B_));
          return { outputs: outputs.filter(({ B_ }) => signed.has(B_)) };
        },
      };
      const skips: Array<{ keysetId: string; fromCounter: number; nextCounter: number }> = [];

      const reservation = await reserveCheckedBrowserCtfRangePreparation({
        counterStore,
        preparation,
        intent: createCtfRangePreparationIntent({
          scopeId: walletScopeId(),
          request: preparation.request,
          feeConsentBytes: null,
          consolidateProofs: true,
        }).intent,
        seed: SEED,
        mint,
        createdAtMs: 1,
        skipSignedCounters: async (keyset, skip) => {
          skips.push({
            keysetId: keyset.id,
            fromCounter: skip.fromCounter,
            nextCounter: skip.nextCounter,
          });
          await counterStore.advanceToAtLeastInContext(context, keyset.id, skip.nextCounter, true);
        },
      });

      // The skip passes the last signed output and the 150 counters after it
      // (ADR-051 cursor rule), and keeps the checked start for a later admission.
      const skippedTo = receiveStart + 40 + 1 + 150;
      expect(skips).toEqual([
        { keysetId: receive, fromCounter: receiveStart, nextCounter: skippedTo },
      ]);
      const reserved = decodeCtfRangeOrderPreparationFromRecord(reservation.record);
      expect(reserved).toMatchObject({
        version: 3,
        offerCounterStart: offerStart,
        receiveCounterStart: skippedTo,
      });
      // The last check covered the rebuilt order at the reserved counters.
      expect(restores.at(-1)).toContain(
        OutputData.createSingleDeterministicData(1, SEED, skippedTo, receive).blindedMessage.B_,
      );
      expect(restores.every((request) => request.length <= 100)).toBe(true);
      expect((await counterStore.readSnapshotInContext(context, receive)).nextCounter).toBe(
        skippedTo + (reserved.version === 3 ? reserved.receiveCounterCount : 0),
      );
    },
  );

  it("reserves nothing when the mint check fails", async () => {
    const database = createDatabase();
    const preparation = persistedPreparation("unchecked-buy-preparation");
    if (preparation.version !== 2) throw new Error("expected a new preparation");
    await initializeRefundCounterFixture(database, preparation);
    const counterStore = new BrowserWalletCounterDexieStore({
      database,
      scopeId: walletScopeId(),
    });
    const before = await database.walletCounterCursors.toArray();

    await expect(
      reserveCheckedBrowserCtfRangePreparation({
        counterStore,
        preparation,
        intent: createCtfRangePreparationIntent({
          scopeId: walletScopeId(),
          request: preparation.request,
          feeConsentBytes: null,
          consolidateProofs: true,
        }).intent,
        seed: SEED,
        mint: {
          restore: async () => {
            throw new TypeError("fetch failed");
          },
        },
        createdAtMs: 1,
        skipSignedCounters: async () => undefined,
      }),
    ).rejects.toMatchObject({ name: "CtfRangeOrderOutputCheckError", reason: "mint-check-failed" });

    expect(await database.walletCounterCursors.toArray()).toEqual(before);
    expect(await database.ctfRangePreparations.count()).toBe(0);
  });

  /** A Buy whose keep output goes to regular counter 1, as the real counter store holds it. */
  async function keepOutputFixture(name: string) {
    vi.spyOn(Date, "now").mockReturnValue(20_000);
    const database = createDatabase([], browserWalletDatabaseName(walletScopeId()));
    const preparation = persistedPreparation(name);
    const seeded = await admitDeterministicRegularProof(database, 8);
    await new BrowserWalletCounterDexieStore({
      database,
      scopeId: walletScopeId(),
    }).restoreInContext(
      { mintUrl: MINT_URL, unit: "msat" },
      REGULAR_KEYSET_ID,
      1,
      false,
      () => undefined,
    );
    return { database, preparation, seeded };
  }

  it("checks the keep output of a buy source and rebuilds it past an output that another browser signed", async () => {
    const { database, preparation, seeded } = await keepOutputFixture("range-source-output-check");
    // Another browser of this seed signed regular counter 1, where this source
    // puts its keep output.
    const signed = OutputData.createSingleDeterministicData(1, SEED, 1, REGULAR_KEYSET_ID)
      .blindedMessage.B_;
    const restores: string[][] = [];
    let now = 20_000;
    const coordinator = createCoordinator(database, sourceWallet(), engineMock(), {
      now: () => ++now,
      sourceOutputCheck: {
        mint: () => ({
          restore: async ({ outputs }: { outputs: Array<{ B_: string }> }) => {
            restores.push(outputs.map(({ B_ }) => B_));
            return { outputs: outputs.filter(({ B_ }) => B_ === signed) };
          },
        }),
      },
    });

    await coordinator.prepareAndSubmit({ seed: SEED, preparation, candidates: [seeded] });

    const snapshot = await new BrowserDurableCustodyAdapter(database).readOperationSnapshot(
      walletScope(),
      sourceCustodyOperationId(preparation.sourceOperationId),
    );
    const saved = browserSourceOperationFromSnapshot(snapshot!.record, snapshot!.artifacts);
    // Counter 1 is signed; the 150 counters 2 to 151 stay unused.
    expect((saved.metadata?.keepPlan as { counterStart: number }).counterStart).toBe(152);
    expect(saved.outputs.keep!.some(({ blindedMessage }) => blindedMessage.B_ === signed)).toBe(
      false,
    );
    expect(restores[0]).toEqual([signed]);
    expect(restores.at(-1)).toContain(
      OutputData.createSingleDeterministicData(1, SEED, 152, REGULAR_KEYSET_ID).blindedMessage.B_,
    );
    // The real counter store holds the rebuilt keep output.
    expect(
      (await database.walletCounterCursors.get([walletScopeId(), REGULAR_KEYSET_ID]))?.next,
    ).toBe(153);
  });

  it("ends the attempt with no source request when the mint cannot check the source outputs", async () => {
    const { database, preparation, seeded } = await keepOutputFixture("range-source-check-failed");
    const wallet = sourceWallet();
    let now = 20_000;
    const coordinator = createCoordinator(database, wallet, engineMock(), {
      now: () => ++now,
      sourceOutputCheck: {
        mint: () => ({
          restore: async () => {
            throw new TypeError("fetch failed");
          },
        }),
      },
    });

    await expect(
      coordinator.prepareAndSubmit({ seed: SEED, preparation, candidates: [seeded] }),
    ).rejects.toMatchObject({
      code: "order-attempt-ended",
      message: en.walletRecovery.errors["source-preparation-failed"],
    });
    expect(
      await new BrowserDurableCustodyAdapter(database).readOperationSnapshot(
        walletScope(),
        sourceCustodyOperationId(preparation.sourceOperationId),
      ),
    ).toBeNull();
    expect(
      (await database.walletCounterCursors.get([walletScopeId(), REGULAR_KEYSET_ID]))?.next,
    ).toBe(1);
  });

  it("refuses a second sell of the market while the first holds an unresolved source", async () => {
    const fixture = partialSellFixture("first-unresolved-sell");
    const schedule = new BrowserCtfRangeRecoverySchedule({ random: () => 1 });
    let converts = 0;
    const coordinator = createCoordinator(fixture.database, sourceWallet(), fixture.engine, {
      recoverySchedule: schedule,
      executeSourceConvert: async () => {
        converts += 1;
        throw new NetworkError("connection reset");
      },
    });
    await expect(fixture.submit(coordinator)).rejects.toMatchObject({
      code: "mint-source-uncertain",
    });
    const second = persistedPreparation("second-sell", "FOK", {
      side: "Sell",
      clientOrderId: "client-second-sell",
    });
    // The submission reserves counters and records the journal before the coordinator runs.
    await insertCtfRangePreparation(
      browserRangeJournalIdentity(browserWalletScope(SEED), second, 30_000),
      fixture.database,
    );
    const submitSecond = () =>
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation: second,
        candidates: [fixture.spare],
        collateralCandidates: [],
        maxOutputs: 64,
      });

    await expect(submitSecond()).rejects.toMatchObject({
      code: "source-preparation-pending",
      retry: null,
    });
    expect(converts).toBe(1);
    expect(
      await new BrowserDurableCustodyAdapter(fixture.database).readOperation(
        walletScope(),
        sourceCustodyOperationId(second.sourceOperationId),
      ),
    ).toBeNull();
    // The refused attempt locked nothing, so its journal ends at once.
    expect(
      (await readCtfRangePreparation(walletScopeId(), second.operationId, fixture.database))
        ?.lifecycleState,
    ).toBe("terminal");

    // A halted first sell offers its manual retry from the refusal.
    for (let refusal = 0; refusal < BROWSER_CTF_RANGE_RECOVERY_REFUSAL_LIMIT; refusal++) {
      schedule.recordFailure(walletScopeId(), fixture.preparation.operationId, 0, {
        mintError: { code: 11002, detail: "Token pending" },
        retryAfterMs: null,
      });
    }
    const third = persistedPreparation("third-sell", "FOK", {
      side: "Sell",
      clientOrderId: "client-third-sell",
    });
    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation: third,
        candidates: [fixture.spare],
        collateralCandidates: [],
        maxOutputs: 64,
      }),
    ).rejects.toMatchObject({
      code: "source-preparation-pending",
      retry: { scopeId: walletScopeId(), operationId: fixture.preparation.operationId },
    });
  });

  it("does not let a prepared sell without locked funds block the next sell", async () => {
    const fixture = partialSellFixture("next-sell-after-empty-journal");
    const stale = persistedPreparation("stale-empty-sell", "FOK", {
      side: "Sell",
      clientOrderId: "client-stale-sell",
    });
    await insertCtfRangePreparation(
      browserRangeJournalIdentity(browserWalletScope(SEED), stale, 10_000),
      fixture.database,
    );
    const coordinator = createCoordinator(fixture.database, sourceWallet(), fixture.engine, {
      executeSourceConvert: async (_mintUrl, request) => signingConvert(request),
    });

    await expect(fixture.submit(coordinator)).resolves.toMatchObject({
      orderId: "44444444-4444-4444-8444-444444444444",
    });
  });
});

describe("browser CTF range recovery backoff", () => {
  it("waits for Retry-After on an unavailable swap", async () => {
    let now = 20_000;
    const preparation = persistedPreparation("unavailable-swap-source");
    const database = createDatabase();
    let completes = 0;
    const base = sourceWallet({
      onComplete: async () => {
        completes += 1;
        throw new HttpResponseError("Service Unavailable", 503);
      },
    });
    const wallet = {
      ...base,
      mint: { ...base.mint, lastResponseMetadata: { retryAfterMs: 120_000 } },
    };
    const coordinator = createCoordinator(database, wallet, engineMock(), {
      now: () => now,
      recoverySchedule: new BrowserCtfRangeRecoverySchedule({ random: () => 1 }),
    });
    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id)],
      }),
    ).rejects.toMatchObject({ code: "mint-source-uncertain", retryAfterMs: 120_000 });

    await coordinator.recoverPage({ seed: SEED, limit: 8 });
    expect(completes).toBe(2);
    now += 119_999;
    await coordinator.recoverPage({ seed: SEED, limit: 8 });
    expect(completes).toBe(2);
    now += 1;
    await coordinator.recoverPage({ seed: SEED, limit: 8 });
    expect(completes).toBe(3);
  });

  it("spaces every mint retry with capped exponential backoff", async () => {
    let now = 20_000;
    const preparation = persistedPreparation("backoff-source");
    const database = createDatabase();
    let checks = 0;
    let completes = 0;
    const schedule = new BrowserCtfRangeRecoverySchedule({ random: () => 1 });
    const coordinator = createCoordinator(
      database,
      sourceWallet({
        onCheck: () => {
          checks += 1;
        },
        onComplete: async () => {
          completes += 1;
          throw new NetworkError("mint is offline");
        },
      }),
      engineMock(),
      { now: () => now, recoverySchedule: schedule },
    );
    await expect(
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [sourceProof(preparation.offerKeyset.id)],
      }),
    ).rejects.toMatchObject({ code: "mint-source-uncertain" });

    const attempts: number[] = [];
    let elapsed = 0;
    for (const delay of [15_000, 30_000, 60_000, 120_000, 240_000, 480_000, 900_000, 900_000]) {
      const before = completes;
      await coordinator.recoverPage({ seed: SEED, limit: 8 });
      expect(completes).toBe(before + 1);
      attempts.push(elapsed);
      now += delay - 1;
      elapsed += delay;
      const waiting = await coordinator.recoverPage({ seed: SEED, limit: 8 });
      // The pending operation names the end of its backoff, so the next pass can wait for it.
      expect(waiting.pending).toEqual([
        {
          operationId: preparation.operationId,
          revision: 0,
          code: "awaiting-mint-retry",
          retryAtMs: now + 1,
        },
      ]);
      expect(completes).toBe(before + 1);
      now += 1;
    }
    expect(checks).toBe(completes - 1);
    expect(attempts).toEqual([0, 15_000, 45_000, 105_000, 225_000, 465_000, 945_000, 1_845_000]);
  });

  it("waits for Retry-After on a rate-limited replay", async () => {
    let now = 20_000;
    const fixture = partialSellFixture("rate-limited-partial-sell");
    let converts = 0;
    let limited = false;
    const coordinator = createCoordinator(fixture.database, sourceWallet(), fixture.engine, {
      now: () => now,
      recoverySchedule: new BrowserCtfRangeRecoverySchedule({ random: () => 1 }),
      executeSourceConvert: async () => {
        converts += 1;
        if (limited) throw new RateLimitError("Too Many Requests", 120_000);
        throw new NetworkError("connection reset");
      },
    });
    await expect(fixture.submit(coordinator)).rejects.toMatchObject({
      code: "mint-source-uncertain",
    });
    limited = true;
    await coordinator.recoverPage({ seed: SEED, limit: 8 });
    expect(converts).toBe(2);

    now += 119_999;
    await coordinator.recoverPage({ seed: SEED, limit: 8 });
    expect(converts).toBe(2);
    now += 1;
    await coordinator.recoverPage({ seed: SEED, limit: 8 });
    expect(converts).toBe(3);
  });

  it("does not double mint retries from two tabs that share the wallet schedule", async () => {
    const now = 20_000;
    const storage = new Map<string, string>();
    const sharedStorage = {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, value),
      removeItem: (key: string) => void storage.delete(key),
    };
    const fixture = partialSellFixture("two-tab-partial-sell");
    let converts = 0;
    const convert = async () => {
      converts += 1;
      throw new NetworkError("connection reset");
    };
    const tab = () =>
      createCoordinator(fixture.database, sourceWallet(), fixture.engine, {
        now: () => now,
        recoverySchedule: new BrowserCtfRangeRecoverySchedule({
          storage: sharedStorage,
          random: () => 1,
        }),
        executeSourceConvert: convert,
      });
    const first = tab();
    const second = tab();
    await expect(fixture.submit(first)).rejects.toMatchObject({ code: "mint-source-uncertain" });

    await first.recoverPage({ seed: SEED, limit: 8 });
    await second.recoverPage({ seed: SEED, limit: 8 });

    expect(converts).toBe(2);
  });

  it("stops automatic replay after repeated identical non-final refusals until a manual retry", async () => {
    let now = 20_000;
    const fixture = partialSellFixture("halted-partial-sell");
    const schedule = new BrowserCtfRangeRecoverySchedule({ random: () => 1 });
    let converts = 0;
    const coordinator = createCoordinator(fixture.database, sourceWallet(), fixture.engine, {
      now: () => now,
      recoverySchedule: schedule,
      executeSourceConvert: async () => {
        converts += 1;
        throw new MintOperationError(11002, "Token pending");
      },
    });
    await expect(fixture.submit(coordinator)).rejects.toMatchObject({
      code: "mint-source-uncertain",
      mintError: { code: 11002 },
    });

    for (let refusal = 1; refusal < BROWSER_CTF_RANGE_RECOVERY_REFUSAL_LIMIT; refusal++) {
      const page = await coordinator.recoverPage({ seed: SEED, limit: 8 });
      expect(page.pending).toMatchObject([
        { operationId: fixture.preparation.operationId, mintError: { code: 11002 } },
      ]);
      expect(page.attention).toEqual([]);
      now += 3_600_000;
    }
    const halted = await coordinator.recoverPage({ seed: SEED, limit: 8 });
    expect(halted.pending).toEqual([]);
    expect(halted.attention).toEqual([
      {
        operationId: fixture.preparation.operationId,
        revision: 0,
        mintError: { code: 11002, detail: "Token pending" },
      },
    ]);
    expect(converts).toBe(BROWSER_CTF_RANGE_RECOVERY_REFUSAL_LIMIT + 1);

    now += 86_400_000;
    // The halted operation stays visible on every pass, without another mint request.
    expect(await coordinator.recoverPage({ seed: SEED, limit: 8 })).toMatchObject({
      pending: [],
      attention: [
        {
          operationId: fixture.preparation.operationId,
          revision: 0,
          mintError: { code: 11002, detail: "Token pending" },
        },
      ],
    });
    expect(converts).toBe(BROWSER_CTF_RANGE_RECOVERY_REFUSAL_LIMIT + 1);
    await expectStuckPartialSell(fixture);

    schedule.resume(walletScopeId(), fixture.preparation.operationId);
    const retried = await coordinator.recoverPage({ seed: SEED, limit: 8 });
    expect(converts).toBe(BROWSER_CTF_RANGE_RECOVERY_REFUSAL_LIMIT + 2);
    expect(retried.attention).toMatchObject([
      { operationId: fixture.preparation.operationId, mintError: { code: 11002 } },
    ]);
    await expectStuckPartialSell(fixture);
  });
});

// Submit each order once. IndexedDB clones the saved rows into a fresh database per recovery.
function submittedBuy(price: 1 | 2 | 3) {
  const preparation = persistedPreparation(
    `submitted-buy-${price}`,
    "FOK",
    { price, maxQuotePaymentSubunits: price },
    { ...reviewedMintFacts(), maxInputs: price === 2 ? 2 : 1 },
  );
  let operation: DurableCtfRangeOperation;
  let confirmed: ReturnType<typeof confirmedRangeRecovery>;
  let result: SettlementCapabilityResultResponse;
  const submitted = new Map<string, unknown[]>();

  beforeAll(async () => {
    const candidate = sourceProof(preparation.offerKeyset.id, price === 3 ? 8 : 4);
    const source = createDatabase([storedSourceProof(candidate)]);
    try {
      const coordinator = createCoordinator(source, sourceWallet(), engineMock(), {
        now: () => 20_000,
      });
      await coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [candidate],
      });
      const snapshot = await new BrowserDurableCustodyAdapter(source).readOperationSnapshot(
        walletScope(),
        custodyOperationId(preparation.operationId),
      );
      operation = browserRangeOperationFromSnapshot(snapshot!.record, snapshot!.artifacts);
      for (const table of source.tables) {
        const rows = await table.toArray();
        if (rows.length) submitted.set(table.name, rows);
      }
    } finally {
      await closeDatabases();
    }
  });

  function copy() {
    const database = createDatabase([]);
    database.on("populate", async (tx) => {
      for (const [name, rows] of submitted) await tx.table(name).bulkAdd(rows);
    });
    return { database, preparation };
  }
  function recovery() {
    return (confirmed ??= confirmedRangeRecovery(operation, preparation));
  }
  function engineResult() {
    const { selection, signatures } = recovery();
    return (result ??= confirmedEngineResult(operation, selection, signatures));
  }
  return { preparation, copy, recovery, engineResult };
}

const singleInput = submittedBuy(1);
// Two locked inputs, with no selectable source change.
const exactBuy = submittedBuy(2);
// One locked input, with two refund outputs for partial restores.
const refundRace = submittedBuy(3);

describe("browser CTF range recovery backoff for engine results", () => {
  let database: BitcasterDB;
  const { preparation } = singleInput;
  let result: SettlementCapabilityResultResponse;
  beforeAll(() => {
    result = singleInput.engineResult();
  });
  beforeEach(() => {
    database = singleInput.copy().database;
  });

  it("retries a retained result acknowledgement at once after the acknowledgement fails", async () => {
    const now = 20_000;
    let mintRecoveryCalls = 0;
    const engine = engineMock({
      acknowledgeFailureOnce: true,
      result: () => result,
    });
    const coordinator = createCoordinator(database, sourceWallet(), engine, {
      now: () => now,
      recoverySchedule: new BrowserCtfRangeRecoverySchedule({ random: () => 1 }),
      createMintRecovery: () => {
        return {
          async loadUncertainRecoveryObservation() {
            mintRecoveryCalls += 1;
            throw new Error("unexpected uncertain recovery");
          },
        };
      },
    });
    const clientOrder = { seed: SEED, clientOrderId: preparation.request.clientOrderId };

    // The wallet applies the engine result, but the acknowledgement fails.
    expect(await coordinator.recoverClientOrder(clientOrder)).toMatchObject({
      recoveredOperationIds: [],
      pending: [{ operationId: preparation.operationId, code: "recovery-pending" }],
    });
    // A settlement notice asks again at the same time. The retained result
    // needs no mint request, so the mint backoff must not hold it.
    expect(await coordinator.recoverClientOrder(clientOrder)).toEqual({
      recoveredOperationIds: [preparation.operationId],
      pending: [],
      attention: [],
      refused: [],
    });
    expect(engine.acknowledgeCalls).toBe(2);
    expect(mintRecoveryCalls).toBe(0);
    expect(
      (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
        ?.lifecycleState,
    ).toBe("terminal");
  });

  // The engine deletes a confirmed result only after its owner acknowledges it and its retention ends.
  // So an absent result for a result that the wallet already applied means complete.
  it("completes an applied result that the engine deleted after its acknowledgement", async () => {
    const now = 20_000;
    let collected = false;
    let mintRecoveryCalls = 0;
    const engine = engineMock({
      acknowledgeFailureOnce: true,
      result: () => {
        if (collected) return null;
        return result;
      },
    });
    const coordinator = createCoordinator(database, sourceWallet(), engine, {
      now: () => now,
      recoverySchedule: new BrowserCtfRangeRecoverySchedule({ random: () => 1 }),
      createMintRecovery: () => {
        return {
          async loadUncertainRecoveryObservation() {
            mintRecoveryCalls += 1;
            throw new Error("unexpected uncertain recovery");
          },
        };
      },
    });
    const clientOrder = { seed: SEED, clientOrderId: preparation.request.clientOrderId };

    // The wallet applies the engine result. The engine records the acknowledgement, but its response is lost.
    expect(await coordinator.recoverClientOrder(clientOrder)).toMatchObject({
      recoveredOperationIds: [],
      pending: [{ operationId: preparation.operationId, code: "recovery-pending" }],
    });
    // After the retention time, the engine deletes the acknowledged result.
    collected = true;
    expect(await coordinator.recoverClientOrder(clientOrder)).toEqual({
      recoveredOperationIds: [preparation.operationId],
      pending: [],
      attention: [],
      refused: [],
    });
    const journal = await readCtfRangePreparation(
      walletScopeId(),
      preparation.operationId,
      database,
    );
    const applied = await readBrowserRangeResult(journal!, database);
    expect(applied).toMatchObject({
      exact: true,
      operation: { inputs: expect.any(Array) },
      result: { receive: expect.any(Array), change: expect.any(Array) },
    });
    expect(engine.acknowledgeCalls).toBe(1);
    expect(mintRecoveryCalls).toBe(0);
    expect(
      (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
        ?.lifecycleState,
    ).toBe("terminal");
  });

  // An unreachable engine is not a deleted result, so the applied result stays pending.
  it("keeps an applied result pending while the engine result transport fails", async () => {
    const now = 20_000;
    let offline = false;
    const engine = engineMock({
      acknowledgeFailureOnce: true,
      result: () => {
        if (offline) throw new Error("engine result transport is offline");
        return result;
      },
    });
    const coordinator = createCoordinator(database, sourceWallet(), engine, {
      now: () => now,
      recoverySchedule: new BrowserCtfRangeRecoverySchedule({ random: () => 1 }),
      createMintRecovery: () => {
        return {
          async loadUncertainRecoveryObservation() {
            throw new Error("unexpected uncertain recovery");
          },
        };
      },
    });
    const clientOrder = { seed: SEED, clientOrderId: preparation.request.clientOrderId };
    await coordinator.recoverClientOrder(clientOrder);

    offline = true;
    expect(await coordinator.recoverClientOrder(clientOrder)).toMatchObject({
      recoveredOperationIds: [],
      pending: [{ operationId: preparation.operationId, code: "recovery-pending" }],
    });
    expect(
      (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
        ?.lifecycleState,
    ).not.toBe("terminal");
  });

  it("applies a confirmed engine result while the mint backoff waits, without a mint request", async () => {
    let now = 20_000;
    const unspentAtMint = refundableRecovery(preparation);
    let settled = false;
    let mintRecoveryCalls = 0;
    const engine = engineMock({
      result: () => {
        if (!settled) return null;
        return result;
      },
    });
    const coordinator = createCoordinator(database, sourceWallet(), engine, {
      now: () => now,
      recoverySchedule: new BrowserCtfRangeRecoverySchedule({ random: () => 1 }),
      createMintRecovery: (operation) => {
        return {
          async loadUncertainRecoveryObservation(input) {
            mintRecoveryCalls += 1;
            return unspentAtMint(operation).loadUncertainRecoveryObservation(input);
          },
        };
      },
    });

    // Before the settlement, the engine has no result and the mint reads every input UNSPENT.
    expect(await coordinator.recoverPage({ seed: SEED, limit: 8 })).toMatchObject({
      pending: [{ operationId: preparation.operationId, code: "awaiting-authorization-expiry" }],
    });
    expect(mintRecoveryCalls).toBe(1);
    // The backoff still spaces the mint check while the engine has no result.
    now += 1;
    expect(await coordinator.recoverPage({ seed: SEED, limit: 8 })).toMatchObject({
      pending: [{ operationId: preparation.operationId, code: "awaiting-mint-retry" }],
    });
    expect(mintRecoveryCalls).toBe(1);

    // The settlement confirms. Its notice reads the engine result at once.
    settled = true;
    expect(
      await coordinator.recoverClientOrder({
        seed: SEED,
        clientOrderId: preparation.request.clientOrderId,
      }),
    ).toEqual({
      recoveredOperationIds: [preparation.operationId],
      pending: [],
      attention: [],
      refused: [],
    });
    expect(mintRecoveryCalls).toBe(1);
    expect(engine.acknowledgeCalls).toBe(1);
    expect(
      (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
        ?.lifecycleState,
    ).toBe("terminal");
  });
});

function partialSellFixture(name: string) {
  const preparation = persistedPreparation(name, "FOK", { side: "Sell" });
  // The sell authorizes 1,000 of 1,024 held, so the source returns 24 as offered change.
  const held = sourceProof(preparation.offerKeyset.id, 1024, `${name}-held`);
  const spare = sourceProof(preparation.offerKeyset.id, 256, `${name}-spare`);
  const cash = sourceProof(preparation.receiveKeyset.id, 8, `${name}-cash`);
  const conditional = { conditionId: CONDITION_ID, outcomeCollection: "YES" };
  const database = createDatabase([
    storedSourceProof(held, conditional),
    storedSourceProof(spare, conditional),
    storedSourceProof(cash),
  ]);
  const fees = {
    ...coordinatorFeeFacts(preparation),
    sourceMode: "mixed-source-ctf-convert" as const,
    sourcePreparationAsset: { kind: "regular", unit: "msat" } as const,
    sourcePreparationFeeSubunits: "1",
  };
  const engine = engineMock();
  return {
    preparation,
    held,
    spare,
    cash,
    database,
    engine,
    submit: (coordinator: TestCoordinator) =>
      coordinator.prepareAndSubmit({
        seed: SEED,
        preparation,
        candidates: [held],
        collateralCandidates: [cash],
        maxOutputs: 64,
        consentedFeeFacts: fees,
        currentFeeFacts: fees,
      }),
  };
}

async function signingConvert(request: {
  outputs: Record<string, SerializedBlindedMessage[]>;
}): Promise<{ signatures: Record<string, SerializedBlindedSignature[]> }> {
  return {
    signatures: Object.fromEntries(
      Object.entries(request.outputs).map(([key, outputs]) => [
        key,
        outputs.map(signBlindedMessage),
      ]),
    ),
  };
}

function stateWallet(states: ReadonlyMap<string, ProofState["state"]>) {
  return answerInputStates(
    sourceWallet(),
    (Y) => [...states].find(([secret]) => inputY({ secret }) === Y)?.[1] ?? "UNSPENT",
  );
}

function inputY(proof: Pick<Proof, "secret">): string {
  return hashToCurve(new TextEncoder().encode(proof.secret)).toHex(true);
}

/**
 * Refuse one order request, then recover its refund once after expiry while
 * the wallet answers the refund input check with `read`.
 */
async function refundRefusedOrderAfterExpiry(
  name: string,
  read: (proofs: Array<Pick<Proof, "id" | "secret">>) => ProofState[],
) {
  const database = createRefundDatabase();
  const preparation = persistedPreparation(`range-refund-reading-${name.replace(" ", "-")}`);
  let now = 20_000;
  let refundPhase = false;
  let swaps = 0;
  const engine = engineMock({
    onSubmit: async () => {
      throw new EngineClientError(
        400,
        "controlled settlement capability policy refusal",
        "settlement-capability-policy-rejected",
      );
    },
  });
  const wallet = sourceWallet();
  const unspent = wallet.checkProofsStates;
  wallet.checkProofsStates = async (proofs) => (refundPhase ? read(proofs) : unspent(proofs));
  const coordinator = createCoordinator(database, wallet, engine, {
    now: () => now,
    createMintRecovery: refundableRecovery(preparation),
    executeRefundSwap: async (_mintUrl, request) => {
      swaps += 1;
      return { signatures: request.outputs.map(signBlindedMessage) };
    },
  });
  await expect(
    coordinator.prepareAndSubmit({
      seed: SEED,
      preparation,
      candidates: [sourceProof(preparation.offerKeyset.id)],
    }),
  ).rejects.toMatchObject({ code: "settlement-capability-policy-rejected" });
  now = preparation.expiry * 1_000;
  refundPhase = true;
  const page = await coordinator.recoverPage({ seed: SEED, limit: 8 });
  return { database, preparation, page, swaps };
}

/**
 * Readings of the refund inputs that do not hold each exact input Y once. A
 * positional all-UNSPENT check of most cases would swap the refund.
 */
const MISMATCHED_REFUND_READINGS: ReadonlyArray<
  readonly [string, (proofs: Array<Pick<Proof, "id" | "secret">>) => ProofState[]]
> = [
  ["missing", (proofs) => proofs.slice(1).map((proof) => inputState(proof, "UNSPENT"))],
  [
    "extra",
    (proofs) =>
      [...proofs, { secret: "foreign-refund-input" }].map((proof) => inputState(proof, "UNSPENT")),
  ],
  ["duplicate", (proofs) => [proofs[0]!, ...proofs].map((proof) => inputState(proof, "UNSPENT"))],
  [
    "conflicting duplicate",
    (proofs) => [
      ...proofs.map((proof) => inputState(proof, "UNSPENT")),
      inputState(proofs[0]!, "SPENT"),
    ],
  ],
  [
    "foreign",
    (proofs) =>
      [...proofs.slice(1), { secret: "foreign-refund-input" }].map((proof) =>
        inputState(proof, "UNSPENT"),
      ),
  ],
];

/** The NUT-07 entry that the mint returns for one input, keyed by the Y of its exact secret. */
function inputState(proof: Pick<Proof, "secret">, state: ProofState["state"]): ProofState {
  return mintState(inputY(proof), state);
}

function mintState(Y: string, state: ProofState["state"]): ProofState {
  return { Y, state, witness: null };
}

/** A source wallet whose mint answers each NUT-07 check with a raw response. */
function readingWallet(respond: (Ys: string[]) => ProofState[]) {
  return {
    ...sourceWallet(),
    mint: {
      async check({ Ys }: { Ys: string[] }) {
        return { states: respond(Ys) };
      },
    },
  };
}

/** Answer both NUT-07 readers of a wallet from one state of each input Y. */
function answerInputStates<T extends ReturnType<typeof sourceWallet>>(
  wallet: T,
  stateOf: (Y: string) => ProofState["state"],
): T {
  wallet.checkProofsStates = async (proofs) =>
    proofs.map((proof) => mintState(inputY(proof), stateOf(inputY(proof))));
  wallet.mint = {
    check: async ({ Ys }) => ({ states: Ys.map((Y) => mintState(Y, stateOf(Y))) }),
  };
  return wallet;
}

/**
 * Readings of the two partial sell inputs that do not hold each exact input Y
 * once. The unselected spare share supplies a foreign Y. A positional reading
 * of most cases would release, restore, or replay the request.
 */
const MISMATCHED_PARTIAL_SELL_READINGS: ReadonlyArray<
  readonly [string, (fixture: ReturnType<typeof partialSellFixture>) => ProofState[]]
> = [
  ["missing", ({ held }) => [inputState(held, "UNSPENT")]],
  [
    "extra",
    ({ held, cash, spare }) => [
      inputState(held, "UNSPENT"),
      inputState(cash, "UNSPENT"),
      inputState(spare, "UNSPENT"),
    ],
  ],
  ["duplicate", ({ held }) => [inputState(held, "UNSPENT"), inputState(held, "UNSPENT")]],
  ["duplicate spent", ({ cash }) => [inputState(cash, "SPENT"), inputState(cash, "SPENT")]],
  ["conflicting duplicate", ({ cash }) => [inputState(cash, "UNSPENT"), inputState(cash, "SPENT")]],
  ["foreign", ({ held, spare }) => [inputState(held, "UNSPENT"), inputState(spare, "UNSPENT")]],
];

async function expectStuckPartialSell(fixture: ReturnType<typeof partialSellFixture>) {
  const source = await new BrowserDurableCustodyAdapter(fixture.database).readOperation(
    walletScope(),
    sourceCustodyOperationId(fixture.preparation.sourceOperationId),
  );
  expect(source?.operation.state).toBe("transport-attempted");
  expect(source?.operation.result.state).toBe("none");
  expect(
    (await fixture.database.custodyProofs.toArray())
      .map((row) => `${row.amount}:${row.selectability}`)
      .sort(),
  ).toEqual(["1024:locked", "8:locked"]);
  const journal = await readCtfRangePreparation(
    walletScopeId(),
    fixture.preparation.operationId,
    fixture.database,
  );
  expect(journal).toMatchObject({ lifecycleState: "prepared", revision: 0 });
  expect((await fixture.database.proofs.get(fixture.held.secret))?.reservedBy).toBe(
    sourceCustodyOperationId(fixture.preparation.sourceOperationId),
  );
}

async function expectReleasedPartialSell(
  fixture: ReturnType<typeof partialSellFixture>,
  options: { spentSecrets: readonly string[] },
) {
  const snapshot = await new BrowserDurableCustodyAdapter(fixture.database).readOperationSnapshot(
    walletScope(),
    sourceCustodyOperationId(fixture.preparation.sourceOperationId),
  );
  expect(snapshot?.record.operation.state).toBe("aborted");
  expect(snapshot?.record.operation.result.state).toBe("none");
  // The refused operation and its exact output plan stay for later restore.
  const operation = browserSourceOperationFromSnapshot(snapshot!.record, snapshot!.artifacts);
  expect(operation.metadata?.offeredPlan).not.toBeNull();
  expect(operation.metadata?.collateralPlan).not.toBeNull();
  expect(await fixture.database.custodyReservations.count()).toBe(0);
  const spentCash = options.spentSecrets.includes(fixture.cash.secret);
  expect(
    (await fixture.database.custodyProofs.toArray())
      .map((row) => `${row.amount}:${row.selectability}`)
      .sort(),
  ).toEqual(["1024:selectable", spentCash ? "8:spent" : "8:selectable"]);
  expect((await fixture.database.proofs.get(fixture.held.secret))?.reservedBy).toBeUndefined();
  if (spentCash) expect(await fixture.database.proofs.get(fixture.cash.secret)).toBeUndefined();
  else expect((await fixture.database.proofs.get(fixture.cash.secret))?.reservedBy).toBeUndefined();
  expect(
    await readCtfRangePreparation(
      walletScopeId(),
      fixture.preparation.operationId,
      fixture.database,
    ),
  ).toMatchObject({ lifecycleState: "terminal", revision: 1 });
  expect(fixture.engine.submitCalls).toBe(0);
}

type CoordinatorSubmitInput = Parameters<BrowserCtfRangeOrderCoordinator["prepareAndSubmit"]>[0];
type TestCoordinatorSubmitInput = Omit<
  CoordinatorSubmitInput,
  | "consentedFeeFacts"
  | "paidConsolidationFeeSubunits"
  | "currentFeeFacts"
  | "collateralCandidates"
  | "maxOutputs"
> &
  Partial<
    Pick<
      CoordinatorSubmitInput,
      | "consentedFeeFacts"
      | "paidConsolidationFeeSubunits"
      | "currentFeeFacts"
      | "collateralCandidates"
      | "maxOutputs"
    >
  >;
type TestCoordinator = Omit<BrowserCtfRangeOrderCoordinator, "prepareAndSubmit"> & {
  prepareAndSubmit(
    input: TestCoordinatorSubmitInput,
  ): ReturnType<BrowserCtfRangeOrderCoordinator["prepareAndSubmit"]>;
};

const refundCounterFixtureDatabases = new WeakSet<BitcasterDB>();
function createRefundDatabase(): BitcasterDB {
  const database = createDatabase(undefined, browserWalletDatabaseName(walletScopeId()));
  refundCounterFixtureDatabases.add(database);
  return database;
}

async function initializeRefundCounterFixture(
  database: BitcasterDB,
  preparation: PersistedCtfRangeOrderPreparation,
): Promise<void> {
  const counters = new BrowserWalletCounterDexieStore({ database, scopeId: walletScopeId() });
  for (const id of [
    ...new Set(
      [
        preparation.offerKeyset.id,
        preparation.receiveKeyset.id,
        preparation.complementKeyset?.id,
      ].filter((id): id is string => id !== undefined),
    ),
  ]) {
    await counters.restoreInContext(
      { mintUrl: preparation.mintUrl, unit: "msat" },
      id,
      0,
      false,
      () => undefined,
    );
    if ((await database.walletCounterCursors.get([walletScopeId(), id])) === undefined)
      await database.walletCounterCursors.put({ scopeId: walletScopeId(), keysetId: id, next: 0 });
  }
}

function createCoordinator(
  database: BitcasterDB,
  wallet: ReturnType<typeof sourceWallet>,
  engine: ReturnType<typeof engineMock>,
  options: {
    isCurrentRefundProfile?: BrowserCtfRangeOrderCoordinatorDependencies["isCurrentRefundProfile"];
    observeSourcePrepared?: BrowserCtfRangeOrderCoordinatorDependencies["observeSourcePrepared"];
    injectSourcePreparationFault?: BrowserCtfRangeOrderCoordinatorDependencies["injectSourcePreparationFault"];
    observeRefundPrepared?: BrowserCtfRangeOrderCoordinatorDependencies["observeRefundPrepared"];
    injectRefundPreparationFault?: BrowserCtfRangeOrderCoordinatorDependencies["injectRefundPreparationFault"];
    isDefinitiveOrderRejection?: (error: unknown) => boolean;
    beforeCreateCapability?: BrowserCtfRangeOrderCoordinatorDependencies["beforeCreateCapability"];
    lockManager?: Pick<LockManager, "request">;
    restoreOutputs?: BrowserCtfRangeOrderCoordinatorDependencies["restoreOutputs"];
    restoreRefundOutputs?: BrowserCtfRangeOrderCoordinatorDependencies["restoreRefundOutputs"];
    createMintRecovery?: BrowserCtfRangeOrderCoordinatorDependencies["createMintRecovery"];
    executeRefundSwap?: BrowserCtfRangeOrderCoordinatorDependencies["executeRefundSwap"];
    executeSourceConvert?: BrowserCtfRangeOrderCoordinatorDependencies["executeSourceConvert"];
    recoverOutputCounters?: BrowserCtfRangeOrderCoordinatorDependencies["recoverOutputCounters"];
    recoverySchedule?: BrowserCtfRangeOrderCoordinatorDependencies["recoverySchedule"];
    sourceOutputCheck?: Partial<BrowserCtfRangeOrderCoordinatorDependencies["sourceOutputCheck"]>;
    now?: () => number;
  } = {},
): TestCoordinator {
  const coordinator = new BrowserCtfRangeOrderCoordinator({
    database,
    sourceOutputCheck: {
      // The mint signed no output of the order unless a test says so.
      mint: options.sourceOutputCheck?.mint ?? (() => ({ restore: async () => ({ outputs: [] }) })),
      // A skip moves the real wallet counter of this database.
      skipSignedCounters:
        options.sourceOutputCheck?.skipSignedCounters ??
        (async (keyset, skip) => {
          await new BrowserWalletCounterDexieStore({
            database,
            scopeId: walletScopeId(),
          }).advanceToAtLeastInContext(
            { mintUrl: keyset.canonicalMintUrl, unit: "msat" },
            keyset.id,
            skip.nextCounter,
            true,
          );
        }),
    },
    isCurrentRefundProfile: options.isCurrentRefundProfile,
    observeRefundPrepared: options.observeRefundPrepared,
    injectRefundPreparationFault: options.injectRefundPreparationFault,
    wallet,
    engine,
    observeSourcePrepared: options.observeSourcePrepared,
    injectSourcePreparationFault: options.injectSourcePreparationFault,
    ...(options.executeSourceConvert === undefined
      ? {}
      : { executeSourceConvert: options.executeSourceConvert }),
    ...(options.recoverOutputCounters === undefined
      ? {}
      : { recoverOutputCounters: options.recoverOutputCounters }),
    ...(options.recoverySchedule === undefined
      ? {}
      : { recoverySchedule: options.recoverySchedule }),
    now: options.now ?? (() => fixtureNow++),
    randomId: () => crypto.randomUUID(),
    lockManager: options.lockManager ?? immediateLockManager(),
    ...(options.isDefinitiveOrderRejection === undefined
      ? {}
      : { isDefinitiveOrderRejection: options.isDefinitiveOrderRejection }),
    ...(options.beforeCreateCapability === undefined
      ? {}
      : { beforeCreateCapability: options.beforeCreateCapability }),
    ...(options.restoreOutputs === undefined ? {} : { restoreOutputs: options.restoreOutputs }),
    ...(options.restoreRefundOutputs === undefined
      ? {}
      : { restoreRefundOutputs: options.restoreRefundOutputs }),
    ...(options.executeRefundSwap === undefined
      ? {}
      : { executeRefundSwap: options.executeRefundSwap }),
    createMintRecovery:
      options.createMintRecovery ??
      (() => ({
        async loadUncertainRecoveryObservation(input) {
          const allManifestRecovery = {
            queriedOutputs: [],
            restoredOutputs: [],
            signatures: [],
            queryCompleted: false,
          };
          return {
            allManifestRecovery,
            resolveKeyset: () => undefined,
            observation: {
              selection: input.selection,
              inputStates: [],
              ...allManifestRecovery,
              now: input.now,
            },
          };
        },
      })),
  });
  const prepareAndSubmit = coordinator.prepareAndSubmit.bind(coordinator);
  const testPrepareAndSubmit = async (input: TestCoordinatorSubmitInput) => {
    if (refundCounterFixtureDatabases.has(database))
      await initializeRefundCounterFixture(database, input.preparation);
    return prepareAndSubmit({
      ...input,
      collateralCandidates: input.collateralCandidates ?? [],
      maxOutputs: input.maxOutputs ?? 256,
      consentedFeeFacts: input.consentedFeeFacts ?? coordinatorFeeFacts(input.preparation),
      paidConsolidationFeeSubunits: input.paidConsolidationFeeSubunits ?? "0",
      currentFeeFacts: input.currentFeeFacts ?? coordinatorFeeFacts(input.preparation),
    });
  };
  const consolidateRound = coordinator.consolidateRound.bind(coordinator);
  return Object.assign(coordinator, {
    prepareAndSubmit: testPrepareAndSubmit,
    consolidateRound: async (
      input: Parameters<BrowserCtfRangeOrderCoordinator["consolidateRound"]>[0],
    ) => {
      await initializeRefundCounterFixture(database, input.preparation);
      return consolidateRound(input);
    },
  }) as TestCoordinator;
}

/** A release 4 record in capability-bound: the stage route bound its capability. */
async function bindJournalCapability(
  database: BitcasterDB,
  preparation: PersistedCtfRangeOrderPreparation,
  orderId: string,
): Promise<void> {
  const identity = browserRangeJournalIdentity(browserWalletScope(SEED), preparation, 1);
  const inserted = await insertCtfRangePreparation(identity, database);
  await database.ctfRangePreparations.put({
    ...inserted,
    lifecycleState: "capability-bound",
    revision: 2,
    capability: {
      artifactId: "11111111-1111-4111-8111-111111111111",
      bindingDigest: "22".repeat(32),
      artifactDigest: "33".repeat(32),
      orderId,
    },
    updatedAtMs: 3,
  });
}

function sourceWallet(
  input: {
    onComplete?: () => Promise<void>;
    onCheck?: () => void;
    onPrepare?: (plan: {
      inputTotal: number;
      sendAmount: number;
      sourceFee: number;
      keepAmount: number;
    }) => void;
    inputState?: ProofState["state"];
  } = {},
) {
  return {
    async prepareSwapToSend(
      amount: number,
      proofs: Proof[],
      config: { includeFees: false; keysetId: string },
      outputs: {
        send: { type: "custom"; data: OutputData[] } | { type: "random" };
        keep: { type: "custom"; data: OutputData[] } | { type: "random" };
      },
    ): Promise<SwapPreview> {
      const inputTotal = proofs.reduce((total, proof) => total + amountToNumber(proof.amount), 0);
      const keepAmount = inputTotal - amount - 1;
      input.onPrepare?.({ inputTotal, sendAmount: amount, sourceFee: 1, keepAmount });
      return {
        amount: Amount.from(amount),
        fees: Amount.from(1),
        keysetId: config.keysetId,
        inputs: proofs,
        sendOutputs:
          outputs.send.type === "custom"
            ? outputs.send.data
            : OutputData.createRandomData(Amount.from(amount), {
                id: config.keysetId,
                keys: KEYS,
              }),
        keepOutputs:
          keepAmount > 0
            ? outputs.keep.type === "custom"
              ? outputs.keep.data
              : OutputData.createRandomData(Amount.from(keepAmount), {
                  id: config.keysetId,
                  keys: KEYS,
                })
            : [],
        unselectedProofs: [],
      };
    },
    async completeSwap(preview: SwapPreview): Promise<{ keep: Proof[]; send: Proof[] }> {
      await input.onComplete?.();
      return {
        keep: (preview.keepOutputs ?? []).map(signOutput),
        send: (preview.sendOutputs ?? []).map(signOutput),
      };
    },
    async prepareConditionalSwap(options: {
      keysetId: string;
      inputs: Proof[];
      outputs: Array<
        | { label: string; kind: "custom"; data: OutputData[] }
        | { label: string; kind: "random"; amount: number }
      >;
    }): Promise<ConditionalSwapPreview> {
      return {
        keysetId: options.keysetId,
        inputs: options.inputs,
        outputDataByLabel: Object.fromEntries(
          options.outputs.map((output) => [
            output.label,
            output.kind === "custom"
              ? output.data
              : OutputData.createRandomData(Amount.from(output.amount), {
                  id: options.keysetId,
                  keys: KEYS,
                }),
          ]),
        ),
      };
    },
    async completeConditionalSwap(
      preview: ConditionalSwapPreview,
    ): Promise<Record<string, Proof[]>> {
      await input.onComplete?.();
      return Object.fromEntries(
        Object.entries(preview.outputDataByLabel).map(([label, outputs]) => [
          label,
          outputs.map(signOutput),
        ]),
      );
    },
    async checkProofsStates(proofs: Array<Pick<Proof, "id" | "secret">>) {
      input.onCheck?.();
      return proofs.map((proof) => inputState(proof, input.inputState ?? "UNSPENT"));
    },
    mint: {
      async check({ Ys }: { Ys: string[] }): Promise<{ states: ProofState[] }> {
        input.onCheck?.();
        return { states: Ys.map((Y) => mintState(Y, input.inputState ?? "UNSPENT")) };
      },
    },
  };
}

function refundableRecovery(preparation: PersistedCtfRangeOrderPreparation) {
  const resolveKeyset = createCtfRangeOrderPreparationKeysetResolver(preparation);
  return (
    operation: Parameters<
      NonNullable<BrowserCtfRangeOrderCoordinatorDependencies["createMintRecovery"]>
    >[0],
  ) => {
    const allManifestRecovery: DurableCtfRangeAllManifestRecovery = {
      queriedOutputs: buildDurableCtfRangeRecoveryQuery(operation, null).outputs,
      restoredOutputs: [],
      signatures: [],
      queryCompleted: true,
    };
    return {
      async loadUncertainRecoveryObservation(input: { selection: string | null; now: number }) {
        return {
          allManifestRecovery,
          resolveKeyset,
          observation: {
            selection: input.selection,
            inputStates: operation.inputs.map(({ secret }) => ({
              Y: hashToCurve(new TextEncoder().encode(secret)).toHex(true),
              state: "UNSPENT" as const,
              witness: null,
            })),
            ...allManifestRecovery,
            now: input.now,
          },
        };
      },
    };
  };
}

async function removalRefusal(database: BitcasterDB) {
  return (await hasPendingWalletWork(database, walletScopeId()))
    ? "active-wallet-work"
    : "passed-wallet-work-checks";
}
function confirmedRangeRecovery(
  operation: DurableCtfRangeOperation,
  preparation: PersistedCtfRangeOrderPreparation,
) {
  const inputTotal = operation.inputs.reduce((total, proof) => total + BigInt(proof.amount), 0n);
  const debit = BigInt(operation.policy.maxDebit);
  const rateN = BigInt(operation.policy.rateN);
  const rateD = BigInt(operation.policy.rateD);
  const minimumReceive = BigInt(operation.policy.minReceive);
  const quotedReceive = (debit * rateN + rateD - 1n) / rateD;
  const receive = quotedReceive > minimumReceive ? quotedReceive : minimumReceive;
  const change = inputTotal - debit;
  const selected = selectCtfRangeAmounts(operation.manifest.entries, receive, change);
  const restoredOutputs = buildDurableCtfRangeRecoveryQuery(operation, selected.selection).outputs;
  const signatures = restoredOutputs.map(signBlindedMessage);
  return {
    operation,
    selection: selected.selection,
    signatures,
    allManifestRecovery: {
      queriedOutputs: buildDurableCtfRangeRecoveryQuery(operation, null).outputs,
      restoredOutputs,
      signatures,
      queryCompleted: true,
    },
    resolveKeyset: createCtfRangeOrderPreparationKeysetResolver(preparation),
  };
}

function partialRangeRecovery(
  operation: DurableCtfRangeOperation,
  preparation: PersistedCtfRangeOrderPreparation,
) {
  const inputTotal = operation.inputs.reduce((total, proof) => total + BigInt(proof.amount), 0n);
  const maximumDebit = BigInt(operation.policy.maxDebit);
  const debit = maximumDebit > 2n ? maximumDebit / 2n - 1n : maximumDebit;
  const rateN = BigInt(operation.policy.rateN);
  const rateD = BigInt(operation.policy.rateD);
  const minimumReceive = BigInt(operation.policy.minReceive);
  const quotedReceive = (debit * rateN + rateD - 1n) / rateD;
  const receive = quotedReceive > minimumReceive ? quotedReceive : minimumReceive;
  const selected = selectCtfRangeAmounts(operation.manifest.entries, receive, inputTotal - debit);
  const restoredOutputs = buildDurableCtfRangeRecoveryQuery(operation, selected.selection).outputs;
  return {
    operation,
    selection: selected.selection,
    signatures: restoredOutputs.map(signBlindedMessage),
    resolveKeyset: createCtfRangeOrderPreparationKeysetResolver(preparation),
  };
}

function confirmedEngineResult(
  operation: DurableCtfRangeOperation,
  selection: string,
  signatures: readonly SerializedBlindedSignature[],
): SettlementCapabilityResultResponse {
  const requestDigest = "ef".repeat(32);
  const envelope = createDurableCtfRangeResultEnvelope({
    operation,
    requestDigest,
    selection,
    signatures,
  });
  const bytes = new TextEncoder().encode(JSON.stringify(envelope));
  return {
    resultId: "33333333-3333-4333-8333-333333333333",
    reference: {
      artifactId: "11111111-1111-4111-8111-111111111111",
      bindingDigest: "22".repeat(32),
    },
    operationId: operation.operationId,
    requestDigest,
    envelopeDigest: bytesToHex(sha256(bytes)),
    envelope: bytesToBase64(bytes),
    createdAt: "2026-07-31T00:00:00.000Z",
    acknowledgedAt: null,
    version: 1,
    settlementGroup: {
      groupId: "66666666-6666-4666-8666-666666666666",
      revision: 1,
      status: "Confirmed",
      coalescingDeadline: "2026-07-31T00:00:00.000Z",
      frozenAt: "2026-07-31T00:00:00.000Z",
    },
  };
}

const restoreSignedOutputGroups: typeof restoreOutputGroups = async (_mintUrl, groups) =>
  Object.fromEntries(
    Object.entries(groups).map(([label, outputs]) => [
      label,
      outputs.map((output) => signOutput(deserializeDurableCustodyOutput(output))),
    ]),
  );

const restoreSignedRefundOutputs: typeof restoreDurableCtfRangeRefundOutputs = async (input) =>
  restoreDurableCtfRangeRefundOutputs({
    ...input,
    mint: {
      async restore(payload) {
        return { outputs: payload.outputs, signatures: payload.outputs.map(signBlindedMessage) };
      },
      async check() {
        throw new Error("unexpected refund proof-state request");
      },
      async getKeys() {
        throw new Error("refund recovery must not fetch fresh mint keys");
      },
    },
  });

function engineMock(
  input: {
    onSubmit?: (request: SubmitOrderRequest, options?: SubmitOrderOptions) => Promise<void>;
    submitFailure?: boolean;
    orderStatus?: OrderStatusResponse | null;
    orderStatusFailure?: boolean;
    foreignCapability?: boolean;
    foreignOrderResponse?: boolean;
    restingOrderResponse?: boolean;
    submitResponse?: Partial<SubmitOrderResponse>;
    result?: () => SettlementCapabilityResultResponse | null;
    resultFailure?: boolean;
    acknowledgeFailureOnce?: boolean;
    lookup?: () => OrderLookupResponse | null;
  } = {},
): BrowserCtfRangeEngine & {
  submitCalls: number;
  lookupCalls: number;
  statusCalls: number;
  acknowledgeCalls: number;
} {
  let acknowledgeFailurePending = input.acknowledgeFailureOnce === true;
  return {
    submitCalls: 0,
    lookupCalls: 0,
    statusCalls: 0,
    acknowledgeCalls: 0,
    async submitOrder(_marketId, request, options) {
      this.submitCalls += 1;
      await input.onSubmit?.(request, options);
      if (input.submitFailure === true) throw new Error("lost acknowledgement");
      const admission = request.settlementCapabilityAdmission;
      const digest = deriveSettlementCapabilityArtifactDigest(
        decodeSettlementCapabilityArtifactBytes(base64Bytes(admission.artifact)),
      );
      const response = {
        ...submitResponse(),
        settlementCapability: capabilityResponse(
          admission,
          input.foreignCapability === true ? "ff".repeat(32) : digest,
        ),
        ...input.submitResponse,
      };
      if (input.foreignOrderResponse === true) {
        return { ...response, orderId: "55555555-5555-4555-8555-555555555555" };
      }
      return input.restingOrderResponse === true
        ? { ...response, status: "resting", remainingAmountSubunits: 1_000 }
        : response;
    },
    async lookupOrderByClientOrderId() {
      this.lookupCalls += 1;
      return input.lookup?.() ?? null;
    },
    async getOrderStatus() {
      this.statusCalls += 1;
      if (input.orderStatusFailure === true) throw new Error("engine order status is unavailable");
      return input.orderStatus ?? null;
    },
    async getSettlementCapabilityResultByOperation() {
      if (input.resultFailure === true) throw new Error("engine result transport is offline");
      return input.result?.() ?? null;
    },
    async acknowledgeSettlementCapabilityResult(resultId, request) {
      this.acknowledgeCalls += 1;
      if (acknowledgeFailurePending) {
        acknowledgeFailurePending = false;
        throw new Error("lost result acknowledgement");
      }
      const result = input.result?.() ?? null;
      if (
        result === null ||
        result.resultId !== resultId ||
        result.version !== request.expectedVersion
      ) {
        return null;
      }
      return {
        ...result,
        acknowledgedAt: "2026-07-31T00:00:01.000Z",
        version: result.version + 1,
      };
    },
  };
}

/** The engine lookup of an accepted order that holds the artifact of `request`. */
function orderLookup(
  request: CreateSettlementCapabilityRequest,
  artifactDigest = deriveSettlementCapabilityArtifactDigest(
    decodeSettlementCapabilityArtifactBytes(base64Bytes(request.artifact)),
  ),
): OrderLookupResponse {
  const capability = capabilityResponse(request, artifactDigest);
  return {
    orderId: capability.orderId,
    marketId: capability.marketId,
    status: "accepted",
    settlementCapability: capability.reference,
    artifactDigest,
  };
}

/**
 * An order whose submit response the browser lost. The lookup finds it, the
 * engine settles it later, and the mint reads every input UNSPENT until then.
 */
function foundSettlingOrder(
  database: BitcasterDB,
  name: string,
  now: () => number,
  status: { orderStatus?: OrderStatusResponse | null; orderStatusFailure?: boolean } = {
    orderStatus: {
      ...discoveredOrderStatus(),
      status: "matched",
      activeSettlementGroup: {
        groupId: "55555555-5555-4555-8555-555555555555",
        status: "SubmissionPending",
        revision: 1,
        coalescingDeadline: "2026-07-31T09:00:01.000Z",
        frozenAt: "2026-07-31T09:00:01.000Z",
      },
    },
  },
) {
  const preparation = persistedPreparation(name);
  const unspentAtMint = refundableRecovery(preparation);
  const schedule = new BrowserCtfRangeRecoverySchedule({ random: () => 1 });
  let sent: CreateSettlementCapabilityRequest | undefined;
  let confirmed: ReturnType<typeof confirmedRangeRecovery> | undefined;
  let settled = false;
  let mintObservations = 0;
  const engine = engineMock({
    onSubmit: async (request) => {
      sent = request.settlementCapabilityAdmission;
    },
    submitFailure: true,
    lookup: () => orderLookup(sent!),
    ...status,
    result: () => {
      if (!settled) return null;
      if (confirmed === undefined) throw new Error("confirmed fixture was not initialized");
      return confirmedEngineResult(confirmed.operation, confirmed.selection, confirmed.signatures);
    },
  });
  const coordinator = createCoordinator(database, sourceWallet(), engine, {
    now,
    recoverySchedule: schedule,
    createMintRecovery: (operation) => {
      if (settled) confirmed = confirmedRangeRecovery(operation, preparation);
      return {
        async loadUncertainRecoveryObservation(input) {
          mintObservations += 1;
          return unspentAtMint(operation).loadUncertainRecoveryObservation(input);
        },
      };
    },
  });
  return {
    preparation,
    engine,
    coordinator,
    schedule,
    mintObservations: () => mintObservations,
    settle: () => {
      settled = true;
    },
    submitWithLostResponse: () =>
      expect(
        coordinator.prepareAndSubmit({
          seed: SEED,
          preparation,
          candidates: [sourceProof(preparation.offerKeyset.id)],
        }),
      ).rejects.toMatchObject({ code: "order-submission-uncertain" }),
  };
}

/** The capability of a release 4 `capability-bound` record that the stage route bound. */
const RELEASE4_BOUND_CAPABILITY = {
  artifactId: "11111111-1111-4111-8111-111111111111",
  bindingDigest: "22".repeat(32),
  artifactDigest: "33".repeat(32),
  orderId: "44444444-4444-4444-8444-444444444444",
} as const;

/** The engine methods that only read. Recovery of a stored record may call only these. */
const ENGINE_READS: ReadonlySet<string> = new Set([
  "lookupOrderByClientOrderId",
  "getOrderStatus",
  "getSettlementCapabilityResultByOperation",
]);

/** Records the name of each engine method call. */
function recordedEngine<Engine extends object>(
  engine: Engine,
): { engine: Engine; calls: string[] } {
  const calls: string[] = [];
  const recorded = new Proxy(engine, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function" || typeof property !== "string") return value;
      return (...args: unknown[]) => {
        calls.push(property);
        return value.apply(target, args);
      };
    },
  });
  return { engine: recorded, calls };
}

/**
 * Rewrite a one-step journal record to a state that only the release 4 writer
 * produced, so the old-route recovery of such a record stays covered.
 */
async function rewriteAsRelease4Journal(
  database: BitcasterDB,
  rangeOperationId: string,
  lifecycleState: "capability-requested" | "capability-bound" | "submission-rejected",
  capability: CtfRangeOrderPreparationRecord["capability"],
): Promise<void> {
  const current = await readCtfRangePreparation(walletScopeId(), rangeOperationId, database);
  if (current?.lifecycleState !== "order-requested") throw new Error("expected order-requested");
  await database.ctfRangePreparations.put({ ...current, lifecycleState, capability });
}

function capabilityResponse(
  request: CreateSettlementCapabilityRequest,
  artifactDigest: string,
): SettlementCapabilityResponse {
  return {
    reference: {
      artifactId: "11111111-1111-4111-8111-111111111111",
      bindingDigest: "22".repeat(32),
    },
    orderId: "44444444-4444-4444-8444-444444444444",
    clientOrderId: request.clientOrderId,
    marketId: request.marketId,
    artifactDigest,
    state: "bound",
    version: 1,
    authorizationExpiresAt: "2026-07-31T10:00:00.000Z",
    stageExpiresAt: "2026-07-31T10:00:00.000Z",
    settlementGroup: null,
  };
}

function submitResponse(): SubmitOrderResponse {
  return {
    orderId: "44444444-4444-4444-8444-444444444444",
    status: "filled",
    remainingAmountSubunits: 0,
    fills: [],
    baseAsset: "sat",
    divisibility: 1_000,
    activeSettlementGroup: null,
  };
}

function discoveredOrderStatus(): OrderStatusResponse {
  return {
    orderId: "44444444-4444-4444-8444-444444444444",
    marketId: `${CONDITION_ID}-YES`,
    status: "resting",
    remainingAmountSubunits: 1_000,
    filledAmountSubunits: 0,
    fills: [],
    amountSubunits: 1_000,
    outcomeId: "YES",
    side: "Buy",
    price: 2,
    maxQuotePaymentSubunits: 2,
    minQuotePaymentSubunits: null,
    placedAt: "2026-07-31T09:00:00.000Z",
    timeInForce: "FOK",
    tokenSide: "Outcome",
    baseAsset: "sat",
    divisibility: 1_000,
    activeSettlementGroup: null,
  };
}

function activeFokOrderStatus(
  status: "resting" | "matched" | "partially_filled" | "cancelled",
): OrderStatusResponse {
  switch (status) {
    // An ended order with a live settlement group can still settle.
    case "cancelled":
      return {
        ...discoveredOrderStatus(),
        status,
        activeSettlementGroup: {
          groupId: "55555555-5555-4555-8555-555555555555",
          status: "SubmissionPending",
          revision: 1,
          coalescingDeadline: "2026-07-31T09:00:01.000Z",
          frozenAt: null,
        },
      };
    case "resting":
    case "matched":
      return { ...discoveredOrderStatus(), status };
    case "partially_filled":
      return {
        ...discoveredOrderStatus(),
        status,
        remainingAmountSubunits: 500,
        filledAmountSubunits: 500,
      };
  }
}

function persistedPreparation(
  operationId: string,
  timeInForce: "FOK" = "FOK",
  order: Partial<
    Pick<
      CtfRangeOrderRequest,
      | "side"
      | "tokenSide"
      | "amountSubunits"
      | "minimumFillAmountSubunits"
      | "clientOrderId"
      | "maxQuotePaymentSubunits"
      | "price"
    >
  > = {},
  mintFacts = reviewedMintFacts(),
) {
  return buildPersistedCtfRangeOrderPreparation({
    request: {
      ...rangeRequest(timeInForce),
      ...order,
      maxQuotePaymentSubunits: order.side === "Sell" ? null : (order.maxQuotePaymentSubunits ?? 2),
      minQuotePaymentSubunits: order.side === "Sell" ? 2 : null,
    },
    coordinatorPublicKey: COORDINATOR_PUBLIC_KEY,
    mintFacts,
    market: {
      outcomes: [
        { id: "yes-id", label: "YES" },
        { id: "no-id", label: "NO" },
      ],
    },
    nowUnixSeconds: 20,
    randomId: sequentialId(operationId, `${operationId}:authorization`),
  });
}

function coordinatorFeeFacts(preparation: PersistedCtfRangeOrderPreparation) {
  const sourceAsset =
    preparation.side === "Buy"
      ? ({ kind: "regular", unit: "msat" } as const)
      : {
          kind: "conditional" as const,
          unit: "msat" as const,
          conditionId: (
            preparation.offerKeyset as typeof preparation.offerKeyset & { conditionId: string }
          ).conditionId,
          outcomeCollection: (
            preparation.offerKeyset as typeof preparation.offerKeyset & {
              outcomeCollection: string;
            }
          ).outcomeCollection,
        };
  return composeCtfRangeOrderFeeFacts({
    authorizationPlan: planPersistedCtfRangeOrderAuthorization(preparation),
    sourcePlan: {
      kind: "same-keyset-swap",
      inputs: [],
      authorizationAmounts: [],
      changeAmount: 0,
      inputFee: 1,
    },
    settlementAsset: { kind: "regular", unit: "msat" },
    sourcePreparationAsset: sourceAsset,
    consolidationAsset: sourceAsset,
    consolidationFeeSubunits: "0",
    sourceMode: preparation.side === "Buy" ? "wallet-send" : "conditional-keyset-swap",
  });
}

function rangeRequest(timeInForce: "FOK"): CtfRangeOrderRequest {
  return {
    clientOrderId: `client-${timeInForce.toLowerCase()}`,
    marketId: `${CONDITION_ID}-YES`,
    conditionId: CONDITION_ID,
    outcomeId: "yes-id",
    tokenSide: "Outcome",
    side: "Buy",
    price: 2,
    maxQuotePaymentSubunits: 2,
    minQuotePaymentSubunits: null,
    amountSubunits: 1_000,
    minimumFillAmountSubunits: 1_000,
    baseAsset: "sat",
    collateralUnit: "msat",
    divisibility: 1_000,
    timeInForce,
    expiresAt: null,
    mintUrl: MINT_URL,
  };
}

function reviewedMintFacts(conditionalFinalExpiry: number | null = FINAL_EXPIRY) {
  const conditionalKeysetId = (outcomeCollectionId: string) =>
    deriveConditionalKeysetId({
      keys: KEYS,
      unit: "msat",
      input_fee_ppk: INPUT_FEE_PPK,
      ...(conditionalFinalExpiry === null ? {} : { final_expiry: conditionalFinalExpiry }),
      conditionId: CONDITION_ID,
      outcomeCollectionId,
    });
  const outcomeKeysetId = conditionalKeysetId(OUTCOME_COLLECTION_ID);
  const complementKeysetId = conditionalKeysetId(COMPLEMENT_COLLECTION_ID);
  return {
    // This mock supplies already-reviewed metadata; announcement verification
    // is covered by the SDK registration tests, not bypassed in production.
    registration: {
      normalizedMint: MINT_URL,
      conditionId: CONDITION_ID,
      canonicalParentCollectionId: null,
      unit: "msat" as const,
      eventId: "browser-fixture-event",
      outcomes: [OUTCOME_COLLECTION, COMPLEMENT_COLLECTION],
      threshold: 1,
      oracles: [
        {
          oraclePublicKey: "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
          noncePoint: "f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9",
          announcementIdentity: "aa".repeat(32),
        },
      ],
    },
    regular: [
      {
        canonicalMintUrl: MINT_URL,
        id: REGULAR_KEYSET_ID,
        unit: "msat" as const,
        active: true as const,
        keys: KEYS,
        inputFeePpk: INPUT_FEE_PPK,
        finalExpiry: FINAL_EXPIRY,
      },
    ],
    conditional: [
      {
        canonicalMintUrl: MINT_URL,
        id: outcomeKeysetId,
        unit: "msat" as const,
        active: true as const,
        keys: KEYS,
        inputFeePpk: INPUT_FEE_PPK,
        finalExpiry: conditionalFinalExpiry,
        conditionId: CONDITION_ID,
        outcomeCollection: OUTCOME_COLLECTION,
        outcomeCollectionId: OUTCOME_COLLECTION_ID,
        registeredAt: 10,
      },
      {
        canonicalMintUrl: MINT_URL,
        id: complementKeysetId,
        unit: "msat" as const,
        active: true as const,
        keys: KEYS,
        inputFeePpk: INPUT_FEE_PPK,
        finalExpiry: conditionalFinalExpiry,
        conditionId: CONDITION_ID,
        outcomeCollection: COMPLEMENT_COLLECTION,
        outcomeCollectionId: COMPLEMENT_COLLECTION_ID,
        registeredAt: 10,
      },
    ],
    maxInputs: 64,
    maxPoolEntries: 128,
    observation: {
      canonicalMintUrl: MINT_URL,
      freshness: "fresh" as const,
      observedAt: 20,
      maxExpirySeconds: FINAL_EXPIRY,
      conditionKeysetIds: [outcomeKeysetId, complementKeysetId],
      conditionalKeysets: [
        {
          keysetId: outcomeKeysetId,
          conditionId: CONDITION_ID,
          unit: "msat",
          inputFeePpk: INPUT_FEE_PPK,
          finalExpiry: conditionalFinalExpiry,
          outcomeCollectionId: OUTCOME_COLLECTION_ID,
          outcomeCollection: OUTCOME_COLLECTION,
          registeredAt: 10,
          keys: KEYS,
        },
        {
          keysetId: complementKeysetId,
          conditionId: CONDITION_ID,
          unit: "msat",
          inputFeePpk: INPUT_FEE_PPK,
          finalExpiry: conditionalFinalExpiry,
          outcomeCollectionId: COMPLEMENT_COLLECTION_ID,
          outcomeCollection: COMPLEMENT_COLLECTION,
          registeredAt: 10,
          keys: KEYS,
        },
      ],
    },
  };
}

function sourceProof(keysetId: string, amount = 4, secret = "source-proof"): Proof {
  return { id: keysetId, amount: Amount.from(amount), secret, C: MINT_PUBLIC_KEY };
}

function storedSourceProof(
  proof: Proof,
  conditional?: { conditionId: string; outcomeCollection: string },
): StoredProof {
  return {
    ...proof,
    mintUrl: MINT_URL,
    baseAsset: "sat",
    unit: "msat",
    receivedAt: 1,
    ...(conditional === undefined
      ? {}
      : {
          ...conditional,
          marketId: `${conditional.conditionId}-${conditional.outcomeCollection}`,
        }),
  };
}

function completedRemovalMarkerForProof(row: {
  readonly scopeId: string;
  readonly proofId: string;
  readonly proofFingerprint: string;
  readonly revision: number;
}) {
  const asset = createEncryptedWalletBackupV2AssetIdentity({
    mintUrl: MINT_URL,
    unit: "msat",
    asset: {
      kind: "ctf",
      conditionId: CONDITION_ID,
      outcomeLabel: OUTCOME_COLLECTION,
      outcomeCollectionId: OUTCOME_COLLECTION_ID,
      registeredAt: 10,
      finalExpiry: FINAL_EXPIRY,
    },
  });
  return createBrowserCompletedProofRemovalMarkerRow({
    scopeId: row.scopeId,
    proofId: row.proofId,
    proofFingerprint: row.proofFingerprint,
    proofRevision: row.revision,
    proofCommitment: "66".repeat(32),
    localAssetKey: encryptedWalletBackupV2LocalAssetKey(asset),
    removalIntentId: "range-consolidation-completed-removal",
    proofSetCommitment: "77".repeat(32),
    completionCustodyRevision: "3",
    realm: "development",
    walletId: walletScope().walletId,
    enrollmentEpoch: 1,
    acknowledgedHeadVersion: 0,
    acknowledgedActiveSetDigest: "88".repeat(32),
    acknowledgementKind: "current-head",
    receiptDigest: null,
    acknowledgedAtMs: 2,
    completedAtMs: 3,
  });
}

function signOutput(output: OutputData): Proof {
  const signature = createBlindSignature(
    pointFromHex(output.blindedMessage.B_),
    mintDenominationPrivateKey(MINT_PRIVATE_KEY, output.blindedMessage.amount.toString()),
    output.blindedMessage.id,
  );
  const dleq = createDLEQProof(
    pointFromHex(output.blindedMessage.B_),
    mintDenominationPrivateKey(MINT_PRIVATE_KEY, output.blindedMessage.amount.toString()),
  );
  return output.toProof(
    {
      id: signature.id,
      amount: output.blindedMessage.amount,
      C_: signature.C_.toHex(true),
      dleq: { e: bytesToHex(dleq.e), s: bytesToHex(dleq.s) },
    },
    {
      id: output.blindedMessage.id,
      keys: output.blindedMessage.id === HI_KEYSET_ID ? NUMERIC_KEYSET_KEYS : KEYS,
    },
  );
}

function signBlindedMessage(output: SerializedBlindedMessage): SerializedBlindedSignature {
  const signature = createBlindSignature(
    pointFromHex(output.B_),
    mintDenominationPrivateKey(MINT_PRIVATE_KEY, output.amount.toString()),
    output.id,
  );
  const dleq = createDLEQProof(
    pointFromHex(output.B_),
    mintDenominationPrivateKey(MINT_PRIVATE_KEY, output.amount.toString()),
  );
  return {
    id: signature.id,
    amount: output.amount,
    C_: signature.C_.toHex(true),
    dleq: { e: bytesToHex(dleq.e), s: bytesToHex(dleq.s) },
  };
}

function walletScope() {
  const walletId = deriveDurableCustodyWalletId(SEED);
  return {
    scopeKind: "wallet" as const,
    walletId,
    scopeId: deriveDurableCustodyScopeId({ scopeKind: "wallet", walletId }),
  };
}

function walletScopeId(): string {
  return walletScope().scopeId;
}

function custodyOperationId(retainedOperationKey: string): string {
  const scope = walletScope();
  return deriveDurableCustodyOperationId(scope.scopeId, {
    retainedOperationKey,
    binding: { kind: "wallet", activityId: retainedOperationKey, stage: "send" },
  });
}

function sourceCustodyOperationId(retainedOperationKey: string): string {
  const scope = walletScope();
  return deriveDurableCustodyOperationId(scope.scopeId, {
    retainedOperationKey,
    binding: {
      kind: "wallet",
      activityId: retainedOperationKey,
      stage: "capability-preparation",
    },
  });
}

function consolidationCustodyOperationId(retainedOperationKey: string): string {
  const scope = walletScope();
  return deriveDurableCustodyOperationId(scope.scopeId, {
    retainedOperationKey,
    binding: {
      kind: "wallet",
      activityId: retainedOperationKey,
      stage: "proof-consolidation",
    },
  });
}

function immediateLockManager(): Pick<LockManager, "request"> {
  return {
    request: (async (_name: string, _options: LockOptions, callback: (lock: Lock) => unknown) =>
      callback({ name: "test", mode: "exclusive" } as Lock)) as LockManager["request"],
  };
}

function queuedLockManager(): Pick<LockManager, "request"> {
  const tails = new Map<string, Promise<void>>();
  return {
    request: (async (name: string, _options: LockOptions, callback: (lock: Lock) => unknown) => {
      const previous = tails.get(name) ?? Promise.resolve();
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

function recordingLockManager(
  calls: Array<{ name: string; mode: LockMode | undefined }>,
): Pick<LockManager, "request"> {
  return {
    request: (async (name: string, options: LockOptions, callback: (lock: Lock) => unknown) => {
      calls.push({ name, mode: options.mode });
      return callback({ name, mode: "exclusive" } as Lock);
    }) as LockManager["request"],
  };
}

function base64Bytes(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
}

function bytesToBase64(value: Uint8Array): string {
  return btoa(String.fromCharCode(...value));
}

function sequentialId(...ids: string[]): () => string {
  let index = 0;
  return () => ids[index++] ?? "unexpected-id";
}

function createDatabase(
  proofs: StoredProof[] = [storedSourceProof(sourceProof(REGULAR_KEYSET_ID))],
  name = browserWalletDatabaseName(walletScopeId()),
): BitcasterDB {
  const database = new BitcasterDB(name);
  database.on("populate", (transaction) =>
    transaction.table("proofs").bulkAdd(
      proofs.map((proof) => ({
        ...proof,
        scopeId: walletScopeId(),
        amount: amountToNumber(proof.amount),
      })),
    ),
  );
  openDatabases.push(database);
  refundCounterFixtureDatabases.add(database);
  return database;
}

async function admitDeterministicRegularProof(
  database: BitcasterDB,
  amount: number,
): Promise<StoredProof> {
  const locator = {
    schemaVersion: 1 as const,
    kind: "nut13" as const,
    keysetId: REGULAR_KEYSET_ID,
    counter: 0,
  };
  const proof: StoredProof = {
    id: REGULAR_KEYSET_ID,
    amount: Amount.from(amount),
    secret: deriveDurableWalletProofSecret({
      seed: SEED,
      locator,
      proofKeysetId: REGULAR_KEYSET_ID,
      proofAmount: amount,
    }),
    C: MINT_PUBLIC_KEY,
    mintUrl: MINT_URL,
    baseAsset: "sat",
    unit: "msat",
    receivedAt: 1,
  };
  await admitBrowserReceivedProofs({
    seed: SEED,
    sourceOperationId: "deterministic-regular-seed",
    mintUrl: MINT_URL,
    unit: "msat",
    wallet: deterministicRegularWallet(),
    proofs: [proof],
    derivationAuthority: { keysetId: REGULAR_KEYSET_ID, counterStart: 0, counterCount: 1 },
    database,
    lockManager: immediateLockManager(),
  });
  await new BrowserWalletCounterDexieStore({ database, scopeId: walletScopeId() }).restoreInContext(
    { mintUrl: MINT_URL, unit: "msat" },
    REGULAR_KEYSET_ID,
    1,
    false,
    () => undefined,
  );
  return proof;
}

function deterministicRegularWallet() {
  return {
    mint: { mintUrl: MINT_URL },
    getKeyset: () => ({
      id: REGULAR_KEYSET_ID,
      unit: "msat",
      keys: KEYS,
      expiry: FINAL_EXPIRY,
      verify: () => true,
    }),
  } as unknown as Parameters<typeof admitBrowserReceivedProofs>[0]["wallet"];
}

async function expiredOrdinaryBrowserRefund(options: Parameters<typeof createCoordinator>[3] = {}) {
  const { database, preparation } = exactBuy.copy();
  const now = preparation.expiry * 1_000;
  const engine = engineMock({ resultFailure: true });
  const coordinator = createCoordinator(database, sourceWallet(), engine, {
    now: () => now,
    createMintRecovery: refundableRecovery(preparation),
    executeRefundSwap: async (_url, request) => ({
      signatures: request.outputs.map(signBlindedMessage),
    }),
    ...options,
  });
  return {
    database,
    preparation,
    coordinator,
    recover: () => coordinator.recoverPage({ seed: SEED, limit: 8 }),
  };
}

async function browserRefundMoneyRows(database: BitcasterDB) {
  const tables = [
    database.walletCounterAssociations,
    database.walletCounterCursors,
    database.proofOperations,
    database.custodyOperations,
    database.custodyArtifacts,
    database.custodyProofs,
    database.custodyProofBackupAuthorities,
    database.custodyConditionalKeysets,
    database.custodyReservations,
    database.custodyActiveWork,
  ];
  return Object.fromEntries(
    await Promise.all(
      tables.map(async (table) => [
        table.name,
        (await table.toArray())
          .map((row) =>
            JSON.stringify(row, (_key, value) =>
              typeof value === "bigint" ? value.toString() : value,
            ),
          )
          .sort(),
      ]),
    ),
  );
}

for (const phase of ["counter-written", "journal-bound"] as const) {
  it(`ordinary browser refund atomically rolls back ${phase}, including canonical desired revisions`, async () => {
    let fixture: Awaited<ReturnType<typeof expiredOrdinaryBrowserRefund>>;
    let before: unknown;
    let swaps = 0;
    let hits = 0;
    fixture = await expiredOrdinaryBrowserRefund({
      observeRefundPrepared: async () => {
        before = await browserRefundMoneyRows(fixture.database);
      },
      injectRefundPreparationFault: (at) => {
        if (at === phase) {
          hits++;
          throw new Error("refund rollback");
        }
      },
      executeRefundSwap: async () => {
        swaps++;
        throw new Error("unexpected swap");
      },
    });
    await expect(fixture.recover()).rejects.toThrow("refund rollback");
    expect(hits).toBe(1);
    expect(swaps).toBe(0);
    expect(await browserRefundMoneyRows(fixture.database)).toEqual(before);
  });
}

it("ordinary browser refund reconciles a lost commit reply and completes saved nut13 locators", async () => {
  let drafts = 0;
  let fault = 0;
  let swaps = 0;
  const fixture = await expiredOrdinaryBrowserRefund({
    observeRefundPrepared: async () => {
      drafts++;
    },
    injectRefundPreparationFault: (phase) => {
      if (phase === "after-commit" && fault++ === 0) throw new Error("lost refund commit reply");
    },
    executeRefundSwap: async (_url, request) => {
      swaps++;
      return { signatures: request.outputs.map(signBlindedMessage) };
    },
  });
  const result = await fixture.recover();
  expect(result.pending).toEqual([]);
  expect(drafts).toBe(1);
  expect(swaps).toBe(1);
  const refund = await fixture.database.proofOperations.get(
    deriveDurableCtfRangeRefundOperationId(fixture.preparation.operationId),
  );
  expect(refund?.state).toBe("completed");
  const plan = refund!.metadata.refundOutputPlan as {
    keysetId: string;
    counterStart: number;
    counterCount: number;
  };
  const authorities = (await fixture.database.custodyProofBackupAuthorities.toArray()).flatMap(
    (row) => ("derivationLocator" in row && row.derivationLocator?.kind === "nut13" ? [row] : []),
  );
  expect(authorities).toHaveLength(plan.counterCount);
  expect(authorities.map((row) => row.derivationLocator)).toEqual(
    Array.from({ length: plan.counterCount }, (_, index) => ({
      schemaVersion: 1,
      kind: "nut13",
      keysetId: plan.keysetId,
      counter: plan.counterStart + index,
    })),
  );
});

it("ordinary browser refund refuses profile loss after drafting without counter or journal writes", async () => {
  let current = true;
  let swaps = 0;
  let fixture: Awaited<ReturnType<typeof expiredOrdinaryBrowserRefund>>;
  let before: unknown;
  fixture = await expiredOrdinaryBrowserRefund({
    isCurrentRefundProfile: () => current,
    observeRefundPrepared: async () => {
      before = await browserRefundMoneyRows(fixture.database);
      current = false;
    },
    executeRefundSwap: async () => {
      swaps++;
      throw new Error("unexpected swap");
    },
  });
  await expect(fixture.recover()).rejects.toThrow("profile changed");
  expect(swaps).toBe(0);
  expect(await browserRefundMoneyRows(fixture.database)).toEqual(before);
});

for (const corruption of ["stripped-plan", "invalid-plan", "signature"] as const) {
  it(`ordinary browser refund refuses saved ${corruption} before replay I/O`, async () => {
    let swaps = 0;
    const fixture = await expiredOrdinaryBrowserRefund({
      executeRefundSwap: async () => {
        swaps++;
        throw new Error("hold exact refund");
      },
    });
    expect((await fixture.recover()).pending).toHaveLength(1);
    expect(swaps).toBe(1);
    const id = deriveDurableCtfRangeRefundOperationId(fixture.preparation.operationId);
    const saved = (await fixture.database.proofOperations.get(id))!;
    if (corruption === "stripped-plan") delete saved.metadata.refundOutputPlan;
    else if (corruption === "invalid-plan") saved.metadata.refundOutputPlan = null;
    else saved.inputs[0]!.witness = { signatures: ["00".repeat(64)] };
    if (corruption === "signature")
      saved.metadata.refundRequestFingerprint = deriveDurableCtfRangeRefundRequestFingerprint({
        inputs: saved.inputs,
        outputs: saved.outputs.refund!.map(
          (output) => deserializeDurableCustodyOutput(output).blindedMessage,
        ),
      });
    await fixture.database.proofOperations.put(saved);
    const before = await browserRefundMoneyRows(fixture.database);
    fixture.database.close();
    await fixture.database.open();
    await expect(fixture.recover()).rejects.toThrow(
      corruption === "signature"
        ? "witness"
        : corruption === "stripped-plan"
          ? "legacy outputs"
          : "seed-derived",
    );
    expect(swaps).toBe(1);
    expect(await browserRefundMoneyRows(fixture.database)).toEqual(before);
  });
}

it("ordinary browser refund preserves exact legacy output and locator replay without allocating counters", async () => {
  let fixture: Awaited<ReturnType<typeof expiredOrdinaryBrowserRefund>>;
  let beforeCounters: unknown;
  let expectedPoints: string[] = [];
  let swaps = 0;
  fixture = await expiredOrdinaryBrowserRefund({
    observeRefundPrepared: async (draft) => {
      beforeCounters = await fixture.database.walletCounterCursors.toArray();
      const snapshot = await new BrowserDurableCustodyAdapter(
        fixture.database,
      ).readOperationSnapshot(walletScope(), custodyOperationId(fixture.preparation.operationId));
      expect(snapshot).not.toBeNull();
      const source = browserRangeOperationFromSnapshot(snapshot!.record, snapshot!.artifacts);
      const outputs = createDeterministicDurableCtfRangeRefundOutputsWithLocators({
        seed: SEED,
        source,
        refundOperationId: draft.operationId,
        amount:
          source.inputs.reduce((sum, proof) => sum + BigInt(proof.amount), 0n) -
          deriveDurableCtfRangeFeeBounds(source).maximumFee,
        keyset: fixture.preparation.offerKeyset,
      });
      const prepared = createDurableCtfRangeRefundOperation({
        source,
        operationId: draft.operationId,
        refundKeysetId: fixture.preparation.offerKeyset.id,
        resolveKeysetAsset: () => source.offerAsset,
        outputs: outputs.map((value) => value.output),
      });
      expectedPoints = prepared.request.outputs.map((output) => output.B_).sort();
      await fixture.database.proofOperations.add({
        operationId: draft.operationId,
        kind: "ctf-range-refund",
        state: "prepared",
        mintUrl: source.mintUrl,
        inputs: prepared.request.inputs,
        outputs: {
          refund: prepared.operation.outputs.refund!.map((output) => ({
            ...output,
            blindedMessage: {
              ...output.blindedMessage,
              amount: amountToNumber(output.blindedMessage.amount),
            },
          })),
        },
        metadata: {
          ...prepared.operation.metadata,
          unit: "msat",
          rangeOperationId: source.operationId,
          refundRequestFingerprint: deriveDurableCtfRangeRefundRequestFingerprint(prepared.request),
        },
        createdAt: 1,
        updatedAt: 1,
      });
    },
    executeRefundSwap: async (_url, request) => {
      swaps++;
      expect(request.outputs.map((output) => output.B_).sort()).toEqual(expectedPoints);
      return { signatures: request.outputs.map(signBlindedMessage) };
    },
  });
  expect((await fixture.recover()).pending).toEqual([]);
  expect(swaps).toBe(1);
  expect(await fixture.database.walletCounterCursors.toArray()).toEqual(beforeCounters);
  const locators = (await fixture.database.custodyProofBackupAuthorities.toArray()).flatMap(
    (row) =>
      "derivationLocator" in row && row.derivationLocator?.kind === "ctf-range-refund"
        ? [row.derivationLocator]
        : [],
  );
  expect(locators.length).toBeGreaterThan(0);
});

it("ordinary browser refund shares exactly three counter conflict attempts without mint I/O", async () => {
  let fixture: Awaited<ReturnType<typeof expiredOrdinaryBrowserRefund>>;
  let drafts = 0;
  let swaps = 0;
  fixture = await expiredOrdinaryBrowserRefund({
    observeRefundPrepared: async (draft) => {
      drafts++;
      await new BrowserWalletCounterSource(
        { database: fixture.database, scopeId: walletScopeId() },
        { mintUrl: fixture.preparation.mintUrl, unit: "msat" },
      ).reserve(draft.plan.keysetId, 1);
    },
    executeRefundSwap: async () => {
      swaps++;
      throw new Error("unexpected swap");
    },
  });
  await expect(fixture.recover()).rejects.toThrow("snapshot changed");
  expect(drafts).toBe(3);
  expect(swaps).toBe(0);
  expect(
    await fixture.database.proofOperations.get(
      deriveDurableCtfRangeRefundOperationId(fixture.preparation.operationId),
    ),
  ).toBeUndefined();
});

it("ordinary browser refund refuses owner takeover between draft and commit", async () => {
  let fixture: Awaited<ReturnType<typeof expiredOrdinaryBrowserRefund>>;
  let before: unknown;
  let swaps = 0;
  fixture = await expiredOrdinaryBrowserRefund({
    observeRefundPrepared: async () => {
      before = await browserRefundMoneyRows(fixture.database);
      const scopeRow = (await fixture.database.custodyScopes.get(walletScopeId()))!;
      const takeoverAt = scopeRow.state.owner!.leaseExpiresAtMs + 1;
      // Another page writes its claim. This page refuses a nested claim.
      await claimScopeForEndedPage(fixture.database, walletScope(), {
        incarnationId: "competing-refund-owner",
        observedAtMs: takeoverAt,
        leaseExpiresAtMs: takeoverAt + 600000,
      });
    },
    executeRefundSwap: async () => {
      swaps++;
      throw new Error("unexpected swap");
    },
  });
  await expect(fixture.recover()).rejects.toThrow(/owner|lease|fenc|clock/);
  expect(swaps).toBe(0);
  expect(await browserRefundMoneyRows(fixture.database)).toEqual(before);
});

it("ordinary browser refund lost reply revalidates profile before saved mint I/O and retries exact plan", async () => {
  let current = true;
  let drafts = 0;
  let swaps = 0;
  let lost = false;
  const fixture = await expiredOrdinaryBrowserRefund({
    isCurrentRefundProfile: () => current,
    observeRefundPrepared: async () => {
      drafts++;
    },
    injectRefundPreparationFault: (phase) => {
      if (phase === "after-commit" && !lost) {
        lost = true;
        current = false;
        throw new Error("lost response and profile");
      }
    },
    executeRefundSwap: async (_url, request) => {
      swaps++;
      return { signatures: request.outputs.map(signBlindedMessage) };
    },
  });
  await expect(fixture.recover()).rejects.toThrow("profile changed");
  expect(swaps).toBe(0);
  expect(drafts).toBe(1);
  const cursors = await fixture.database.walletCounterCursors.toArray();
  const id = deriveDurableCtfRangeRefundOperationId(fixture.preparation.operationId);
  const saved = (await fixture.database.proofOperations.get(id))!;
  expect(saved.state).toBe("prepared");
  current = true;
  expect((await fixture.recover()).pending).toEqual([]);
  expect(swaps).toBe(1);
  expect(drafts).toBe(1);
  expect(await fixture.database.walletCounterCursors.toArray()).toEqual(cursors);
  expect((await fixture.database.proofOperations.get(id))!.outputs).toEqual(saved.outputs);
});

it("ordinary browser refund selects different committed winner outputs and locators before its CAS", async () => {
  let fixture: Awaited<ReturnType<typeof expiredOrdinaryBrowserRefund>>;
  let losing: string[] = [];
  let winning: string[] = [];
  let winningStart = 0;
  let drafts = 0;
  fixture = await expiredOrdinaryBrowserRefund({
    observeRefundPrepared: async (draft) => {
      drafts++;
      losing = draft.plan.outputs.map((value) => value.blindedMessage.B_).sort();
      const database = fixture.database;
      const context = { mintUrl: fixture.preparation.mintUrl, unit: "msat" };
      const counters = new BrowserWalletCounterDexieStore({ database, scopeId: walletScopeId() });
      await counters.reserveInContext(context, draft.plan.keysetId, 5, true);
      const transcript = createSpeculativeCounterTranscript([
        await counters.readSnapshotInContext(context, draft.plan.keysetId),
      ]);
      const adapter = new BrowserDurableCustodyAdapter(database);
      const snapshot = (await adapter.readOperationSnapshot(
        walletScope(),
        custodyOperationId(fixture.preparation.operationId),
      ))!;
      const source = browserRangeOperationFromSnapshot(snapshot.record, snapshot.artifacts);
      const prepared = await prepareDurableSeedDerivedCtfRangeRefund({
        seed: SEED,
        counterSource: transcript.counterSource,
        source,
        refundOperationId: draft.operationId,
        amount:
          source.inputs.reduce((sum, proof) => sum + BigInt(proof.amount), 0n) -
          deriveDurableCtfRangeFeeBounds(source).maximumFee,
        keyset: fixture.preparation.offerKeyset,
      });
      winning = prepared.request.outputs.map((output) => output.B_).sort();
      winningStart = prepared.plan.counterStart;
      const row = (await database.custodyScopes.get(walletScopeId()))!;
      const owner = {
        incarnationId: row.state.owner!.incarnationId,
        fencingEpoch: row.state.fencingEpoch,
        observedAtMs: row.state.effectiveClock.highWaterMarkMs,
      };
      await database.transaction("rw", database.tables, async (tx) => {
        await adapter.transactInCurrentTransaction(
          tx,
          browserCustodySelection(
            walletScope(),
            owner,
            snapshot.record.operation.operationId,
            snapshot.record.revision,
          ),
          () => undefined,
        );
        await counters.compareAndAdvanceInCurrentTransaction(tx, context, transcript.changes()[0]!);
        await database.proofOperations.add({
          operationId: draft.operationId,
          kind: "ctf-range-refund",
          state: "prepared",
          mintUrl: source.mintUrl,
          inputs: prepared.request.inputs,
          outputs: {
            refund: prepared.operation.outputs.refund!.map((output) => ({
              ...output,
              blindedMessage: {
                ...output.blindedMessage,
                amount: amountToNumber(output.blindedMessage.amount),
              },
            })),
          },
          metadata: {
            ...prepared.operation.metadata,
            unit: "msat",
            rangeOperationId: source.operationId,
            refundRequestFingerprint: deriveDurableCtfRangeRefundRequestFingerprint(
              prepared.request,
            ),
            refundOutputPlan: prepared.plan,
          },
          createdAt: 1,
          updatedAt: 1,
        });
      });
    },
    executeRefundSwap: async (_url, request) => {
      expect(request.outputs.map((output) => output.B_).sort()).toEqual(winning);
      return { signatures: request.outputs.map(signBlindedMessage) };
    },
  });
  expect((await fixture.recover()).pending).toEqual([]);
  expect(drafts).toBe(1);
  expect(losing).not.toEqual(winning);
  const refund = (await fixture.database.proofOperations.get(
    deriveDurableCtfRangeRefundOperationId(fixture.preparation.operationId),
  ))!;
  expect(refund.state).toBe("completed");
  const plan = refund.metadata.refundOutputPlan as { keysetId: string; counterCount: number };
  const locators = (await fixture.database.custodyProofBackupAuthorities.toArray()).flatMap(
    (row) =>
      "derivationLocator" in row && row.derivationLocator?.kind === "nut13"
        ? [row.derivationLocator]
        : [],
  );
  expect(locators.map((locator) => locator.counter).sort((a, b) => a - b)).toEqual(
    Array.from({ length: plan.counterCount }, (_, index) => winningStart + index),
  );
  expect(
    await new BrowserWalletCounterSource(
      { database: fixture.database, scopeId: walletScopeId() },
      { mintUrl: fixture.preparation.mintUrl, unit: "msat" },
    ).snapshot(),
  ).toMatchObject({ [plan.keysetId]: winningStart + plan.counterCount });
});

async function numericPreparation(outcome: string, shares = 1, side: "Buy" | "Sell" = "Buy") {
  const previewRequest = numericPreviewRequest({
    side,
    marketId: NUMERIC_CONDITION_ID + "-" + outcome,
    faceAmountSubunits: shares * NUMERIC_D,
    price: 2,
  });
  const ticket = buildNumericTradeTicket({
    previewRequest,
    previewResponse: pricedNumericPreview(previewRequest, previewRequest.price),
    limitPrice: previewRequest.price,
  });
  return buildPersistedCtfRangeOrderPreparation({
    request: buildBrowserRangeOrderRequest({
      ticket,
      mintUrl: MINT_URL,
      clientOrderId: "client-fok",
      market: { id: NUMERIC_CONDITION_ID, type: "numeric", divisibility: NUMERIC_D },
    }),
    coordinatorPublicKey: COORDINATOR_PUBLIC_KEY,
    mintFacts: await loadCtfRangeMintMetadata({
      mint: numericMint(),
      mintUrl: MINT_URL,
      conditionId: NUMERIC_CONDITION_ID,
      observedAt: 20,
      allowInsecureLoopbackHttp: false,
    }),
    market: numericRegistration(),
    authorizationLifetimeSeconds: 300,
    nowUnixSeconds: 20,
    randomId: () => crypto.randomUUID(),
  });
}

async function reserveNumericBuy(
  database: BitcasterDB,
  draft: PersistedCtfRangeOrderPreparation,
  fees = coordinatorFeeFacts(draft),
) {
  if (draft.version !== 2) throw new Error("expected new preparation");
  await initializeRefundCounterFixture(database, draft);
  const scopeId = walletScopeId();
  const { record } = await reserveCheckedBrowserCtfRangePreparation({
    counterStore: new BrowserWalletCounterDexieStore({ database, scopeId }),
    preparation: draft,
    intent: createCtfRangePreparationIntent({
      scopeId,
      request: draft.request,
      consolidateProofs: true,
      feeConsentBytes: encodeCtfRangeOrderFeeConsentArtifact(fees),
    }).intent,
    seed: SEED,
    createdAtMs: 1,
    mint: { restore: async () => ({ outputs: [] }) },
    skipSignedCounters: async () => {
      throw new Error("unexpected signed output");
    },
  });
  const reserved = decodeCtfRangeOrderPreparationFromRecord(record);
  expect(reserved.version).toBe(3);
  return reserved;
}

describe("numeric journal", () => {
  it.each(["ordinary", "funded"])("recovers a prepared %s order", async (kind) => {
    const draft = await numericPreparation("HI");
    const proof = sourceProof(draft.offerKeyset.id, 8);
    const database = createDatabase([storedSourceProof(proof)]);
    const preparation = await reserveNumericBuy(database, draft);
    const operationId = preparation.operationId;
    const wallet = sourceWallet({ onComplete: vi.fn().mockRejectedValue(Error("lost reply")) });
    const coordinator = createCoordinator(database, wallet, engineMock());
    if (kind === "funded") {
      await database.numericRolls.add({
        rollId: "move",
        mint: MINT_URL,
        sourceConditionId: CONDITION_ID,
        targetConditionId: NUMERIC_CONDITION_ID,
        side: "HI",
        shares: 1,
        orders: [{ operationId, kind: "purchase" }],
        revision: 2,
        createdAtMs: 1,
        stopReason: null,
      });
      const submit = coordinator.prepareAndSubmit({ seed: SEED, preparation, candidates: [proof] });
      await expect(submit).rejects.toMatchObject({ code: "mint-source-uncertain" });
      expect(await database.custodyReservations.count()).toBeGreaterThan(0);
    }
    const page = await coordinator.recoverPage({ seed: SEED, limit: 8 });
    if (kind === "ordinary") {
      expect(page.pending).toEqual([]);
      expect(page.recoveredOperationIds).toEqual([operationId]);
      expect(await database.custodyReservations.count()).toBe(0);
      expect(
        (await readCtfRangePreparation(walletScopeId(), operationId, database))?.lifecycleState,
      ).toBe("terminal");
      return;
    }
    expect(page.pending).toMatchObject([{ operationId, code: "mint-source-uncertain" }]);
    const record = await readCtfRangePreparation(walletScopeId(), operationId, database);
    expect(record?.lifecycleState).toBe("prepared");
  });

  it("admits a two-share purchase with the full minimum in both intents", async () => {
    const draft = await numericPreparation("HI", 2);
    const proof = sourceProof(draft.offerKeyset.id, 8);
    const database = createDatabase([storedSourceProof(proof)]);
    const preparation = await reserveNumericBuy(database, draft);
    const sent = vi.fn(async (_request: SubmitOrderRequest) => {});
    const engine = engineMock({ onSubmit: sent, submitResponse: { divisibility: NUMERIC_D } });
    const result = await createCoordinator(database, sourceWallet(), engine).prepareAndSubmit({
      seed: SEED,
      preparation,
      candidates: [proof],
    });
    expect(result.status).toBe("filled");
    const size = { amountSubunits: 2 * NUMERIC_D, minimumFillAmountSubunits: 2 * NUMERIC_D };
    expect(preparation).toMatchObject({ request: size, preparationIntent: { request: size } });
    expect(sent).toHaveBeenCalledOnce();
    const admission = sent.mock.calls[0]![0].settlementCapabilityAdmission;
    expect(admission.orderIntent).toMatchObject(size);
    // The mint's per-share rate policy is distinct from the engine's FOK minimum.
    expect(decodeSettlementCapabilityArtifactBytes(base64Bytes(admission.artifact))).toMatchObject({
      authorizationMode: "pool",
      policy: { minReceive: String(NUMERIC_D), maxDebit: "5" },
    });
  });

  it("refuses a second round after another tab recovers the first", async () => {
    const draft = await numericPreparation("HI");
    const consentedFeeFacts = { ...coordinatorFeeFacts(draft), consolidationFeeSubunits: "2" };
    const inputs = ["a", "b", "c"].map((secret) => sourceProof(draft.offerKeyset.id, 2, secret));
    const database = createDatabase(inputs.map((proof) => storedSourceProof(proof)));
    const preparation = await reserveNumericBuy(database, draft, consentedFeeFacts);
    const common = { seed: SEED, preparation, consentedFeeFacts };
    let recovered = false;
    const tabA = createCoordinator(database, sourceWallet(), engineMock(), {
      injectSourcePreparationFault: (phase) => {
        if (recovered && phase === "after-commit")
          throw new Error("tab closed before mint request");
      },
    });
    const lockManager = createTestLockManager();
    const tabB = createCoordinator(database, sourceWallet(), engineMock(), { lockManager });
    await tabA.consolidateRound({
      ...common,
      round: 0,
      inputs,
      plannedRound: { inputs: ["2", "2", "2"], outputs: ["4", "1"], fee: "1" },
    });
    const available = () =>
      getBoundedCanonicalRangeProofsForKeyset(
        MINT_URL,
        {
          scopeId: walletScopeId(),
          unit: "msat",
          keysetId: preparation.offerKeyset.id,
          asset: { kind: "regular" },
        },
        database,
      );
    await lockManager.request(orderPreparationLock(preparation.request.clientOrderId), async () => {
      const page = await tabB.recoverPage({ seed: SEED, limit: 8 });
      expect(page.pending).toMatchObject([
        { operationId: preparation.operationId, code: "recovery-pending" },
      ]);
      expect(
        (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
          ?.lifecycleState,
      ).toBe("prepared");
    });
    const outputs = await available();
    expect(outputs.map((p) => amountToNumber(p.amount)).sort()).toEqual([1, 4]);
    expect((await tabB.recoverPage({ seed: SEED, limit: 8 })).recoveredOperationIds).toEqual([
      preparation.operationId,
    ]);
    expect(
      (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
        ?.lifecycleState,
    ).toBe("terminal");
    recovered = true;
    const cursors = await database.walletCounterCursors.toArray();
    await expect(
      tabA.consolidateRound({
        ...common,
        round: 1,
        inputs: outputs,
        plannedRound: { inputs: ["4", "1"], outputs: ["4"], fee: "1" },
      }),
    ).rejects.toThrow();
    expect(await database.walletCounterCursors.toArray()).toEqual(cursors);
    expect(await database.ctfRangePreparationConsolidations.count()).toBe(1);
    expect(await database.custodyReservations.count()).toBe(0);
    expect(await database.custodyOperations.toArray()).toMatchObject([
      { record: { operation: { result: { state: "applied" } } } },
    ]);
    const rows = await database.custodyProofs.toArray();
    expect(rows.map((row) => row.selectability).sort()).toEqual([
      "selectable",
      "selectable",
      "spent",
      "spent",
      "spent",
    ]);
    expect(await available()).toEqual(outputs);
    expect((await database.proofs.toArray()).every((p) => p.reservedBy === undefined)).toBe(true);
  });

  it.each([
    ["matched", 0],
    ["filled", 0],
    ["cancelled", NUMERIC_D],
    ["failed", NUMERIC_D],
    ["resting", NUMERIC_D],
    ["numeric-market-ended", 403],
    ["numeric-near-bound", 409],
    ["numeric-position-limit", 409],
    ["numeric-order-too-small", 409],
    ["order-invalid-request", 400],
    ["settlement-capability-score-required", 402],
    ["order-processing-unavailable", 503],
    ["other", 409],
    ["lost", 0],
    ["prepared", 0],
  ] as const)("restarts after %s", async (answer, n) => {
    const lo = answer === "filled";
    const preparation = await numericPreparation(lo ? "LO" : "HI");
    expect(preparation.receiveKeyset.id).toBe(lo ? LO_KEYSET_ID : HI_KEYSET_ID);
    const candidate = sourceProof(preparation.offerKeyset.id);
    const database = createDatabase([storedSourceProof(candidate)]);
    const retry = vi.fn();
    const engine = engineMock({
      onSubmit: async (_, options) => {
        retry(options?.quoteRefreshRetry);
        if (n > 0 && n < 1000) throw new EngineClientError(n, "{}", answer);
      },
      submitFailure: answer === "lost",
      submitResponse: {
        status: answer as SubmitOrderResponse["status"],
        remainingAmountSubunits: n,
        divisibility: NUMERIC_D,
      },
    });
    const bodies: string[] = [];
    if (answer === "matched") {
      const submit = engine.submitOrder.bind(engine);
      engine.submitOrder = async (route, request, options) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "Date"], now: 20000 });
        try {
          const client = new BitcasterEngineClient({
            baseUrl: "https://engine.example",
            fetchImpl: async (_, init) => {
              bodies.push(String(init?.body));
              if (bodies.length > 2) return Response.json(await submit(route, request, options));
              const status = bodies.length === 1 ? 503 : 409;
              const code = status === 503 ? "order-price-unavailable" : "numeric-flow-limit";
              return Response.json(
                { status, code, title: "refusal", type: "/errors/" + code },
                { status, headers: { "content-type": "application/problem+json" } },
              );
            },
          });
          return await client.submitOrder(route, request, {
            ...options,
            quoteRefreshRetry: {
              ...options!.quoteRefreshRetry!,
              onWaiting: () => queueMicrotask(() => vi.advanceTimersByTime(2000)),
            },
          });
        } finally {
          vi.useRealTimers();
        }
      };
    }
    const state = async () =>
      (await readCtfRangePreparation(walletScopeId(), preparation.operationId, database))
        ?.lifecycleState;
    const wallet = sourceWallet();
    const coordinator = createCoordinator(database, wallet, engine, {
      beforeCreateCapability: async () => {
        if (answer === "prepared") throw Error("stop");
      },
    });
    const call = coordinator.prepareAndSubmit({ seed: SEED, preparation, candidates: [candidate] });
    const accepted = ["filled", "matched", "cancelled", "failed"].includes(answer);
    const unclear = ["resting", "lost", "order-processing-unavailable", "other"].includes(answer);
    if (accepted) await expect(call).resolves.toMatchObject({ status: answer });
    else await expect(call).rejects.toThrow();
    if (answer === "matched") expect(bodies).toEqual([expect.any(String), bodies[0], bodies[0]]);
    if (answer !== "prepared")
      expect(retry).toHaveBeenCalledWith(
        expect.objectContaining({
          divisibility: NUMERIC_D,
          authorizationExpiresAtUnixSeconds: preparation.expiry,
        }),
      );
    expect(await state()).toBe(
      accepted
        ? "order-submitted"
        : unclear
          ? "order-requested"
          : answer === "prepared"
            ? "prepared"
            : "order-request-rejected",
    );
    const swap = vi.fn(async (_mint: string, req: { outputs: SerializedBlindedMessage[] }) => ({
      signatures: req.outputs.map(signBlindedMessage),
    }));
    const spent = answer === "numeric-market-ended" || lo;
    const restart = () =>
      createCoordinator(database, wallet, engine, {
        createMintRecovery: (operation) => ({
          async loadUncertainRecoveryObservation(input) {
            if (!spent || input.now < preparation.expiry)
              return refundableRecovery(preparation)(operation).loadUncertainRecoveryObservation(
                input,
              );
            const { allManifestRecovery, resolveKeyset } = confirmedRangeRecovery(
              operation,
              preparation,
            );
            return {
              allManifestRecovery,
              resolveKeyset,
              observation: {
                ...allManifestRecovery,
                now: input.now,
                selection: null,
                inputStates: operation.inputs.map((proof) => inputState(proof, "SPENT")),
              },
            };
          },
        }),
        executeRefundSwap: swap,
      }).recoverPage({ seed: SEED, limit: 8 });
    await restart();
    expect(engine.lookupCalls).toBe(unclear ? 1 : 0);
    expect(swap).not.toHaveBeenCalled();
    fixtureNow = preparation.expiry * 1000 + 3000;
    await restart();
    expect(await state()).toBe("terminal");
    await restart();
    expect(swap).toHaveBeenCalledTimes(spent ? 0 : 1);
    if (spent) {
      const rows = await database.proofs.toArray();
      expect(new Set(rows.map((row) => row.id))).toEqual(
        new Set([lo ? LO_KEYSET_ID : HI_KEYSET_ID]),
      );
      expect(rows.reduce((sum, row) => sum + amountToNumber(row.amount), 0)).toBe(NUMERIC_D);
    }

    expect(engine.submitCalls).toBe(answer === "prepared" ? 0 : 1);
  });
});
