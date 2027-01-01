import { planCounters } from "./browserSeedCounterGuard";
import { wakeOnUnfinished } from "./browserCtfRangeOrderRecoveryWake";
import { refreshPlanKeyset } from "./browserMintKeysetPin";
import { selectMeltInputs } from "@bitcaster/client-sdk/walletProofSelection";
import Dexie from "dexie";
import { type SpeculativeCounterTranscript } from "@bitcaster/client-sdk/speculativeCounterTranscript";
import {
  BrowserWalletCounterDexieStore,
  BrowserWalletCounterSnapshotConflictError,
} from "../stores/browser-wallet-counter-db";
import { createUncachedWalletForSeedUnit } from "../stores/wallet";
import {
  Amount,
  type MeltPreview,
  type OperationCounters,
  type MeltQuoteBaseResponse,
  type MeltQuoteOnchainResponse,
  type MeltQuoteResponse,
  type OutputDataLike,
  type Proof,
  type ProofState,
  type SerializedBlindedSignature,
} from "@cashu/cashu-ts";
import {
  decodeDurableWalletMeltFailureAnswer,
  DurableWalletMeltForeignQuoteError,
  DurableWalletMeltUnsettledError,
  runDurableWalletMeltOperation,
  runDurableWalletOnchainMeltOperation,
  type DurableWalletMeltExecutionInput,
  type DurableWalletMeltRequestOptions,
  type DurableWalletMeltUnpaidReason,
} from "@bitcaster/client-sdk/durableWalletMelt";
import { checkOnchainMeltQuote } from "@bitcaster/client-sdk/onchainWithdrawalInput";
import {
  assertDurableCustodyMintOperationAuthority,
  prepareDurableCustodyMintOperationAuthority,
  prepareDurableCustodyVerifiedMintResult,
  readDurableCustodyVerifiedMintResult,
  stageDurableCustodyPreparedMintResult,
} from "@bitcaster/client-sdk/durableCustodyMintResult";
import {
  prepareDurableCustodyExactArtifact,
  deriveDurableCustodyArtifactFingerprint,
  deriveDurableCustodyProofId,
  type DurableCustodyOwnerAuthorization,
  type DurableCustodyRecord,
} from "@bitcaster/client-sdk/durableCustody";
import {
  createDurableCustodyProofOperation,
  bindNewDurableCustodyProofOperation,
} from "@bitcaster/client-sdk/durableCustodyProofOperationRecord";
import {
  requireDurableWalletOperationFromCustody,
  serializeDurableWalletMeltOperation,
  serializeDurableWalletProof,
  toDurableCustodyProofOperationInput,
  type DurableWalletMeltOperation,
} from "@bitcaster/client-sdk/durableWalletOperation";
import {
  decodeDurableCustodyProofMaterialRecord,
  deserializeDurableCustodyProofArtifact,
} from "@bitcaster/client-sdk/durableCustodyProofMaterial";
import { browserCustodyOperationId, browserWalletScope } from "./browserCtfRangeOrderSource";
import { withWalletProfileLock } from "./walletProfileLock";
import {
  BrowserDurableCustodyAdapter,
  createBrowserCustodyProofRow,
} from "../stores/durable-custody-db";
import { assertNewWalletOperationFits } from "@bitcaster/client-sdk/walletOperationSize";
import { localizedWalletOperationRefusal } from "./walletOperationRefusal";
import { recordLightningWithdrawalActivity } from "./withdrawalActivity";
import type { ActivityDisplayItem, ActivityStatus } from "@/types/portfolio";
import { WalletInputFeeChangedError, WalletUserError } from "./walletOperationError";
import { db, type BitcasterDB, type StoredProof } from "../stores/proof-db";

const SCOPE_LEASE_MS = 10 * 60 * 1_000;
const RECOVERY_PAGE_LIMIT = 64;
const PRODUCT_MSAT_ERROR = "browser wallet melt requires msat";
const WALLET_MELT_OPERATION_PREFIX = "wallet-melt:";

type BrowserMeltOperationSnapshot = NonNullable<
  Awaited<ReturnType<BrowserDurableCustodyAdapter["readOperationSnapshot"]>>
>;

/** The quote and request of one melt. */
interface BrowserMeltPlan {
  readonly method: DurableWalletMeltOperation["preview"]["method"];
  readonly quote: { readonly quote: string; readonly amount: Amount };
  /** The fee bound of the proof selection. */
  readonly feeReserve: Amount;
  /** NUT-30 `fee_index` of an on-chain melt. */
  readonly feeIndex: number | undefined;
  /** The paid BOLT11 invoice for the activity row. */
  readonly invoice: string | null;
}

type BrowserMeltRunInput = Omit<BrowserDurableWalletMeltInput, "quote"> & {
  readonly plan: BrowserMeltPlan;
};

interface BrowserMeltProtocolInput {
  readonly input: BrowserMeltRunInput;
  readonly scope: ReturnType<typeof browserWalletScope>;
  readonly adapter: BrowserDurableCustodyAdapter;
  readonly owner: DurableCustodyOwnerAuthorization;
  readonly now: () => number;
  readonly snapshot: BrowserMeltOperationSnapshot;
  readonly operation: DurableWalletMeltOperation;
}

export interface BrowserDurableWalletMeltWallet {
  ensureOperableKeysets?(ids: string[]): Promise<void>;
  getFeesForProofs(proofs: Proof[]): Amount;
  selectProofsToSend(
    proofs: Proof[],
    amountToSend: Amount,
    includeFees: boolean,
  ): { readonly send: Proof[] };
  prepareMelt(
    method: string,
    quote: Pick<MeltQuoteResponse, "quote" | "amount">,
    proofs: Proof[],
    config?: { keysetId: string; onCountersReserved: (range: OperationCounters) => void },
  ): Promise<MeltPreview<Pick<MeltQuoteResponse, "quote" | "amount">>>;
  /** `options` are the saved request options, for example the NUT-30 `fee_index`. */
  completeMelt(
    preview: MeltPreview<Pick<MeltQuoteResponse, "quote">>,
    privkey?: undefined,
    options?: DurableWalletMeltRequestOptions,
  ): Promise<{ quote: { quote: string; state: string; outpoint?: unknown }; change: Proof[] }>;
  /** For the method `onchain`, the answer has the NUT-30 `outpoint`. */
  checkMeltQuote(
    method: string,
    quote: string,
  ): Promise<
    Pick<MeltQuoteBaseResponse, "quote" | "state"> & {
      change?: SerializedBlindedSignature[];
      outpoint?: unknown;
    }
  >;
  createMeltChangeProofs(
    outputData: OutputDataLike[],
    changeSigs: SerializedBlindedSignature[],
  ): Proof[];
  checkProofsStates(proofs: Array<Pick<Proof, "id" | "secret">>): Promise<readonly ProofState[]>;
  getKeyset(keysetId?: string): {
    id: string;
    unit: string;
    keys: Readonly<Record<string, string>>;
    fee: number;
    expiry?: number;
    conditional?: unknown;
    verify(): boolean;
  };
}

export interface BrowserDurableWalletMeltContext {
  readonly seed: Uint8Array;
  readonly database?: BitcasterDB;
  readonly now?: () => number;
  readonly randomId?: () => string;
  readonly lockManager?: Pick<LockManager, "request">;
  readonly injectFault?: "before-commit" | "after-commit";
  readonly injectFaultPhase?: "stage" | "apply";
  readonly observePrepared?: (operation: DurableWalletMeltOperation) => Promise<void>;
  readonly injectPreparationFault?: (
    phase: "counter-written" | "journal-bound" | "after-commit",
  ) => void;
  requireCapturedProfile(): void;
}

export interface BrowserDurableWalletMeltInput {
  readonly quote: MeltQuoteResponse;
  readonly shownInputFeeMsat?: number;
  readonly mintUrl: string;
  readonly proofs: readonly Proof[];
  readonly wallet: BrowserDurableWalletMeltWallet;
  readonly context: BrowserDurableWalletMeltContext;
  /** Called when a status read finds the open payment pending. */
  readonly onPending?: () => void;
}

export type BrowserDurableWalletMeltResult =
  | { readonly paid: true; readonly change: readonly Proof[] }
  | {
      readonly paid: false;
      readonly unpaidReason: DurableWalletMeltUnpaidReason;
      readonly change: readonly [];
    };

/** An on-chain withdrawal checked by `checkOnchainMeltQuote` before it is stored. */
export interface BrowserDurableWalletOnchainMeltInput extends Omit<
  BrowserDurableWalletMeltInput,
  "quote"
> {
  readonly quote: MeltQuoteOnchainResponse;
  readonly address: string;
  readonly amountMsat: number;
  readonly feeIndex: number;
  /** The fee reserve that the user saw before the confirmation. */
  readonly shownFeeReserveMsat: number;
}

/**
 * An on-chain melt can wait hours for its confirmations. A pending result
 * keeps the reservation. `outpoint` is `txid:vout` once the mint broadcasts.
 */
export type BrowserDurableWalletOnchainMeltResult =
  | { readonly state: "paid"; readonly change: readonly Proof[] }
  | { readonly state: "unpaid"; readonly unpaidReason: DurableWalletMeltUnpaidReason }
  | { readonly state: "pending"; readonly outpoint: string | null };

export async function meltBrowserDurableWallet(
  input: BrowserDurableWalletMeltInput,
): Promise<BrowserDurableWalletMeltResult> {
  if (input.quote.unit !== "msat") throw new Error(PRODUCT_MSAT_ERROR);
  const { quote, ...rest } = input;
  const result = await runBrowserMelt({
    ...rest,
    plan: {
      method: "bolt11",
      quote: { quote: quote.quote, amount: Amount.from(quote.amount) },
      feeReserve: Amount.from(quote.fee_reserve),
      feeIndex: undefined,
      invoice: quote.request,
    },
  });
  switch (result.state) {
    case "paid":
      return { paid: true, change: result.change };
    case "unpaid":
      return { paid: false, unpaidReason: result.unpaidReason, change: [] };
    case "pending":
      // The BOLT11 runner reports a pending payment as unsettled.
      throw new DurableWalletMeltUnsettledError("wallet melt remains pending");
    default:
      return assertNever(result);
  }
}

/**
 * Store and send one NUT-30 on-chain melt. The operation stores the quote ID
 * and `fee_index` that `checkOnchainMeltQuote` accepted, and the proof
 * selection covers the fee reserve that the user saw.
 */
export async function meltBrowserDurableWalletOnchain(
  input: BrowserDurableWalletOnchainMeltInput,
): Promise<BrowserDurableWalletOnchainMeltResult> {
  const { quote, address, amountMsat, feeIndex, shownFeeReserveMsat, ...rest } = input;
  const checked = checkOnchainMeltQuote(quote, { address, amountMsat, feeIndex });
  if (checked.feeReserveMsat !== shownFeeReserveMsat) {
    throw new Error("browser wallet melt fee reserve differs from the shown fee");
  }
  return runBrowserMelt({
    ...rest,
    plan: {
      method: "onchain",
      quote: { quote: quote.quote, amount: Amount.from(amountMsat) },
      feeReserve: Amount.from(checked.feeReserveMsat),
      feeIndex: checked.feeIndex,
      invoice: null,
    },
  });
}

/**
 * Read the stored on-chain melt of this quote again, after the user confirmed
 * it. This never stores a new melt: a released melt stays released.
 */
export async function checkBrowserDurableWalletOnchainMelt(input: {
  readonly mintUrl: string;
  readonly quote: Pick<MeltQuoteOnchainResponse, "quote" | "amount">;
  readonly wallet: BrowserDurableWalletMeltWallet;
  readonly context: BrowserDurableWalletMeltContext;
}): Promise<BrowserDurableWalletOnchainMeltResult> {
  const scope = browserWalletScope(input.context.seed);
  const adapter = new BrowserDurableCustodyAdapter(input.context.database ?? db);
  return withMeltOwner(input.context, scope, adapter, async (owner, now) => {
    input.context.requireCapturedProfile();
    const snapshot = await latestMeltAttempt(
      adapter,
      scope,
      meltOperationKey(input.mintUrl, input.quote),
    );
    const operation = meltOperationFromSnapshot(snapshot.record, snapshot.artifacts);
    if (operation.preview.method !== "onchain") {
      throw new Error("browser wallet melt is not on-chain");
    }
    return pendingOnFailure(() =>
      runMeltProtocolWithSnapshot(
        {
          input: {
            mintUrl: operation.mintUrl,
            proofs: [],
            wallet: input.wallet,
            context: input.context,
            plan: persistedMeltPlan(operation),
          },
          scope,
          adapter,
          owner,
          now,
          snapshot,
          operation,
        },
        "recover",
      ),
    );
  });
}

async function runBrowserMelt(
  input: BrowserMeltRunInput,
): Promise<BrowserDurableWalletOnchainMeltResult> {
  input = {
    ...input,
    context: Object.create(input.context, { seed: { value: input.context.seed.slice() } }),
  };
  const scope = browserWalletScope(input.context.seed);
  const adapter = new BrowserDurableCustodyAdapter(input.context.database ?? db);
  const attempt = withMeltOwner(input.context, scope, adapter, (owner, now) =>
    runMeltWithOwner(input, scope, adapter, owner, now),
  );
  return wakeOnUnfinished(scope.scopeId, attempt, (result) => result.state === "pending");
}

/** Run `action` as the custody owner of the scope, inside the wallet profile lock. */
async function withMeltOwner<T>(
  context: BrowserDurableWalletMeltContext,
  scope: ReturnType<typeof browserWalletScope>,
  adapter: BrowserDurableCustodyAdapter,
  action: (owner: DurableCustodyOwnerAuthorization, now: () => number) => Promise<T>,
): Promise<T> {
  const now = context.now ?? Date.now;
  const randomId = context.randomId ?? (() => crypto.randomUUID());
  return withWalletProfileLock(
    scope.scopeId,
    async () => {
      const owner = await claimOwner(adapter, scope, now, randomId);
      let actionFailed = false;
      try {
        return await action(owner, now);
      } catch (error) {
        actionFailed = true;
        throw error;
      } finally {
        try {
          await adapter.releaseScope(scope, { ...owner, observedAtMs: now() });
        } catch (error) {
          // The melt result is final. A lease that is not released expires.
          // An error here would read as a payment that never started.
          if (!actionFailed) console.warn("[melt] owner lease was not released", error);
        }
      }
    },
    context.lockManager,
  );
}

/**
 * Run a step after which a persisted melt can exist. Recovery can send its
 * saved request until the quote reads unpaid, so a failure here is a pending
 * payment, not one that never started. A foreign mint answer stays a refusal.
 */
async function pendingOnFailure<T>(step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    if (
      error instanceof DurableWalletMeltUnsettledError ||
      error instanceof DurableWalletMeltForeignQuoteError
    ) {
      throw error;
    }
    throw new DurableWalletMeltUnsettledError(
      error instanceof Error ? error.message : "wallet melt remains pending",
      { cause: error },
    );
  }
}

/**
 * True while the wallet holds a melt without a final result: its operation is
 * persisted before mint I/O and ends only when recovery reads it paid or
 * unpaid. The query reads durable state, so it is the same after a reload.
 */
export async function hasBrowserWalletMeltInProgress(
  scopeId: string,
  database: BitcasterDB = db,
): Promise<boolean> {
  const inProgress = await database.custodyOperations
    .where("[scopeId+operationState]")
    .anyOf([
      [scopeId, "dispatch-intent"],
      [scopeId, "transport-attempted"],
    ])
    .filter((row) =>
      row.record.operation.retainedOperationKey.startsWith(WALLET_MELT_OPERATION_PREFIX),
    )
    .first();
  return inProgress !== undefined;
}

const withdrawalStatus = {
  "dispatch-intent": "pending",
  "transport-attempted": "pending",
  reconciled: "completed",
  aborted: "Failed",
} as const satisfies Record<DurableCustodyRecord["operation"]["state"], ActivityStatus>;

/** Read the saved quote amount, excluding reserved fees and change. */
export async function readOnchainWithdrawals(
  database: BitcasterDB,
  scopeId: string,
): Promise<ActivityDisplayItem[]> {
  const rows = await database.custodyOperations
    .where("[scopeId+operationId]")
    .between([scopeId, Dexie.minKey], [scopeId, Dexie.maxKey])
    .filter(({ record }) => record?.operation?.exactRequest?.path === "/v1/melt/onchain")
    .toArray();
  const authorities = await database.custodyArtifacts.bulkGet(
    rows.map(({ operationId, record }) => [
      scopeId,
      operationId,
      record.operation.privateMaterial.exactPrivateMaterial.artifactId,
    ]),
  );
  const items: ActivityDisplayItem[] = [];
  rows.forEach(({ record }, index) => {
    const authority = authorities[index];
    if (!authority || record.scope.scopeKind !== "wallet" || record.scope.scopeId !== scopeId)
      return;
    try {
      const melt = meltOperationFromSnapshot(record, [authority]);
      if (melt.preview.method !== "onchain") return;
      items.push({
        id: `onchain-withdrawal:${melt.operationId}`,
        walletId: record.scope.walletId,
        type: "withdrawal",
        onchain: true,
        amountSubunits: Number(melt.preview.quote.amount),
        baseAsset: "sat",
        // The melt journal has no timestamp.
        date: "",
        status: withdrawalStatus[record.operation.state],
        txId: null,
        lightningInvoice: null,
      });
    } catch {
      // A damaged authority must not hide other payments.
    }
  });
  return items;
}

/** The next recovery pass after a melt without a final result. */
const WALLET_MELT_RECOVERY_RETRY_MS = 15_000;
/** An on-chain melt waits for blocks, about 10 minutes each. Its reads can be rare. */
const ONCHAIN_MELT_RECOVERY_RETRY_MS = 120_000;

/**
 * The delay of the next recovery pass, or null when no melt waits. An on-chain
 * melt that waits for confirmations is read less often. The open withdrawal
 * view reads it every 30 seconds.
 */
export function walletMeltRecoveryDelayMs(result: {
  readonly pending: number;
  readonly waitingOnchain: number;
}): number | null {
  if (result.pending > 0) return WALLET_MELT_RECOVERY_RETRY_MS;
  return result.waitingOnchain > 0 ? ONCHAIN_MELT_RECOVERY_RETRY_MS : null;
}

/**
 * Resume one bounded page of persisted wallet melts after a reload.
 * `pending` counts melts without a final result. `waitingOnchain` counts the
 * on-chain melts that the mint reports PENDING.
 */
export async function recoverBrowserDurableWalletMeltsInPass(input: {
  readonly walletForMint: (
    mintUrl: string,
    unit: "msat",
  ) => Promise<BrowserDurableWalletMeltWallet>;
  readonly context: BrowserDurableWalletMeltContext;
  readonly cursor?: string | null;
}): Promise<{
  pending: number;
  waitingOnchain: number;
  hasMore: boolean;
  nextCursor: string | null;
}> {
  const scope = browserWalletScope(input.context.seed);
  const adapter = new BrowserDurableCustodyAdapter(input.context.database ?? db);
  const now = input.context.now ?? Date.now;
  const randomId = input.context.randomId ?? (() => crypto.randomUUID());
  const page = await adapter.listRecoverablePage({
    scope,
    cursor: input.cursor ?? null,
    limit: RECOVERY_PAGE_LIMIT,
  });
  let pending = 0;
  let waitingOnchain = 0;
  await withWalletProfileLock(
    scope.scopeId,
    async () => {
      const owner = await claimOwner(adapter, scope, now, randomId);
      let actionFailed = false;
      try {
        for (const record of page.records) {
          try {
            if (!record.operation.retainedOperationKey.startsWith(WALLET_MELT_OPERATION_PREFIX)) {
              continue;
            }
            const snapshot = await adapter.readOperationSnapshot(
              scope,
              record.operation.operationId,
            );
            if (snapshot === null) throw new Error("browser wallet melt operation is missing");
            const operation = meltOperationFromSnapshot(snapshot.record, snapshot.artifacts);
            const wallet = await input.walletForMint(operation.mintUrl, "msat");
            input.context.requireCapturedProfile();
            const result = await runMeltProtocolWithSnapshot(
              {
                input: {
                  mintUrl: operation.mintUrl,
                  proofs: [],
                  wallet,
                  context: input.context,
                  plan: persistedMeltPlan(operation),
                },
                scope,
                adapter,
                owner,
                now,
                snapshot,
                operation,
              },
              "recover",
            );
            input.context.requireCapturedProfile();
            // An on-chain payment that waits for its confirmations is read again later.
            if (result.state === "pending") waitingOnchain += 1;
          } catch {
            pending += 1;
          }
        }
      } catch (error) {
        actionFailed = true;
        throw error;
      } finally {
        try {
          await adapter.releaseScope(scope, { ...owner, observedAtMs: now() });
        } catch (error) {
          if (!actionFailed) throw error;
        }
      }
    },
    input.context.lockManager,
  );
  return {
    pending,
    waitingOnchain,
    hasMore: page.nextCursor !== null,
    nextCursor: page.nextCursor,
  };
}

async function runMeltWithOwner(
  input: BrowserMeltRunInput,
  scope: ReturnType<typeof browserWalletScope>,
  adapter: BrowserDurableCustodyAdapter,
  owner: DurableCustodyOwnerAuthorization,
  now: () => number,
): Promise<BrowserDurableWalletOnchainMeltResult> {
  input.context.requireCapturedProfile();
  const operationKey = meltOperationKey(input.mintUrl, input.plan.quote);
  let operationId = operationKey;
  let snapshot = await pendingOnFailure(() => readMeltSnapshot(adapter, scope, operationId));
  if (snapshot?.record.operation.state === "aborted") {
    const nextAttempt = await pendingOnFailure(() =>
      selectMeltAttempt(adapter, scope, operationKey),
    );
    operationId = nextAttempt.operationId;
    snapshot = nextAttempt.snapshot;
  }
  let recover = snapshot !== null;

  if (snapshot === null) {
    const database = input.context.database ?? db;
    const proofs = await canonicalMeltProofs(adapter, scope, input);
    await input.wallet.ensureOperableKeysets?.(proofs.map((p) => p.id));
    const canonicalProofs = selectMeltProofs(input, proofs);
    const hasChange =
      canonicalProofs.reduce((sum, proof) => sum + Amount.from(proof.amount).toBigInt(), 0n) >
      input.plan.quote.amount.toBigInt();
    if (hasChange)
      await refreshPlanKeyset(input.wallet, scope.scopeId, {
        profileLockHeld: true,
        custodyOwner: owner,
      });
    const selected = input.wallet.getKeyset();
    const pinned = {
      id: selected.id,
      unit: selected.unit,
      fee: selected.fee,
      expiry: selected.expiry,
      conditional: selected.conditional,
      keys: { ...selected.keys },
    };
    if (
      hasChange &&
      (!/^01[0-9a-f]{64}$/.test(pinned.id) ||
        pinned.unit !== "msat" ||
        pinned.conditional !== undefined ||
        !selected.verify())
    )
      throw new Error("browser wallet melt output keyset is invalid");
    const counters = new BrowserWalletCounterDexieStore({
      database,
      scopeId: scope.scopeId,
      isCurrentProfile: () => {
        input.context.requireCapturedProfile();
        return true;
      },
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const context = { mintUrl: input.mintUrl, unit: "msat" };
      const transcript = hasChange
        ? await planCounters(input.context.seed, counters, context, pinned)
        : null;
      const wallet =
        transcript === null
          ? input.wallet
          : await createUncachedWalletForSeedUnit({
              mintUrl: input.mintUrl,
              unit: "msat",
              seed: input.context.seed,
              scopeId: scope.scopeId,
              database,
              requireCapturedProfile: input.context.requireCapturedProfile,
              counterSource: transcript.counterSource,
            });
      if (transcript !== null) {
        const keyset = wallet.getKeyset(pinned.id);
        if (
          keyset.id !== pinned.id ||
          keyset.unit !== pinned.unit ||
          keyset.fee !== pinned.fee ||
          keyset.expiry !== pinned.expiry ||
          keyset.conditional !== undefined ||
          !keyset.verify() ||
          JSON.stringify(Object.entries(keyset.keys).sort()) !==
            JSON.stringify(Object.entries(pinned.keys).sort())
        )
          throw new Error("browser wallet melt pinned keyset changed");
      }
      let callbacks = 0;
      let reserved: OperationCounters | undefined;
      await wallet.ensureOperableKeysets?.(canonicalProofs.map(({ id }) => id));
      const preview = await wallet.prepareMelt(
        input.plan.method,
        input.plan.quote,
        canonicalProofs,
        {
          keysetId: pinned.id,
          onCountersReserved: (range) => {
            callbacks += 1;
            reserved = range;
          },
        },
      );
      const allocations = transcript?.allocations() ?? [];
      const allocation = allocations[0];
      if (
        transcript === null
          ? callbacks !== 0 || preview.outputData.length !== 0
          : callbacks !== 1 ||
            allocations.length !== 1 ||
            !allocation ||
            !reserved ||
            allocation.keysetId !== pinned.id ||
            reserved.keysetId !== pinned.id ||
            reserved.start !== allocation.start ||
            reserved.count !== allocation.count ||
            reserved.next !== allocation.start + allocation.count ||
            allocation.count !== preview.outputData.length ||
            preview.outputData.length === 0 ||
            preview.outputData.some(
              (output) =>
                output.blindedMessage.id !== pinned.id ||
                Amount.from(output.blindedMessage.amount).toBigInt() !== 0n,
            )
      )
        throw new Error("browser wallet melt change counter transcript conflicts");
      input.context.requireCapturedProfile();
      const operation = serializeDurableWalletMeltOperation({
        operationId,
        mintUrl: input.mintUrl,
        unit: "msat",
        preview,
        ...(input.plan.feeIndex === undefined ? {} : { feeIndex: input.plan.feeIndex }),
      });
      const binding = createMeltBinding(scope, operation, wallet, input.plan.feeReserve);
      await input.context.observePrepared?.(structuredClone(operation));
      input.context.requireCapturedProfile();
      try {
        const selected = await persistMeltPreparation({
          input,
          scope,
          adapter,
          owner,
          now,
          operation,
          binding,
          counters,
          transcript,
          canonicalProofs,
        });
        input.context.injectPreparationFault?.("after-commit");
        snapshot = selected.snapshot;
        recover = selected.recovered;
        break;
      } catch (error) {
        input.context.requireCapturedProfile();
        const saved = await pendingOnFailure(async () => {
          const read = await readMeltSnapshot(adapter, scope, operationId);
          if (read !== null) assertSavedMeltSelection(read, operation);
          return read;
        });
        if (saved !== null) {
          snapshot = saved;
          recover = true;
          break;
        }
        if (!(error instanceof BrowserWalletCounterSnapshotConflictError) || attempt === 2)
          throw error;
      }
    }
  }
  if (snapshot === null) throw new Error("browser wallet melt operation was not persisted");
  if (recover) assertSavedFeeChoice(snapshot, input.plan);

  const persisted = snapshot;
  return pendingOnFailure(async () => {
    const operation = meltOperationFromSnapshot(persisted.record, persisted.artifacts);
    return runMeltProtocolWithSnapshot(
      { input, scope, adapter, owner, now, snapshot: persisted, operation },
      recover ? "recover" : "execute",
    );
  });
}

/**
 * A stored attempt keeps the fee option that it saved. A different choice for
 * the same quote is refused before any request, and the reservation stays.
 */
function assertSavedFeeChoice(snapshot: BrowserMeltOperationSnapshot, plan: BrowserMeltPlan): void {
  if (plan.feeIndex === undefined) return;
  const saved = meltOperationFromSnapshot(snapshot.record, snapshot.artifacts);
  if (saved.preview.requestOptions.extraPayload.fee_index !== plan.feeIndex) {
    throw new WalletUserError("deposit.onchainWithdrawal.feeChanged");
  }
}

function assertSavedMeltSelection(
  snapshot: BrowserMeltOperationSnapshot,
  expected: DurableWalletMeltOperation,
): void {
  const saved = meltOperationFromSnapshot(snapshot.record, snapshot.artifacts);
  if (
    saved.operationId !== expected.operationId ||
    saved.mintUrl !== expected.mintUrl ||
    JSON.stringify(saved.preview.quote) !== JSON.stringify(expected.preview.quote) ||
    JSON.stringify(saved.preview.inputs) !== JSON.stringify(expected.preview.inputs) ||
    snapshot.record.operation.state === "aborted"
  )
    throw new Error("browser wallet melt saved preparation conflicts");
}

async function persistMeltPreparation(input: {
  input: BrowserMeltRunInput;
  scope: ReturnType<typeof browserWalletScope>;
  adapter: BrowserDurableCustodyAdapter;
  owner: DurableCustodyOwnerAuthorization;
  now: () => number;
  operation: DurableWalletMeltOperation;
  binding: ReturnType<typeof createMeltBinding>;
  counters: BrowserWalletCounterDexieStore;
  transcript: SpeculativeCounterTranscript | null;
  canonicalProofs: readonly Proof[];
}): Promise<{ snapshot: BrowserMeltOperationSnapshot; recovered: boolean }> {
  const database = input.input.context.database ?? db;
  const context = input.input.context;
  return database.transaction(
    "rw",
    [
      database.custodyScopes,
      database.custodyOperations,
      database.custodyArtifacts,
      database.custodyProofs,
      database.custodyReservations,
      database.custodyActiveWork,
      database.custodyProofBackupAuthorities,
      database.custodyConditionalKeysets,
      database.walletCounterAssociations,
      database.walletCounterCursors,
    ],
    async () => {
      context.requireCapturedProfile();
      const saved = await readMeltSnapshot(input.adapter, input.scope, input.operation.operationId);
      if (saved !== null) {
        assertSavedMeltSelection(saved, input.operation);
        context.requireCapturedProfile();
        return { snapshot: saved, recovered: true };
      }
      const canonical = await canonicalMeltProofs(input.adapter, input.scope, {
        ...input.input,
        proofs: input.canonicalProofs,
      });
      if (
        JSON.stringify(canonical.map(serializeDurableWalletProof)) !==
        JSON.stringify(input.operation.preview.inputs)
      )
        throw new Error("browser wallet melt source material changed");
      const predecessors = await meltPredecessorRows(
        input.adapter,
        input.scope.scopeId,
        input.operation,
      );
      if (input.transcript !== null) {
        const changes = input.transcript.changes();
        if (changes.length !== 1) throw new Error("browser wallet melt counter plan conflicts");
        await input.counters.compareAndAdvanceInCurrentTransaction(
          Dexie.currentTransaction!,
          { mintUrl: input.input.mintUrl, unit: "msat" },
          changes[0]!,
        );
        context.injectPreparationFault?.("counter-written");
      }
      await input.adapter.transactInCurrentTransaction(
        Dexie.currentTransaction!,
        {
          scope: input.scope,
          owner: ownerAt(input.owner, input.now()),
          operationRows: [
            { operationId: input.binding.record.operation.operationId, expectedRevision: null },
          ],
        },
        (transaction) =>
          bindNewDurableCustodyProofOperation(
            transaction,
            input.binding.record,
            input.binding.artifacts,
          ),
        { predecessorProofs: { [input.binding.record.operation.operationId]: predecessors } },
      );
      context.injectPreparationFault?.("journal-bound");
      context.requireCapturedProfile();
      const snapshot = await readMeltSnapshot(
        input.adapter,
        input.scope,
        input.operation.operationId,
      );
      if (snapshot === null) throw new Error("browser wallet melt operation was not persisted");
      context.requireCapturedProfile();
      return { snapshot, recovered: false };
    },
  );
}

async function runMeltProtocolWithSnapshot(
  input: BrowserMeltProtocolInput,
  mode: "execute" | "recover",
): Promise<BrowserDurableWalletOnchainMeltResult> {
  input.input.context.requireCapturedProfile();
  const { scope, adapter, owner, now, operation } = input;
  const snapshot = input.snapshot;
  // A released melt is over. Its saved request must not go out again, also
  // when a recovery page was read before the release.
  if (mode === "recover" && snapshot.record.operation.state === "aborted") {
    return { state: "unpaid", unpaidReason: "payment-failed" };
  }
  const requireOwnedOperation = async () => {
    input.input.context.requireCapturedProfile();
    await adapter.transact(
      {
        scope,
        owner: ownerAt(owner, now()),
        operationRows: [
          {
            operationId: snapshot.record.operation.operationId,
            expectedRevision: snapshot.record.revision,
          },
        ],
      },
      () => undefined,
    );
    input.input.context.requireCapturedProfile();
  };
  // The caller holds the wallet profile lock, so no other runner changes the
  // melt facts now.
  const database = input.input.context.database ?? db;
  const fact = { scopeId: scope.scopeId, operationId: snapshot.record.operation.operationId };
  const answer = await database.walletMeltFailureAnswers.get([fact.scopeId, fact.operationId]);
  const run: DurableWalletMeltExecutionInput = {
    mode,
    operation,
    resultState: snapshot.record.operation.result.state,
    failureAnswer:
      answer === undefined ? null : decodeDurableWalletMeltFailureAnswer(answer.unpaidReason),
    ...(input.input.onPending === undefined
      ? {}
      : { statusWatch: { onPending: input.input.onPending } }),
    transport: {
      completeMelt: async (preview, options) => {
        await requireOwnedOperation();
        const { wallet } = input.input;
        const response = await wallet.completeMelt(preview, undefined, options).catch((error) => {
          void adapter.checkFreeProofsAfterMintRefusal(
            scope.scopeId,
            operation.mintUrl,
            error,
            (proofs) => wallet.checkProofsStates(proofs),
          );
          throw error;
        });
        input.input.context.requireCapturedProfile();
        return response;
      },
      checkMeltQuote: async (method, quote) => {
        await requireOwnedOperation();
        return input.input.wallet.checkMeltQuote(method, quote);
      },
      ensureOperableKeysets: input.input.wallet.ensureOperableKeysets?.bind(input.input.wallet),
      createMeltChangeProofs: (outputData, signatures) =>
        input.input.wallet.createMeltChangeProofs(outputData, signatures),
      checkProofsStates: async (proofs) => {
        await requireOwnedOperation();
        return input.input.wallet.checkProofsStates(proofs);
      },
    },
    store: {
      readAppliedResult: async () =>
        readMeltResult(snapshot.record, snapshot.artifacts).proofs.map(({ proof }) => proof),
      applyStagedResult: async () => {
        const verified = readMeltResult(snapshot.record, snapshot.artifacts);
        await applyMeltResult({
          input: input.input,
          scope,
          adapter,
          owner,
          now,
          snapshot,
          operation,
          verified,
        });
        return verified.proofs.map(({ proof }) => proof);
      },
      stageAndApplyPaidChange: (change) =>
        stageAndApplyMeltChange({
          input: input.input,
          scope,
          adapter,
          owner,
          now,
          snapshot,
          operation,
          change,
        }).then(({ change: proofs }) => proofs),
      releaseUnpaidReservation: (spentInputs) =>
        releaseUnpaidMelt({
          scope,
          adapter,
          owner,
          now,
          record: snapshot.record,
          database,
          mintUrl: operation.mintUrl,
          spentInputs,
        }),
      recordFailureAnswer: async (unpaidReason) => {
        input.input.context.requireCapturedProfile();
        await database.walletMeltFailureAnswers.put({ ...fact, unpaidReason });
      },
    },
  };
  switch (operation.preview.method) {
    case "bolt11": {
      const result = await runDurableWalletMeltOperation(run);
      if (result.state === "unpaid") return { state: "unpaid", unpaidReason: result.unpaidReason };
      // Execute and recovery both reach this point. The row is keyed by the
      // durable melt, so a payment that settles late is recorded once.
      recordLightningWithdrawalActivity({
        walletId: scope.walletId,
        operationKey: persistedMeltOperationKey(operation),
        amountMsat: Number(operation.preview.quote.amount),
        invoice: mode === "execute" ? input.input.plan.invoice : null,
      });
      return { state: "paid", change: result.proofs };
    }
    case "onchain": {
      const pendingSeen =
        (await database.walletMeltPendingSeen.get([fact.scopeId, fact.operationId])) !== undefined;
      const result = await runDurableWalletOnchainMeltOperation({
        ...run,
        pendingSeen,
        store: {
          ...run.store,
          recordPendingSeen: async () => {
            input.input.context.requireCapturedProfile();
            await database.walletMeltPendingSeen.put(fact);
          },
        },
      });
      switch (result.state) {
        case "paid":
          return { state: "paid", change: result.proofs };
        case "unpaid":
          return { state: "unpaid", unpaidReason: result.unpaidReason };
        case "pending":
          return { state: "pending", outpoint: result.outpoint };
        default:
          return assertNever(result);
      }
    }
    default:
      return assertNever(operation.preview.method);
  }
}

async function stageAndApplyMeltChange(input: {
  input: BrowserMeltRunInput;
  scope: ReturnType<typeof browserWalletScope>;
  adapter: BrowserDurableCustodyAdapter;
  owner: DurableCustodyOwnerAuthorization;
  now: () => number;
  snapshot: Awaited<ReturnType<BrowserDurableCustodyAdapter["readOperationSnapshot"]>> & {};
  operation: DurableWalletMeltOperation;
  change: readonly Proof[];
}): Promise<BrowserDurableWalletMeltResult> {
  const prepared = prepareDurableCustodyVerifiedMintResult({
    record: input.snapshot.record,
    exactAuthority: exactAuthority(input.snapshot.record, input.snapshot.artifacts),
    result: { change: [...input.change] },
  });
  await stageMeltResult({
    input: input.input,
    scope: input.scope,
    adapter: input.adapter,
    owner: input.owner,
    now: input.now,
    snapshot: input.snapshot,
    prepared,
  });
  const stagedSnapshot = await readMeltSnapshot(
    input.adapter,
    input.scope,
    input.operation.operationId,
  );
  if (stagedSnapshot === null) throw new Error("browser wallet melt result staging was lost");
  const staged = readMeltResult(stagedSnapshot.record, stagedSnapshot.artifacts);
  await applyMeltResult({
    input: input.input,
    scope: input.scope,
    adapter: input.adapter,
    owner: input.owner,
    now: input.now,
    snapshot: stagedSnapshot,
    operation: input.operation,
    verified: staged,
  });
  return { paid: true, change: staged.proofs.map(({ proof }) => proof) };
}

async function canonicalMeltProofs(
  adapter: BrowserDurableCustodyAdapter,
  scope: ReturnType<typeof browserWalletScope>,
  input: BrowserMeltRunInput,
): Promise<Proof[]> {
  return Promise.all(
    input.proofs.map(async (candidate) => {
      const proofId = deriveDurableCustodyProofId({
        scopeId: scope.scopeId,
        normalizedMint: input.mintUrl,
        unit: "msat",
        keysetId: candidate.id,
        secret: candidate.secret,
      });
      const row = await adapter.readProof(scope.scopeId, proofId);
      if (
        row === null ||
        row.normalizedMint !== input.mintUrl ||
        row.unit !== "msat" ||
        row.assetKind !== "regular" ||
        row.conditionId !== null ||
        row.outcomeCollection !== null ||
        row.selectability !== "selectable" ||
        row.reservationOperationId !== null
      ) {
        throw new Error("browser wallet melt predecessor custody proof is foreign");
      }
      const { proof: material } = decodeDurableCustodyProofMaterialRecord(row);
      return deserializeDurableCustodyProofArtifact({ schemaVersion: 1, ...material });
    }),
  );
}

/**
 * Pay with the proofs that the amount and the fee reserve need, with their
 * input fee. The rest of the wallet stays selectable.
 */
function selectMeltProofs(input: BrowserMeltRunInput, proofs: Proof[]): Proof[] {
  const { quote, feeReserve } = input.plan;
  const selection = selectMeltInputs(input.wallet, proofs, quote.amount, feeReserve);
  if (!selection) throw new WalletUserError("wallet.withdrawalBalanceInsufficient");
  if (selection.inputFeeMsat > (input.shownInputFeeMsat ?? 0)) {
    throw new WalletInputFeeChangedError(selection.inputFeeMsat);
  }
  const { selected } = selection;
  const overage = selected.reduce(
    (sum, proof) => sum + Amount.from(proof.amount).toBigInt(),
    -input.plan.quote.amount.toBigInt(),
  );
  // The mint returns an unused reserve in at most one blank output for each bit of the overage.
  try {
    assertNewWalletOperationFits(selected, overage.toString(2).length);
  } catch (error) {
    throw localizedWalletOperationRefusal(error, "smaller-amount");
  }
  const secrets = new Set(selected.map(({ secret }) => secret));
  return proofs.filter(({ secret }) => secrets.has(secret));
}

function createMeltBinding(
  scope: ReturnType<typeof browserWalletScope>,
  operation: DurableWalletMeltOperation,
  wallet: BrowserDurableWalletMeltWallet,
  feeReserve: Amount,
) {
  const custody = toDurableCustodyProofOperationInput(operation);
  const authority = prepareDurableCustodyMintOperationAuthority({
    operation: custody,
    keysets: meltKeysets(custody, wallet),
    applicationAuthority: {
      quoteAmountMsat: Number(operation.preview.quote.amount),
      feeReserveMsat: feeReserve.toNumber(),
    },
  });
  return {
    record: createDurableCustodyProofOperation({
      scope,
      operation: custody,
      facts: authority.facts,
      inventoryAccountId: null,
      exactBoundary: {
        method: "POST",
        path: `/v1/melt/${operation.preview.method}`,
        idempotencyKey: operation.operationId,
        requestBody: authority.exactRequest,
        output: authority.exactOutput,
        privateMaterial: authority.exactAuthority,
      },
    }),
    artifacts: {
      requestBody: authority.exactRequest,
      output: authority.exactOutput,
      privateMaterial: authority.exactAuthority,
    },
  };
}

function meltKeysets(
  operation: ReturnType<typeof toDurableCustodyProofOperationInput>,
  wallet: BrowserDurableWalletMeltWallet,
) {
  const ids = new Set([
    ...operation.inputs.map(({ id }) => id),
    ...Object.values(operation.outputs).flatMap((outputs) =>
      outputs.map(({ blindedMessage }) => blindedMessage.id),
    ),
  ]);
  return [...ids].map((id) => {
    if (!id) throw new Error("browser wallet melt keyset id is missing");
    const keyset = wallet.getKeyset(id);
    if (
      keyset.id !== id ||
      keyset.unit !== operation.metadata?.unit ||
      !keyset.verify() ||
      keyset.conditional
    ) {
      throw new Error("browser wallet melt keyset is invalid");
    }
    return {
      canonicalMintUrl: operation.mintUrl,
      id,
      unit: keyset.unit,
      keys: Object.fromEntries(Object.entries(keyset.keys)),
      inputFeePpk: keyset.fee,
      finalExpiry: keyset.expiry ?? null,
      identity: { kind: "regular" as const },
    };
  });
}

async function meltPredecessorRows(
  adapter: BrowserDurableCustodyAdapter,
  scopeId: string,
  operation: DurableWalletMeltOperation,
) {
  return Promise.all(
    operation.preview.inputs.map(async (proof) => {
      const proofId = deriveDurableCustodyProofId({
        scopeId,
        normalizedMint: operation.mintUrl,
        unit: operation.unit as "msat",
        keysetId: proof.id,
        secret: proof.secret,
      });
      const row = await adapter.readProof(scopeId, proofId);
      if (
        row === null ||
        row.selectability !== "selectable" ||
        row.reservationOperationId !== null
      ) {
        throw new Error("browser wallet melt predecessor custody proof is unavailable");
      }
      return row;
    }),
  );
}

async function applyMeltResult(input: {
  input: BrowserMeltRunInput;
  scope: ReturnType<typeof browserWalletScope>;
  adapter: BrowserDurableCustodyAdapter;
  owner: DurableCustodyOwnerAuthorization;
  now: () => number;
  snapshot: Awaited<ReturnType<BrowserDurableCustodyAdapter["readOperationSnapshot"]>> & {};
  operation: DurableWalletMeltOperation;
  verified: ReturnType<typeof prepareDurableCustodyVerifiedMintResult>;
}): Promise<void> {
  const successors = input.verified.proofs.map(({ proof }) => ({
    proof: createBrowserCustodyProofRow({
      scopeId: input.scope.scopeId,
      normalizedMint: input.operation.mintUrl,
      unit: "msat",
      proof,
      asset: { kind: "regular" },
      receivedAtMs: input.now(),
    }),
    expectedRevision: null,
    derivationLocator: null,
  }));
  const predecessors = await meltPredecessorRowsForRevision(
    input.adapter,
    input.scope.scopeId,
    input.operation,
    input.snapshot.record.operation.operationId,
  );
  const authorization = ownerAt(input.owner, input.now());
  await input.adapter.transact(
    {
      scope: input.scope,
      owner: authorization,
      operationRows: [
        {
          operationId: input.snapshot.record.operation.operationId,
          expectedRevision: input.snapshot.record.revision,
        },
      ],
    },
    (transaction) => {
      const record = input.snapshot.record;
      const staged = transaction.getOperation(record.operation.operationId);
      if (staged === null || staged.operation.result.exactResult === null) {
        throw new Error("browser wallet melt result is not staged");
      }
      transaction.applyVerifiedResult({
        operationId: staged.operation.operationId,
        expectedRevision: staged.revision,
        authorization,
        outputPlanFingerprint: staged.operation.outputPlan.outputPlanFingerprint,
        resultHandle: staged.operation.result.resultHandle!,
        resultFingerprint: staged.operation.result.resultFingerprint!,
        successorAdmission: {
          scopeId: input.scope.scopeId,
          operationId: staged.operation.operationId,
          admissionId: `wallet-melt:${staged.operation.result.resultFingerprint!}`,
          proofRows: successors.map(({ proof, expectedRevision }) => ({
            proofId: proof.proofId,
            expectedRevision,
            admittedRevision: proof.revision,
          })),
        },
      });
    },
    {
      successorProofs: { [input.snapshot.record.operation.operationId]: successors },
      predecessorProofs: {
        [input.snapshot.record.operation.operationId]: predecessors,
      },
      legacyProofCache: {
        spentSecrets: input.operation.preview.inputs.map(({ secret }) => secret),
        freshProofs: input.verified.proofs.map(({ proof }) =>
          toLegacyStoredProof(proof, input.operation.mintUrl),
        ),
      },
      ...(input.input.context.injectFault === undefined ||
      (input.input.context.injectFaultPhase !== undefined &&
        input.input.context.injectFaultPhase !== "apply")
        ? {}
        : { injectFault: input.input.context.injectFault }),
    },
  );
}

function toLegacyStoredProof(proof: Proof, mintUrl: string): StoredProof {
  return {
    ...proof,
    mintUrl,
    baseAsset: "sat",
    unit: "msat",
  };
}

async function stageMeltResult(input: {
  input: BrowserMeltRunInput;
  scope: ReturnType<typeof browserWalletScope>;
  adapter: BrowserDurableCustodyAdapter;
  owner: DurableCustodyOwnerAuthorization;
  now: () => number;
  snapshot: Awaited<ReturnType<BrowserDurableCustodyAdapter["readOperationSnapshot"]>> & {};
  prepared: ReturnType<typeof prepareDurableCustodyVerifiedMintResult>;
}): Promise<void> {
  const authorization = ownerAt(input.owner, input.now());
  await input.adapter.transact(
    {
      scope: input.scope,
      owner: authorization,
      operationRows: [
        {
          operationId: input.snapshot.record.operation.operationId,
          expectedRevision: input.snapshot.record.revision,
        },
      ],
    },
    (transaction) =>
      stageDurableCustodyPreparedMintResult({
        transaction,
        record: input.snapshot.record,
        prepared: input.prepared,
        authorization,
      }),
    input.input.context.injectFault === undefined ||
      (input.input.context.injectFaultPhase !== undefined &&
        input.input.context.injectFaultPhase !== "stage")
      ? {}
      : { injectFault: input.input.context.injectFault },
  );
}

async function meltPredecessorRowsForRevision(
  adapter: BrowserDurableCustodyAdapter,
  scopeId: string,
  operation: DurableWalletMeltOperation,
  operationId: string,
) {
  return Promise.all(
    operation.preview.inputs.map(async (proof) => {
      const proofId = deriveDurableCustodyProofId({
        scopeId,
        normalizedMint: operation.mintUrl,
        unit: "msat",
        keysetId: proof.id,
        secret: proof.secret,
      });
      const row = await adapter.readProof(scopeId, proofId);
      if (
        row === null ||
        row.selectability !== "locked" ||
        row.reservationOperationId !== operationId
      ) {
        throw new Error("browser wallet melt predecessor custody reservation is foreign");
      }
      return row;
    }),
  );
}

/** Release the reservation, and retire the inputs that NUT-07 read SPENT, in one commit. */
async function releaseUnpaidMelt(input: {
  scope: ReturnType<typeof browserWalletScope>;
  adapter: BrowserDurableCustodyAdapter;
  owner: DurableCustodyOwnerAuthorization;
  now: () => number;
  record: DurableCustodyRecord;
  database: BitcasterDB;
  mintUrl: string;
  spentInputs: readonly Proof[];
}): Promise<void> {
  const authorization = ownerAt(input.owner, input.now());
  const { operationId } = input.record.operation;
  const { database } = input;
  await database.transaction(
    "rw",
    [
      database.custodyScopes,
      database.custodyOperations,
      database.custodyArtifacts,
      database.custodyProofs,
      database.custodyReservations,
      database.custodyActiveWork,
      database.custodyProofBackupAuthorities,
      database.custodyConditionalKeysets,
      database.proofs,
    ],
    async (tx) => {
      await input.adapter.transactInCurrentTransaction(
        tx,
        {
          scope: input.scope,
          owner: authorization,
          operationRows: [{ operationId, expectedRevision: input.record.revision }],
        },
        (transaction) =>
          transaction.transitionOperation({
            operationId,
            expectedRevision: input.record.revision,
            transition: {
              kind: "release-unspent-reservation",
              authorization,
              expectedRevision: input.record.revision,
            },
          }),
        {
          legacyProofCache: {
            spentSecrets: input.spentInputs.map(({ secret }) => secret),
            freshProofs: [],
          },
        },
      );
      await input.adapter.retireReleasedMintSpentInputsInCurrentTransaction(tx, {
        scopeId: input.scope.scopeId,
        operationId,
        proofIds: input.spentInputs.map((proof) =>
          deriveDurableCustodyProofId({
            scopeId: input.scope.scopeId,
            normalizedMint: input.mintUrl,
            unit: "msat",
            keysetId: proof.id,
            secret: proof.secret,
          }),
        ),
        observedAtMs: authorization.observedAtMs,
      });
    },
  );
}

async function readMeltSnapshot(
  adapter: BrowserDurableCustodyAdapter,
  scope: ReturnType<typeof browserWalletScope>,
  operationId: string,
) {
  return adapter.readOperationSnapshot(scope, browserCustodyOperationId(scope, operationId));
}

/** The last stored attempt of a melt. Only the last attempt can be other than released. */
async function latestMeltAttempt(
  adapter: BrowserDurableCustodyAdapter,
  scope: ReturnType<typeof browserWalletScope>,
  operationKey: string,
): Promise<BrowserMeltOperationSnapshot> {
  let latest = await readMeltSnapshot(adapter, scope, operationKey);
  if (latest === null) throw new Error("browser wallet melt operation is missing");
  for (let ordinal = 1; latest.record.operation.state === "aborted"; ordinal += 1) {
    const next = await readMeltSnapshot(adapter, scope, `${operationKey}:${ordinal}`);
    if (next === null) break;
    latest = next;
  }
  return latest;
}

async function selectMeltAttempt(
  adapter: BrowserDurableCustodyAdapter,
  scope: ReturnType<typeof browserWalletScope>,
  operationKey: string,
): Promise<{
  operationId: string;
  snapshot: Awaited<ReturnType<BrowserDurableCustodyAdapter["readOperationSnapshot"]>>;
}> {
  for (let ordinal = 1; ; ordinal += 1) {
    const operationId = `${operationKey}:${ordinal}`;
    const snapshot = await readMeltSnapshot(adapter, scope, operationId);
    if (snapshot === null) return { operationId, snapshot: null };
    const operation = meltOperationFromSnapshot(snapshot.record, snapshot.artifacts);
    if (persistedMeltOperationKey(operation) !== operationKey) {
      throw new Error("browser wallet melt attempt authority is foreign");
    }
    if (
      snapshot.record.operation.state !== "aborted" &&
      snapshot.record.operation.result.state !== "applied"
    ) {
      return { operationId, snapshot };
    }
    if (
      snapshot.record.operation.state === "reconciled" &&
      snapshot.record.operation.result.state === "applied"
    ) {
      return { operationId, snapshot };
    }
  }
}

function meltOperationFromSnapshot(
  record: DurableCustodyRecord,
  artifacts: readonly { reference: { artifactId: string }; artifact: { artifact: unknown } }[],
): DurableWalletMeltOperation {
  const operation = walletOperationFromSnapshot(record, artifacts);
  if (
    operation.kind !== "wallet-melt" ||
    operation.operationId !== record.operation.retainedOperationKey ||
    operation.unit !== "msat" ||
    !isMeltAttemptKey(record.operation.retainedOperationKey, persistedMeltOperationKey(operation))
  ) {
    throw new Error("browser wallet melt authority is foreign");
  }
  return operation;
}

function isMeltAttemptKey(retainedOperationKey: string, operationKey: string): boolean {
  if (retainedOperationKey === operationKey) return true;
  const suffix = retainedOperationKey.slice(operationKey.length + 1);
  return retainedOperationKey.startsWith(`${operationKey}:`) && /^[1-9][0-9]*$/.test(suffix);
}

function walletOperationFromSnapshot(
  record: DurableCustodyRecord,
  artifacts: readonly { reference: { artifactId: string }; artifact: { artifact: unknown } }[],
) {
  return requireDurableWalletOperationFromCustody(
    assertDurableCustodyMintOperationAuthority(record, exactAuthority(record, artifacts)).operation,
  );
}

function readMeltResult(
  record: DurableCustodyRecord,
  artifacts: readonly { reference: { artifactId: string }; artifact: { artifact: unknown } }[],
) {
  const exactResult = record.operation.result.exactResult;
  if (exactResult === null) throw new Error("browser wallet melt result is missing");
  return readDurableCustodyVerifiedMintResult({
    record,
    exactAuthority: exactAuthority(record, artifacts),
    exactResult: requiredArtifact(artifacts, exactResult.artifactId),
  });
}

function exactAuthority(
  record: DurableCustodyRecord,
  artifacts: readonly { reference: { artifactId: string }; artifact: { artifact: unknown } }[],
) {
  return requiredArtifact(
    artifacts,
    record.operation.privateMaterial.exactPrivateMaterial.artifactId,
  );
}

function requiredArtifact(
  artifacts: readonly { reference: { artifactId: string }; artifact: { artifact: unknown } }[],
  artifactId: string,
) {
  const artifact = artifacts.find(({ reference }) => reference.artifactId === artifactId)?.artifact;
  if (artifact === undefined) throw new Error("browser wallet melt authority artifact is missing");
  return artifact as ReturnType<typeof prepareDurableCustodyExactArtifact>;
}

function meltOperationKey(
  mintUrl: string,
  quote: Pick<MeltQuoteResponse, "quote" | "amount">,
): string {
  return `wallet-melt:${deriveDurableCustodyArtifactFingerprint({
    mintUrl,
    unit: "msat",
    quote: { quote: quote.quote, amount: Amount.from(quote.amount).toString() },
  })}`;
}

function persistedMeltOperationKey(operation: DurableWalletMeltOperation): string {
  return `wallet-melt:${deriveDurableCustodyArtifactFingerprint({
    mintUrl: operation.mintUrl,
    unit: operation.unit,
    quote: operation.preview.quote,
  })}`;
}

/** Recovery runs the saved request. It selects no proofs and records no invoice. */
function persistedMeltPlan(operation: DurableWalletMeltOperation): BrowserMeltPlan {
  return {
    method: operation.preview.method,
    quote: {
      quote: operation.preview.quote.quote,
      amount: Amount.from(operation.preview.quote.amount),
    },
    feeReserve: Amount.from(0),
    feeIndex: undefined,
    invoice: null,
  };
}

async function claimOwner(
  adapter: BrowserDurableCustodyAdapter,
  scope: ReturnType<typeof browserWalletScope>,
  now: () => number,
  randomId: () => string,
): Promise<DurableCustodyOwnerAuthorization> {
  const observedAtMs = now();
  return adapter.claimScope(scope, {
    incarnationId: `browser-wallet-melt:${randomId()}`,
    observedAtMs,
    leaseExpiresAtMs: observedAtMs + SCOPE_LEASE_MS,
  });
}

function ownerAt(owner: DurableCustodyOwnerAuthorization, observedAtMs: number) {
  return { ...owner, observedAtMs };
}

function assertNever(value: never): never {
  throw new Error(`unsupported browser wallet melt result: ${JSON.stringify(value)}`);
}
