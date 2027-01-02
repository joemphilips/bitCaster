import { wakeOnUnfinished } from "./browserCtfRangeOrderRecoveryWake";
import { refreshPlanKeyset } from "./browserMintKeysetPin";
import Dexie from "dexie";
import { requireSupportedCashuKeysetId } from "@bitcaster/client-sdk";
import { type Proof, type ProofState, type SwapPreview } from "@cashu/cashu-ts";
import {
  admitDurableOutgoingCashuToken,
  classifyDurableOutgoingBearerProofStates,
  createDurableOutgoingCashuTransfer,
  decodeDurableOutgoingCashuTransfer,
  durableOutgoingCashuStorageReservationBytes,
  runDurableOutgoingCashuTransfer,
  scheduleDurableOutgoingCashuRecoveryRetry,
  DURABLE_OUTGOING_CASHU_RECOVERY_BYTES_MAX,
  DURABLE_OUTGOING_CASHU_RECOVERY_PAGE_LIMIT_MAX,
  type DurableOutgoingCashuCoordinatorInput,
  type DurableOutgoingCashuRefusalAdapter,
  type DurableOutgoingCashuDuePage,
  type DurableOutgoingCashuRecoveryCursor,
  type DurableOutgoingCashuTransfer,
  type DurableOutgoingCashuRecipientAcknowledgement,
} from "@bitcaster/client-sdk/durableOutgoingCashuTransfer";
import {
  createDurableCustodyProofOperation,
  bindNewDurableCustodyProofOperation,
} from "@bitcaster/client-sdk/durableCustodyProofOperationRecord";
import {
  assertDurableCustodyMintOperationAuthority,
  prepareDurableCustodyMintOperationAuthority,
  prepareDurableCustodyVerifiedMintResult,
  stageDurableCustodyPreparedMintResult,
} from "@bitcaster/client-sdk/durableCustodyMintResult";
import {
  deriveDurableCustodyArtifactFingerprint,
  deriveDurableCustodyProofId,
  type DurableCustodyExactArtifact,
  type DurableCustodyOwnerAuthorization,
  type DurableCustodyRecord,
} from "@bitcaster/client-sdk/durableCustody";
import { resolveMarketFundingReceipt } from "@bitcaster/client-sdk/marketFundingDelivery";
import { createDurableCustodyProofMaterialRecord } from "@bitcaster/client-sdk/durableCustodyProofMaterial";
import {
  hydrateDurableWalletProof,
  requireDurableWalletOperationFromCustody,
  serializeDurableWalletProof,
  toDurableCustodyProofOperationInput,
  type DurableWalletSendOperation,
  verifyDurableWalletSendResult,
} from "@bitcaster/client-sdk/durableWalletOperation";
import {
  deriveDurableWalletProofSecret,
  type DurableWalletProofDerivationLocator,
} from "@bitcaster/client-sdk/durableWalletProofDerivationLocator";
import { browserCustodyOperationId, browserWalletScope } from "./browserCtfRangeOrderSource";
import { browserRangeCustodyOperationId } from "./browserRangeCustodyIdentity";
import { browserOutgoingCounterPreparationFor } from "./browserOutgoingCounterPreparation";
import { readBrowserRecoveryIndexAfterMintRefusal } from "./browserRecoveryIndex";
import { normalizeUrl } from "./url";
import { BrowserWalletCounterSnapshotConflictError } from "../stores/browser-wallet-counter-db";
import { withWalletProfileLock } from "./walletProfileLock";
import {
  BrowserDurableCustodyAdapter,
  createBrowserCustodyProofRow,
  persistBrowserOutgoingCashuTransferRewrite,
  type BrowserMarketFundingHeadMutation,
  type StagedBrowserCustodyProof,
} from "../stores/durable-custody-db";
import {
  db,
  browserOutgoingPredecessorKey,
  decodeBrowserOutgoingCashuTransferRow as decodeOutgoingRow,
  findBrowserOutgoingCashuTransferByPredecessor,
  readBrowserMarketFundingHead,
  type BitcasterDB,
  type BrowserOutgoingCashuTransferAdmissionRow,
  type BrowserOutgoingCashuTransferRow,
} from "../stores/proof-db";

const SCOPE_LEASE_MS = 10 * 60 * 1_000;
const CURSOR_HIGH = "\uffff";
const DUE_MINT_DISCOVERY_KEY_LIMIT = DURABLE_OUTGOING_CASHU_RECOVERY_PAGE_LIMIT_MAX;
const OUTGOING_PREPARATION_ATTEMPTS = 3;

type BrowserOutgoingScopeOwner = DurableCustodyOwnerAuthorization & {
  readonly leaseExpiresAtMs: number;
};

export interface BrowserDurableOutgoingCashuWallet {
  completeSwap(preview: SwapPreview): Promise<{ readonly keep: Proof[]; readonly send: Proof[] }>;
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
  /** The NUT-09 client. Without it, a refused send keeps its inputs locked. */
  readonly mint?: DurableOutgoingCashuRefusalAdapter["mint"];
}

export interface BrowserDurableOutgoingCashuContext {
  readonly seed: Uint8Array;
  readonly database?: BitcasterDB;
  readonly now?: () => number;
  readonly randomId?: () => string;
  readonly lockManager?: Pick<LockManager, "request">;
  readonly injectFault?: "before-commit" | "after-commit";
  readonly injectBindFault?: "before-commit" | "after-commit";
  requireCapturedProfile(): void;
}

export interface ExecuteBrowserDurableOutgoingCashuTransferInput {
  readonly marketFundingAttempt?: {
    readonly expectedPreviousTransferId: string | null;
    readonly conditionId: string;
    readonly divisibility: number;
    readonly requireCredited: (transfer: DurableOutgoingCashuTransfer) => Promise<void>;
  };
  readonly transfer: Omit<DurableOutgoingCashuCoordinatorInput["transfer"], "walletScopeId">;
  /** Reuse one exact durable-recipient product while the wallet lock is held. */
  readonly reuseRecipientBinding?: boolean;
  /** Reuse one exact transfer id while the wallet lock is held. */
  readonly reuseTransferId?: boolean;
  /** This callback may select a plan once. Recovery never calls it. */
  readonly prepareWalletSendOperation: () => Promise<DurableWalletSendOperation>;
  /** Makes only the exact funded asset available before the final outgoing lock. */
  readonly preflightFundedAsset: () => Promise<void>;
  /** Exact locators align with `preview.keepOutputs`; recovery never recalculates them. */
  readonly keepProofDerivationLocators: readonly (DurableWalletProofDerivationLocator | null)[];
  readonly wallet: BrowserDurableOutgoingCashuWallet;
  readonly restoreExactOutputs: DurableOutgoingCashuCoordinatorInput["restoreExactOutputs"];
  readonly context: BrowserDurableOutgoingCashuContext;
}

/** Persist exact authority before mint I/O. Token presentation remains a caller action. */
export async function executeBrowserDurableOutgoingCashuTransfer(
  input: ExecuteBrowserDurableOutgoingCashuTransferInput,
): Promise<DurableOutgoingCashuTransfer> {
  const scope = browserWalletScope(input.context.seed);
  const adapter = new BrowserDurableCustodyAdapter(input.context.database ?? db);
  input.context.requireCapturedProfile();
  const preliminary = await findReusableRecipientTransfer(input, scope.scopeId);
  input.context.requireCapturedProfile();
  if (preliminary === null) {
    // Targeted recovery acquires the wallet-profile lock. Do not nest that lock.
    await input.preflightFundedAsset();
    input.context.requireCapturedProfile();
  }
  const attempt = withBrowserOutgoingScope(input.context, scope.scopeId, async (owner) => {
    input.context.requireCapturedProfile();
    const existing = await findReusableRecipientTransfer(input, scope.scopeId);
    input.context.requireCapturedProfile();
    if (existing !== null) {
      if (existing.token !== null) return existing;
      return runBrowserOutgoingCoordinator({
        context: input.context,
        adapter,
        owner,
        wallet: input.wallet,
        restoreExactOutputs: input.restoreExactOutputs,
        transfer: existing,
        mode: "recover",
      });
    }
    const marketFundingHead = await prepareFundingHeadMutation(input, scope.scopeId);
    input.context.requireCapturedProfile();
    await refreshPlanKeyset(input.wallet, scope.scopeId, {
      profileLockHeld: true,
      custodyOwner: owner,
    });
    let operation = await input.prepareWalletSendOperation();
    for (let attempt = 0; attempt < OUTGOING_PREPARATION_ATTEMPTS; attempt += 1) {
      input.context.requireCapturedProfile();
      const counterPreparation = browserOutgoingCounterPreparationFor(operation);
      let transfer: DurableOutgoingCashuTransfer;
      try {
        transfer = await prepareBrowserOutgoingTransfer({
          input,
          adapter,
          owner,
          operation,
          counterPreparation,
          marketFundingHead,
        });
      } catch (error) {
        if (!(error instanceof BrowserWalletCounterSnapshotConflictError)) {
          throw error;
        }
        const winner = await findReusableRecipientTransfer(input, scope.scopeId);
        input.context.requireCapturedProfile();
        if (winner !== null) {
          if (winner.token !== null) return winner;
          return runBrowserOutgoingCoordinator({
            context: input.context,
            adapter,
            owner,
            wallet: input.wallet,
            restoreExactOutputs: input.restoreExactOutputs,
            transfer: winner,
            mode: "recover",
          });
        }
        if (attempt + 1 >= OUTGOING_PREPARATION_ATTEMPTS) throw error;
        operation = await input.prepareWalletSendOperation();
        continue;
      }
      input.context.requireCapturedProfile();
      const persisted = await runBrowserOutgoingCoordinator({
        context: input.context,
        adapter,
        owner,
        wallet: input.wallet,
        restoreExactOutputs: input.restoreExactOutputs,
        transfer,
        mode: "execute",
      });
      input.context.requireCapturedProfile();
      return persisted;
    }
    throw new Error("browser outgoing counter preparation did not commit");
  });
  return wakeOnUnfinished(
    scope.scopeId,
    attempt,
    (result) => mintRecoveryState(result) === "pending",
  );
}

async function findReusableRecipientTransfer(
  input: ExecuteBrowserDurableOutgoingCashuTransferInput,
  scopeId: string,
): Promise<DurableOutgoingCashuTransfer | null> {
  if (input.marketFundingAttempt) {
    const intent = input.transfer.deliveryIntent;
    if (intent.policy !== "durable-recipient-ack")
      throw new Error("funding requires recipient authority");
    const row = await findBrowserOutgoingCashuTransferByPredecessor({
      scopeId,
      recipientBinding: intent.opaqueProductBinding,
      predecessorTransferId: input.marketFundingAttempt.expectedPreviousTransferId,
      database: input.context.database ?? db,
    });
    if (!row) return null;
    const existing = decodeOutgoingRow(scopeId, row);
    if (
      existing.mintUrl !== input.transfer.mintUrl ||
      existing.unit !== input.transfer.unit ||
      existing.deliveryIntent.policy !== "durable-recipient-ack" ||
      existing.deliveryIntent.expectedSubject !== intent.expectedSubject ||
      existing.deliveryIntent.opaqueProductBinding !== intent.opaqueProductBinding
    ) {
      throw new Error("funding successor scope conflicts");
    }
    return existing;
  }
  if (input.reuseTransferId) {
    const row = await (input.context.database ?? db).outgoingCashuTransfers.get([
      scopeId,
      input.transfer.transferId,
    ]);
    if (!row) return null;
    const existing = decodeOutgoingRow(scopeId, row);
    if (
      existing.mintUrl !== input.transfer.mintUrl ||
      existing.unit !== input.transfer.unit ||
      existing.requestedAmount !== input.transfer.requestedAmount ||
      deriveDurableCustodyArtifactFingerprint(existing.recipientSequence) !==
        deriveDurableCustodyArtifactFingerprint(input.transfer.recipientSequence ?? null) ||
      deriveDurableCustodyArtifactFingerprint(existing.deliveryIntent) !==
        deriveDurableCustodyArtifactFingerprint(input.transfer.deliveryIntent)
    ) {
      throw new Error("browser outgoing exact transfer conflicts");
    }
    return existing;
  }
  if (!input.reuseRecipientBinding) return null;
  if (input.transfer.deliveryIntent.policy !== "durable-recipient-ack") {
    throw new Error("browser outgoing recipient reuse requires a durable-recipient intent");
  }
  const rows = await (input.context.database ?? db).outgoingCashuTransfers
    .where("[scopeId+recipientBinding+transferId]")
    .between(
      [scopeId, input.transfer.deliveryIntent.opaqueProductBinding, ""],
      [scopeId, input.transfer.deliveryIntent.opaqueProductBinding, CURSOR_HIGH],
      true,
      true,
    )
    .limit(2)
    .toArray();
  if (rows.length > 1) throw new Error("browser outgoing recipient binding is ambiguous");
  return rows.length === 0 ? null : decodeOutgoingRow(scopeId, rows[0]!);
}

async function prepareFundingHeadMutation(
  input: ExecuteBrowserDurableOutgoingCashuTransferInput,
  scopeId: string,
): Promise<BrowserMarketFundingHeadMutation | undefined> {
  const attempt = input.marketFundingAttempt;
  if (!attempt) return undefined;
  const intent = input.transfer.deliveryIntent;
  if (
    intent.policy !== "durable-recipient-ack" ||
    !input.transfer.recipientSequence ||
    input.transfer.recipientSequence.predecessorTransferId !== attempt.expectedPreviousTransferId
  ) {
    throw new Error("funding sequence conflicts");
  }
  const database = input.context.database ?? db;
  const head = await readBrowserMarketFundingHead(scopeId, intent.opaqueProductBinding, database);
  if ((head?.transferId ?? null) !== attempt.expectedPreviousTransferId) {
    throw new Error("funding head changed");
  }
  if (head) {
    const previous = await database.outgoingCashuTransfers.get([scopeId, head.transferId]);
    if (!previous) throw new Error("funding predecessor is missing");
    await attempt.requireCredited(decodeOutgoingRow(scopeId, previous));
  }
  return {
    accountSubject: intent.expectedSubject,
    conditionId: attempt.conditionId,
    divisibility: attempt.divisibility,
    expectedPrevious:
      head === null ? null : { transferId: head.transferId, revision: head.revision },
    nextRevision: (head?.revision ?? 0) + 1,
  };
}

/** Read one exact transfer without mint recovery, proof selection, or token presentation. */
export async function readBrowserDurableOutgoingCashuTransfer(input: {
  readonly transferId: string;
  readonly context: BrowserDurableOutgoingCashuContext;
}): Promise<DurableOutgoingCashuTransfer | null> {
  const scope = browserWalletScope(input.context.seed);
  input.context.requireCapturedProfile();
  const row = await (input.context.database ?? db).outgoingCashuTransfers.get([
    scope.scopeId,
    input.transferId,
  ]);
  input.context.requireCapturedProfile();
  return row === undefined ? null : decodeOutgoingRow(scope.scopeId, row);
}

/** The input fee of each keyset, as the wallet verified and stored it with the send. */
export async function readBrowserOutgoingInputFeePpk(input: {
  readonly transfer: DurableOutgoingCashuTransfer;
  readonly database?: BitcasterDB;
}): Promise<Record<string, number>> {
  const { walletScopeId: scopeId, walletSendOperation } = input.transfer;
  const snapshot = await new BrowserDurableCustodyAdapter(
    input.database ?? db,
  ).readOperationSnapshot(
    { scopeId },
    browserRangeCustodyOperationId(scopeId, walletSendOperation.operationId),
  );
  if (snapshot === null) throw new Error("browser outgoing operation is missing");
  const { keysets } = assertDurableCustodyMintOperationAuthority(
    snapshot.record,
    exactOutgoingOperation(snapshot.record, snapshot.artifacts),
  );
  return Object.fromEntries(keysets.map(({ id, inputFeePpk }) => [id, inputFeePpk]));
}

/** Recover one exact durable transfer. This function never selects proofs or presents a token. */
export async function recoverBrowserDurableOutgoingCashuTransfer(input: {
  readonly transferId: string;
  readonly wallet: BrowserDurableOutgoingCashuWallet;
  readonly restoreExactOutputs: DurableOutgoingCashuCoordinatorInput["restoreExactOutputs"];
  readonly context: BrowserDurableOutgoingCashuContext;
}): Promise<DurableOutgoingCashuTransfer | null> {
  const scope = browserWalletScope(input.context.seed);
  const database = input.context.database ?? db;
  input.context.requireCapturedProfile();
  const row = await database.outgoingCashuTransfers.get([scope.scopeId, input.transferId]);
  if (!row) return null;
  const transfer = decodeOutgoingRow(scope.scopeId, row);
  const adapter = new BrowserDurableCustodyAdapter(database);
  const recovered = await withBrowserOutgoingScope(input.context, scope.scopeId, (owner) => {
    input.context.requireCapturedProfile();
    return runBrowserOutgoingCoordinator({
      context: input.context,
      adapter,
      owner,
      wallet: input.wallet,
      restoreExactOutputs: input.restoreExactOutputs,
      transfer,
      mode: "recover",
    });
  });
  input.context.requireCapturedProfile();
  return recovered;
}

/** Find at most one durable-recipient transfer for one exact product binding. */
export async function findBrowserDurableOutgoingCashuTransferByRecipientBinding(input: {
  readonly productBindingSha256: string;
  readonly context: BrowserDurableOutgoingCashuContext;
}): Promise<DurableOutgoingCashuTransfer | null> {
  if (!/^[0-9a-f]{64}$/.test(input.productBindingSha256)) {
    throw new Error("browser outgoing recipient binding is invalid");
  }
  const scope = browserWalletScope(input.context.seed);
  input.context.requireCapturedProfile();
  const rows = await (input.context.database ?? db).outgoingCashuTransfers
    .where("[scopeId+recipientBinding+transferId]")
    .between(
      [scope.scopeId, input.productBindingSha256, ""],
      [scope.scopeId, input.productBindingSha256, CURSOR_HIGH],
      true,
      true,
    )
    .limit(2)
    .toArray();
  if (rows.length > 1) {
    throw new Error("browser outgoing recipient binding is ambiguous");
  }
  return rows.length === 0 ? null : decodeOutgoingRow(scope.scopeId, rows[0]!);
}

/** Every wallet withdrawal transfer id starts with this prefix. */
export const BEARER_WITHDRAWAL_TRANSFER_PREFIX = "bearer-withdrawal:";

/**
 * Read one retained bearer withdrawal for an explicit withdrawal surface only.
 * A `prepared` row is a send that stopped before the mint returned its token.
 */
export async function findBrowserDurableOutgoingBearerTransfer(input: {
  readonly mintUrl: string;
  readonly context: BrowserDurableOutgoingCashuContext;
}): Promise<DurableOutgoingCashuTransfer | null> {
  const scope = browserWalletScope(input.context.seed);
  input.context.requireCapturedProfile();
  // Other products also send bearer tokens, for example a registration fee.
  // The withdrawal surface must not show or reclaim them.
  const rows = await (input.context.database ?? db).outgoingCashuTransfers
    .where("[scopeId+bearerMintUrl+localAuthorityState+transferId]")
    .between(
      [scope.scopeId, input.mintUrl, "nonterminal", BEARER_WITHDRAWAL_TRANSFER_PREFIX],
      [
        scope.scopeId,
        input.mintUrl,
        "nonterminal",
        BEARER_WITHDRAWAL_TRANSFER_PREFIX + CURSOR_HIGH,
      ],
      true,
      true,
    )
    .reverse()
    .limit(2)
    .toArray();
  if (rows.length > 1) throw new Error("browser bearer withdrawal resume is ambiguous");
  const found = rows.length === 0 ? null : decodeOutgoingRow(scope.scopeId, rows[0]!);
  if (found !== null && !isResumableBearerWithdrawal(found)) {
    throw new Error("browser bearer withdrawal resume row is foreign");
  }
  input.context.requireCapturedProfile();
  return found;
}

function isResumableBearerWithdrawal(transfer: DurableOutgoingCashuTransfer): boolean {
  if (transfer.deliveryIntent.policy !== "bearer-spend-classification") return false;
  switch (transfer.deliveryState) {
    case "prepared":
      return transfer.token === null;
    case "delivery-pending":
    case "bearer-partial":
    case "reclaim-prepared":
      return transfer.token !== null;
    default:
      return false;
  }
}

/** True while any bearer token of the mint, or any refused payment, can still come back. */
export async function hasBrowserNonterminalBearerTransfer(input: {
  readonly scopeId: string;
  readonly mintUrl: string;
  readonly database?: BitcasterDB;
}): Promise<boolean> {
  const count = await (input.database ?? db).outgoingCashuTransfers
    .where("[scopeId+localAuthorityState+transferId]")
    .between([input.scopeId, "nonterminal", ""], [input.scopeId, "nonterminal", CURSOR_HIGH])
    .filter(
      (row) =>
        row.mintUrl === input.mintUrl &&
        (row.bearerMintUrl !== null || row.transfer.recipientRejection !== undefined),
    )
    .count();
  return count > 0;
}

/** Persist one complete bearer proof-state classification without mint mutation. */
export async function classifyBrowserDurableOutgoingBearerTransfer(input: {
  readonly transfer: DurableOutgoingCashuTransfer;
  readonly states: Parameters<typeof classifyDurableOutgoingBearerProofStates>[0]["states"];
  readonly context: BrowserDurableOutgoingCashuContext;
}): Promise<ReturnType<typeof classifyDurableOutgoingBearerProofStates>> {
  const scope = browserWalletScope(input.context.seed);
  const database = input.context.database ?? db;
  return withWalletProfileLock(
    scope.scopeId,
    () =>
      database.transaction("rw", database.outgoingCashuTransfers, async (transaction) => {
        input.context.requireCapturedProfile();
        const row = await database.outgoingCashuTransfers.get([
          scope.scopeId,
          input.transfer.transferId,
        ]);
        if (!row) throw new Error("browser bearer transfer is missing");
        const current = decodeOutgoingRow(scope.scopeId, row);
        assertOutgoingRevision(current, input.transfer);
        const classified = classifyDurableOutgoingBearerProofStates({
          transfer: current,
          states: input.states,
          dueAtMs: (input.context.now ?? Date.now)(),
        });
        await persistBrowserOutgoingCashuTransferRewrite(
          database,
          transaction,
          browserOutgoingCashuTransferRow(scope.scopeId, classified.transfer, row.admissionState),
        );
        return classified;
      }),
    input.context.lockManager,
  );
}

/** Persist one verified recipient receipt with profile fencing and revision CAS. */
export async function acknowledgeBrowserDurableOutgoingCashuRecipient(input: {
  readonly transfer: DurableOutgoingCashuTransfer;
  readonly receipt: DurableOutgoingCashuRecipientAcknowledgement;
  readonly context: BrowserDurableOutgoingCashuContext;
}): Promise<DurableOutgoingCashuTransfer> {
  const scope = browserWalletScope(input.context.seed);
  const database = input.context.database ?? db;
  return withWalletProfileLock(
    scope.scopeId,
    () =>
      database.transaction("rw", database.outgoingCashuTransfers, async (transaction) => {
        input.context.requireCapturedProfile();
        const row = await database.outgoingCashuTransfers.get([
          scope.scopeId,
          input.transfer.transferId,
        ]);
        if (!row) throw new Error("browser outgoing recipient transfer is missing");
        const current = decodeOutgoingRow(scope.scopeId, row);
        const stored = current.recipientReceipt;
        const isFunding = current.recipientSequence !== null;
        // Another tab can store a receipt of the same funding first.
        if (stored === null || !isFunding || current.revision <= input.transfer.revision) {
          assertOutgoingRevision(current, input.transfer);
        }
        // Only the credit of a funding replaces a stored receipt.
        const receipt = isFunding
          ? resolveMarketFundingReceipt(stored, input.receipt)
          : (stored ?? input.receipt);
        if (
          stored !== null &&
          deriveDurableCustodyArtifactFingerprint(receipt) ===
            deriveDurableCustodyArtifactFingerprint(stored)
        ) {
          return current;
        }
        const acknowledged = decodeDurableOutgoingCashuTransfer({
          ...current,
          deliveryState: "recipient-acknowledged",
          recipientReceipt: receipt,
          revision: current.revision + 1,
        });
        input.context.requireCapturedProfile();
        await persistBrowserOutgoingCashuTransferRewrite(
          database,
          transaction,
          browserOutgoingCashuTransferRow(scope.scopeId, acknowledged, row.admissionState),
        );
        return acknowledged;
      }),
    input.context.lockManager,
  );
}

/**
 * Persist the final refusal of one payment with profile fencing and revision CAS.
 * A refusal that another tab stored first stays as it is. Returns the stored payment.
 */
export async function rejectBrowserDurableOutgoingCashuRecipient(input: {
  readonly rejected: DurableOutgoingCashuTransfer;
  readonly context: BrowserDurableOutgoingCashuContext;
}): Promise<DurableOutgoingCashuTransfer> {
  const { rejected, context } = input;
  const scope = browserWalletScope(context.seed);
  const database = context.database ?? db;
  return withWalletProfileLock(
    scope.scopeId,
    () =>
      database.transaction("rw", database.outgoingCashuTransfers, async (transaction) => {
        context.requireCapturedProfile();
        const row = await database.outgoingCashuTransfers.get([scope.scopeId, rejected.transferId]);
        if (!row) throw new Error("browser outgoing recipient transfer is missing");
        const current = decodeOutgoingRow(scope.scopeId, row);
        if (current.recipientRejection !== undefined) return current;
        // Take off the refusal: the rest must be exactly the stored payment.
        const { recipientRejection: _refusal, ...source } = rejected;
        assertOutgoingRevision(current, {
          ...source,
          deliveryState: "delivery-pending",
          revision: rejected.revision - 1,
        });
        await persistBrowserOutgoingCashuTransferRewrite(
          database,
          transaction,
          browserOutgoingCashuTransferRow(scope.scopeId, rejected, row.admissionState),
        );
        return rejected;
      }),
    context.lockManager,
  );
}

/** Read one stable local-only due page. There is no global pending-transfer count. */
export async function listBrowserDurableOutgoingCashuDue(input: {
  readonly scopeId: string;
  readonly mintUrl: string;
  readonly dueBeforeMs: number;
  readonly cursor: DurableOutgoingCashuRecoveryCursor | null;
  readonly limit: number;
  readonly maximumBytes: number;
  readonly database?: BitcasterDB;
}): Promise<DurableOutgoingCashuDuePage> {
  if (input.limit < 1 || input.limit > DURABLE_OUTGOING_CASHU_RECOVERY_PAGE_LIMIT_MAX) {
    throw new Error("browser outgoing recovery limit is invalid");
  }
  if (input.maximumBytes < 1 || input.maximumBytes > DURABLE_OUTGOING_CASHU_RECOVERY_BYTES_MAX) {
    throw new Error("browser outgoing recovery byte limit is invalid");
  }
  const lower = input.cursor
    ? [input.scopeId, input.mintUrl, "pending", input.cursor.dueAtMs, input.cursor.transferId]
    : [input.scopeId, input.mintUrl, "pending"];
  const collection = (input.database ?? db).outgoingCashuTransfers
    .where("[scopeId+mintUrl+mintRecoveryState+dueAtMs+transferId]")
    .between(
      lower,
      [input.scopeId, input.mintUrl, "pending", input.dueBeforeMs, CURSOR_HIGH],
      !input.cursor,
      true,
    );
  const rows: BrowserOutgoingCashuTransferRow[] = [];
  let storedBytes = 0;
  let hasMore = false;
  await collection
    .until((row) => {
      const bytes = outgoingRecoveryRowBytes(row);
      if (bytes > input.maximumBytes && rows.length === 0) {
        throw new Error("browser outgoing recovery record exceeds its byte limit");
      }
      if (rows.length === input.limit || storedBytes + bytes > input.maximumBytes) {
        hasMore = true;
        return true;
      }
      rows.push(row);
      storedBytes += bytes;
      return false;
    })
    .each(() => undefined);
  return duePage(input, rows, storedBytes, hasMore);
}

/** Discover only mints with due work in one wallet scope. This reads index keys, not transfer rows. */
export async function listBrowserDurableOutgoingCashuDueMints(input: {
  readonly scopeId: string;
  readonly dueBeforeMs: number;
  readonly database?: BitcasterDB;
}): Promise<{ readonly mints: readonly string[]; readonly hasMore: boolean }> {
  const mints = new Set<string>();
  let keyCount = 0;
  let hasMore = false;
  await (input.database ?? db).outgoingCashuTransfers
    .where("[scopeId+mintRecoveryState+dueAtMs+mintUrl+transferId]")
    .between(
      [input.scopeId, "pending", 0, "", ""],
      [input.scopeId, "pending", Dexie.maxKey],
      true,
      true,
    )
    .limit(DUE_MINT_DISCOVERY_KEY_LIMIT + 1)
    .eachKey((key) => {
      if (!Array.isArray(key) || typeof key[2] !== "number") return;
      keyCount += 1;
      // A transfer in backoff still needs a later pass, even when none is due now.
      if (keyCount > DUE_MINT_DISCOVERY_KEY_LIMIT || key[2] > input.dueBeforeMs) {
        hasMore = true;
        return;
      }
      if (typeof key[3] === "string") mints.add(key[3]);
    });
  return { mints: [...mints], hasMore };
}

/** Recover one bounded mint page. Callers choose when startup or visibility recovery runs. */
export async function recoverBrowserDurableOutgoingCashuDuePage(input: {
  readonly mintUrl: string;
  readonly dueBeforeMs: number;
  readonly cursor: DurableOutgoingCashuRecoveryCursor | null;
  readonly walletForMint: (
    mintUrl: string,
    unit: string,
  ) => Promise<BrowserDurableOutgoingCashuWallet>;
  readonly restoreExactOutputs: DurableOutgoingCashuCoordinatorInput["restoreExactOutputs"];
  readonly context: BrowserDurableOutgoingCashuContext;
}): Promise<DurableOutgoingCashuDuePage & { readonly failed: number }> {
  const scope = browserWalletScope(input.context.seed);
  const page = await listBrowserDurableOutgoingCashuDue({
    scopeId: scope.scopeId,
    mintUrl: input.mintUrl,
    dueBeforeMs: input.dueBeforeMs,
    cursor: input.cursor,
    limit: DURABLE_OUTGOING_CASHU_RECOVERY_PAGE_LIMIT_MAX,
    maximumBytes: DURABLE_OUTGOING_CASHU_RECOVERY_BYTES_MAX,
    database: input.context.database,
  });
  const wallets = new Map<string, Promise<BrowserDurableOutgoingCashuWallet>>();
  let failed = 0;
  for (const transfer of page.transfers) {
    try {
      const key = `${transfer.mintUrl}\u0000${transfer.unit}`;
      let wallet = wallets.get(key);
      if (wallet === undefined) {
        input.context.requireCapturedProfile();
        wallet = input.walletForMint(transfer.mintUrl, transfer.unit);
        wallets.set(key, wallet);
      }
      await recoverBrowserDurableOutgoingCashuTransfer({
        transferId: transfer.transferId,
        wallet: await wallet,
        restoreExactOutputs: input.restoreExactOutputs,
        context: input.context,
      });
    } catch {
      failed += 1;
      await persistBrowserOutgoingRetry(input.context, transfer);
    }
  }
  return { ...page, failed };
}

async function persistBrowserOutgoingRetry(
  context: BrowserDurableOutgoingCashuContext,
  transfer: DurableOutgoingCashuTransfer,
): Promise<"retried" | "concurrent"> {
  const scope = browserWalletScope(context.seed);
  const next = scheduleDurableOutgoingCashuRecoveryRetry({
    transfer,
    nowMs: (context.now ?? Date.now)(),
  });
  const database = context.database ?? db;
  return withWalletProfileLock(
    scope.scopeId,
    () =>
      database.transaction("rw", database.outgoingCashuTransfers, async (transaction) => {
        context.requireCapturedProfile();
        const existing = await database.outgoingCashuTransfers.get([
          scope.scopeId,
          transfer.transferId,
        ]);
        if (!existing) throw new Error("browser outgoing retry transfer is missing");
        const current = decodeOutgoingRow(scope.scopeId, existing);
        if (current.revision > transfer.revision) return "concurrent";
        if (current.revision < transfer.revision) {
          throw new Error("browser outgoing retry transfer revision is stale");
        }
        if (
          deriveDurableCustodyArtifactFingerprint(current) !==
          deriveDurableCustodyArtifactFingerprint(transfer)
        ) {
          throw new Error("browser outgoing retry transfer revision conflicts");
        }
        await persistBrowserOutgoingCashuTransferRewrite(
          database,
          transaction,
          browserOutgoingCashuTransferRow(scope.scopeId, next, existing.admissionState),
        );
        return "retried";
      }),
    context.lockManager,
  );
}

async function prepareBrowserOutgoingTransfer(input: {
  readonly input: ExecuteBrowserDurableOutgoingCashuTransferInput;
  readonly adapter: BrowserDurableCustodyAdapter;
  readonly owner: BrowserOutgoingScopeOwner;
  readonly operation: DurableWalletSendOperation;
  readonly counterPreparation: ReturnType<typeof browserOutgoingCounterPreparationFor>;
  readonly marketFundingHead?: BrowserMarketFundingHeadMutation;
}): Promise<DurableOutgoingCashuTransfer> {
  const { input: request, adapter, owner, operation } = input;
  const scope = browserWalletScope(request.context.seed);
  const transfer = createDurableOutgoingCashuTransfer({
    ...request.transfer,
    walletScopeId: scope.scopeId,
    walletSendOperation: operation,
    keepProofDerivationLocators: request.keepProofDerivationLocators,
  });
  verifyOutgoingKeepOutputLocators(request.context.seed, transfer);
  const binding = outgoingBinding(scope, operation, request.wallet);
  const predecessors = await outgoingPredecessorRows(adapter, scope.scopeId, operation);
  await adapter.transactAtomic(
    {
      scope,
      owner,
      operationRows: [
        { operationId: binding.record.operation.operationId, expectedRevision: null },
      ],
    },
    (transaction) =>
      bindNewDurableCustodyProofOperation(transaction, binding.record, binding.artifacts),
    {
      predecessorProofs: { [binding.record.operation.operationId]: predecessors },
      outgoingTransfer: browserOutgoingCashuTransferRow(scope.scopeId, transfer, "reserved"),
      outgoingAdmission: outgoingAdmission(scope.scopeId, transfer),
      walletCounterAuthority: {
        beforePersist: async () => {
          for (const change of input.counterPreparation.transcript.changes()) {
            await input.counterPreparation.counterStore.compareAndAdvanceInCurrentTransaction(
              Dexie.currentTransaction!,
              input.counterPreparation.counterContext,
              change,
            );
          }
        },
        afterPersist: () => undefined,
      },
      ...(request.context.injectBindFault === undefined
        ? {}
        : { injectFault: request.context.injectBindFault }),
      ...(input.marketFundingHead === undefined
        ? {}
        : { marketFundingHead: input.marketFundingHead }),
    },
  );
  return transfer;
}

async function outgoingPredecessorRows(
  adapter: BrowserDurableCustodyAdapter,
  scopeId: string,
  operation: DurableWalletSendOperation,
) {
  return Promise.all(
    operation.preview.inputs.map(async (proof) => {
      const proofId = deriveDurableCustodyProofId({
        scopeId,
        normalizedMint: operation.mintUrl,
        unit: operation.unit,
        keysetId: proof.id,
        secret: proof.secret,
      });
      const row = await adapter.readProof(scopeId, proofId);
      if (row === null) throw new Error("browser outgoing predecessor proof is missing");
      return row;
    }),
  );
}

async function runBrowserOutgoingCoordinator(input: {
  readonly context: BrowserDurableOutgoingCashuContext;
  readonly adapter: BrowserDurableCustodyAdapter;
  readonly owner: BrowserOutgoingScopeOwner;
  readonly wallet: BrowserDurableOutgoingCashuWallet;
  readonly restoreExactOutputs: DurableOutgoingCashuCoordinatorInput["restoreExactOutputs"];
  readonly transfer: DurableOutgoingCashuTransfer;
  readonly mode: "execute" | "recover";
}): Promise<DurableOutgoingCashuTransfer> {
  const request = transferRequest(input.transfer);
  return runDurableOutgoingCashuTransfer({
    mode: input.mode,
    transfer: request,
    wallet: {
      checkProofsStates: (proofs) => input.wallet.checkProofsStates(proofs),
      completeSwap: async (preview) => {
        try {
          return await input.wallet.completeSwap(preview);
        } catch (error) {
          void input.adapter.checkFreeProofsAfterMintRefusal(
            request.walletScopeId,
            request.mintUrl,
            error,
            (proofs) => input.wallet.checkProofsStates(proofs),
          );
          throw error;
        }
      },
    },
    restoreExactOutputs: input.restoreExactOutputs,
    preMint: {
      prepare: async () => input.transfer,
      recover: async () => loadExactOutgoingTransfer(input.context, input.transfer),
    },
    postMint: {
      persistMinted: async (minted) => persistBrowserOutgoingMintResult(input, minted),
    },
    walletOperationStore: {
      loadOperation: async (operationId) => loadExactOutgoingOperation(input, operationId),
      persistCompletedResult: async () => {
        throw new Error("browser outgoing coordinator post-mint boundary was bypassed");
      },
    },
    ...(input.wallet.mint === undefined
      ? {}
      : {
          refusal: {
            mint: input.wallet.mint,
            releaseRefused: async (refusal) => releaseBrowserRefusedTransfer(input, refusal),
            afterOutputReuse: async (reuse) => scanBrowserCountersAfterOutputReuse(input, reuse),
          },
        }),
  });
}

/**
 * ADR-033: read the index, show that another browser used the wallet, and run the counter-only
 * scan of each refused output keyset, so that the next send does not reuse those counters.
 */
async function scanBrowserCountersAfterOutputReuse(
  runtime: Parameters<typeof runBrowserOutgoingCoordinator>[0],
  reuse: { readonly code: number; readonly keysetIds: readonly string[] },
): Promise<void> {
  const { scopeId } = browserWalletScope(runtime.context.seed);
  readBrowserRecoveryIndexAfterMintRefusal(scopeId, reuse.code);
  // The browser keeps NUT-13 counters for msat keysets only.
  if (runtime.transfer.unit !== "msat") return;
  // cashu.ts imports this module. Load it after module initialization.
  const { advanceWalletKeysetCounterPastMint } = await import("./cashu");
  for (const keysetId of reuse.keysetIds) {
    const keyset = runtime.wallet.getKeyset(keysetId);
    await advanceWalletKeysetCounterPastMint({
      scopeId,
      mintUrl: runtime.transfer.mintUrl,
      unit: "msat",
      keyset: {
        canonicalMintUrl: normalizeUrl(runtime.transfer.mintUrl),
        id: keyset.id,
        unit: "msat",
        keys: keyset.keys,
        inputFeePpk: keyset.fee,
        finalExpiry: keyset.expiry ?? null,
        active: true,
      },
    });
  }
}

/** ADR-036: release the exact input reservation and store the refused transfer in one commit. */
async function releaseBrowserRefusedTransfer(
  runtime: Parameters<typeof runBrowserOutgoingCoordinator>[0],
  refusal: Parameters<DurableOutgoingCashuRefusalAdapter["releaseRefused"]>[0],
): Promise<DurableOutgoingCashuTransfer> {
  const scope = browserWalletScope(runtime.context.seed);
  const operationId = browserCustodyOperationId(
    scope,
    refusal.prepared.walletSendOperation.operationId,
  );
  const snapshot = await runtime.adapter.readOperationSnapshot(scope, operationId);
  if (!snapshot) throw new Error("browser outgoing custody operation is missing");
  const owner = ownerAtLeaseValidTime(
    runtime.owner,
    (runtime.context.now ?? Date.now)(),
    "refusal release",
  );
  const { revision } = snapshot.record;
  // The row write refuses a stored transfer that is newer than the prepared one.
  await runtime.adapter.transactAtomic(
    selection(scope, owner, snapshot.record),
    (transaction) =>
      transaction.transitionOperation({
        operationId,
        expectedRevision: revision,
        transition: {
          kind: "release-unspent-reservation",
          authorization: owner,
          expectedRevision: revision,
        },
      }),
    {
      outgoingTransfer: browserOutgoingCashuTransferRow(scope.scopeId, refusal.refused),
      outgoingAdmission: null,
    },
  );
  return refusal.refused;
}

async function persistBrowserOutgoingMintResult(
  runtime: Parameters<typeof runBrowserOutgoingCoordinator>[0],
  minted: {
    readonly transfer: DurableOutgoingCashuTransfer;
    readonly keepProofs: readonly unknown[];
    readonly sendProofs: readonly unknown[];
    readonly encodedToken: string;
  },
): Promise<DurableOutgoingCashuTransfer> {
  const scope = browserWalletScope(runtime.context.seed);
  const custodyOperationId = browserCustodyOperationId(
    scope,
    minted.transfer.walletSendOperation.operationId,
  );
  const snapshot = await runtime.adapter.readOperationSnapshot(scope, custodyOperationId);
  if (!snapshot) throw new Error("browser outgoing custody operation is missing");
  const exact = exactOutgoingOperation(snapshot.record, snapshot.artifacts);
  const fullResult = verifyDurableWalletSendResult(minted.transfer.walletSendOperation, {
    keep: minted.keepProofs.map(hydrateOutgoingProof),
    send: minted.sendProofs.map(hydrateOutgoingProof),
  });
  const mintedKeepCount = minted.transfer.walletSendOperation.preview.keepOutputs.length;
  const keep = fullResult.keep.slice(0, mintedKeepCount);
  const passthrough = fullResult.keep.slice(mintedKeepCount);
  verifyOutgoingMintedKeepProofs(runtime.context.seed, minted.transfer, keep);
  const send = fullResult.send;
  const prepared = prepareDurableCustodyVerifiedMintResult({
    record: snapshot.record,
    exactAuthority: exact,
    result: { keep, send },
  });
  const revisions = await outgoingCustodyRevisions(
    runtime.adapter,
    scope,
    minted.transfer,
    keep,
    passthrough,
    send,
  );
  const commitOwner = freshPostMintCommitOwner(runtime);
  const successors = outgoingSuccessors(
    scope.scopeId,
    minted.transfer,
    prepared.proofs,
    commitOwner.observedAtMs,
  );
  const admitted = admitDurableOutgoingCashuToken({
    transfer: minted.transfer,
    keepProofs: fullResult.keep.map(serializeDurableWalletProof),
    sendProofs: fullResult.send.map(serializeDurableWalletProof),
    encodedToken: minted.encodedToken,
    custodyRevisions: revisions,
    dueAtMs: minted.transfer.recovery.dueAtMs,
  });
  return commitOutgoingMintAdmission({
    runtime,
    scope,
    snapshot,
    prepared,
    successors,
    admitted,
    owner: commitOwner,
  });
}

/** Use one fresh lease-valid time for every post-mint custody fact and transition. */
function freshPostMintCommitOwner(
  runtime: Parameters<typeof runBrowserOutgoingCoordinator>[0],
): BrowserOutgoingScopeOwner {
  return ownerAtLeaseValidTime(
    runtime.owner,
    (runtime.context.now ?? Date.now)(),
    "post-mint commit",
  );
}

function ownerAtLeaseValidTime(
  owner: BrowserOutgoingScopeOwner,
  observedAtMs: number,
  phase: string,
): BrowserOutgoingScopeOwner {
  if (observedAtMs >= owner.leaseExpiresAtMs) {
    throw new Error(`browser outgoing scope lease expired before ${phase}`);
  }
  return { ...owner, observedAtMs };
}

async function commitOutgoingMintAdmission(input: {
  readonly runtime: Parameters<typeof runBrowserOutgoingCoordinator>[0];
  readonly scope: ReturnType<typeof browserWalletScope>;
  readonly snapshot: NonNullable<
    Awaited<ReturnType<BrowserDurableCustodyAdapter["readOperationSnapshot"]>>
  >;
  readonly prepared: ReturnType<typeof prepareDurableCustodyVerifiedMintResult>;
  readonly successors: readonly StagedBrowserCustodyProof[];
  readonly admitted: DurableOutgoingCashuTransfer;
  readonly owner: BrowserOutgoingScopeOwner;
}): Promise<DurableOutgoingCashuTransfer> {
  await input.runtime.adapter.transactAtomic(
    selection(input.scope, input.owner, input.snapshot.record),
    (transaction) =>
      applyOutgoingMintResult(transaction, input.snapshot.record, input.prepared, input.owner),
    {
      successorProofs: { [input.snapshot.record.operation.operationId]: input.successors },
      outgoingTransfer: browserOutgoingCashuTransferRow(
        input.scope.scopeId,
        input.admitted,
        "consumed",
      ),
      outgoingAdmission: null,
      ...(input.runtime.context.injectFault === undefined
        ? {}
        : { injectFault: input.runtime.context.injectFault }),
    },
  );
  return input.admitted;
}

function verifyOutgoingMintedKeepProofs(
  seed: Uint8Array,
  transfer: DurableOutgoingCashuTransfer,
  keep: readonly Proof[],
): void {
  for (const [index, proof] of keep.entries()) {
    const locator = transfer.keepProofDerivationLocators[index];
    if (locator === null) continue;
    if (locator === undefined) throw new Error("browser outgoing keep proof locator is missing");
    const expected = deriveDurableWalletProofSecret({
      seed,
      locator,
      proofKeysetId: proof.id,
      proofAmount: proof.amount.toString(),
    });
    if (expected !== proof.secret) {
      throw new Error("browser outgoing keep proof locator conflicts with minted proof");
    }
  }
}

function verifyOutgoingKeepOutputLocators(
  seed: Uint8Array,
  transfer: DurableOutgoingCashuTransfer,
): void {
  for (const [index, output] of transfer.walletSendOperation.preview.keepOutputs.entries()) {
    const locator = transfer.keepProofDerivationLocators[index];
    if (locator === null) continue;
    if (locator === undefined) throw new Error("browser outgoing keep proof locator is missing");
    const expected = deriveDurableWalletProofSecret({
      seed,
      locator,
      proofKeysetId: output.blindedMessage.id,
      proofAmount: output.blindedMessage.amount,
    });
    if (expected !== output.secret) {
      throw new Error("browser outgoing keep proof locator conflicts with planned output");
    }
  }
}

function applyOutgoingMintResult(
  transaction: Parameters<BrowserDurableCustodyAdapter["transact"]>[1] extends (
    transaction: infer T,
  ) => unknown
    ? T
    : never,
  record: DurableCustodyRecord,
  prepared: ReturnType<typeof prepareDurableCustodyVerifiedMintResult>,
  authorization: DurableCustodyOwnerAuthorization,
): void {
  stageDurableCustodyPreparedMintResult({ transaction, record, prepared, authorization });
  const staged = transaction.getOperation(record.operation.operationId);
  if (!staged || staged.operation.result.exactResult === null) {
    throw new Error("browser outgoing custody result staging failed");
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
      admissionId: `wallet-send:${staged.operation.result.resultFingerprint!}`,
      proofRows: prepared.proofs.map(({ material }) => ({
        proofId: material.proofId,
        expectedRevision: null,
        admittedRevision: 0,
      })),
    },
  });
}

function outgoingBinding(
  scope: ReturnType<typeof browserWalletScope>,
  operation: DurableWalletSendOperation,
  wallet: BrowserDurableOutgoingCashuWallet,
) {
  const custodyOperation = toDurableCustodyProofOperationInput(operation);
  const authority = prepareDurableCustodyMintOperationAuthority({
    operation: custodyOperation,
    keysets: outgoingKeysets(custodyOperation, wallet),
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

function outgoingKeysets(
  operation: ReturnType<typeof toDurableCustodyProofOperationInput>,
  wallet: BrowserDurableOutgoingCashuWallet,
) {
  const ids = new Set([
    ...operation.inputs.map(({ id }) => id),
    ...Object.values(operation.outputs).flatMap((outputs) =>
      outputs.map(({ blindedMessage }) => blindedMessage.id),
    ),
  ]);
  return [...ids].map((id) => {
    requireSupportedCashuKeysetId(id);
    if (!/^01[0-9a-f]{64}$/.test(id))
      throw new Error("browser outgoing transfer supports only V2 keysets");
    const keyset = wallet.getKeyset(id);
    if (
      keyset.id !== id ||
      keyset.unit !== operation.metadata?.unit ||
      !keyset.verify() ||
      keyset.conditional
    ) {
      throw new Error("browser outgoing transfer keyset is invalid");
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

function outgoingSuccessors(
  scopeId: string,
  transfer: DurableOutgoingCashuTransfer,
  proofs: ReturnType<typeof prepareDurableCustodyVerifiedMintResult>["proofs"],
  receivedAtMs: number,
): StagedBrowserCustodyProof[] {
  let keepIndex = 0;
  return proofs.map(({ group, proof }) => ({
    proof: {
      ...createBrowserCustodyProofRow({
        scopeId,
        normalizedMint: transfer.mintUrl,
        unit: transfer.unit as "sat" | "msat",
        proof,
        asset: { kind: "regular" },
        receivedAtMs,
      }),
      selectability: group === "send" ? "spent" : "selectable",
    },
    expectedRevision: null,
    derivationLocator:
      group === "keep" ? (transfer.keepProofDerivationLocators[keepIndex++] ?? null) : null,
  }));
}

async function outgoingCustodyRevisions(
  adapter: BrowserDurableCustodyAdapter,
  scope: ReturnType<typeof browserWalletScope>,
  transfer: DurableOutgoingCashuTransfer,
  keep: readonly Proof[],
  passthrough: readonly Proof[],
  send: readonly Proof[],
) {
  const input = await Promise.all(
    transfer.walletSendOperation.preview.inputs.map(async (proof) => {
      const proofId = deriveDurableCustodyProofId({
        scopeId: scope.scopeId,
        normalizedMint: transfer.mintUrl,
        unit: transfer.unit,
        keysetId: proof.id,
        secret: proof.secret,
      });
      const row = await adapter.readProof(scope.scopeId, proofId);
      if (
        row === null ||
        row.selectability !== "locked" ||
        row.reservationOperationId !==
          browserCustodyOperationId(scope, transfer.walletSendOperation.operationId)
      ) {
        throw new Error("browser outgoing predecessor custody revision is foreign");
      }
      return { proofIdentity: proofIdentity(proof), revision: row.revision + 1 };
    }),
  );
  const passthroughRevisions = await Promise.all(
    passthrough.map(async (proof) => {
      const material = createDurableCustodyProofMaterialRecord({
        scopeId: scope.scopeId,
        normalizedMint: transfer.mintUrl,
        unit: transfer.unit as "sat" | "msat",
        proof: {
          id: proof.id,
          amount: proof.amount,
          secret: proof.secret,
          C: proof.C,
          dleq: proof.dleq ?? null,
          p2pkE: proof.p2pk_e ?? null,
          witness: proof.witness ?? null,
        },
      });
      const row = await adapter.readProof(scope.scopeId, material.proofId);
      if (
        row === null ||
        row.scopeId !== scope.scopeId ||
        row.normalizedMint !== transfer.mintUrl ||
        row.unit !== transfer.unit ||
        row.selectability !== "selectable" ||
        row.reservationOperationId !== null ||
        row.proofId !== material.proofId ||
        row.proofFingerprint !== material.proofFingerprint
      ) {
        throw new Error("browser outgoing passthrough custody revision is foreign");
      }
      return { proofIdentity: proofIdentity(proof), revision: row.revision };
    }),
  );
  return [
    ...input,
    ...keep.map((proof) => ({ proofIdentity: proofIdentity(proof), revision: 0 })),
    ...passthroughRevisions,
    ...send.map((proof) => ({ proofIdentity: proofIdentity(proof), revision: 0 })),
  ];
}

async function loadExactOutgoingTransfer(
  context: BrowserDurableOutgoingCashuContext,
  expected: DurableOutgoingCashuTransfer,
): Promise<DurableOutgoingCashuTransfer> {
  const scope = browserWalletScope(context.seed);
  const row = await (context.database ?? db).outgoingCashuTransfers.get([
    scope.scopeId,
    expected.transferId,
  ]);
  const transfer = row ? decodeOutgoingRow(scope.scopeId, row) : null;
  if (!transfer || transfer.walletScopeId !== expected.walletScopeId) {
    throw new Error("browser outgoing transfer is missing or foreign");
  }
  return transfer;
}

async function loadExactOutgoingOperation(
  runtime: Parameters<typeof runBrowserOutgoingCoordinator>[0],
  operationId: string,
) {
  const scope = browserWalletScope(runtime.context.seed);
  const snapshot = await runtime.adapter.readOperationSnapshot(
    scope,
    browserCustodyOperationId(scope, operationId),
  );
  if (!snapshot) return null;
  const authority = assertDurableCustodyMintOperationAuthority(
    snapshot.record,
    exactOutgoingOperation(snapshot.record, snapshot.artifacts),
  );
  const operation = requireDurableWalletOperationFromCustody(authority.operation);
  if (operation.kind !== "wallet-send" || operation.operationId !== operationId) {
    throw new Error("browser outgoing operation is foreign");
  }
  const transfer = await loadExactOutgoingTransfer(runtime.context, runtime.transfer);
  if (transfer.deliveryState === "delivery-pending") {
    return { operation, state: "completed" as const, result: null };
  }
  return { operation, state: "prepared" as const, result: null };
}

function exactOutgoingOperation(
  record: DurableCustodyRecord,
  artifacts: readonly { reference: { artifactId: string }; artifact: { artifact: unknown } }[],
) {
  const id = record.operation.privateMaterial.exactPrivateMaterial.artifactId;
  const artifact = artifacts.find(({ reference }) => reference.artifactId === id)?.artifact;
  if (!artifact || typeof artifact.artifact !== "object" || artifact.artifact === null) {
    throw new Error("browser outgoing operation authority is missing");
  }
  return artifact as DurableCustodyExactArtifact;
}

function selection(
  scope: ReturnType<typeof browserWalletScope>,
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

export function browserOutgoingCashuTransferRow(
  scopeId: string,
  transfer: DurableOutgoingCashuTransfer,
  admissionState: BrowserOutgoingCashuTransferRow["admissionState"] = "consumed",
): BrowserOutgoingCashuTransferRow {
  return {
    scopeId,
    mintUrl: transfer.mintUrl,
    mintRecoveryState: mintRecoveryState(transfer),
    localAuthorityState: localAuthorityState(transfer),
    bearerMintUrl: bearerMintUrl(transfer),
    dueAtMs: transfer.recovery.dueAtMs,
    transferId: transfer.transferId,
    recipientBinding: recipientBinding(transfer),
    ...(browserOutgoingPredecessorKey(transfer) === undefined
      ? {}
      : { predecessorKey: browserOutgoingPredecessorKey(transfer) }),
    admissionState,
    transfer,
  };
}

function outgoingAdmission(
  scopeId: string,
  transfer: DurableOutgoingCashuTransfer,
): BrowserOutgoingCashuTransferAdmissionRow {
  const reservedBytes = durableOutgoingCashuStorageReservationBytes(transfer);
  const padding = new Uint8Array(reservedBytes);
  for (let offset = 0; offset < padding.byteLength; offset += 65_536) {
    crypto.getRandomValues(padding.subarray(offset, Math.min(offset + 65_536, padding.byteLength)));
  }
  return { scopeId, transferId: transfer.transferId, reservedBytes, padding };
}

function transferRequest(
  transfer: DurableOutgoingCashuTransfer,
): DurableOutgoingCashuCoordinatorInput["transfer"] {
  return {
    transferId: transfer.transferId,
    walletScopeId: transfer.walletScopeId,
    mintUrl: transfer.mintUrl,
    unit: transfer.unit,
    requestedAmount: transfer.requestedAmount,
    deliveryIntent: transfer.deliveryIntent,
    recipientSequence: transfer.recipientSequence,
  };
}

function recipientBinding(transfer: DurableOutgoingCashuTransfer): string | null {
  return transfer.deliveryIntent.policy === "durable-recipient-ack"
    ? transfer.deliveryIntent.opaqueProductBinding
    : null;
}

function bearerMintUrl(transfer: DurableOutgoingCashuTransfer): string | null {
  return transfer.deliveryIntent.policy === "bearer-spend-classification" ? transfer.mintUrl : null;
}

function assertOutgoingRevision(
  current: DurableOutgoingCashuTransfer,
  expected: DurableOutgoingCashuTransfer,
): void {
  if (current.revision !== expected.revision) {
    throw new Error("browser outgoing recipient transfer revision is stale");
  }
  if (
    deriveDurableCustodyArtifactFingerprint(current) !==
    deriveDurableCustodyArtifactFingerprint(expected)
  ) {
    throw new Error("browser outgoing recipient transfer revision conflicts");
  }
}

function duePage(
  input: Parameters<typeof listBrowserDurableOutgoingCashuDue>[0],
  rows: readonly BrowserOutgoingCashuTransferRow[],
  storedBytes: number,
  hasMore: boolean,
): DurableOutgoingCashuDuePage {
  const transfers = rows.map((row) => decodeOutgoingRow(input.scopeId, row));
  const last = transfers.at(-1);
  const nextCursor =
    hasMore && last ? { dueAtMs: last.recovery.dueAtMs, transferId: last.transferId } : null;
  return { storedBytes, transfers, nextCursor };
}

function outgoingRecoveryRowBytes(row: BrowserOutgoingCashuTransferRow): number {
  return new TextEncoder().encode(
    JSON.stringify({
      scopeId: row.scopeId,
      mintUrl: row.mintUrl,
      mintRecoveryState: row.mintRecoveryState,
      localAuthorityState: row.localAuthorityState,
      dueAtMs: row.dueAtMs,
      transferId: row.transferId,
      admissionState: row.admissionState,
      transfer: row.transfer,
    }),
  ).byteLength;
}

function mintRecoveryState(transfer: DurableOutgoingCashuTransfer): "pending" | "complete" {
  switch (transfer.deliveryState) {
    case "prepared":
      return "pending";
    case "delivery-pending":
    case "recipient-rejected":
    case "recipient-acknowledged":
    case "bearer-spent":
    case "bearer-partial":
    case "reclaim-prepared":
    case "reclaimed":
    case "refused":
      return "complete";
  }
}

function localAuthorityState(transfer: DurableOutgoingCashuTransfer): "nonterminal" | "terminal" {
  switch (transfer.deliveryState) {
    case "prepared":
    case "delivery-pending":
    case "recipient-rejected":
    case "bearer-partial":
    case "reclaim-prepared":
      return "nonterminal";
    case "recipient-acknowledged":
    case "bearer-spent":
    case "reclaimed":
    case "refused":
      return "terminal";
  }
}

function proofIdentity(proof: { id: string; secret: string; C: string }): string {
  return deriveDurableCustodyArtifactFingerprint({
    id: proof.id,
    secret: proof.secret,
    C: proof.C,
  });
}

function hydrateOutgoingProof(value: unknown): Proof {
  return hydrateDurableWalletProof(value as Parameters<typeof hydrateDurableWalletProof>[0]);
}

async function withBrowserOutgoingScope<T>(
  context: BrowserDurableOutgoingCashuContext,
  scopeId: string,
  action: (owner: BrowserOutgoingScopeOwner) => Promise<T>,
): Promise<T> {
  const adapter = new BrowserDurableCustodyAdapter(context.database ?? db);
  const now = context.now ?? Date.now;
  const randomId = context.randomId ?? (() => crypto.randomUUID());
  return withWalletProfileLock(
    scopeId,
    async () => {
      const scope = browserWalletScope(context.seed);
      const observedAtMs = now();
      const leaseExpiresAtMs = observedAtMs + SCOPE_LEASE_MS;
      const claimed = await adapter.claimScope(scope, {
        incarnationId: `browser-outgoing:${randomId()}`,
        observedAtMs,
        leaseExpiresAtMs,
      });
      const owner: BrowserOutgoingScopeOwner = { ...claimed, leaseExpiresAtMs };
      let actionFailed = false;
      try {
        return await action(ownerAtLeaseValidTime(owner, now(), "outgoing execution"));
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
    context.lockManager,
  );
}
