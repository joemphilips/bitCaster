import { wakeOnUnfinished } from "./browserCtfRangeOrderRecoveryWake";
import { refreshPlanKeyset } from "./browserMintKeysetPin";
import { requireValidCashuProofs } from "@bitcaster/client-sdk";
import Dexie from "dexie";
import {
  Amount,
  getDecodedToken,
  splitAmount,
  type OperationCounters,
  type Proof,
  type ProofState,
  type SwapPreview,
  type ConditionalSwapPreview,
  type ConditionalSwapOptions,
  type Keyset,
} from "@cashu/cashu-ts";
import {
  assertDurableCustodyMintOperationAuthority,
  prepareDurableCustodyMintOperationAuthority,
  prepareDurableCustodyVerifiedMintResult,
  readDurableCustodyVerifiedMintResult,
  stageDurableCustodyPreparedMintResult,
} from "@bitcaster/client-sdk/durableCustodyMintResult";
import {
  prepareDurableCustodyExactArtifact,
  decodeDurableCustodyRecord,
  DURABLE_CUSTODY_BLINDED_OUTPUT_LIMIT_MAX,
  DURABLE_CUSTODY_INPUT_PROOF_LIMIT_MAX,
  deriveDurableCustodyArtifactFingerprint,
  deriveDurableCustodyOperationId,
  type DurableCustodyOwnerAuthorization,
  type DurableCustodyRecord,
  type DurableCustodyScope,
} from "@bitcaster/client-sdk/durableCustody";
import { createDurableCustodyProofOperation } from "@bitcaster/client-sdk/durableCustodyProofOperationRecord";
import {
  deserializeDurableCustodyOutput,
  serializeDurableCustodyOutput,
  type DurableCustodyProofOperationInput,
} from "@bitcaster/client-sdk/durableCustodyProofOperation";
import { locateSeedDerivedProofLineage } from "@bitcaster/client-sdk/durableSeedDerivedProofLineage";
import {
  createSpeculativeCounterTranscript,
  type SpeculativeCounterTranscript,
} from "@bitcaster/client-sdk/speculativeCounterTranscript";
import {
  assertCanonicalNut02V2KeysetId,
  reserveAndConstructDurableSeedDerivedOutputs,
} from "@bitcaster/client-sdk/durableSeedDerivedOutputs";
import { createUncachedWalletForSeedUnit } from "../stores/wallet";
import {
  isReceiveAbort,
  requireDurableWalletOperationFromCustody,
  runDurableWalletReceiveOperation,
  serializeDurableWalletProof,
  serializeDurableWalletReceiveOperation,
  toDurableCustodyProofOperationInput,
  type DurableWalletReceiveOperation,
} from "@bitcaster/client-sdk/durableWalletOperation";
import { bindNewDurableCustodyProofOperation } from "@bitcaster/client-sdk/durableCustodyProofOperationRecord";
import { classifyExactInputStates } from "@bitcaster/client-sdk/exactInputStates";
import { decodeDurableOutgoingCashuTransfer } from "@bitcaster/client-sdk/durableOutgoingCashuTransfer";
import { withWalletProfileLock } from "./walletProfileLock";
import { browserWalletScope } from "./browserCtfRangeOrderSource";
import {
  BrowserWalletCounterDexieStore,
  BrowserWalletCounterSnapshotConflictError,
  type BrowserWalletCounterContext,
} from "../stores/browser-wallet-counter-db";
import {
  BrowserDurableCustodyAdapter,
  createBrowserCustodyProofRow,
  decodeBrowserCustodyProofRow,
  persistBrowserOutgoingCashuTransferRewrite,
} from "../stores/durable-custody-db";
import {
  decodeBrowserCustodyConditionalKeysetAuthority,
  type BrowserCustodyConditionalKeysetAuthority,
} from "../stores/durable-custody-types";
import {
  db,
  storedProofFromCustodyRow,
  type BitcasterDB,
  type BrowserOutgoingCashuTransferRow,
  type StoredProof,
} from "../stores/proof-db";

const SCOPE_LEASE_MS = 10 * 60 * 1_000;
const RECOVERY_PAGE_LIMIT = 64;
const PROOF_ID_MIN = "";
const PROOF_ID_MAX = "\uffff";
const PRODUCT_MSAT_ERROR = "browser wallet receive requires msat";
const RECEIVE_PREPARATION_ATTEMPTS = 3;

interface BrowserReceiveCounterPreparation {
  readonly transcript: SpeculativeCounterTranscript;
  readonly counterStore: BrowserWalletCounterDexieStore;
  readonly counterContext: BrowserWalletCounterContext;
  /** Prepare again under the custody owner that binds the draft. */
  readonly rebuild: (owner: DurableCustodyOwnerAuthorization) => Promise<BrowserReceiveDraft>;
}

interface BrowserReceiveDraft {
  readonly operation: DurableWalletReceiveOperation;
  readonly counterPreparation: BrowserReceiveCounterPreparation;
}

const receiveDrafts = new WeakMap<DurableWalletReceiveOperation, BrowserReceiveDraft>();

type BrowserReceiveKeyset = Pick<
  Keyset,
  "id" | "unit" | "keys" | "fee" | "expiry" | "isActive" | "conditional" | "verify"
>;

interface BrowserReceiveConditionalKeysetMeta {
  readonly id: string;
  readonly unit: string;
  readonly active: boolean;
  readonly input_fee_ppk: number;
  readonly final_expiry?: number;
  readonly conditional: Required<NonNullable<Keyset["conditional"]>>;
}

export interface BrowserDurableWalletReceiveWallet {
  ensureOperableKeysets?(ids: string[]): Promise<void>;
  prepareSwapToReceive(
    token: string,
    options?: { onCountersReserved?: (counters: OperationCounters) => void },
    outputConfig?: unknown,
  ): Promise<SwapPreview>;
  completeSwap(preview: SwapPreview): Promise<{ readonly keep: Proof[]; readonly send: Proof[] }>;
  prepareConditionalSwap?(input: ConditionalSwapOptions): Promise<ConditionalSwapPreview>;
  completeConditionalSwap?(preview: ConditionalSwapPreview): Promise<Record<string, Proof[]>>;
  checkProofsStates(proofs: Array<Pick<Proof, "id" | "secret">>): Promise<readonly ProofState[]>;
  keyChain?: {
    loadConditionalKeyset(keysetId: string): Promise<BrowserReceiveKeyset>;
    registerConditionalKeyset(
      meta: BrowserReceiveConditionalKeysetMeta,
      keys: BrowserReceiveConditionalKeysetMeta & {
        readonly keys: Readonly<Record<string, string>>;
      },
    ): BrowserReceiveKeyset;
  };
  mint: {
    restore(input: {
      outputs: Array<{ amount: import("@cashu/cashu-ts").Amount; id: string; B_: string }>;
    }): Promise<{
      outputs: Array<{ amount: import("@cashu/cashu-ts").Amount; id: string; B_: string }>;
      signatures: Array<unknown>;
    }>;
  };
  getKeyset(keysetId?: string): BrowserReceiveKeyset;
}

export interface BrowserDurableWalletReceiveContext {
  readonly seed: Uint8Array;
  readonly database?: BitcasterDB;
  readonly now?: () => number;
  readonly randomId?: () => string;
  readonly lockManager?: Pick<LockManager, "request">;
  readonly injectFault?: "before-commit" | "after-commit";
  requireCapturedProfile(): void;
}

export interface BrowserDurableWalletReceiveInput {
  /** A reclaim supplies its persisted operation identity before any mint I/O. */
  readonly operationId?: string;
  /** Reclaim provides a previously prepared exact receive plan. */
  readonly preparedOperation?: DurableWalletReceiveOperation;
  /** Reclaim binds this transfer with the exact receive operation before mint I/O. */
  readonly outgoingTransferOnPrepare?: (
    operation: DurableWalletReceiveOperation,
  ) => BrowserOutgoingCashuTransferRow;
  /** Recovery executes an already atomically bound exact receive operation. */
  readonly skipBind?: boolean;
  /** Recovery checks the complete persisted input vector before it calls the mint. */
  readonly recoveryMode?: "execute" | "recover";
  /** Reclaim creates the terminal transfer row in the successor-admission transaction. */
  readonly completeOutgoingTransfer?: (proofs: readonly Proof[]) => BrowserOutgoingCashuTransferRow;
  /** Recipient-first spend aborts this prepared receive and terminalizes its outgoing authority. */
  readonly abortOutgoingTransfer?: (input: {
    readonly custodyOperationId: string;
  }) => Promise<void>;
  readonly token: string;
  readonly mintUrl: string;
  readonly unit: "sat" | "msat";
  /** Existing bearer inputs default to regular asset. */
  readonly asset?: "regular" | "conditional";
  /** The decoded token proofs for conditional import. */
  readonly conditionalInputProofs?: readonly Proof[];
  /**
   * Run conditional keyset counter recovery while the profile lock is held.
   * The owner is the custody owner that the receive claimed, or null when the
   * preparation runs without one. Recovery admits recovered proofs under it.
   */
  readonly ensureConditionalCounterReady?: (
    keyset: BrowserCustodyConditionalKeysetAuthority,
    owner: DurableCustodyOwnerAuthorization | null,
  ) => Promise<void>;
  readonly wallet: BrowserDurableWalletReceiveWallet;
  readonly context: BrowserDurableWalletReceiveContext;
}

interface BrowserReceiveRuntime {
  readonly scope: DurableCustodyScope;
  readonly owner: DurableCustodyOwnerAuthorization;
  readonly custodyOperationId: string;
  readonly wallet: BrowserDurableWalletReceiveWallet;
  readonly context: BrowserDurableWalletReceiveContext;
  readonly adapter: BrowserDurableCustodyAdapter;
  readonly isImport: boolean;
  readonly completeOutgoingTransfer?: (proofs: readonly Proof[]) => BrowserOutgoingCashuTransferRow;
}

/** Persist and execute one ordinary bearer-token receive through custody authority. */
export async function receiveBrowserDurableWalletToken(
  input: BrowserDurableWalletReceiveInput,
): Promise<readonly Proof[]> {
  requireProductMsatUnit(input.unit);
  if (input.preparedOperation !== undefined) {
    requireProductMsatUnit(input.preparedOperation.unit);
  }
  const { context, wallet } = input;
  const scope = browserWalletScope(context.seed);
  const adapter = new BrowserDurableCustodyAdapter(context.database ?? db);
  const now = context.now ?? Date.now;
  const randomId = context.randomId ?? (() => crypto.randomUUID());
  const attempt = withWalletProfileLock(
    scope.scopeId,
    async () => {
      const owner = await claimOwner(adapter, scope, now, randomId);
      return withReceiveScope(adapter, scope, owner, now, async () => {
        let operation = input.preparedOperation;
        let alreadyPersisted = false;
        if (operation === undefined && input.operationId !== undefined) {
          const saved = await adapter.readOperationSnapshot(
            scope,
            browserReceiveCustodyOperationId(scope, input.operationId),
          );
          if (saved !== null) {
            operation = receiveOperationFromSnapshot(saved.record, saved.artifacts, wallet);
            assertSavedReceiveMatchesInput(operation, input);
            alreadyPersisted = true;
          }
        }
        let draft: BrowserReceiveDraft | undefined;
        if (operation === undefined) {
          draft = await prepareBrowserReceiveDraft(input, randomId, owner);
          operation = draft.operation;
        } else {
          draft = receiveDrafts.get(operation);
        }
        requireProductMsatUnit(operation.unit);
        const requestedAsset = input.asset ?? input.preparedOperation?.asset ?? "regular";
        if (operation.asset !== requestedAsset) {
          throw new Error("browser wallet receive asset conflicts with its prepared operation");
        }
        if (input.operationId !== undefined && operation.operationId !== input.operationId) {
          throw new Error("browser wallet receive operation identity conflicts");
        }
        const pendingBinding = await createReceiveBinding(scope, operation, wallet);
        if (!input.skipBind && !alreadyPersisted) {
          const saved = await adapter.readOperationSnapshot(
            scope,
            pendingBinding.record.operation.operationId,
          );
          if (saved !== null) {
            const selected = receiveOperationFromSnapshot(saved.record, saved.artifacts, wallet);
            assertSavedReceiveWinner(operation, selected);
            operation = selected;
            alreadyPersisted = true;
          }
        }
        if (!input.skipBind && !alreadyPersisted) {
          operation = await bindReceiveDraftWithRetry(
            adapter,
            scope,
            operation,
            wallet,
            draft,
            input.outgoingTransferOnPrepare,
            now,
            owner,
          );
        }
        const binding = await createReceiveBinding(scope, operation, wallet);
        context.requireCapturedProfile();
        const result = await runReceive(input.recoveryMode ?? "execute", operation.operationId, {
          scope,
          owner,
          custodyOperationId: binding.record.operation.operationId,
          wallet,
          context,
          adapter,
          isImport:
            !input.abortOutgoingTransfer &&
            !input.completeOutgoingTransfer &&
            !input.outgoingTransferOnPrepare,
          completeOutgoingTransfer: input.completeOutgoingTransfer,
        });
        context.requireCapturedProfile();
        if (isReceiveAbort(result)) {
          if (result.state !== "recipient-spent" || input.abortOutgoingTransfer === undefined) {
            throw result.cause ?? new Error("wallet receive inputs were spent elsewhere");
          }
          await input.abortOutgoingTransfer({
            custodyOperationId: binding.record.operation.operationId,
          });
          return [];
        }
        if (result.state === "nonterminal")
          throw new Error("wallet receive did not reach a terminal state");
        return result.proofs;
      });
    },
    context.lockManager,
  );
  return wakeOnUnfinished(scope.scopeId, attempt);
}

/** Prepare one exact deterministic receive plan. The caller must persist it before mint I/O. */
export async function prepareBrowserDurableWalletReceiveOperation(
  input: BrowserDurableWalletReceiveInput,
  randomId: () => string,
): Promise<DurableWalletReceiveOperation> {
  return (await prepareBrowserReceiveDraft(input, randomId, null)).operation;
}

async function prepareBrowserReceiveDraft(
  input: BrowserDurableWalletReceiveInput,
  randomId: () => string,
  owner: DurableCustodyOwnerAuthorization | null,
): Promise<BrowserReceiveDraft> {
  requireProductMsatUnit(input.unit);
  input.context.requireCapturedProfile();
  const operationInput = {
    ...input,
    operationId: input.operationId ?? `wallet-receive:${randomId()}`,
  };
  if (input.asset === "conditional") {
    return prepareBrowserConditionalWalletReceiveOperation(operationInput, randomId, owner);
  }
  const scope = browserWalletScope(input.context.seed);
  await refreshPlanKeyset(
    input.wallet,
    scope.scopeId,
    owner ? { profileLockHeld: true, custodyOwner: owner } : {},
  );
  const selected = input.wallet.getKeyset();
  if (
    !selected ||
    selected.unit !== "msat" ||
    selected.conditional !== undefined ||
    selected.verify() !== true
  ) {
    throw new Error("browser wallet receive output keyset is invalid");
  }
  const database = input.context.database ?? db;
  const counterContext = { mintUrl: input.mintUrl, unit: "msat" as const };
  const counterStore = new BrowserWalletCounterDexieStore({
    database,
    scopeId: scope.scopeId,
    isCurrentProfile: () => {
      input.context.requireCapturedProfile();
      return true;
    },
  });
  const transcript = createSpeculativeCounterTranscript([
    await counterStore.readSnapshotInContext(counterContext, selected.id),
  ]);
  const draftWallet = await createUncachedWalletForSeedUnit({
    mintUrl: input.mintUrl,
    unit: "msat",
    seed: input.context.seed,
    scopeId: scope.scopeId,
    database,
    requireCapturedProfile: input.context.requireCapturedProfile,
    counterSource: transcript.counterSource,
  });
  const pinned = draftWallet.getKeyset(selected.id);
  if (
    pinned.id !== selected.id ||
    pinned.unit !== selected.unit ||
    pinned.conditional !== undefined ||
    pinned.verify() !== true ||
    JSON.stringify(Object.entries(pinned.keys).sort()) !==
      JSON.stringify(Object.entries(selected.keys).sort())
  ) {
    throw new Error("browser wallet receive pinned keyset changed");
  }
  let range: OperationCounters | undefined;
  let callbacks = 0;
  const preview = await draftWallet.prepareSwapToReceive(
    input.token,
    {
      onCountersReserved: (reserved) => {
        callbacks += 1;
        range = reserved;
      },
    },
    { type: "deterministic", counter: 0 },
  );
  const allocations = transcript.allocations();
  const allocation = allocations[0];
  if (range === undefined) {
    throw new Error("browser wallet receive did not reserve a deterministic output range");
  }
  if (
    callbacks !== 1 ||
    allocations.length !== 1 ||
    !allocation ||
    allocation.keysetId !== selected.id ||
    range.keysetId !== selected.id ||
    range.start !== allocation.start ||
    range.count !== allocation.count ||
    range.next !== allocation.start + allocation.count ||
    preview.keepOutputs?.length !== allocation.count ||
    preview.keepOutputs.some((output) => output.blindedMessage.id !== selected.id)
  ) {
    throw new Error("browser wallet receive counter transcript conflicts");
  }
  input.context.requireCapturedProfile();
  const operation = serializeDurableWalletReceiveOperation({
    operationId: operationInput.operationId,
    mintUrl: input.mintUrl,
    unit: input.unit,
    preview,
    derivationRange: {
      keysetId: range.keysetId,
      counterStart: range.start,
      counterCount: range.count,
    },
  });
  const draft = makeReceiveDraft(
    operation,
    transcript,
    counterStore,
    counterContext,
    (bindingOwner) => prepareBrowserReceiveDraft(operationInput, randomId, bindingOwner),
  );
  receiveDrafts.set(operation, draft);
  return draft;
}

async function prepareBrowserConditionalWalletReceiveOperation(
  input: BrowserDurableWalletReceiveInput,
  randomId: () => string,
  owner: DurableCustodyOwnerAuthorization | null,
): Promise<BrowserReceiveDraft> {
  const proofs = input.conditionalInputProofs;
  if (
    proofs === undefined ||
    proofs.length === 0 ||
    proofs.length > DURABLE_CUSTODY_INPUT_PROOF_LIMIT_MAX
  ) {
    throw new Error("browser conditional wallet receive input proof count is invalid");
  }
  if (input.ensureConditionalCounterReady === undefined) {
    throw new Error("browser conditional wallet receive counter readiness is unavailable");
  }
  if (input.wallet.prepareConditionalSwap === undefined) {
    throw new Error("browser conditional wallet receive is unavailable");
  }
  const keysetId = proofs[0]?.id;
  if (
    typeof keysetId !== "string" ||
    proofs.some(({ id }) => id !== keysetId) ||
    new Set(proofs.map(({ secret }) => secret)).size !== proofs.length
  ) {
    throw new Error("browser conditional wallet receive inputs are not one unique keyset group");
  }
  assertCanonicalNut02V2KeysetId(keysetId, "browser conditional wallet receive keyset id");
  const keyset = await input.wallet.keyChain?.loadConditionalKeyset(keysetId);
  input.context.requireCapturedProfile();
  if (
    keyset === undefined ||
    keyset.id !== keysetId ||
    keyset.unit !== "msat" ||
    !keyset.isActive ||
    !keyset.verify() ||
    keyset.conditional === undefined ||
    !Number.isSafeInteger(keyset.fee) ||
    keyset.fee < 0 ||
    !Number.isSafeInteger(keyset.conditional.registeredAt) ||
    (keyset.conditional.registeredAt as number) < 0
  ) {
    throw new Error("browser conditional wallet receive keyset is invalid");
  }
  requireValidCashuProofs([...proofs], (id) => {
    if (id !== keyset.id) throw new Error("browser conditional wallet receive keyset is foreign");
    return keyset;
  });
  const proofStates = await input.wallet.checkProofsStates(
    proofs.map(({ id, secret }) => ({ id, secret })),
  );
  input.context.requireCapturedProfile();
  if (classifyExactInputStates(proofs, proofStates).kind !== "unspent") {
    throw new Error("browser conditional wallet receive inputs are not exactly unspent");
  }

  const amount = Amount.sum(proofs.map(({ amount }) => amount));
  const fees = Amount.from((BigInt(proofs.length) * BigInt(keyset.fee) + 999n) / 1000n);
  if (fees.greaterThanOrEqual(amount)) {
    throw new Error("browser conditional wallet receive fee consumes input value");
  }
  const amounts = splitAmount(amount.subtract(fees), { ...keyset.keys }).map((part) =>
    part.toNumber(),
  );
  if (
    amounts.length === 0 ||
    amounts.length > DURABLE_CUSTODY_BLINDED_OUTPUT_LIMIT_MAX ||
    amounts.some((part) => !Number.isSafeInteger(part) || part <= 0)
  ) {
    throw new Error("browser conditional wallet receive output plan is unsupported");
  }
  const appAuthority = conditionalReceiveKeysetAuthority(input.mintUrl, keyset);
  await input.ensureConditionalCounterReady(appAuthority, owner);
  input.context.requireCapturedProfile();
  const scope = browserWalletScope(input.context.seed);
  const database = input.context.database ?? db;
  // The counter-ready step verified this identity with the mint keys.
  const counterContext: BrowserWalletCounterContext = {
    mintUrl: input.mintUrl,
    unit: "msat",
    conditional: {
      conditionId: appAuthority.conditionId,
      outcomeCollection: appAuthority.outcomeCollection,
    },
  };
  const counterStore = new BrowserWalletCounterDexieStore({
    database,
    scopeId: scope.scopeId,
    isCurrentProfile: () => {
      input.context.requireCapturedProfile();
      return true;
    },
  });
  const transcript = createSpeculativeCounterTranscript([
    await counterStore.readSnapshotInContext(counterContext, keyset.id),
  ]);
  const reserved = await reserveAndConstructDurableSeedDerivedOutputs({
    seed: input.context.seed,
    counterSource: transcript.counterSource,
    keyset: { id: keyset.id, keys: keyset.keys },
    amounts,
  });
  input.context.requireCapturedProfile();
  const preview = await input.wallet.prepareConditionalSwap({
    keysetId: keyset.id,
    inputs: [...proofs],
    outputs: [{ label: "receive", kind: "custom", data: [...reserved.outputData] }],
  });
  input.context.requireCapturedProfile();
  requireExactConditionalPreview(preview, proofs, keyset.id, reserved.outputData);
  const operation = serializeDurableWalletReceiveOperation({
    operationId: input.operationId ?? `wallet-receive:${randomId()}`,
    mintUrl: input.mintUrl,
    unit: "msat",
    asset: "conditional",
    preview,
    inputFeePpk: keyset.fee,
    derivationRange: {
      keysetId: reserved.plan.keysetId,
      counterStart: reserved.plan.counterStart,
      counterCount: reserved.plan.counterCount,
    },
  });
  const fixedInput = { ...input, operationId: operation.operationId };
  const draft = makeReceiveDraft(
    operation,
    transcript,
    counterStore,
    counterContext,
    (bindingOwner) =>
      prepareBrowserConditionalWalletReceiveOperation(fixedInput, randomId, bindingOwner),
  );
  receiveDrafts.set(operation, draft);
  return draft;
}

function requireExactConditionalPreview(
  preview: ConditionalSwapPreview,
  inputs: readonly Proof[],
  keysetId: string,
  outputs: readonly import("@cashu/cashu-ts").OutputData[],
): void {
  const labels = Object.keys(preview.outputDataByLabel);
  const receiveOutputs = preview.outputDataByLabel.receive;
  if (
    preview.keysetId !== keysetId ||
    labels.length !== 1 ||
    labels[0] !== "receive" ||
    receiveOutputs === undefined ||
    deriveDurableCustodyArtifactFingerprint(preview.inputs.map(serializeDurableWalletProof)) !==
      deriveDurableCustodyArtifactFingerprint(inputs.map(serializeDurableWalletProof)) ||
    deriveDurableCustodyArtifactFingerprint(receiveOutputs.map(serializeDurableCustodyOutput)) !==
      deriveDurableCustodyArtifactFingerprint(outputs.map(serializeDurableCustodyOutput))
  ) {
    throw new Error("browser conditional wallet receive preview conflicts with its exact plan");
  }
}

function conditionalReceiveKeysetAuthority(
  mintUrl: string,
  keyset: BrowserReceiveKeyset,
): BrowserCustodyConditionalKeysetAuthority {
  const conditional = keyset.conditional;
  if (
    conditional === undefined ||
    conditional.registeredAt === undefined ||
    !Number.isSafeInteger(conditional.registeredAt) ||
    conditional.registeredAt < 0
  ) {
    throw new Error("browser conditional wallet receive keyset authority is incomplete");
  }
  return decodeBrowserCustodyConditionalKeysetAuthority({
    schemaVersion: 1,
    normalizedMint: mintUrl,
    unit: keyset.unit,
    keysetId: keyset.id,
    denominationPublicKeys: { ...keyset.keys },
    inputFeePpk: keyset.fee,
    conditionId: conditional.conditionId,
    outcomeCollection: conditional.outcomeCollection,
    outcomeCollectionId: conditional.outcomeCollectionId,
    registeredAtUnixSeconds: conditional.registeredAt,
    finalExpiryUnixSeconds: keyset.expiry ?? null,
    curve: "secp256k1",
  });
}

function makeReceiveDraft(
  operation: DurableWalletReceiveOperation,
  transcript: SpeculativeCounterTranscript,
  counterStore: BrowserWalletCounterDexieStore,
  counterContext: BrowserWalletCounterContext,
  rebuild: (owner: DurableCustodyOwnerAuthorization) => Promise<BrowserReceiveDraft>,
): BrowserReceiveDraft {
  return { operation, counterPreparation: { transcript, counterStore, counterContext, rebuild } };
}

/** Bind a caller-owned prepared receive before it may call the mint. */
export async function bindPreparedBrowserDurableWalletReceiveOperation(input: {
  readonly operation: DurableWalletReceiveOperation;
  readonly wallet: BrowserDurableWalletReceiveWallet;
  readonly outgoingTransfer: (
    operation: DurableWalletReceiveOperation,
  ) => BrowserOutgoingCashuTransferRow;
  readonly context: BrowserDurableWalletReceiveContext;
}): Promise<DurableWalletReceiveOperation> {
  requireProductMsatUnit(input.operation.unit);
  const scope = browserWalletScope(input.context.seed);
  const adapter = new BrowserDurableCustodyAdapter(input.context.database ?? db);
  const now = input.context.now ?? Date.now;
  const randomId = input.context.randomId ?? (() => crypto.randomUUID());
  return await withWalletProfileLock(
    scope.scopeId,
    async () => {
      const owner = await claimOwner(adapter, scope, now, randomId);
      return await withReceiveScope(adapter, scope, owner, now, async () => {
        return bindReceiveDraftWithRetry(
          adapter,
          scope,
          input.operation,
          input.wallet,
          receiveDrafts.get(input.operation),
          input.outgoingTransfer,
          now,
          owner,
        );
      });
    },
    input.context.lockManager,
  );
}

/** Abort one un-applied reclaim receive in the same IndexedDB transaction as bearer-spent. */
export async function abortPreparedBrowserDurableWalletReceive(input: {
  readonly custodyOperationId: string;
  readonly transferId: string;
  readonly terminalOutgoingTransfer: BrowserOutgoingCashuTransferRow;
  readonly context: BrowserDurableWalletReceiveContext;
}): Promise<void> {
  const scope = browserWalletScope(input.context.seed);
  const database = input.context.database ?? db;
  input.context.requireCapturedProfile();
  await database.transaction(
    "rw",
    database.custodyOperations,
    database.custodyArtifacts,
    database.custodyActiveWork,
    database.outgoingCashuTransfers,
    async (transaction) => {
      const operationRow = await database.custodyOperations.get([
        scope.scopeId,
        input.custodyOperationId,
      ]);
      const transferRow = await database.outgoingCashuTransfers.get([
        scope.scopeId,
        input.transferId,
      ]);
      if (operationRow === undefined) throw new Error("browser reclaim abort operation is missing");
      if (transferRow === undefined) throw new Error("browser reclaim abort transfer is missing");
      const operation = decodeDurableCustodyRecord(operationRow.record);
      const current = decodeDurableOutgoingCashuTransfer(transferRow.transfer);
      const terminal = decodeDurableOutgoingCashuTransfer(input.terminalOutgoingTransfer.transfer);
      if (
        operation.operation.operationId !== input.custodyOperationId ||
        operation.operation.result.state !== "none" ||
        current.transferId !== input.transferId ||
        current.deliveryState !== "reclaim-prepared" ||
        terminal.transferId !== current.transferId ||
        terminal.deliveryState !== "bearer-spent" ||
        terminal.revision !== current.revision + 1
      ) {
        throw new Error("browser reclaim abort authority conflicts");
      }
      await database.custodyArtifacts
        .where("[scopeId+operationId]")
        .equals([scope.scopeId, input.custodyOperationId])
        .delete();
      await database.custodyActiveWork.delete([scope.scopeId, input.custodyOperationId]);
      await database.custodyOperations.delete([scope.scopeId, input.custodyOperationId]);
      await persistBrowserOutgoingCashuTransferRewrite(
        database,
        transaction,
        input.terminalOutgoingTransfer,
        { reclaimAborted: true },
      );
    },
  );
  input.context.requireCapturedProfile();
}

/** Replay persisted ordinary receives. This never prepares a second output plan. */
export async function recoverBrowserDurableWalletReceives(input: {
  readonly walletForMint: (
    mintUrl: string,
    unit: "sat" | "msat",
  ) => Promise<BrowserDurableWalletReceiveWallet>;
  readonly context: BrowserDurableWalletReceiveContext;
  readonly afterOperationId?: string | null;
}): Promise<{
  pending: number;
  repaired: readonly StoredProof[];
  lastAttemptedOperationId: string | null;
}> {
  const { context } = input;
  const scope = browserWalletScope(context.seed);
  const adapter = new BrowserDurableCustodyAdapter(context.database ?? db);
  const now = context.now ?? Date.now;
  const randomId = context.randomId ?? (() => crypto.randomUUID());
  const record = await nextWalletReceiveRecord(
    adapter,
    scope,
    context,
    input.afterOperationId ?? null,
  );
  if (record === null) return { pending: 0, repaired: [], lastAttemptedOperationId: null };
  requireProductMsatUnit(record.operation.custodyContext.unit);
  const repaired = await withWalletProfileLock(
    scope.scopeId,
    async () => {
      const owner = await claimOwner(adapter, scope, now, randomId);
      return withReceiveScope(adapter, scope, owner, now, async () => {
        try {
          return (await recoverReceiveRecord(input, adapter, scope, owner, record)) ?? [];
        } catch (error) {
          if (error instanceof Error && error.message === PRODUCT_MSAT_ERROR) throw error;
          return [];
        }
      });
    },
    context.lockManager,
  );
  const remaining = await nextWalletReceiveRecord(
    adapter,
    scope,
    context,
    record.operation.operationId,
  );
  return {
    pending: remaining === null ? 0 : 1,
    repaired,
    lastAttemptedOperationId: record.operation.operationId,
  };
}

async function nextWalletReceiveRecord(
  adapter: BrowserDurableCustodyAdapter,
  scope: DurableCustodyScope,
  context: BrowserDurableWalletReceiveContext,
  afterOperationId: string | null,
): Promise<DurableCustodyRecord | null> {
  let first: DurableCustodyRecord | null = null;
  let afterSeen = afterOperationId === null;
  let cursor: string | null = null;
  do {
    context.requireCapturedProfile();
    const page = await adapter.listRecoverablePage({
      scope,
      cursor,
      limit: RECOVERY_PAGE_LIMIT,
    });
    for (const record of page.records) {
      if (!isWalletReceiveRecord(record)) continue;
      first ??= record;
      if (afterSeen) return record;
      if (record.operation.operationId === afterOperationId) afterSeen = true;
    }
    cursor = page.nextCursor;
  } while (cursor !== null);
  return first;
}

async function recoverReceiveRecord(
  input: Parameters<typeof recoverBrowserDurableWalletReceives>[0],
  adapter: BrowserDurableCustodyAdapter,
  scope: DurableCustodyScope,
  owner: DurableCustodyOwnerAuthorization,
  record: DurableCustodyRecord,
): Promise<StoredProof[] | null> {
  const snapshot = await adapter.readOperationSnapshot(scope, record.operation.operationId);
  if (snapshot === null) throw new Error("browser wallet receive operation is missing");
  // Another tab can finish the selected receipt before we acquire the profile lock.
  if (snapshot.record.operation.state === "aborted") return [];
  const operation = receiveOperationFromSnapshot(snapshot.record, snapshot.artifacts);
  requireProductMsatUnit(operation.unit);
  const wallet = await input.walletForMint(operation.mintUrl, operation.unit as "sat" | "msat");
  input.context.requireCapturedProfile();
  const result = await runReceive("recover", operation.operationId, {
    scope,
    owner,
    custodyOperationId: record.operation.operationId,
    wallet,
    isImport: true,
    context: input.context,
    adapter,
  });
  input.context.requireCapturedProfile();
  return result.state === "nonterminal"
    ? null
    : toLegacyProofs(result.proofs, operation.mintUrl, operation.unit);
}

/** Read one stable page of current canonical proofs for legacy-cache repair. */
export async function readBrowserCurrentCustodyProofPage(input: {
  readonly context: BrowserDurableWalletReceiveContext;
  readonly selectability: "selectable" | "locked";
  readonly cursor: string | null;
}): Promise<{ proofs: readonly StoredProof[]; nextCursor: string | null }> {
  const scope = browserWalletScope(input.context.seed);
  const database = input.context.database ?? db;
  const rows = await database.custodyProofs
    .where("[scopeId+selectability+proofId]")
    .between(
      [scope.scopeId, input.selectability, input.cursor ?? PROOF_ID_MIN],
      [scope.scopeId, input.selectability, PROOF_ID_MAX],
      input.cursor === null,
      true,
    )
    .limit(RECOVERY_PAGE_LIMIT)
    .toArray();
  input.context.requireCapturedProfile();
  const decoded = rows.map(decodeBrowserCustodyProofRow);
  decoded.forEach(({ unit }) => requireProductMsatUnit(unit));
  const proofs = decoded.map(storedProofFromCustodyRow);
  const nextCursor = rows.length < RECOVERY_PAGE_LIMIT ? null : decoded.at(-1)!.proofId;
  return { proofs, nextCursor };
}

async function createReceiveBinding(
  scope: DurableCustodyScope,
  operation: DurableWalletReceiveOperation,
  wallet: BrowserDurableWalletReceiveWallet,
) {
  const custodyOperation = toDurableCustodyProofOperationInput(operation);
  await wallet.ensureOperableKeysets?.([
    operation.preview.keysetId,
    ...operation.preview.inputs.map((p) => p.id),
  ]);
  const applicationAuthority =
    operation.asset === "conditional"
      ? conditionalReceiveKeysetAuthority(
          operation.mintUrl,
          wallet.getKeyset(operation.preview.keysetId),
        )
      : null;
  if (operation.asset === "conditional") {
    requireConditionalReceiveFee(operation, applicationAuthority!);
  }
  const authority = prepareDurableCustodyMintOperationAuthority({
    operation: custodyOperation,
    keysets: receiveKeysets(custodyOperation, wallet, operation.asset),
    applicationAuthority,
  });
  return {
    record: createDurableCustodyProofOperation({
      scope,
      operation: custodyOperation,
      facts: authority.facts,
      inventoryAccountId: null,
      exactBoundary: {
        method: "POST",
        path: "/v1/swap",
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

function browserReceiveCustodyOperationId(scope: DurableCustodyScope, operationId: string): string {
  return deriveDurableCustodyOperationId(scope.scopeId, {
    retainedOperationKey: operationId,
    binding: { kind: "wallet", activityId: operationId, stage: "receive" },
  });
}

function requireConditionalReceiveFee(
  operation: DurableWalletReceiveOperation,
  authority: BrowserCustodyConditionalKeysetAuthority,
): void {
  if (operation.asset !== "conditional") {
    throw new Error("browser wallet receive is not conditional");
  }
  const fee =
    (BigInt(operation.preview.inputs.length) * BigInt(authority.inputFeePpk) + 999n) / 1000n;
  if (operation.unit !== "msat" || operation.preview.fees !== fee.toString()) {
    throw new Error("browser conditional wallet receive fee conflicts with keyset authority");
  }
}

function validateReceiveOperationAuthority(
  operation: DurableWalletReceiveOperation,
  authority: ReturnType<typeof assertDurableCustodyMintOperationAuthority>,
  wallet?: BrowserDurableWalletReceiveWallet,
): BrowserCustodyConditionalKeysetAuthority | undefined {
  if (operation.asset === "regular") {
    if (authority.applicationAuthority !== null) {
      throw new Error("browser regular wallet receive has conditional authority");
    }
    return undefined;
  }
  const appAuthority = decodeBrowserCustodyConditionalKeysetAuthority(
    authority.applicationAuthority,
  );
  const keyset = authority.keysets[0];
  if (
    authority.keysets.length !== 1 ||
    keyset === undefined ||
    keyset.identity.kind !== "conditional" ||
    appAuthority.normalizedMint !== operation.mintUrl ||
    appAuthority.unit !== operation.unit ||
    appAuthority.keysetId !== operation.preview.keysetId ||
    keyset.canonicalMintUrl !== appAuthority.normalizedMint ||
    keyset.unit !== appAuthority.unit ||
    keyset.id !== appAuthority.keysetId ||
    keyset.inputFeePpk !== appAuthority.inputFeePpk ||
    keyset.finalExpiry !== appAuthority.finalExpiryUnixSeconds ||
    keyset.identity.conditionId !== appAuthority.conditionId ||
    keyset.identity.outcomeCollection !== appAuthority.outcomeCollection ||
    keyset.identity.outcomeCollectionId !== appAuthority.outcomeCollectionId ||
    !samePublicKeys(keyset.keys, appAuthority.denominationPublicKeys)
  ) {
    throw new Error("browser conditional wallet receive keyset authority conflicts");
  }
  requireConditionalReceiveFee(operation, appAuthority);
  if (wallet !== undefined) registerPersistedConditionalKeyset(wallet, appAuthority);
  return appAuthority;
}

function samePublicKeys(
  left: Readonly<Record<string, string>>,
  right: Readonly<Record<string, string>>,
): boolean {
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every((key, index) => key === rightKeys[index] && left[key] === right[key])
  );
}

function registerPersistedConditionalKeyset(
  wallet: BrowserDurableWalletReceiveWallet,
  authority: BrowserCustodyConditionalKeysetAuthority,
): void {
  const register = wallet.keyChain?.registerConditionalKeyset;
  if (register === undefined) {
    throw new Error("browser conditional wallet receive keyset registry is unavailable");
  }
  const conditional = {
    conditionId: authority.conditionId,
    outcomeCollection: authority.outcomeCollection,
    outcomeCollectionId: authority.outcomeCollectionId,
    registeredAt: authority.registeredAtUnixSeconds,
  };
  const meta: BrowserReceiveConditionalKeysetMeta = {
    id: authority.keysetId,
    unit: authority.unit,
    active: true,
    input_fee_ppk: authority.inputFeePpk,
    ...(authority.finalExpiryUnixSeconds === null
      ? {}
      : { final_expiry: authority.finalExpiryUnixSeconds }),
    conditional,
  };
  const registered = register.call(wallet.keyChain, meta, {
    ...meta,
    keys: { ...authority.denominationPublicKeys },
  });
  if (
    registered.id !== authority.keysetId ||
    registered.unit !== authority.unit ||
    registered.fee !== authority.inputFeePpk ||
    !registered.verify()
  ) {
    throw new Error("browser conditional wallet receive keyset registration failed");
  }
}

async function bindReceiveOperation(
  adapter: BrowserDurableCustodyAdapter,
  scope: DurableCustodyScope,
  owner: DurableCustodyOwnerAuthorization,
  binding: Awaited<ReturnType<typeof createReceiveBinding>>,
  counterPreparation: BrowserReceiveCounterPreparation,
  outgoingTransfer?: BrowserOutgoingCashuTransferRow,
): Promise<void> {
  const apply = (
    transaction: Parameters<BrowserDurableCustodyAdapter["transact"]>[1] extends (
      transaction: infer T,
    ) => unknown
      ? T
      : never,
  ) => bindNewDurableCustodyProofOperation(transaction, binding.record, binding.artifacts);
  const selection = {
    scope,
    owner,
    operationRows: [{ operationId: binding.record.operation.operationId, expectedRevision: null }],
  };
  await adapter.transactAtomic(selection, apply, {
    ...(outgoingTransfer === undefined ? {} : { outgoingTransfer, outgoingAdmission: null }),
    walletCounterAuthority: {
      beforePersist: async () => {
        for (const change of counterPreparation.transcript.changes()) {
          await counterPreparation.counterStore.compareAndAdvanceInCurrentTransaction(
            Dexie.currentTransaction!,
            counterPreparation.counterContext,
            change,
          );
        }
      },
      afterPersist: () => undefined,
    },
  });
}

async function bindReceiveDraftWithRetry(
  adapter: BrowserDurableCustodyAdapter,
  scope: DurableCustodyScope,
  originalOperation: DurableWalletReceiveOperation,
  wallet: BrowserDurableWalletReceiveWallet,
  initialDraft: BrowserReceiveDraft | undefined,
  outgoingTransferFor:
    | ((operation: DurableWalletReceiveOperation) => BrowserOutgoingCashuTransferRow)
    | undefined,
  now: () => number,
  owner: DurableCustodyOwnerAuthorization,
): Promise<DurableWalletReceiveOperation> {
  let draft = initialDraft;
  let operation = originalOperation;
  for (let attempt = 0; attempt < RECEIVE_PREPARATION_ATTEMPTS; attempt += 1) {
    if (draft !== undefined) operation = draft.operation;
    const binding = await createReceiveBinding(scope, operation, wallet);
    const custodyOperationId = binding.record.operation.operationId;
    const existing = await adapter.readOperationSnapshot(scope, custodyOperationId);
    if (existing !== null) {
      const saved = receiveOperationFromSnapshot(existing.record, existing.artifacts, wallet);
      assertSavedReceiveWinner(operation, saved);
      return saved;
    }
    if (draft === undefined) {
      throw new Error("browser receive preparation is missing its speculative counter transcript");
    }
    const outgoingTransfer = outgoingTransferFor?.(operation);
    try {
      await bindReceiveOperation(
        adapter,
        scope,
        ownerAt(owner, now()),
        binding,
        draft.counterPreparation,
        outgoingTransfer,
      );
      return operation;
    } catch (error) {
      const saved = await adapter.readOperationSnapshot(scope, custodyOperationId);
      if (saved !== null) {
        const selected = receiveOperationFromSnapshot(saved.record, saved.artifacts, wallet);
        assertSavedReceiveWinner(operation, selected);
        return selected;
      }
      if (
        !(error instanceof BrowserWalletCounterSnapshotConflictError) ||
        attempt + 1 >= RECEIVE_PREPARATION_ATTEMPTS
      ) {
        throw error;
      }
      draft = await draft.counterPreparation.rebuild(owner);
    }
  }
  throw new Error("browser receive counter preparation did not commit");
}

function assertSavedReceiveWinner(
  expected: DurableWalletReceiveOperation,
  saved: DurableWalletReceiveOperation,
): void {
  if (
    saved.operationId !== expected.operationId ||
    saved.kind !== "wallet-receive" ||
    deriveDurableCustodyArtifactFingerprint(saved) !==
      deriveDurableCustodyArtifactFingerprint(expected)
  ) {
    throw new Error("browser wallet receive saved operation conflicts with its request");
  }
}

function assertSavedReceiveMatchesInput(
  operation: DurableWalletReceiveOperation,
  input: BrowserDurableWalletReceiveInput,
): void {
  const sourceProofs =
    input.asset === "conditional"
      ? input.conditionalInputProofs
      : getDecodedToken(
          input.token,
          operation.preview.inputs.map(({ id }) => id),
        ).proofs;
  if (sourceProofs === undefined || sourceProofs.length === 0) {
    throw new Error("browser wallet receive saved operation source is unavailable");
  }
  const expectedAsset = input.asset ?? "regular";
  if (
    operation.operationId !== input.operationId ||
    operation.mintUrl !== input.mintUrl ||
    operation.unit !== input.unit ||
    operation.asset !== expectedAsset ||
    deriveDurableCustodyArtifactFingerprint(operation.preview.inputs) !==
      deriveDurableCustodyArtifactFingerprint(sourceProofs.map(serializeDurableWalletProof))
  ) {
    throw new Error("browser wallet receive saved operation conflicts with its request");
  }
}

async function runReceive(
  mode: "execute" | "recover",
  operationId: string,
  runtime: BrowserReceiveRuntime,
) {
  const result = await runDurableWalletReceiveOperation({
    mode,
    // For imports, use the SDK policy that waits on SPENT + PENDING. Its "receive"
    // policy would end that swap. Outgoing transfers handle settlement separately.
    settle: runtime.isImport ? "reclaim" : undefined,
    operationId,
    wallet: runtime.wallet,
    store: receiveOperationStore(runtime),
    restoreExactOutputs: (restore) => restoreExactReceiveOutputs(runtime.wallet, restore),
  });
  // A keyset refusal leaves unspent inputs that may only be available in this receipt.
  if (runtime.isImport && (result.state === "recipient-spent" || result.state === "partly-spent")) {
    const { adapter, scope, custodyOperationId, context } = runtime;
    context.requireCapturedProfile();
    const record = await adapter.readOperation(scope, custodyOperationId);
    context.requireCapturedProfile();
    if (
      record === null ||
      record.operation.retainedOperationKey !== operationId ||
      record.operation.result.state !== "none"
    ) {
      throw new Error("browser wallet receive abort authority conflicts");
    }
    if (record.operation.state === "aborted") return result;
    const authorization = ownerAt(runtime.owner, (context.now ?? Date.now)());
    const expectedRevision = record.revision;
    await adapter.transact(selection(scope, authorization, record), (transaction) => {
      context.requireCapturedProfile();
      transaction.transitionOperation({
        operationId: custodyOperationId,
        expectedRevision,
        transition: { kind: "abort", authorization, expectedRevision },
      });
    });
  }
  return result;
}

function receiveOperationStore(runtime: BrowserReceiveRuntime) {
  return {
    loadOperation: (operationId: string) => loadReceiveOperation(runtime, operationId),
    persistCompletedResult: (input: {
      operation: DurableWalletReceiveOperation;
      result: Readonly<Record<string, readonly Proof[]>>;
    }) => persistReceiveResult(runtime, input.operation, input.result),
  };
}

async function loadReceiveOperation(runtime: BrowserReceiveRuntime, requestedOperationId: string) {
  runtime.context.requireCapturedProfile();
  const snapshot = await runtime.adapter.readOperationSnapshot(
    runtime.scope,
    runtime.custodyOperationId,
  );
  runtime.context.requireCapturedProfile();
  if (snapshot === null) return null;
  const operation = receiveOperationFromSnapshot(
    snapshot.record,
    snapshot.artifacts,
    runtime.wallet,
  );
  if (operation.operationId !== requestedOperationId) {
    throw new Error("browser wallet receive operation identity is foreign");
  }
  if (snapshot.record.operation.state === "aborted") {
    throw new Error("browser wallet receive operation was aborted");
  }
  if (snapshot.record.operation.result.state === "none") {
    return { operation, state: "prepared" as const, result: null };
  }
  const proofs =
    snapshot.record.operation.result.state === "applied"
      ? verifiedReceiveProofs(snapshot.record, snapshot.artifacts)
      : await applyStagedReceive({
          ...runtime,
          record: snapshot.record,
          operation,
          artifacts: snapshot.artifacts,
        });
  return { operation, state: "completed" as const, result: { receive: proofs } };
}

async function persistReceiveResult(
  runtime: BrowserReceiveRuntime,
  operation: DurableWalletReceiveOperation,
  result: Readonly<Record<string, readonly Proof[]>>,
) {
  runtime.context.requireCapturedProfile();
  const snapshot = await runtime.adapter.readOperationSnapshot(
    runtime.scope,
    runtime.custodyOperationId,
  );
  if (snapshot === null) throw new Error("browser wallet receive operation is missing");
  const prepared = prepareDurableCustodyVerifiedMintResult({
    record: snapshot.record,
    exactAuthority: exactAuthority(snapshot.record, snapshot.artifacts),
    result,
  });
  if (runtime.completeOutgoingTransfer !== undefined) {
    return persistReceiveResultAndCompleteOutgoing(
      runtime,
      snapshot.record,
      prepared,
      operation,
      result,
    );
  }
  if (snapshot.record.operation.result.state === "none") {
    await stageReceiveResult(runtime, snapshot.record, prepared);
  }
  const staged = await runtime.adapter.readOperation(runtime.scope, runtime.custodyOperationId);
  if (staged === null) throw new Error("browser wallet receive staged operation is missing");
  if (staged.operation.result.state !== "applied") {
    await applyStagedReceive({ ...runtime, record: staged, operation });
  }
  return "completed" as const;
}

async function persistReceiveResultAndCompleteOutgoing(
  runtime: BrowserReceiveRuntime,
  record: DurableCustodyRecord,
  prepared: ReturnType<typeof prepareDurableCustodyVerifiedMintResult>,
  operation: DurableWalletReceiveOperation,
  result: Readonly<Record<string, readonly Proof[]>>,
) {
  const successors = createReceiveSuccessors({ ...runtime, operation }, prepared.proofs);
  const authorization = ownerAt(runtime.owner, (runtime.context.now ?? Date.now)());
  const outgoingTransfer = runtime.completeOutgoingTransfer!(result.receive ?? []);
  await runtime.adapter.transactAtomic(
    selection(runtime.scope, authorization, record),
    (transaction) => {
      stageDurableCustodyPreparedMintResult({ transaction, record, prepared, authorization });
      const staged = transaction.getOperation(record.operation.operationId);
      if (!staged || staged.operation.result.exactResult === null) {
        throw new Error("browser wallet receive result staging failed");
      }
      transaction.applyVerifiedResult({
        operationId: staged.operation.operationId,
        expectedRevision: staged.revision,
        authorization,
        outputPlanFingerprint: staged.operation.outputPlan.outputPlanFingerprint,
        resultHandle: staged.operation.result.resultHandle!,
        resultFingerprint: staged.operation.result.resultFingerprint!,
        successorAdmission: {
          scopeId: staged.scope.scopeId,
          operationId: staged.operation.operationId,
          admissionId: `wallet-receive:${staged.operation.result.resultFingerprint!}`,
          proofRows: successors.map(({ proof, expectedRevision }) => ({
            proofId: proof.proofId,
            expectedRevision,
            admittedRevision: proof.revision,
          })),
        },
      });
    },
    {
      successorProofs: { [record.operation.operationId]: successors },
      outgoingTransfer,
      outgoingAdmission: null,
      ...(runtime.context.injectFault === undefined
        ? {}
        : { injectFault: runtime.context.injectFault }),
    },
  );
  return "completed" as const;
}

async function stageReceiveResult(
  runtime: BrowserReceiveRuntime,
  record: DurableCustodyRecord,
  prepared: ReturnType<typeof prepareDurableCustodyVerifiedMintResult>,
): Promise<void> {
  const authorization = ownerAt(runtime.owner, (runtime.context.now ?? Date.now)());
  await runtime.adapter.transact(selection(runtime.scope, authorization, record), (transaction) =>
    stageDurableCustodyPreparedMintResult({
      transaction,
      record,
      prepared,
      authorization,
    }),
  );
}

function verifiedReceiveProofs(
  record: DurableCustodyRecord,
  artifacts: readonly { reference: { artifactId: string }; artifact: { artifact: unknown } }[],
): Proof[] {
  return readDurableCustodyVerifiedMintResult({
    record,
    exactAuthority: exactAuthority(record, artifacts),
    exactResult: exactResult(record, artifacts),
  }).proofs.map(({ proof }) => proof);
}

async function applyStagedReceive(
  input: BrowserReceiveRuntime & {
    record: DurableCustodyRecord;
    operation: DurableWalletReceiveOperation;
    artifacts?: readonly { reference: { artifactId: string }; artifact: { artifact: unknown } }[];
  },
): Promise<Proof[]> {
  const snapshot = input.artifacts
    ? { record: input.record, artifacts: input.artifacts }
    : await input.adapter.readOperationSnapshot(input.scope, input.record.operation.operationId);
  if (snapshot === null || snapshot.record.operation.result.state === "none") {
    throw new Error("browser wallet receive result is not staged");
  }
  if (snapshot.record.operation.result.state === "applied") {
    return verifiedReceiveProofs(snapshot.record, snapshot.artifacts);
  }
  const verified = readDurableCustodyVerifiedMintResult({
    record: snapshot.record,
    exactAuthority: exactAuthority(snapshot.record, snapshot.artifacts),
    exactResult: exactResult(snapshot.record, snapshot.artifacts),
  });
  const mintAuthority = assertDurableCustodyMintOperationAuthority(
    snapshot.record,
    exactAuthority(snapshot.record, snapshot.artifacts),
  );
  const conditionalKeyset = validateReceiveOperationAuthority(
    input.operation,
    mintAuthority,
    input.wallet,
  );
  const successors = createReceiveSuccessors(input, verified.proofs, conditionalKeyset);
  const authorization = ownerAt(input.owner, (input.context.now ?? Date.now)());
  await input.adapter.transact(
    selection(input.scope, authorization, snapshot.record),
    (transaction) =>
      transaction.applyVerifiedResult({
        operationId: snapshot.record.operation.operationId,
        expectedRevision: snapshot.record.revision,
        authorization,
        outputPlanFingerprint: snapshot.record.operation.outputPlan.outputPlanFingerprint,
        resultHandle: snapshot.record.operation.result.resultHandle!,
        resultFingerprint: snapshot.record.operation.result.resultFingerprint!,
        successorAdmission: {
          scopeId: input.scope.scopeId,
          operationId: snapshot.record.operation.operationId,
          admissionId: `wallet-receive:${snapshot.record.operation.result.resultFingerprint!}`,
          proofRows: successors.map(({ proof, expectedRevision }) => ({
            proofId: proof.proofId,
            expectedRevision,
            admittedRevision: proof.revision,
          })),
        },
      }),
    {
      successorProofs: { [snapshot.record.operation.operationId]: successors },
      ...(input.context.injectFault === undefined
        ? {}
        : { injectFault: input.context.injectFault }),
    },
  );
  return verified.proofs.map(({ proof }) => proof);
}

function createReceiveSuccessors(
  input: Pick<BrowserReceiveRuntime, "scope" | "context"> & {
    operation: DurableWalletReceiveOperation;
  },
  proofs: ReturnType<typeof readDurableCustodyVerifiedMintResult>["proofs"],
  conditionalKeyset?: BrowserCustodyConditionalKeysetAuthority,
) {
  const observedAtMs = (input.context.now ?? Date.now)();
  const locators = receiveProofLocators(input.operation, proofs, input.context.seed);
  if (input.operation.asset === "conditional" && conditionalKeyset === undefined) {
    throw new Error("browser conditional wallet receive keyset authority is missing");
  }
  return proofs.map(({ proof }) => ({
    proof: createBrowserCustodyProofRow({
      scopeId: input.scope.scopeId,
      normalizedMint: input.operation.mintUrl,
      unit: input.operation.unit as "sat" | "msat",
      proof,
      asset:
        input.operation.asset === "conditional"
          ? {
              kind: "conditional",
              conditionId: conditionalKeyset!.conditionId,
              outcomeCollection: conditionalKeyset!.outcomeCollection,
            }
          : { kind: "regular" },
      receivedAtMs: observedAtMs,
    }),
    expectedRevision: null,
    derivationLocator: requiredReceiveProofLocator(locators, proof.secret),
    ...(conditionalKeyset === undefined ? {} : { conditionalKeyset }),
  }));
}

function receiveProofLocators(
  operation: DurableWalletReceiveOperation,
  proofs: readonly { readonly proof: Proof }[],
  seed: Uint8Array,
) {
  const range = operation.derivationRange;
  if (range === null) throw new Error("browser wallet receive derivation range is missing");
  const located = locateSeedDerivedProofLineage({
    seed,
    keysetId: range.keysetId,
    counterStart: range.counterStart,
    counterCount: range.counterCount,
    proofs: proofs.map(({ proof }) => proof),
  });
  return new Map(located.map(({ secret, ...locator }) => [secret, locator]));
}

function requiredReceiveProofLocator(
  locators: ReturnType<typeof receiveProofLocators>,
  secret: string,
) {
  const locator = locators.get(secret);
  if (locator === undefined)
    throw new Error("browser wallet receive derivation locator is missing");
  return locator;
}

function selection(
  scope: DurableCustodyScope,
  owner: DurableCustodyOwnerAuthorization,
  record: DurableCustodyRecord,
) {
  return {
    scope,
    owner,
    operationRows: [
      { operationId: record.operation.operationId, expectedRevision: record.revision },
    ],
  };
}

function receiveOperationFromSnapshot(
  record: DurableCustodyRecord,
  artifacts: readonly { reference: { artifactId: string }; artifact: { artifact: unknown } }[],
  wallet?: BrowserDurableWalletReceiveWallet,
): DurableWalletReceiveOperation {
  const authority = assertDurableCustodyMintOperationAuthority(
    record,
    exactAuthority(record, artifacts),
  );
  const operation = requireDurableWalletOperationFromCustody(authority.operation);
  if (
    operation.kind !== "wallet-receive" ||
    operation.operationId !== record.operation.retainedOperationKey ||
    operation.mintUrl !== record.operation.custodyContext.normalizedMint
  ) {
    throw new Error("browser wallet receive authority is foreign");
  }
  validateReceiveOperationAuthority(operation, authority, wallet);
  return operation;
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

function exactResult(
  record: DurableCustodyRecord,
  artifacts: readonly { reference: { artifactId: string }; artifact: { artifact: unknown } }[],
) {
  const reference = record.operation.result.exactResult;
  if (reference === null) throw new Error("browser wallet receive result is missing");
  return requiredArtifact(artifacts, reference.artifactId);
}

function requiredArtifact(
  artifacts: readonly { reference: { artifactId: string }; artifact: { artifact: unknown } }[],
  artifactId: string,
) {
  const artifact = artifacts.find(({ reference }) => reference.artifactId === artifactId)?.artifact;
  if (artifact === undefined) throw new Error("browser wallet receive artifact is missing");
  return artifact as ReturnType<typeof prepareDurableCustodyExactArtifact>;
}

function receiveKeysets(
  operation: DurableCustodyProofOperationInput,
  wallet: BrowserDurableWalletReceiveWallet,
  asset: DurableWalletReceiveOperation["asset"],
) {
  const ids = new Set([
    ...operation.inputs.map(({ id }) => id),
    ...Object.values(operation.outputs).flatMap((outputs) =>
      outputs.map(({ blindedMessage }) => blindedMessage.id),
    ),
  ]);
  return [...ids].map((id) => {
    assertCanonicalNut02V2KeysetId(id, "browser wallet receive keyset id");
    const keyset = wallet.getKeyset(id);
    if (keyset.id !== id || keyset.unit !== operation.metadata?.unit || !keyset.verify()) {
      throw new Error("browser wallet receive keyset is invalid");
    }
    const conditional = asset === "conditional";
    if (conditional !== (keyset.conditional !== undefined)) {
      throw new Error("browser wallet receive keyset asset is foreign");
    }
    return {
      canonicalMintUrl: operation.mintUrl,
      id,
      unit: keyset.unit,
      keys: Object.fromEntries(Object.entries(keyset.keys)),
      inputFeePpk: keyset.fee,
      finalExpiry: keyset.expiry ?? null,
      identity: conditional
        ? {
            kind: "conditional" as const,
            conditionId: keyset.conditional!.conditionId,
            outcomeCollection: keyset.conditional!.outcomeCollection,
            outcomeCollectionId: keyset.conditional!.outcomeCollectionId,
          }
        : { kind: "regular" as const },
    };
  });
}

async function restoreExactReceiveOutputs(
  wallet: BrowserDurableWalletReceiveWallet,
  input: {
    readonly outputs: readonly {
      blindedMessage: { amount: string; id: string; B_: string };
      blindingFactor: string;
      secret: string;
      ephemeralE: string | null;
    }[];
  },
): Promise<Readonly<Record<string, readonly Proof[]>>> {
  const outputs = input.outputs.map((output) =>
    deserializeDurableCustodyOutput({
      blindedMessage: output.blindedMessage,
      blindingFactor: output.blindingFactor,
      secret: output.secret,
      ...(output.ephemeralE === null ? {} : { ephemeralE: output.ephemeralE }),
    }),
  );
  await wallet.ensureOperableKeysets?.(outputs.map((o) => o.blindedMessage.id));
  const response = await wallet.mint.restore({
    outputs: outputs.map(({ blindedMessage }) => blindedMessage),
  });
  if (response.outputs.length === 0 && response.signatures.length === 0) return { receive: [] };
  if (response.outputs.length !== outputs.length || response.signatures.length !== outputs.length) {
    throw new Error("browser wallet receive restore response is incomplete");
  }
  const signatures = new Map(
    response.outputs.map((output, index) => [output.B_, response.signatures[index]]),
  );
  if (signatures.size !== outputs.length)
    throw new Error("browser wallet receive restore response is foreign");
  const proofs = outputs.map((output) => {
    const signature = signatures.get(output.blindedMessage.B_);
    if (signature === undefined)
      throw new Error("browser wallet receive restore output is missing");
    const keyset = wallet.getKeyset(output.blindedMessage.id);
    if (!keyset.verify()) throw new Error("browser wallet receive restore keyset is invalid");
    return output.toProof(signature as never, keyset as never);
  });
  return { receive: proofs };
}

function isWalletReceiveRecord(record: DurableCustodyRecord): boolean {
  return (
    record.operation.semanticKind === "generic-receive" &&
    record.operation.retainedOperationKey.startsWith("wallet-receive:")
  );
}

function toLegacyProofs(proofs: readonly Proof[], mintUrl: string, unit: string): StoredProof[] {
  requireProductMsatUnit(unit);
  return proofs.map((proof) => ({
    ...proof,
    mintUrl,
    baseAsset: "sat",
    unit,
  }));
}

function requireProductMsatUnit(unit: unknown): asserts unit is "msat" {
  if (unit !== "msat") throw new Error(PRODUCT_MSAT_ERROR);
}

async function claimOwner(
  adapter: BrowserDurableCustodyAdapter,
  scope: DurableCustodyScope,
  now: () => number,
  randomId: () => string,
): Promise<DurableCustodyOwnerAuthorization> {
  const observedAtMs = now();
  return adapter.claimScope(scope, {
    incarnationId: `browser-wallet-receive:${randomId()}`,
    observedAtMs,
    leaseExpiresAtMs: observedAtMs + SCOPE_LEASE_MS,
  });
}

async function withReceiveScope<T>(
  adapter: BrowserDurableCustodyAdapter,
  scope: DurableCustodyScope,
  owner: DurableCustodyOwnerAuthorization,
  now: () => number,
  action: () => Promise<T>,
): Promise<T> {
  let actionFailed = false;
  try {
    return await action();
  } catch (error) {
    actionFailed = true;
    throw error;
  } finally {
    try {
      await adapter.releaseScope(scope, ownerAt(owner, now()));
    } catch (error) {
      if (!actionFailed) throw error;
    }
  }
}

function ownerAt(
  owner: DurableCustodyOwnerAuthorization,
  observedAtMs: number,
): DurableCustodyOwnerAuthorization {
  return { ...owner, observedAtMs };
}
