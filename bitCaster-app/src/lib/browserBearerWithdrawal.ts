import { getEncodedTokenV4, type Proof } from "@cashu/cashu-ts";
import { sumProofs } from "@bitcaster/client-sdk/proofSelection";
import {
  createEncryptedWalletBackupV2AssetIdentity,
  type EncryptedWalletBackupV2AssetIdentity,
} from "@bitcaster/client-sdk";
import {
  deriveDurableWalletOperationAuthority,
  hydrateDurableWalletProof,
  serializeDurableWalletProof,
} from "@bitcaster/client-sdk/durableWalletOperation";
import type { DurableWalletProofDerivationLocator } from "@bitcaster/client-sdk/durableWalletProofDerivationLocator";
import {
  completeDurableOutgoingCashuReclaim,
  markDurableOutgoingCashuReclaimRecipientSpent,
  prepareDurableOutgoingCashuReclaim,
  type DurableOutgoingCashuTransfer,
} from "@bitcaster/client-sdk/durableOutgoingCashuTransfer";
import { deriveDurableCustodyArtifactFingerprint } from "@bitcaster/client-sdk/durableCustody";
import {
  BEARER_WITHDRAWAL_TRANSFER_PREFIX,
  classifyBrowserDurableOutgoingBearerTransfer,
  browserOutgoingCashuTransferRow,
  executeBrowserDurableOutgoingCashuTransfer,
  findBrowserDurableOutgoingBearerTransfer,
  readBrowserDurableOutgoingCashuTransfer,
  recoverBrowserDurableOutgoingCashuTransfer,
} from "@/lib/browserDurableOutgoingCashuTransfer";
import {
  prepareBrowserDeterministicOutgoingCashuSend,
  restoreBrowserDeterministicOutgoingCashuOutputs,
} from "@/lib/browserDeterministicOutgoingCashu";
import { captureBrowserMintPersistenceContext, getWalletForUnit } from "@/lib/cashu";
import {
  abortPreparedBrowserDurableWalletReceive,
  bindPreparedBrowserDurableWalletReceiveOperation,
  prepareBrowserDurableWalletReceiveOperation,
  receiveBrowserDurableWalletToken,
} from "@/lib/browserDurableWalletReceive";
import { getBoundedCanonicalRegularProofs, type StoredProof } from "@/stores/proof-db";
import { classifyBrowserFundedPlan } from "@/lib/browserFundedPlan";
import { isMintUnavailableError, WalletUserError } from "@/lib/walletOperationError";

export const BEARER_TOKEN_BYTES_LIMIT = 61_440;
export const BEARER_TOKEN_PROOF_LIMIT = 512;

/** Create and durably admit one bearer token only after the explicit Send action. */
export async function executeBrowserBearerWithdrawal(input: {
  readonly amountMsat: number;
  readonly mintUrl: string;
}): Promise<DurableOutgoingCashuTransfer> {
  if (!Number.isSafeInteger(input.amountMsat) || input.amountMsat < 1) {
    throw new Error("Withdrawal amount is invalid");
  }
  const context = captureBrowserMintPersistenceContext();
  // The withdrawal surface resumes one retained token for each mint. A second
  // one would make that token unreachable, so it is refused. An interrupted
  // send is finished first, so that its token becomes reachable.
  if (await resumeBrowserBearerWithdrawal(input.mintUrl)) {
    throw new WalletUserError("wallet.previousTokenPending");
  }
  const wallet = await getWalletForUnit(input.mintUrl, "msat");
  context.requireCapturedProfile();
  const transferId = `${BEARER_WITHDRAWAL_TRANSFER_PREFIX}${crypto.randomUUID()}`;
  const keepLocators: Array<DurableWalletProofDerivationLocator | null> = [];
  const transfer = await executeBrowserDurableOutgoingCashuTransfer({
    reuseTransferId: true,
    transfer: {
      transferId,
      mintUrl: input.mintUrl,
      unit: "msat",
      requestedAmount: String(input.amountMsat),
      deliveryIntent: {
        policy: "bearer-spend-classification",
        tokenBytesLimit: BEARER_TOKEN_BYTES_LIMIT,
        tokenProofLimit: BEARER_TOKEN_PROOF_LIMIT,
      },
    },
    preflightFundedAsset: () =>
      preflightBearerAsset({
        context,
        mintUrl: input.mintUrl,
        requiredAmountMsat: input.amountMsat,
      }),
    prepareWalletSendOperation: async () => {
      // This callback runs under the wallet lock. Another tab or an earlier
      // overlay can admit a token after the first check above.
      if (await findBrowserDurableOutgoingBearerTransfer({ mintUrl: input.mintUrl, context })) {
        throw new WalletUserError("wallet.previousTokenPending");
      }
      context.requireCapturedProfile();
      const proofs = await readBearerCandidates(input.mintUrl, context.scopeId);
      context.requireCapturedProfile();
      if (sumProofs(proofs) < input.amountMsat) {
        throw new WalletUserError("wallet.withdrawalBalanceInsufficient");
      }
      return prepareBrowserDeterministicOutgoingCashuSend({
        operationId: `bearer-withdrawal:${transferId}`,
        wallet,
        database: context.database,
        requireCapturedProfile: context.requireCapturedProfile,
        proofs,
        amount: input.amountMsat,
        mintUrl: input.mintUrl,
        seed: context.seed,
        unit: "msat",
        keepProofDerivationLocators: keepLocators,
        diagnosticLabel: "Withdrawal",
        tooLargeAdvice: "smaller-amount",
      });
    },
    keepProofDerivationLocators: keepLocators,
    wallet,
    restoreExactOutputs: (restore) =>
      restoreBrowserDeterministicOutgoingCashuOutputs({
        wallet,
        restore,
        diagnosticLabel: "Withdrawal",
      }),
    context,
  });
  // ADR-036: the mint refused outputs that it already signed, and the inputs are free again.
  if (transfer.deliveryState === "refused")
    throw new WalletUserError("wallet.usedInAnotherBrowser");
  return transfer;
}

async function preflightBearerAsset(input: {
  readonly context: ReturnType<typeof captureBrowserMintPersistenceContext>;
  readonly mintUrl: string;
  readonly requiredAmountMsat: number;
}): Promise<void> {
  const asset: EncryptedWalletBackupV2AssetIdentity = createEncryptedWalletBackupV2AssetIdentity({
    mintUrl: input.mintUrl,
    unit: "msat",
    asset: { kind: "ordinary" },
  });
  const recovery = await classifyBrowserFundedPlan({
    asset,
    loadPlan: async () =>
      sumProofs(await readBearerCandidates(input.mintUrl, input.context.scopeId)) >=
      input.requiredAmountMsat
        ? { kind: "ready" as const }
        : { kind: "insufficient" as const },
    isCurrentProfile: () => {
      input.context.requireCapturedProfile();
      return true;
    },
  });
  switch (recovery.kind) {
    case "ready":
      return;
    case "unavailable":
      throw new WalletUserError("wallet.withdrawalBalanceInsufficient");
    case "persistent-error":
      throw new WalletUserError("wallet.withdrawalRecoveryUnavailable");
    case "limited":
      throw new WalletUserError("deposit.tooManyProofsAmount");
    default:
      throw new Error("Withdrawal recovery outcome is invalid");
  }
}

async function readBearerCandidates(mintUrl: string, scopeId: string): Promise<StoredProof[]> {
  return getBoundedCanonicalRegularProofs(mintUrl, { scopeId, unit: "msat" });
}

/**
 * Read one persisted bearer token only after the user opens the Ecash withdrawal
 * surface. An interrupted send is finished with its exact persisted plan first.
 */
export async function resumeBrowserBearerWithdrawal(
  mintUrl: string,
): Promise<DurableOutgoingCashuTransfer | null> {
  const context = captureBrowserMintPersistenceContext();
  const transfer = await findBrowserDurableOutgoingBearerTransfer({ mintUrl, context });
  if (transfer !== null && transfer.unit !== "msat") {
    throw new Error("Bearer withdrawal requires an msat transfer");
  }
  if (transfer?.deliveryState !== "prepared") return transfer;
  try {
    const wallet = await getWalletForUnit(mintUrl, "msat");
    context.requireCapturedProfile();
    const recovered = await recoverBrowserDurableOutgoingCashuTransfer({
      transferId: transfer.transferId,
      wallet,
      restoreExactOutputs: (restore) =>
        restoreBrowserDeterministicOutgoingCashuOutputs({
          wallet,
          restore,
          diagnosticLabel: "Withdrawal",
        }),
      context,
    });
    // A refused send has no token, and its inputs are free again.
    return recovered?.deliveryState === "refused" ? null : recovered;
  } catch (error) {
    if (isMintUnavailableError(error)) throw error;
    console.warn("An interrupted bearer withdrawal did not finish");
    throw new WalletUserError("wallet.previousSendUnfinished");
  }
}

/** Classify the complete exact token vector before a user may reclaim it. */
export async function classifyBrowserBearerWithdrawal(input: {
  readonly transfer: DurableOutgoingCashuTransfer;
}): Promise<DurableOutgoingCashuTransfer> {
  if (input.transfer.unit !== "msat") {
    throw new Error("Bearer withdrawal requires an msat transfer");
  }
  if (input.transfer.token === null) throw new Error("Bearer token authority is unavailable");
  const context = captureBrowserMintPersistenceContext();
  const wallet = await getWalletForUnit(input.transfer.mintUrl, "msat");
  context.requireCapturedProfile();
  const states = await wallet.checkProofsStates(
    input.transfer.token.proofs.map(({ id, secret }) => ({ id, secret })),
  );
  context.requireCapturedProfile();
  const { transfer } = await classifyBrowserDurableOutgoingBearerTransfer({
    transfer: input.transfer,
    states,
    context,
  });
  return transfer;
}

/**
 * Reclaim only the exact subset that a fresh complete NUT-07 classification permits.
 * `approve` sees the exact returned amount and fee before the plan is stored. A refusal of it,
 * and an incomplete classification of a refused payment, leave the payment as it is.
 */
export async function reclaimBrowserBearerWithdrawal(input: {
  readonly transfer: DurableOutgoingCashuTransfer;
  readonly wholeToken?: boolean;
  readonly approve?: (quote: ReturnType<typeof reclaimPresentation>) => boolean;
}): Promise<DurableOutgoingCashuTransfer> {
  if (input.transfer.unit !== "msat") {
    throw new Error("Bearer withdrawal requires an msat transfer");
  }
  if (input.transfer.token === null) throw new Error("Bearer token authority is unavailable");
  const context = captureBrowserMintPersistenceContext();
  const wallet = await getWalletForUnit(input.transfer.mintUrl, "msat");
  if (input.transfer.deliveryState === "reclaim-prepared") {
    return recoverPreparedBrowserBearerReclaim(input.transfer, wallet, context);
  }
  context.requireCapturedProfile();
  const states = await wallet.checkProofsStates(
    input.transfer.token.proofs.map(({ id, secret }) => ({ id, secret })),
  );
  context.requireCapturedProfile();
  const { transfer: classified, classification } =
    await classifyBrowserDurableOutgoingBearerTransfer({
      transfer: input.transfer,
      states,
      context,
    });
  if (input.wholeToken && classification.kind !== "unspent") return classified;
  if (classified.deliveryState === "bearer-spent") return classified;
  if (
    classified.deliveryState !== "delivery-pending" &&
    classified.deliveryState !== "bearer-partial" &&
    classified.deliveryState !== "recipient-rejected"
  ) {
    return classified;
  }
  if (classified.deliveryState === "recipient-rejected" && classification.kind === "uncertain") {
    return classified;
  }
  if (classified.token?.unspentProofs === null || classified.token === null) return classified;
  const reclaimId = `bearer-reclaim:${crypto.randomUUID()}`;
  const token = getEncodedTokenV4({
    mint: classified.mintUrl,
    unit: classified.unit,
    proofs: classified.token.unspentProofs.map(hydrateDurableWalletProof),
  });
  const operation = await prepareBrowserDurableWalletReceiveOperation(
    {
      operationId: reclaimId,
      token,
      mintUrl: classified.mintUrl,
      unit: "msat",
      wallet,
      context,
    },
    () => crypto.randomUUID(),
  );
  if (input.approve?.(reclaimPresentation(operation)) === false) return classified;
  let prepared: DurableOutgoingCashuTransfer | undefined;
  const selectedOperation = await bindPreparedBrowserDurableWalletReceiveOperation({
    operation,
    wallet,
    outgoingTransfer: (selectedOperation) => {
      prepared = prepareDurableOutgoingCashuReclaim({
        transfer: classified,
        reclaimId,
        states,
        dueAtMs: Date.now(),
        walletReceiveOperation: selectedOperation,
      });
      return browserOutgoingCashuTransferRow(context.scopeId, prepared, "consumed");
    },
    context,
  });
  if (prepared !== undefined) return prepared;
  const saved = await readBrowserDurableOutgoingCashuTransfer({
    transferId: classified.transferId,
    context,
  });
  if (
    saved?.deliveryState !== "reclaim-prepared" ||
    saved.reclaim?.reclaimId !== reclaimId ||
    saved.reclaim.walletReceiveOperation.operationId !== selectedOperation.operationId
  ) {
    throw new Error("Bearer reclaim saved winner does not match its prepared receive");
  }
  return saved;
}

/** Execute only the already persisted exact reclaim receive. */
async function executePreparedBrowserBearerReclaim(
  transfer: DurableOutgoingCashuTransfer,
  wallet: Awaited<ReturnType<typeof getWalletForUnit>>,
  context: ReturnType<typeof captureBrowserMintPersistenceContext>,
): Promise<DurableOutgoingCashuTransfer> {
  const reclaim = transfer.reclaim;
  if (reclaim === null) throw new Error("Bearer reclaim authority is unavailable");
  const token = getEncodedTokenV4({
    mint: transfer.mintUrl,
    unit: transfer.unit,
    proofs: reclaim.proofs.map(hydrateDurableWalletProof),
  });
  await receiveBrowserDurableWalletToken({
    operationId: reclaim.walletReceiveOperation.operationId,
    preparedOperation: reclaim.walletReceiveOperation,
    skipBind: true,
    recoveryMode: "recover",
    token,
    mintUrl: transfer.mintUrl,
    unit: "msat",
    wallet,
    context,
    completeOutgoingTransfer: (received) =>
      completedBearerReclaimRow(
        transfer,
        reclaim.walletReceiveOperation,
        received,
        reclaim.reclaimId,
        context.scopeId,
      ),
    abortOutgoingTransfer: ({ custodyOperationId }) =>
      abortPreparedBrowserDurableWalletReceive({
        custodyOperationId,
        transferId: transfer.transferId,
        terminalOutgoingTransfer: browserOutgoingCashuTransferRow(
          context.scopeId,
          markDurableOutgoingCashuReclaimRecipientSpent(transfer),
          "consumed",
        ),
        context,
      }),
  });
  const completed = await readBrowserDurableOutgoingCashuTransfer({
    transferId: transfer.transferId,
    context,
  });
  if (completed === null) throw new Error("Bearer reclaim transfer is missing after recovery");
  return completed;
}

function reclaimPresentation(
  operation: Parameters<typeof prepareDurableOutgoingCashuReclaim>[0]["walletReceiveOperation"],
) {
  return {
    returnedAmount: operation.preview.amount,
    receiveFee: operation.preview.fees,
  };
}

export function browserBearerReclaimFeeDisclosure(transfer: DurableOutgoingCashuTransfer): {
  readonly returnedAmount: string;
  readonly receiveFee: string;
} | null {
  if (transfer.deliveryState !== "reclaim-prepared" || transfer.reclaim === null) return null;
  return reclaimPresentation(transfer.reclaim.walletReceiveOperation);
}

async function recoverPreparedBrowserBearerReclaim(
  transfer: DurableOutgoingCashuTransfer,
  wallet: Awaited<ReturnType<typeof getWalletForUnit>>,
  context: ReturnType<typeof captureBrowserMintPersistenceContext>,
): Promise<DurableOutgoingCashuTransfer> {
  return executePreparedBrowserBearerReclaim(transfer, wallet, context);
}

function proofIdentity(proof: {
  readonly id: string;
  readonly secret: string;
  readonly C: string;
}): string {
  return deriveDurableCustodyArtifactFingerprint({
    id: proof.id,
    secret: proof.secret,
    C: proof.C,
  });
}

function reclaimCompletionEvidence(
  transfer: DurableOutgoingCashuTransfer,
  operation: Parameters<typeof deriveDurableWalletOperationAuthority>[0],
  successors: readonly Proof[],
  reclaimId: string,
) {
  if (transfer.reclaim === null) throw new Error("Bearer reclaim authority is unavailable");
  return {
    transferId: transfer.transferId,
    reclaimId,
    walletReceiveOperationAuthority: deriveDurableWalletOperationAuthority(operation),
    successorProofFingerprint: deriveDurableCustodyArtifactFingerprint(
      successors.map(serializeDurableWalletProof),
    ),
    custodyRevisions: [
      ...transfer.reclaim.proofs.map((proof) => ({
        proofIdentity: proofIdentity(proof),
        revision: 0,
      })),
      ...successors.map((proof) => ({ proofIdentity: proofIdentity(proof), revision: 0 })),
    ],
  };
}

function completedBearerReclaimRow(
  transfer: DurableOutgoingCashuTransfer,
  operation: Parameters<typeof deriveDurableWalletOperationAuthority>[0],
  successors: readonly Proof[],
  reclaimId: string,
  scopeId: string,
) {
  const completed = completeDurableOutgoingCashuReclaim({
    transfer,
    successorProofs: successors,
    evidence: reclaimCompletionEvidence(transfer, operation, successors, reclaimId),
  });
  return browserOutgoingCashuTransferRow(scopeId, completed, "consumed");
}
