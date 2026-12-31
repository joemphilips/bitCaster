import { Mint as CashuMint, type Proof } from "@cashu/cashu-ts";
import {
  BitcasterEngineClient,
  type SubmitOrderComment,
  type SubmitOrderResponse,
} from "@bitcaster/client-sdk/engineClient";
import {
  loadCtfRangeMintMetadata,
  type CtfRangeMintMetadataClient,
} from "@bitcaster/client-sdk/ctfRangeMintMetadata";
import {
  buildNumericTradeTicket,
  decodeOrderQuotePaymentBounds,
  type TradeTicket,
} from "@bitcaster/client-sdk/tradeTicket";
import {
  planCtfRangeCapabilitySource,
  type CtfRangeCapabilitySourcePlan,
  type CtfRangeSourceShortfall,
} from "@bitcaster/client-sdk/ctfRangeCapabilitySourcePlan";
import { planCtfRangeSourceConsolidation } from "@bitcaster/client-sdk/ctfRangeSourceOperation";
import type { CtfRangeSourceMode } from "@bitcaster/client-sdk/ctfRangeSourceOperation";
import {
  assertCtfRangeOrderFeeConsent,
  composeCtfRangeOrderFeeFacts,
  type CtfRangeOrderFeeFacts,
} from "@bitcaster/client-sdk/ctfRangeOrderFeeComposition";
import {
  createCtfRangePreparationIntent,
  decodeCtfRangeOrderPreparationFromRecord,
  planPersistedCtfRangeOrderAuthorization,
  previewCtfRangeSettlementCapabilityWorkFacts,
  reconstructCtfRangePreparation,
  type CtfRangePreparationIntent,
  type PersistedCtfRangeOrderPreparation,
  type PersistedCtfRangeOrderPreparationV2,
} from "@bitcaster/client-sdk/ctfRangeOrderProtocol";
import {
  ParticipationScoreConsentChangedError,
  CURRENT_SETTLEMENT_CAPABILITY_TARIFF_RULE_ID,
  bindParticipationScoreTopUp,
  calculateSettlementCapabilityTariff,
  orderScoreDeposit,
  planParticipationScoreTopUp,
} from "@bitcaster/client-sdk/participationScore";
import { computeInputFeeSubunitsFromPpk } from "@bitcaster/client-sdk/proofSelection";
import { encodeCtfRangeOrderFeeConsentArtifact } from "@bitcaster/client-sdk/ctfRangeOrderJournal";
import type { DurableCtfRangeAsset } from "@bitcaster/client-sdk/durableCtfRangeOperation";
import { createEncryptedWalletBackupV2AssetIdentity } from "@bitcaster/client-sdk/encryptedWalletBackupV2ProofSet";
import { toSeed } from "@/lib/bip39";
import { browserWalletScopeIdFromMnemonic } from "@/lib/browserWalletProfile";
import type { MarketDetail, NumericMarketDetail } from "@/types/market-detail";
import { discoveryLimitPrice } from "@bitcaster/client-sdk/fokOrderPreview";
import { outcomeSetMarketId } from "@bitcaster/client-sdk/outcomeSets";
import {
  requireNumericRegistrationOfMint,
  type NumericOutcome,
} from "@bitcaster/client-sdk/ctfNumericCondition";
import { getBoundedCanonicalRangeProofsForKeyset } from "@/stores/proof-db";
import { getWalletForMnemonicUnit } from "@/stores/wallet";
import {
  BROWSER_ORDER_OUTPUT_CHECK_FAILED_MESSAGE,
  BrowserCtfRangeOrderCoordinator,
  BrowserCtfRangeOrderError,
  buildBrowserCtfRangeOrderPreparation,
  orderPreparationLock,
  browserCtfRangeOrderErrorMessage,
  type BrowserCtfRangeMintError,
  type BrowserCtfRangeOrderErrorCode,
  type BrowserCtfRangeRecoveryPage,
  type BrowserCtfRangeOrderSubmitControl,
} from "./browserCtfRangeOrderCoordinator";
import { sharedBrowserCtfRangeRecoverySchedule } from "./browserCtfRangeRecoverySchedule";
import {
  browserSeedCounterRestoreClient,
  reserveCheckedBrowserCtfRangePreparation,
} from "./browserCtfRangeOrderOutputCheck";
import { CtfRangeOrderOutputCheckError } from "@bitcaster/client-sdk/ctfRangeOrderOutputCheck";
import type { SeedCounterSkip } from "@bitcaster/client-sdk/seedCounterGapScan";
import { createAuthenticatedBrowserEngineClient } from "./markets";
import {
  readCtfRangePreparation,
  readCtfRangePreparationForIntent,
  reserveRollOrder,
} from "@/stores/ctf-range-order-db";
import { BrowserWalletCounterDexieStore } from "@/stores/browser-wallet-counter-db";
import { db } from "@/stores/proof-db";
import {
  raiseBrowserCtfRangeAttentionMessage,
  recordBrowserCtfRangeMessage,
  resolveTerminalBrowserCtfRangeMessages,
} from "@/stores/ctf-range-order-messages";
import type { CtfRangeOrderPreparationLifecycle } from "@bitcaster/client-sdk/ctfRangeOrderJournal";
import { classifyBrowserFundedPlan } from "./browserFundedPlan";
import {
  isLocalCtfRangeOrderRefusal,
  isTerminalCtfRangePreparation,
} from "./ctfRangeOrderLifecycle";
import { activeBrowserWalletScopeId } from "./browserWalletProfile";
import { browserRangeSourceAsset } from "./browserCtfRangeOrderSource";
import {
  WalletKeysetCounterPendingError,
  WalletKeysetCounterReadinessError,
  advanceWalletKeysetCounterPastMint,
  advanceWalletKeysetCounterPastSignedOutputs,
  ensureWalletKeysetCounterReady,
} from "./cashu";
import { RECOVERY_INDEX_READ_MINT_REFUSAL_CODES } from "@bitcaster/client-sdk/recoveryIndexSync";
import { readBrowserRecoveryIndexAfterMintRefusal } from "./browserRecoveryIndex";
import i18n from "@/i18n";
import { WalletOperationTooLargeError } from "@bitcaster/client-sdk/walletOperationSize";
import { getNdk } from "./nostr";
import { NO_NOSTR_SIGNER_ERROR } from "./nostrSignerError";
import {
  TradingFeePaymentError,
  ensureParticipationScoreForNextMatch,
  readReconciledParticipationScore,
} from "./participationScorePayment";
import {
  BrowserParticipationScoreConsolidationRequiredError,
  type BrowserParticipationScoreRecoveryStatus,
} from "./browserParticipationScoreDelivery";
import {
  beginBrowserCtfRangeOrderAttempt,
  endBrowserCtfRangeOrderAttempt,
} from "./browserCtfRangeOrderRecoveryWake";

const MINT_METADATA_CACHE_TTL_MS = 30_000;
const MINT_METADATA_CACHE_LIMIT = 64;
const ADMISSION_POLICY_CACHE_TTL_MS = 30_000;
const BROWSER_CONSOLIDATION_ROUNDS_MAX = 256;
type BrowserCtfRangeRecoveryPending = BrowserCtfRangeRecoveryPage["pending"][number];
const ORDER_FAILURE_CODES = new Set<BrowserCtfRangeOrderErrorCode>([
  "invalid-order-type",
  "capability-creation-failed",
  "capability-validation-failed",
  "score-top-up-required",
  "score-top-up-cancelled",
]);
const mintMetadataCache = new Map<
  string,
  { expiresAtMs: number; value: ReturnType<typeof loadCtfRangeMintMetadata> }
>();
let admissionPolicyCache:
  | {
      expiresAtMs: number;
      value: ReturnType<
        ReturnType<
          typeof createAuthenticatedBrowserEngineClient
        >["getSettlementCapabilityAdmissionPolicy"]
      >;
    }
  | undefined;

type NumericMarket = Pick<NumericMarketDetail, "id" | "type" | "divisibility" | "outcomes">;
type OrderMarket = MarketDetail | NumericMarket;

export interface BrowserCtfRangeOrderSubmission extends BrowserCtfRangeOrderSubmitControl {
  readonly market: OrderMarket;
  readonly ticket: TradeTicket;
  readonly clientOrderId: string;
  readonly mintUrl: string;
  readonly mnemonic: string;
  readonly orderComment?: SubmitOrderComment;
  readonly consentedFeeFacts: CtfRangeOrderFeeFacts;
  readonly reviewedPurchaseScore?: number;
  readonly onScoreTopUpRequired?: (input: {
    readonly requiredSats: number;
    readonly balanceSats: number | null;
    readonly recoveryStatus?: BrowserParticipationScoreRecoveryStatus;
  }) => Promise<void>;
}

export async function previewBrowserNumericOrder(
  market: NumericMarket,
  outcome: NumericOutcome,
  side: TradeTicket["request"]["side"],
  faceAmountSubunits: number,
  limitPrice?: number,
  signal?: AbortSignal,
) {
  async function quote(limitPrice?: number, signal?: AbortSignal) {
    // A visitor without an account can see a price.
    const engine = getNdk().signer
      ? createAuthenticatedBrowserEngineClient()
      : new BitcasterEngineClient({ baseUrl: window.location.origin });
    const previewRequest = {
      marketId: outcomeSetMarketId(market.id, outcome),
      tokenSide: "Outcome" as const,
      side,
      faceAmountSubunits,
      price: limitPrice ?? discoveryLimitPrice(side, market.divisibility),
    };
    const previewResponse = await engine.previewNumericOrder(previewRequest, signal);
    const ticket = previewResponse.fullFillAvailable
      ? buildNumericTradeTicket({ previewRequest, previewResponse, limitPrice })
      : null;
    return { preview: previewResponse, ticket };
  }
  const review = await quote(limitPrice, signal);
  const limit = review.ticket?.request.price;
  async function place(
    input: Omit<BrowserCtfRangeOrderSubmission, "market" | "ticket" | "orderComment"> & {
      readonly onQuoted?: () => void;
    },
  ) {
    const { preview, ticket } = await quote(limit, input.signal);
    input.signal?.throwIfAborted();
    input.onQuoted?.();
    const order = ticket ? await submitBrowserCtfRangeOrder({ ...input, market, ticket }) : null;
    return { preview, order };
  }
  return { ...review, place: limit === undefined ? null : place };
}

export type BrowserCtfRangeOrderFeePreview = CtfRangeOrderFeeFacts;

export async function previewBrowserCtfRangeOrderFees(input: {
  readonly rollPlan?: (plan: ReturnType<typeof planPersistedCtfRangeOrderAuthorization>) => void;
  readonly market: OrderMarket;
  readonly ticket: TradeTicket;
  readonly mintUrl: string;
}): Promise<BrowserCtfRangeOrderFeePreview> {
  const scopeId = activeBrowserWalletScopeId();
  if (scopeId === null) throw new Error("The active wallet profile is unavailable.");
  const { preparation, maxOutputs } = await loadBrowserRangePreparation({
    ...input,
    clientOrderId: crypto.randomUUID(),
  });
  input.rollPlan?.(planPersistedCtfRangeOrderAuthorization(preparation));
  const selection = await loadBrowserRangeSourceSelection(
    preparation,
    scopeId,
    maxOutputs,
    "cash-funded-preferred",
  );
  switch (selection.kind) {
    case "direct":
      return selection.currentFeeFacts;
    case "unavailable":
      throw insufficientSourceError(selection.shortfall);
    case "consolidation-required": {
      if (input.rollPlan) throw insufficientSourceError("mint-limits");
      const plan = await loadBrowserRangeConsolidationPlan(
        preparation,
        scopeId,
        maxOutputs,
        selection.offeredCandidates,
      );
      if (plan.kind !== "ready") throw rangeSourcePlanError(plan.kind);
      return browserBoundedFeeFacts(preparation, plan);
    }
    default:
      return assertNever(selection);
  }
}

/**
 * The most that a Buy can cost in fees while the wallet cannot fund it. A later
 * deposit decides the source proofs. The submission needs the exact fees of
 * those proofs, so these facts are not a consent.
 */
export async function estimateBrowserCtfRangeOrderFees(input: {
  readonly rollPlan?: (plan: ReturnType<typeof planPersistedCtfRangeOrderAuthorization>) => void;
  readonly market: OrderMarket;
  readonly ticket: TradeTicket;
  readonly mintUrl: string;
}): Promise<BrowserCtfRangeOrderFeePreview> {
  const { preparation } = await loadBrowserRangePreparation({
    ...input,
    clientOrderId: crypto.randomUUID(),
  });
  input.rollPlan?.(planPersistedCtfRangeOrderAuthorization(preparation));
  const sourceFee = computeInputFeeSubunitsFromPpk(
    preparation.maxInputs * preparation.offerKeyset.inputFeePpk,
  );
  return browserBoundedFeeFacts(preparation, {
    sourceFee: String(sourceFee),
    consolidationFee: "0",
  });
}

/** Preview facts for the Participation Score purchase that an order can cause. */
export interface BrowserCtfRangeOrderScorePreview {
  /** Score that the order's capability admission charges under the current tariff rule. */
  readonly requiredScore: number;
  /** Score that the balance must have on top. The order does not charge it. */
  readonly deposit: number;
}

function previewOrderTariff(preparation: PersistedCtfRangeOrderPreparation): number {
  if (preparation.version !== 2) throw new Error("new browser preparation must be version 2");
  return calculateSettlementCapabilityTariff(
    CURRENT_SETTLEMENT_CAPABILITY_TARIFF_RULE_ID,
    previewCtfRangeSettlementCapabilityWorkFacts(preparation),
  );
}

/**
 * Preview the Score facts for a new order, without reserving funds or
 * counters. The submission computes the tariff again from its real artifact.
 */
export async function previewBrowserCtfRangeOrderScore(input: {
  readonly market: OrderMarket;
  readonly ticket: TradeTicket;
  readonly mintUrl: string;
}): Promise<BrowserCtfRangeOrderScorePreview> {
  const { preparation } = await loadBrowserRangePreparation({
    ...input,
    clientOrderId: crypto.randomUUID(),
  });
  return {
    requiredScore: previewOrderTariff(preparation),
    deposit: orderScoreDeposit(preparation),
  };
}

export async function submitBrowserCtfRangeOrder(
  input: BrowserCtfRangeOrderSubmission,
): Promise<SubmitOrderResponse> {
  const lock = orderPreparationLock(input.clientOrderId);
  return navigator.locks.request(lock, () => submitLocked(input));
}

async function submitLocked(input: BrowserCtfRangeOrderSubmission): Promise<SubmitOrderResponse> {
  if (
    input.market.type === "numeric" &&
    (input.orderComment?.comment != null ||
      input.orderComment?.nostrNote != null ||
      input.orderComment?.nostrNoteDeletion != null)
  )
    throw new BrowserCtfRangeOrderError(
      "order-invalid-comment",
      browserCtfRangeOrderErrorMessage("order-invalid-comment"),
    );
  const words = input.mnemonic.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) throw new Error("The wallet seed is unavailable.");

  const seed = toSeed(words);
  const scopeId = browserWalletScopeIdFromMnemonic(input.mnemonic);
  if (scopeId === null) throw new Error("The wallet profile is unavailable.");
  const request = buildBrowserRangeOrderRequest(input);
  const preparationIntent = createCtfRangePreparationIntent({
    scopeId,
    request,
    feeConsentBytes: encodeCtfRangeOrderFeeConsentArtifact(input.consentedFeeFacts),
    consolidateProofs: !input.roll,
  });
  const retained = await readCtfRangePreparationForIntent(preparationIntent.intent);
  if (input.roll && retained) throw new Error("Roll order already prepared");
  const reviewedPurchaseScore = input.roll ? 0 : input.reviewedPurchaseScore;
  // Check the reviewed shortfall before reserving counters or starting a source operation.
  // The capability hook checks again with the actual tariff and remaining proofs.
  let reviewed: Awaited<ReturnType<typeof loadBrowserRangePreparation>> | undefined;
  if (reviewedPurchaseScore !== undefined) {
    reviewed = await loadBrowserRangePreparation(input, request);
    const requiredScore = previewOrderTariff(reviewed.preparation);
    const score = await readReconciledParticipationScore(input.mintUrl).catch(
      throwScorePreflightError,
    );
    bindParticipationScoreTopUp(
      planParticipationScoreTopUp(score, requiredScore, orderScoreDeposit(reviewed.preparation)),
      reviewedPurchaseScore,
    );
  }
  let engine: ReturnType<typeof createAuthenticatedBrowserEngineClient>;
  let preparation: PersistedCtfRangeOrderPreparation;
  let initialMaxOutputs: number | undefined;
  let sourceCountersReady = false;
  if (retained !== null) {
    preparation = decodeCtfRangeOrderPreparationFromRecord(retained);
    reconstructCtfRangePreparation(preparation, seed);
    engine = createAuthenticatedBrowserEngineClient();
  } else {
    const loaded = reviewed ?? (await loadBrowserRangePreparation(input, request));
    engine = loaded.engine;
    const basePreparation = loaded.preparation;
    if (basePreparation.version !== 2) throw new Error("new browser preparation must be version 2");
    try {
      for (const keyset of [basePreparation.offerKeyset, basePreparation.receiveKeyset]) {
        await ensureWalletKeysetCounterReady({
          scopeId,
          mintUrl: basePreparation.mintUrl,
          unit: "msat",
          keyset,
          ...conditionalCounterAsset(keyset),
        });
      }
    } catch (error) {
      throw counterReadinessError(error);
    }
    const reservation = await reserveCheckedRangePreparation(
      scopeId,
      basePreparation,
      preparationIntent.intent,
      seed,
      input.roll,
    );
    preparation = decodeCtfRangeOrderPreparationFromRecord(reservation.record);
    reconstructCtfRangePreparation(preparation, seed);
    sourceCountersReady = !reservation.replayed;
    initialMaxOutputs = reservation.replayed ? undefined : loaded.maxOutputs;
  }
  const coordinator = createBrowserCtfRangeCoordinator(
    engine,
    input.mnemonic,
    isLoopbackMint(input.mintUrl),
    input.onScoreTopUpRequired,
    reviewedPurchaseScore,
  );
  beginBrowserCtfRangeOrderAttempt({
    scopeId,
    operationId: preparation.operationId,
  });
  let failed = false;
  try {
    return await coordinator.prepareAndSubmit({
      seed,
      preparation,
      loadSourceInputs: async () => {
        const maxOutputs = initialMaxOutputs ?? (await loadCurrentSourceMaxOutputs(preparation));
        if (!sourceCountersReady) {
          try {
            for (const keyset of [preparation.offerKeyset, preparation.receiveKeyset]) {
              await ensureWalletKeysetCounterReady({
                scopeId,
                mintUrl: preparation.mintUrl,
                unit: "msat",
                keyset,
                ...conditionalCounterAsset(keyset),
              });
            }
            sourceCountersReady = true;
          } catch (error) {
            throw counterReadinessError(error);
          }
        }
        const consolidated = await consolidateBrowserRangeSource({
          coordinator,
          roll: input.roll,
          seed,
          preparation,
          maxOutputs,
          mnemonic: input.mnemonic,
          scopeId,
          consentedFeeFacts: input.consentedFeeFacts,
        });
        return { ...consolidated, maxOutputs };
      },
      orderComment: input.orderComment,
      consentedFeeFacts: input.consentedFeeFacts,
      roll: input.roll,
      signal: input.signal,
      onQuotesRefreshing: input.onQuotesRefreshing,
    });
  } catch (error) {
    failed = true;
    const mintError = error instanceof BrowserCtfRangeOrderError ? error.mintError : null;
    // Another client can have used the seed. Read the recovery index again
    // (ADR-033). After 11003 or 11008, the coordinator ran the counter-only scan.
    if (mintError != null) readBrowserRecoveryIndexAfterMintRefusal(scopeId, mintError.code);
    const durableCode =
      error instanceof BrowserCtfRangeOrderError
        ? error.code
        : error instanceof BrowserCtfRangeScoreTopUpRequiredError
          ? "score-top-up-required"
          : error instanceof BrowserCtfRangeScoreTopUpCancelledError
            ? "score-top-up-cancelled"
            : null;
    // A refused second sell locked nothing, so it needs no durable alert.
    if (durableCode !== null && durableCode !== "source-preparation-pending") {
      const record = await readCtfRangePreparation(scopeId, preparation.operationId);
      if (record !== null && stoppedByUser(error, record.lifecycleState)) {
        // The user stopped the wait, left the page, or changed the preview.
        // The coordinator records that as a refused request because no
        // attempt committed, but the engine refused nothing. The progress
        // panel shows the order until its refund; it is not an order failure.
      } else if (record !== null) {
        await persistRangeMessages({
          scopeId,
          operationId: preparation.operationId,
          revision: record.revision,
          code: durableCode,
          observedAtMs: Date.now(),
          ...(record.lifecycleState === "terminal" ? { includeRecovery: false } : {}),
          ...(error instanceof BrowserCtfRangeOrderError ? mintErrorField(error.mintError) : {}),
          ...(error instanceof BrowserCtfRangeOrderError && error.released
            ? { fundsReleased: true as const }
            : {}),
        });
      } else if (durableCode === "asset-recovery-failed" && record === null) {
        await persistRangeMessages({
          scopeId,
          operationId: preparation.operationId,
          revision: 0,
          code: durableCode,
          observedAtMs: Date.now(),
        });
      }
    }
    throw error;
  } finally {
    let retainedRecoveryWork = false;
    if (failed) {
      try {
        const record = await readCtfRangePreparation(scopeId, preparation.operationId);
        retainedRecoveryWork = record !== null && record.lifecycleState !== "terminal";
      } catch {
        // Preserve the original failure. A later scheduled pass can inspect the journal.
      }
    }
    endBrowserCtfRangeOrderAttempt({
      scopeId,
      operationId: preparation.operationId,
      retainedRecoveryWork,
    });
  }
}

interface BrowserRangeSourceInput {
  readonly roll?: BrowserCtfRangeOrderSubmission["roll"];
  readonly coordinator: BrowserCtfRangeOrderCoordinator;
  readonly seed: Uint8Array;
  readonly preparation: PersistedCtfRangeOrderPreparation;
  readonly mnemonic: string;
  readonly scopeId: string;
  readonly maxOutputs: number;
  readonly consentedFeeFacts: CtfRangeOrderFeeFacts;
}

interface SelectedBrowserRangeSource {
  readonly candidates: readonly Proof[];
  readonly collateralCandidates: readonly Proof[];
  readonly paidConsolidationFeeSubunits: string;
  readonly currentFeeFacts: CtfRangeOrderFeeFacts;
}

/**
 * Applies the preview's selection policy to current custody. A direct source
 * is used at once. Otherwise the offered asset may be recovered, and a
 * fragmented offered holding is consolidated before its fee-funded source.
 */
async function consolidateBrowserRangeSource(
  input: BrowserRangeSourceInput,
): Promise<SelectedBrowserRangeSource> {
  const initial = await loadBrowserRangeSourceSelection(
    input.preparation,
    input.scopeId,
    input.maxOutputs,
    "cash-funded-preferred",
  );
  if (input.roll && initial.kind !== "direct")
    throw insufficientSourceError(
      initial.kind === "unavailable" ? initial.shortfall : "mint-limits",
    );
  switch (initial.kind) {
    case "direct":
      return directRangeSource(input, "0", initial);
    case "unavailable":
      switch (initial.shortfall) {
        case "offered":
          break;
        case "collateral":
        case "mint-limits":
          // The held offered value already covers the face. Offered-asset
          // recovery cannot add regular cash or reduce the mint request size,
          // so refuse before it runs.
          throw insufficientSourceError(initial.shortfall);
        default:
          return assertNever(initial.shortfall);
      }
      break;
    case "consolidation-required":
      break;
    default:
      return assertNever(initial);
  }
  return executeConsolidationRounds(input, await recoverRangeSourcePlan(input));
}

function directRangeSource(
  input: Pick<BrowserRangeSourceInput, "preparation" | "consentedFeeFacts">,
  paidConsolidationFeeSubunits: string,
  selection: DirectBrowserRangeSourceSelection,
): SelectedBrowserRangeSource {
  assertApprovedFeeFacts(input, paidConsolidationFeeSubunits, selection.currentFeeFacts);
  return {
    candidates: selection.offeredCandidates,
    collateralCandidates: selection.collateralCandidates,
    paidConsolidationFeeSubunits,
    currentFeeFacts: selection.currentFeeFacts,
  };
}

async function recoverRangeSourcePlan(
  input: BrowserRangeSourceInput,
): Promise<ReadyRangeSourcePlan> {
  const recovery = await classifyBrowserFundedPlan({
    asset: rangeSourceAsset(input.preparation),
    loadPlan: () =>
      loadBrowserRangeConsolidationPlan(input.preparation, input.scopeId, input.maxOutputs),
    isCurrentProfile: () => activeBrowserWalletScopeId() === input.scopeId,
  });
  switch (recovery.kind) {
    case "ready":
      return readyRangeSourcePlan(recovery.plan);
    case "persistent-error":
      throw assetRecoveryFailed();
    case "unavailable":
      throw rangeSourcePlanError("insufficient");
    case "limited":
      throw rangeSourcePlanError(
        recovery.plan.kind === "ready" ? "insufficient" : recovery.plan.kind,
      );
    default:
      throw new Error("browser range recovery outcome is invalid");
  }
}

type DirectBrowserRangeSourceSelection = Extract<BrowserRangeSourceSelection, { kind: "direct" }>;

type ReadyRangeSourcePlan = Extract<
  Awaited<ReturnType<typeof loadBrowserRangeConsolidationPlan>>,
  { kind: "ready" }
>;

function readyRangeSourcePlan(
  plan: Awaited<ReturnType<typeof loadBrowserRangeConsolidationPlan>>,
): ReadyRangeSourcePlan {
  if (plan.kind === "ready") return plan;
  throw rangeSourcePlanError(plan.kind);
}

type RangeSourcePlanRefusal = Exclude<
  Awaited<ReturnType<typeof loadBrowserRangeConsolidationPlan>>["kind"],
  "ready"
>;

function rangeSourcePlanError(kind: RangeSourcePlanRefusal) {
  switch (kind) {
    case "insufficient":
      // Consolidation and funded recovery read only the offered asset.
      return insufficientSourceError("offered");
    case "not-reducible":
    case "round-limit":
    case "output-limit":
      return new BrowserCtfRangeOrderError(
        "source-preparation-failed",
        consolidationPlanMessage(kind),
      );
    default:
      return assertNever(kind);
  }
}

function insufficientSourceError(shortfall: CtfRangeSourceShortfall) {
  return new BrowserCtfRangeOrderError(
    "insufficient-funds",
    consolidationPlanMessage("insufficient"),
    shortfall,
  );
}

function assetRecoveryFailed() {
  return new BrowserCtfRangeOrderError(
    "asset-recovery-failed",
    "The wallet could not recover the exact funds for this order.",
  );
}

async function executeConsolidationRounds(
  input: BrowserRangeSourceInput,
  plan: ReadyRangeSourcePlan,
): Promise<SelectedBrowserRangeSource> {
  let current = plan;
  let round = 0;
  let committedFeeSubunits = "0";
  while (current.consolidationRounds.length > 0) {
    if (round >= BROWSER_CONSOLIDATION_ROUNDS_MAX) throw rangeSourcePlanError("round-limit");
    assertApprovedConsolidationFee(input, committedFeeSubunits, current);
    const plannedRound = current.consolidationRounds[0]!;
    const proofs = await selectedRangeSourceProofs(input, plannedRound.inputs);
    await input.coordinator.consolidateRound({
      seed: input.seed,
      preparation: input.preparation,
      round,
      inputs: proofs,
      plannedRound,
      consentedFeeFacts: input.consentedFeeFacts,
    });
    committedFeeSubunits = (BigInt(committedFeeSubunits) + BigInt(plannedRound.fee)).toString();
    current = readyRangeSourcePlan(
      await loadBrowserRangeConsolidationPlan(input.preparation, input.scopeId, input.maxOutputs),
    );
    round += 1;
  }
  assertApprovedConsolidationFee(input, committedFeeSubunits, current);
  // The consented plan is fee-funded from the offered asset. Consolidation can
  // make cash-funded preparation feasible, but that changes the consented
  // source mode and fee asset, so the final selection excludes collateral.
  const final = await loadBrowserRangeSourceSelection(
    input.preparation,
    input.scopeId,
    input.maxOutputs,
    "fee-funded-only",
  );
  switch (final.kind) {
    case "direct":
      return directRangeSource(input, committedFeeSubunits, final);
    case "unavailable":
      throw insufficientSourceError(final.shortfall);
    case "consolidation-required":
      throw rangeSourcePlanError("not-reducible");
    default:
      return assertNever(final);
  }
}

function assertApprovedConsolidationFee(
  input: {
    readonly preparation: PersistedCtfRangeOrderPreparation;
    readonly consentedFeeFacts: CtfRangeOrderFeeFacts;
  },
  committedFeeSubunits: string,
  plan: ReadyRangeSourcePlan,
): void {
  assertApprovedFeeFacts(
    input,
    committedFeeSubunits,
    browserBoundedFeeFacts(input.preparation, plan),
  );
}

function assertApprovedFeeFacts(
  input: {
    readonly preparation: PersistedCtfRangeOrderPreparation;
    readonly consentedFeeFacts: CtfRangeOrderFeeFacts;
  },
  committedFeeSubunits: string,
  current: CtfRangeOrderFeeFacts,
): void {
  try {
    assertCtfRangeOrderFeeConsent({
      consented: input.consentedFeeFacts,
      current,
      paidConsolidationFeeSubunits: committedFeeSubunits,
    });
  } catch {
    throw new BrowserCtfRangeOrderError(
      "source-preparation-failed",
      "Wallet proof fees changed. Review the updated trade cost and try again.",
    );
  }
}

function browserFeeFacts(
  preparation: PersistedCtfRangeOrderPreparation,
  plan: Extract<
    CtfRangeCapabilitySourcePlan,
    { kind: "same-keyset-swap" | "mixed-source-ctf-convert" }
  >,
): CtfRangeOrderFeeFacts {
  const sourceMode: CtfRangeSourceMode =
    plan.kind === "mixed-source-ctf-convert"
      ? "mixed-source-ctf-convert"
      : preparation.side === "Buy"
        ? "wallet-send"
        : "conditional-keyset-swap";
  return composeCtfRangeOrderFeeFacts({
    authorizationPlan: planPersistedCtfRangeOrderAuthorization(preparation),
    sourcePlan: plan,
    sourceMode,
    consolidationFeeSubunits: "0",
    settlementAsset: { kind: "regular", unit: "msat" },
    sourcePreparationAsset:
      sourceMode === "conditional-keyset-swap"
        ? browserPreparationAsset(preparation)
        : { kind: "regular", unit: "msat" },
    consolidationAsset: browserPreparationAsset(preparation),
  });
}

/** Both fees come from the one SDK plan, which already holds the mint limits. */
function browserBoundedFeeFacts(
  preparation: PersistedCtfRangeOrderPreparation,
  plan: Pick<ReadyRangeSourcePlan, "sourceFee" | "consolidationFee">,
): CtfRangeOrderFeeFacts {
  const authorization = planPersistedCtfRangeOrderAuthorization(preparation);
  const sourceMode: CtfRangeSourceMode =
    preparation.side === "Buy" ? "wallet-send" : "conditional-keyset-swap";
  return {
    settlementInputFeeSubunits: authorization.participantFeeAllocationUpperBound,
    sourcePreparationFeeSubunits: requireFeeAmount(plan.sourceFee, "source preparation fee"),
    consolidationFeeSubunits: requireFeeAmount(plan.consolidationFee, "consolidation fee"),
    settlementAsset: { kind: "regular", unit: "msat" },
    sourcePreparationAsset: browserPreparationAsset(preparation),
    consolidationAsset: browserPreparationAsset(preparation),
    sourceMode,
  };
}

function requireFeeAmount(value: string, label: string): string {
  if (!/^(0|[1-9][0-9]*)$/.test(value) || value.length > 20) {
    throw new Error(`${label} is invalid`);
  }
  return BigInt(value).toString();
}

function browserPreparationAsset(
  preparation: PersistedCtfRangeOrderPreparation,
): DurableCtfRangeAsset {
  const asset = browserRangeSourceAsset(preparation);
  return asset.kind === "regular"
    ? { kind: "regular", unit: "msat" }
    : {
        kind: "conditional",
        unit: "msat",
        conditionId: asset.conditionId,
        outcomeCollection: asset.outcomeCollection,
      };
}

function selectedRangeSourceProofs(
  input: { preparation: PersistedCtfRangeOrderPreparation; scopeId: string },
  amounts: readonly string[],
) {
  return selectCanonicalRangeProofAmounts(input, amounts);
}

function rangeSourceAsset(preparation: PersistedCtfRangeOrderPreparation) {
  if (preparation.side === "Buy") {
    return createEncryptedWalletBackupV2AssetIdentity({
      mintUrl: preparation.mintUrl,
      unit: "msat",
      asset: { kind: "ordinary" },
    });
  }
  const offer = preparation.offerKeyset as typeof preparation.offerKeyset & {
    readonly conditionId: string;
    readonly outcomeCollection: string;
    readonly outcomeCollectionId: string;
    readonly registeredAt: number;
  };
  return createEncryptedWalletBackupV2AssetIdentity({
    mintUrl: preparation.mintUrl,
    unit: "msat",
    asset: {
      kind: "ctf",
      conditionId: offer.conditionId,
      outcomeLabel: offer.outcomeCollection,
      outcomeCollectionId: offer.outcomeCollectionId,
      registeredAt: offer.registeredAt,
      finalExpiry: offer.finalExpiry,
    },
  });
}

export class BrowserCtfRangeScoreTopUpRequiredError extends Error {
  readonly requiredSats: number;
  readonly balanceSats: number | null;
  readonly recoveryStatus: BrowserParticipationScoreRecoveryStatus;

  constructor(input: {
    requiredSats: number;
    balanceSats: number | null;
    recoveryStatus?: BrowserParticipationScoreRecoveryStatus;
  }) {
    // The GUI shows the localized `trade.scoreTopUpRequired` or
    // `trade.scoreRecoveryUnavailable` text. This message is for diagnosis.
    super(`Participation Score top-up is required (${input.recoveryStatus ?? "insufficient"}).`);
    this.name = "BrowserCtfRangeScoreTopUpRequiredError";
    this.requiredSats = input.requiredSats;
    this.balanceSats = input.balanceSats;
    this.recoveryStatus = input.recoveryStatus ?? "insufficient";
  }
}

export class BrowserCtfRangeScoreTopUpCancelledError extends Error {
  constructor() {
    super("Participation Score top-up was cancelled.");
    this.name = "BrowserCtfRangeScoreTopUpCancelledError";
  }
}

function conditionalCounterAsset(keyset: PersistedCtfRangeOrderPreparation["offerKeyset"]) {
  const conditional = keyset as typeof keyset & {
    readonly conditionId?: unknown;
    readonly outcomeCollection?: unknown;
  };
  return typeof conditional.conditionId === "string" &&
    typeof conditional.outcomeCollection === "string"
    ? {
        conditionalAsset: {
          conditionId: conditional.conditionId,
          outcomeCollection: conditional.outcomeCollection,
        },
      }
    : {};
}

async function loadBrowserRangePreparation(
  input: {
    readonly market: OrderMarket;
    readonly ticket: TradeTicket;
    readonly clientOrderId: string;
    readonly mintUrl: string;
  },
  request = buildBrowserRangeOrderRequest(input),
) {
  const engine = createAuthenticatedBrowserEngineClient();
  const [policy, mintFacts, market] = await Promise.all([
    loadCachedAdmissionPolicy(engine),
    loadCachedMintMetadata({
      mintUrl: input.mintUrl,
      conditionId: input.market.id,
    }),
    input.market.type === "numeric" ? engine.getMarketRegistration(input.market.id) : input.market,
  ]);
  if (mintFacts.numeric && "numeric" in input.market) {
    requireNumericRegistrationOfMint(
      { ...input.market, conditionId: input.market.id },
      mintFacts.numeric,
    );
  }
  const preparation = buildBrowserCtfRangeOrderPreparation({
    request,
    policy,
    mintFacts,
    market,
    nowUnixSeconds: Math.floor(Date.now() / 1_000),
    randomId: () => crypto.randomUUID(),
  });
  return { engine, preparation, maxOutputs: mintFacts.maxOutputs };
}

export function buildBrowserRangeOrderRequest(input: {
  readonly market: OrderMarket;
  readonly ticket: TradeTicket;
  readonly clientOrderId: string;
  readonly mintUrl: string;
}) {
  if (input.ticket.request.timeInForce !== "FOK") {
    throw new BrowserCtfRangeOrderError(
      "invalid-order-type",
      browserCtfRangeOrderErrorMessage("invalid-order-type"),
    );
  }
  const bounds = decodeOrderQuotePaymentBounds(input.ticket.request.side, input.ticket.request);
  return {
    ...input.ticket.request,
    ...bounds,
    clientOrderId: input.clientOrderId,
    marketId: input.ticket.marketId,
    conditionId: input.market.id,
    minimumFillAmountSubunits:
      input.market.type === "numeric"
        ? (input.ticket.request.minimumFillAmountSubunits ?? input.ticket.request.amountSubunits)
        : input.market.divisibility,
    baseAsset: "sat" as const,
    collateralUnit: "msat" as const,
    divisibility: input.market.divisibility,
    timeInForce: "FOK" as const,
    expiresAt: null,
    mintUrl: input.mintUrl,
  };
}

async function loadCurrentSourceMaxOutputs(
  preparation: PersistedCtfRangeOrderPreparation,
): Promise<number> {
  const facts = await loadCachedMintMetadata({
    mintUrl: preparation.mintUrl,
    conditionId: preparation.conditionId,
  });
  const expectedIds = [
    preparation.offerKeyset.id,
    preparation.receiveKeyset.id,
    preparation.complementKeyset.id,
  ].sort();
  const currentIds = facts.regular
    .map(({ id }) => id)
    .concat(facts.conditional.map(({ id }) => id))
    .filter((id) => expectedIds.includes(id))
    .sort();
  if (
    currentIds.length !== expectedIds.length ||
    currentIds.some((id, index) => id !== expectedIds[index])
  ) {
    throw new BrowserCtfRangeOrderError(
      "source-preparation-failed",
      "The mint keysets changed while this order was being prepared. Start a new order to continue.",
    );
  }
  return facts.maxOutputs;
}

function loadCachedAdmissionPolicy(
  engine: ReturnType<typeof createAuthenticatedBrowserEngineClient>,
) {
  const nowMs = Date.now();
  if (admissionPolicyCache && admissionPolicyCache.expiresAtMs > nowMs) {
    return admissionPolicyCache.value;
  }
  const value = engine.getSettlementCapabilityAdmissionPolicy().catch((error: unknown) => {
    if (admissionPolicyCache?.value === value) admissionPolicyCache = undefined;
    throw error;
  });
  admissionPolicyCache = { expiresAtMs: nowMs + ADMISSION_POLICY_CACHE_TTL_MS, value };
  return value;
}

async function loadBrowserRangeConsolidationPlan(
  preparation: PersistedCtfRangeOrderPreparation,
  scopeId: string,
  maxOutputs: number,
  candidates?: readonly Proof[],
) {
  const proofs =
    candidates ??
    (await getBoundedCanonicalRangeProofsForKeyset(preparation.mintUrl, {
      scopeId,
      unit: "msat",
      keysetId: preparation.offerKeyset.id,
      asset: browserRangeSourceAsset(preparation),
    }));
  const inventory = proofAmountInventory(proofs);
  return planCtfRangeSourceConsolidation({
    preparation,
    inventory,
    maxRounds: BROWSER_CONSOLIDATION_ROUNDS_MAX,
    maxOutputs,
  });
}

type BrowserRangeSourceSelection =
  | {
      readonly kind: "direct";
      readonly offeredCandidates: readonly Proof[];
      readonly collateralCandidates: readonly Proof[];
      readonly currentFeeFacts: CtfRangeOrderFeeFacts;
    }
  | { readonly kind: "consolidation-required"; readonly offeredCandidates: readonly Proof[] }
  | { readonly kind: "unavailable"; readonly shortfall: CtfRangeSourceShortfall };

/**
 * `cash-funded-preferred` lets a held-share Sell pay its preparation fee with
 * regular cash. `fee-funded-only` keeps an already consented fee-funded source.
 */
type BrowserRangeSourcePolicy = "cash-funded-preferred" | "fee-funded-only";

async function loadBrowserRangeSourceSelection(
  preparation: PersistedCtfRangeOrderPreparation,
  scopeId: string,
  maxOutputs: number,
  policy: BrowserRangeSourcePolicy,
): Promise<BrowserRangeSourceSelection> {
  const offeredCandidates = await getBoundedCanonicalRangeProofsForKeyset(preparation.mintUrl, {
    scopeId,
    unit: "msat",
    keysetId: preparation.offerKeyset.id,
    asset: browserRangeSourceAsset(preparation),
  });
  const collateralCandidates = await loadCollateralCandidates(preparation, scopeId, policy);
  const plan = planCtfRangeCapabilitySource({
    side: preparation.side,
    authorizationAmounts: planPersistedCtfRangeOrderAuthorization(preparation).authorizationAmounts,
    offeredKeyset: preparation.offerKeyset,
    collateralKeyset:
      preparation.side === "Sell" ? preparation.receiveKeyset : preparation.offerKeyset,
    complementKeyset: preparation.complementKeyset,
    offeredCandidates,
    collateralCandidates,
    maxInputs: preparation.maxInputs,
    maxOutputs,
  });
  switch (plan.kind) {
    case "same-keyset-swap":
      return {
        kind: "direct",
        offeredCandidates: plan.inputs,
        collateralCandidates: [],
        currentFeeFacts: browserFeeFacts(preparation, plan),
      };
    case "mixed-source-ctf-convert":
      return {
        kind: "direct",
        offeredCandidates: plan.offeredInputs,
        collateralCandidates: plan.collateralInputs,
        currentFeeFacts: browserFeeFacts(preparation, plan),
      };
    case "collateral-ctf-convert":
      // This path never synthesizes a held-share shortfall from collateral.
      return { kind: "unavailable", shortfall: "offered" };
    case "consolidation-required":
      return { kind: "consolidation-required", offeredCandidates };
    case "source-unavailable":
      return { kind: "unavailable", shortfall: plan.shortfall };
    default:
      return assertNever(plan);
  }
}

async function loadCollateralCandidates(
  preparation: PersistedCtfRangeOrderPreparation,
  scopeId: string,
  policy: BrowserRangeSourcePolicy,
): Promise<readonly Proof[]> {
  switch (policy) {
    case "fee-funded-only":
      return [];
    case "cash-funded-preferred":
      // Only a held-share Sell has a separate regular asset for its fee.
      return preparation.side === "Sell"
        ? getBoundedCanonicalRangeProofsForKeyset(preparation.mintUrl, {
            scopeId,
            unit: "msat",
            keysetId: preparation.receiveKeyset.id,
            asset: { kind: "regular" },
          })
        : [];
    default:
      return assertNever(policy);
  }
}

async function selectCanonicalRangeProofAmounts(
  input: { preparation: PersistedCtfRangeOrderPreparation; scopeId: string },
  amounts: readonly string[],
) {
  if (amounts.length < 1 || amounts.length > 256) {
    throw new Error("Proof amount selection limit is invalid");
  }
  const wanted = new Map<number, number>();
  for (const value of amounts) {
    const amount = Number(value);
    if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(amount)) {
      throw new Error("Proof amount selection is invalid");
    }
    wanted.set(amount, (wanted.get(amount) ?? 0) + 1);
  }
  const proofs = await getBoundedCanonicalRangeProofsForKeyset(input.preparation.mintUrl, {
    scopeId: input.scopeId,
    unit: "msat",
    keysetId: input.preparation.offerKeyset.id,
    asset: browserRangeSourceAsset(input.preparation),
  });
  const selected = proofs.filter((proof) => {
    const amount = Number(proof.amount);
    const remaining = wanted.get(amount) ?? 0;
    if (remaining < 1) return false;
    if (remaining === 1) wanted.delete(amount);
    else wanted.set(amount, remaining - 1);
    return true;
  });
  if (wanted.size > 0 || selected.length !== amounts.length) {
    throw new Error("Proof inventory changed after consolidation planning");
  }
  return selected;
}

function proofAmountInventory(proofs: readonly { amount: unknown }[]) {
  const counts = new Map<number, number>();
  for (const proof of proofs) {
    const amount = Number(proof.amount);
    if (!Number.isSafeInteger(amount) || amount < 1)
      throw new Error("Range proof amount is invalid");
    counts.set(amount, (counts.get(amount) ?? 0) + 1);
  }
  return [...counts]
    .sort(([left], [right]) => right - left)
    .map(([amount, count]) => ({ amount: String(amount), count }));
}

function assertNever(value: never): never {
  throw new Error(`Unsupported browser range source variant: ${String(value)}`);
}

function consolidationPlanMessage(kind: RangeSourcePlanRefusal): string {
  switch (kind) {
    case "insufficient":
      return "The wallet does not have enough exact funds for this order.";
    case "not-reducible":
      return "The wallet proofs cannot be reduced under the mint input limit.";
    case "round-limit":
      return "The wallet proof consolidation exceeded its safe round limit.";
    case "output-limit":
      return "The selected source exceeds the mint output limit.";
  }
}

export async function recoverBrowserCtfRangeOrders(input: {
  readonly mnemonic: string;
  readonly mintUrls: readonly string[];
}): Promise<{
  readonly recovered: number;
  readonly pending: readonly BrowserCtfRangeRecoveryPending[];
}> {
  const words = input.mnemonic.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return { recovered: 0, pending: [] };
  const seed = toSeed(words);
  const scopeId = browserWalletScopeIdFromMnemonic(input.mnemonic);
  if (scopeId === null) return { recovered: 0, pending: [] };
  const coordinator = createBrowserCtfRangeCoordinator(
    createAuthenticatedBrowserEngineClient(),
    input.mnemonic,
    input.mintUrls.some(isLoopbackMint),
  );
  let after: Parameters<BrowserCtfRangeOrderCoordinator["recoverPage"]>[0]["after"];
  let recovered = 0;
  const pending: BrowserCtfRangeRecoveryPending[] = [];
  let priorCursor = "";
  let refusalCode: number | null = null;
  try {
    do {
      const page = await coordinator.recoverPage({
        seed,
        limit: 64,
        ...(after === undefined ? {} : { after }),
      });
      recovered += page.recoveredOperationIds.length;
      pending.push(...page.pending);
      refusalCode ??= await persistRecoveryResults(scopeId, page);
      if (page.nextCursor === null) break;
      const cursor = JSON.stringify(page.nextCursor);
      if (cursor === priorCursor) throw new Error("Browser range recovery cursor did not advance.");
      priorCursor = cursor;
      after = page.nextCursor;
      await Promise.resolve();
    } while (after !== undefined);
  } finally {
    // One index read for the pass: each read is an engine presence
    // observation (ADR-034 "Engine privacy").
    if (refusalCode !== null) readBrowserRecoveryIndexAfterMintRefusal(scopeId, refusalCode);
  }
  return { recovered, pending };
}

export async function recoverBrowserCtfRangeOrder(input: {
  readonly mnemonic: string;
  readonly mintUrls: readonly string[];
  readonly clientOrderId: string;
}): Promise<{
  readonly recovered: number;
  readonly pending: readonly BrowserCtfRangeRecoveryPending[];
}> {
  const words = input.mnemonic.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return { recovered: 0, pending: [] };
  const seed = toSeed(words);
  const scopeId = browserWalletScopeIdFromMnemonic(input.mnemonic);
  if (scopeId === null) return { recovered: 0, pending: [] };
  const coordinator = createBrowserCtfRangeCoordinator(
    createAuthenticatedBrowserEngineClient(),
    input.mnemonic,
    input.mintUrls.some(isLoopbackMint),
  );
  const recovery = await coordinator.recoverClientOrder({
    seed,
    clientOrderId: input.clientOrderId,
  });
  const refusalCode = await persistRecoveryResults(scopeId, recovery);
  if (refusalCode !== null) readBrowserRecoveryIndexAfterMintRefusal(scopeId, refusalCode);
  return { recovered: recovery.recoveredOperationIds.length, pending: recovery.pending };
}

/**
 * A timed-out order can still settle. Recovery then terminalizes its journal,
 * so the uncertain-order and pending-recovery alerts no longer describe it.
 * Only the durable terminal journal authorizes this resolution.
 */
async function resolveRecoveredRangeMessages(
  scopeId: string,
  operationIds: readonly string[],
): Promise<void> {
  for (const operationId of operationIds) {
    const record = await readCtfRangePreparation(scopeId, operationId);
    if (record === null || !isTerminalCtfRangePreparation(record.lifecycleState)) continue;
    await resolveTerminalBrowserCtfRangeMessages({
      scopeId,
      operationId,
      resolvedAtMs: Date.now(),
    });
  }
}

/**
 * Persist the results of one recovery page. Return the mint code of the first
 * refusal that shows another client of the seed, or null. The caller reads the
 * recovery index once for the pass.
 */
async function persistRecoveryResults(
  scopeId: string,
  page: Omit<BrowserCtfRangeRecoveryPage, "nextCursor">,
): Promise<number | null> {
  for (const message of page.pending) await persistRecoveryPending(scopeId, message);
  // The automatic replay stopped. The funds alert shows the mint code, when
  // the mint refused, and a retry. It returns on every pass, also after the
  // user dismissed it.
  for (const halted of page.attention) {
    await raiseBrowserCtfRangeAttentionMessage({
      scopeId,
      operationId: halted.operationId,
      revision: halted.revision,
      code: "recovery-pending",
      kind: "funds",
      observedAtMs: Date.now(),
      ...mintErrorField(halted.mintError),
      retryable: true,
    });
  }
  const evidence = page.refused.filter(({ mintError }) => seedUsedElsewhere(mintError));
  // A released order is a definitive outcome. No funds recovery is left.
  for (const released of page.refused) {
    await persistRangeMessages({
      scopeId,
      operationId: released.operationId,
      revision: released.revision,
      code: "order-attempt-ended",
      observedAtMs: Date.now(),
      includeRecovery: false,
      fundsReleased: true,
      ...mintErrorField(released.mintError),
    });
  }
  await resolveRecoveredRangeMessages(scopeId, page.recoveredOperationIds);
  return evidence[0]?.mintError?.code ?? null;
}

async function persistRecoveryPending(
  scopeId: string,
  pending: BrowserCtfRangeRecoveryPending,
): Promise<void> {
  switch (pending.code) {
    // Recovery keeps retrying this operation. A durable funds message would
    // report the protocol's normal pre-expiry refund wait, or a scheduled
    // retry, as a failure.
    case "awaiting-authorization-expiry":
    case "awaiting-mint-retry":
    case "awaiting-order-confirmation":
    case "awaiting-settlement-result":
      return;
    default:
      await persistRangeMessages({
        scopeId,
        operationId: pending.operationId,
        revision: pending.revision,
        code: pending.code,
        observedAtMs: Date.now(),
        ...mintErrorField(pending.mintError ?? null),
      });
  }
}

// The mint refused reused outputs or spent inputs: another client used the
// seed. These are the refusals after which the browser reads the index (ADR-033).
function seedUsedElsewhere(mintError: BrowserCtfRangeMintError | null | undefined): boolean {
  return mintError != null && RECOVERY_INDEX_READ_MINT_REFUSAL_CODES.has(mintError.code);
}

/** The order was not submitted. A PENDING restored proof has its own message. */
function counterReadinessError(error: unknown): BrowserCtfRangeOrderError {
  return new BrowserCtfRangeOrderError(
    "source-preparation-failed",
    error instanceof WalletKeysetCounterPendingError
      ? i18n.t("trade.walletFundsPendingAtMint")
      : "The wallet could not finish preparing this order. No order was submitted. Please try again.",
  );
}

function mintErrorField(mintError: BrowserCtfRangeMintError | null): {
  mintError?: BrowserCtfRangeMintError;
} {
  return mintError === null ? {} : { mintError };
}

/** Only an accepted user cancellation suppresses a local-refusal alert. */
function stoppedByUser(error: unknown, lifecycleState: CtfRangeOrderPreparationLifecycle): boolean {
  return (
    error instanceof BrowserCtfRangeOrderError &&
    error.stopCause === "user-cancelled" &&
    isLocalCtfRangeOrderRefusal(lifecycleState)
  );
}

async function persistRangeMessages(input: {
  scopeId: string;
  operationId: string;
  revision: number;
  code: BrowserCtfRangeOrderErrorCode;
  observedAtMs: number;
  includeRecovery?: boolean;
  mintError?: BrowserCtfRangeMintError;
  fundsReleased?: true;
}): Promise<void> {
  const { includeRecovery, mintError, fundsReleased, ...message } = input;
  const kind = orderFailureCode(message.code) ? "order" : "funds";
  await recordBrowserCtfRangeMessage({
    ...message,
    kind,
    ...(mintError === undefined ? {} : { mintError }),
    ...(fundsReleased === undefined ? {} : { fundsReleased }),
  });
  if (kind === "order" && includeRecovery !== false) {
    await recordBrowserCtfRangeMessage({ ...message, code: "recovery-pending", kind: "funds" });
  }
}

function orderFailureCode(code: BrowserCtfRangeOrderErrorCode): boolean {
  return /^(order|numeric|settlement-capability)-/.test(code) || ORDER_FAILURE_CODES.has(code);
}

function throwScorePreflightError(error: unknown): never {
  if (error instanceof ParticipationScoreConsentChangedError) throw error;
  if (error instanceof TradingFeePaymentError) throw error;
  if (error instanceof Error && error.message.includes(NO_NOSTR_SIGNER_ERROR)) throw error;
  if (
    error instanceof BrowserParticipationScoreConsolidationRequiredError ||
    error instanceof WalletOperationTooLargeError
  )
    throw new Error(i18n.t("deposit.tooManyProofsFixed"), { cause: error });
  // Delivery and SDK validation errors can contain private diagnostic text.
  throw new TradingFeePaymentError("feePaymentUnknown", { cause: error });
}

function createBrowserCtfRangeCoordinator(
  engine: ReturnType<typeof createAuthenticatedBrowserEngineClient>,
  mnemonic: string,
  allowInsecureLoopbackHttp: boolean,
  onScoreTopUpRequired?: BrowserCtfRangeOrderSubmission["onScoreTopUpRequired"],
  reviewedPurchaseScore?: number,
): BrowserCtfRangeOrderCoordinator {
  return new BrowserCtfRangeOrderCoordinator({
    wallet: (mintUrl) => getWalletForMnemonicUnit(mintUrl, "msat", mnemonic),
    engine,
    sourceOutputCheck: {
      mint: browserSeedCounterRestoreClient,
      skipSignedCounters: (keyset, skip) => {
        const scopeId = browserWalletScopeIdFromMnemonic(mnemonic);
        if (scopeId === null) throw new Error("The wallet profile is unavailable.");
        return skipSignedBrowserCounters(scopeId, keyset.canonicalMintUrl)(keyset, skip);
      },
    },
    allowInsecureLoopbackHttp,
    recoverySchedule: sharedBrowserCtfRangeRecoverySchedule(),
    // The coordinator holds the profile lock and the custody scope here. The
    // advance admits no proof, so it needs neither again.
    recoverOutputCounters: async ({ mintUrl, keysets, fromCounters }) => {
      const scopeId = browserWalletScopeIdFromMnemonic(mnemonic);
      if (scopeId === null) throw new Error("The wallet profile is unavailable.");
      for (const keyset of keysets) {
        const plannedFromCounter = fromCounters[keyset.id];
        await advanceWalletKeysetCounterPastMint({
          scopeId,
          mintUrl,
          unit: "msat",
          keyset,
          ...conditionalCounterAsset(keyset),
          ...(plannedFromCounter === undefined ? {} : { plannedFromCounter }),
        });
      }
    },
    beforeCreateCapability: async ({ mintUrl, requiredScore, deposit }) => {
      while (true) {
        const score = await ensureParticipationScoreForNextMatch({
          mintUrl,
          requiredScore,
          deposit,
          reviewedPurchaseScore,
        }).catch(throwScorePreflightError);
        switch (score.kind) {
          case "disabled":
          case "sufficient":
          case "paid":
            return;
          case "needs-regular-top-up":
            break;
          default:
            throw new TradingFeePaymentError("feePaymentUnknown");
        }
        if (onScoreTopUpRequired === undefined) {
          throw new BrowserCtfRangeScoreTopUpRequiredError({
            requiredSats: score.requiredSats,
            balanceSats: score.balanceSats,
            recoveryStatus: score.recoveryStatus,
          });
        }
        await onScoreTopUpRequired({
          requiredSats: score.requiredSats,
          balanceSats: score.balanceSats,
          recoveryStatus: score.recoveryStatus,
        });
      }
    },
  });
}

/**
 * Check every output of a new order with the mint before the order reserves
 * its counters (ADR-037 reused-output amendment, decision 14). Another client
 * of this seed can already have signed outputs at these counters: a reused
 * pool output rejects the settlement group and charges the reused-output
 * penalty. A hit moves the counter past the signed outputs and keeps a
 * deferral marker. When the check cannot finish, nothing is reserved or submitted.
 */
async function reserveCheckedRangePreparation(
  scopeId: string,
  preparation: PersistedCtfRangeOrderPreparationV2,
  intent: CtfRangePreparationIntent,
  seed: Uint8Array,
  roll?: BrowserCtfRangeOrderSubmission["roll"],
): ReturnType<typeof reserveCheckedBrowserCtfRangePreparation> {
  try {
    const counterStore = new BrowserWalletCounterDexieStore({
      database: db,
      scopeId,
      isCurrentProfile: () => activeBrowserWalletScopeId() === scopeId,
    });
    if (roll) {
      const reserve = counterStore.reserveCtfPreparationInContext.bind(counterStore);
      counterStore.reserveCtfPreparationInContext = (input) =>
        reserveRollOrder(roll.row, () => reserve(input));
    }
    return await reserveCheckedBrowserCtfRangePreparation({
      counterStore,
      preparation,
      intent,
      seed,
      mint: browserSeedCounterRestoreClient(preparation.mintUrl),
      createdAtMs: Date.now(),
      skipSignedCounters: skipSignedBrowserCounters(scopeId, preparation.mintUrl),
    });
  } catch (error) {
    if (
      error instanceof CtfRangeOrderOutputCheckError ||
      error instanceof WalletKeysetCounterReadinessError
    ) {
      throw new BrowserCtfRangeOrderError(
        "source-preparation-failed",
        BROWSER_ORDER_OUTPUT_CHECK_FAILED_MESSAGE,
      );
    }
    throw error;
  }
}

/**
 * Move one order keyset past outputs that another client of this seed signed.
 * The checked range starts the deferral, so a later pass admits the skipped
 * outputs (ADR-033). It admits no proof, so it can run while the caller holds
 * the profile lock and the custody scope.
 */
function skipSignedBrowserCounters(
  scopeId: string,
  mintUrl: string,
): (
  keyset: PersistedCtfRangeOrderPreparation["offerKeyset"],
  skip: SeedCounterSkip,
) => Promise<void> {
  return (keyset, skip) =>
    advanceWalletKeysetCounterPastSignedOutputs({
      scopeId,
      mintUrl,
      unit: "msat",
      keyset,
      ...conditionalCounterAsset(keyset),
      fromCounter: skip.fromCounter,
      lastSignedCounter: skip.lastSignedCounter,
      nextCounter: skip.nextCounter,
    });
}

function isLoopbackMint(mintUrl: string): boolean {
  const hostname = new URL(mintUrl).hostname;
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
}

export function loadCachedMintMetadata(input: { mintUrl: string; conditionId: string }) {
  const key = `${new URL(input.mintUrl).toString()}\0${input.conditionId}`;
  const nowMs = Date.now();
  const cached = mintMetadataCache.get(key);
  if (cached && cached.expiresAtMs > nowMs) {
    mintMetadataCache.delete(key);
    mintMetadataCache.set(key, cached);
    return cached.value;
  }
  if (cached) mintMetadataCache.delete(key);
  const value = loadCtfRangeMintMetadata({
    ...input,
    mint: new CashuMint(input.mintUrl) as unknown as CtfRangeMintMetadataClient,
    observedAt: Math.floor(nowMs / 1_000),
    allowInsecureLoopbackHttp: isLoopbackMint(input.mintUrl),
  }).catch((error: unknown) => {
    if (mintMetadataCache.get(key)?.value === value) mintMetadataCache.delete(key);
    throw error;
  });
  mintMetadataCache.set(key, { expiresAtMs: nowMs + MINT_METADATA_CACHE_TTL_MS, value });
  while (mintMetadataCache.size > MINT_METADATA_CACHE_LIMIT) {
    const oldest = mintMetadataCache.keys().next().value;
    if (oldest === undefined) break;
    mintMetadataCache.delete(oldest);
  }
  return value;
}
