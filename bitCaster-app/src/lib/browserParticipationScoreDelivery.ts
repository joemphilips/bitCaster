import {
  assertDurableRecipientDeliveryStatusAuthority,
  deriveDurableRecipientDeliveryResultFingerprint,
  deriveDurableRecipientTokenAllowance,
  reconcileDurableRecipientDelivery,
  type DurableRecipientDeliveryStatus,
  type DurableRecipientDeliverySubmission,
} from "@bitcaster/client-sdk/durableRecipientDelivery";
import {
  createParticipationScoreDeliveryMetadata,
  createParticipationScoreDeliverySubmission,
  participationScoreDeliveryIntent,
  type ParticipationScoreDeliveryInput,
} from "@bitcaster/client-sdk/participationScoreDelivery";
import type { DurableWalletProofDerivationLocator } from "@bitcaster/client-sdk/durableWalletProofDerivationLocator";
import { mergeActivityLogs, scorePurchaseActivity } from "@bitcaster/client-sdk/activityLog";
import { deriveDurableCustodyWalletId } from "@bitcaster/client-sdk/durableCustody";
import { useActivityLogStore } from "@/stores/activity-log";
import { amountToNumber, sumProofs } from "@bitcaster/client-sdk/proofSelection";
import {
  createEncryptedWalletBackupV2AssetIdentity,
  type EncryptedWalletBackupV2AssetIdentity,
} from "@bitcaster/client-sdk";
import type { DurableOutgoingCashuTransfer } from "@bitcaster/client-sdk/durableOutgoingCashuTransfer";
import {
  acknowledgeBrowserDurableOutgoingCashuRecipient,
  executeBrowserDurableOutgoingCashuTransfer,
  readBrowserDurableOutgoingCashuTransfer,
  recoverBrowserDurableOutgoingCashuTransfer,
  type BrowserDurableOutgoingCashuContext,
} from "@/lib/browserDurableOutgoingCashuTransfer";
import {
  prepareBrowserDeterministicOutgoingCashuSend,
  restoreBrowserDeterministicOutgoingCashuOutputs,
} from "@/lib/browserDeterministicOutgoingCashu";
import { captureBrowserMintPersistenceContext, getWalletForUnit } from "@/lib/cashu";
import { classifyBrowserFundedPlan } from "@/lib/browserFundedPlan";
import { getDurableCashuDeliveryStatus, submitDurableCashuDelivery } from "@/lib/markets";
import { getBoundedCanonicalRegularProofs, type StoredProof } from "@/stores/proof-db";

export type ParticipationScoreDeliveryProgress = "pending" | "received" | "credited";

export type BrowserParticipationScoreRecoveryStatus = "insufficient" | "unavailable";

export interface BrowserParticipationScoreDeliveryResult {
  readonly transfer: DurableOutgoingCashuTransfer;
  readonly progress: ParticipationScoreDeliveryProgress;
  readonly delivery: DurableRecipientDeliveryStatus | null;
}

export class BrowserParticipationScoreInsufficientBalanceError extends Error {
  readonly recoveryStatus: BrowserParticipationScoreRecoveryStatus = "insufficient";

  constructor(readonly balanceMsat: number | null) {
    super("browser Participation Score balance is insufficient");
    this.name = "BrowserParticipationScoreInsufficientBalanceError";
  }
}

export class BrowserParticipationScoreAssetUnavailableError extends Error {
  readonly recoveryStatus: BrowserParticipationScoreRecoveryStatus = "unavailable";

  constructor(readonly balanceMsat: number | null) {
    super("browser Participation Score asset recovery is unavailable");
    this.name = "BrowserParticipationScoreAssetUnavailableError";
  }
}

export class BrowserParticipationScoreConsolidationRequiredError extends Error {
  constructor() {
    super("browser Participation Score proofs require consolidation");
    this.name = "BrowserParticipationScoreConsolidationRequiredError";
  }
}

/** Persist one exact msat transfer before its durable-recipient POST. */
export async function executeBrowserParticipationScoreDelivery(
  input: ParticipationScoreDeliveryInput,
): Promise<BrowserParticipationScoreDeliveryResult> {
  const metadata = createParticipationScoreDeliveryMetadata(input);
  const context = captureBrowserMintPersistenceContext();
  const existing = await readBrowserDurableOutgoingCashuTransfer({
    transferId: metadata.deliveryId,
    context,
  });
  if (existing !== null && existing.token !== null) {
    return reconcileBrowserParticipationScoreDelivery({
      transfer: existing,
      metadata: persistedParticipationScoreMetadata(input, existing),
      readStatus: getDurableCashuDeliveryStatus,
      submit: submitDurableCashuDelivery,
      context,
    });
  }
  const wallet = await getWalletForUnit(metadata.mintUrl, "msat");
  context.requireCapturedProfile();
  if (existing !== null) {
    const recovered = await recoverBrowserDurableOutgoingCashuTransfer({
      transferId: metadata.deliveryId,
      wallet,
      restoreExactOutputs: (restore) =>
        restoreBrowserDeterministicOutgoingCashuOutputs({
          wallet,
          restore,
          diagnosticLabel: "Participation Score",
        }),
      context,
    });
    if (recovered === null)
      throw new Error("Participation Score transfer disappeared during recovery");
    return reconcileBrowserParticipationScoreDelivery({
      transfer: recovered,
      metadata: persistedParticipationScoreMetadata(input, recovered),
      readStatus: getDurableCashuDeliveryStatus,
      submit: submitDurableCashuDelivery,
      context,
    });
  }

  const keepLocators: Array<DurableWalletProofDerivationLocator | null> = [];
  const transfer = await executeBrowserDurableOutgoingCashuTransfer({
    reuseTransferId: true,
    transfer: {
      transferId: metadata.deliveryId,
      mintUrl: metadata.mintUrl,
      unit: metadata.unit,
      requestedAmount: metadata.requestedAmount,
      deliveryIntent: participationScoreDeliveryIntent({
        accountSubject: metadata.accountSubject,
        productBindingSha256: metadata.productBindingSha256,
        tokenBytesLimit: deriveDurableRecipientTokenAllowance(metadata),
      }),
    },
    preflightFundedAsset: () =>
      preflightParticipationScoreAsset({
        context,
        asset: ordinaryScoreAsset(metadata.mintUrl),
        requiredAmount: metadata.requestedAmount,
        mintUrl: metadata.mintUrl,
      }),
    prepareWalletSendOperation: async () => {
      context.requireCapturedProfile();
      const proofs = await readParticipationScoreCandidates(metadata.mintUrl, context.scopeId);
      context.requireCapturedProfile();
      const balanceMsat = sumProofs(proofs);
      if (balanceMsat < Number(metadata.requestedAmount)) {
        throw new BrowserParticipationScoreInsufficientBalanceError(balanceMsat);
      }
      return prepareBrowserDeterministicOutgoingCashuSend({
        operationId: `participation-score:${metadata.deliveryId}`,
        wallet,
        database: context.database,
        requireCapturedProfile: context.requireCapturedProfile,
        proofs,
        amount: Number(metadata.requestedAmount),
        mintUrl: metadata.mintUrl,
        unit: "msat",
        seed: context.seed,
        keepProofDerivationLocators: keepLocators,
        diagnosticLabel: "Participation Score",
        tooLargeAdvice: "combine-proofs",
      });
    },
    keepProofDerivationLocators: keepLocators,
    wallet,
    restoreExactOutputs: (restore) =>
      restoreBrowserDeterministicOutgoingCashuOutputs({
        wallet,
        restore,
        diagnosticLabel: "Participation Score",
      }),
    context,
  });
  return reconcileBrowserParticipationScoreDelivery({
    transfer,
    metadata: persistedParticipationScoreMetadata(input, transfer),
    readStatus: getDurableCashuDeliveryStatus,
    submit: submitDurableCashuDelivery,
    context,
  });
}

function ordinaryScoreAsset(mintUrl: string): EncryptedWalletBackupV2AssetIdentity {
  return createEncryptedWalletBackupV2AssetIdentity({
    mintUrl,
    unit: "msat",
    asset: { kind: "ordinary" },
  });
}

async function preflightParticipationScoreAsset(input: {
  readonly context: ReturnType<typeof captureBrowserMintPersistenceContext>;
  readonly asset: EncryptedWalletBackupV2AssetIdentity;
  readonly requiredAmount: string;
  readonly mintUrl: string;
}): Promise<void> {
  let localBalanceMsat: number | null = null;
  const recovery = await classifyBrowserFundedPlan({
    asset: input.asset,
    loadPlan: async () => {
      const proofs = await readParticipationScoreCandidates(input.mintUrl, input.context.scopeId);
      localBalanceMsat = sumProofs(proofs);
      return localBalanceMsat >= Number(input.requiredAmount)
        ? { kind: "ready" as const }
        : { kind: "insufficient" as const };
    },
    isCurrentProfile: () => {
      input.context.requireCapturedProfile();
      return true;
    },
  });
  input.context.requireCapturedProfile();
  switch (recovery.kind) {
    case "ready":
      return;
    case "unavailable":
      throw new BrowserParticipationScoreInsufficientBalanceError(localBalanceMsat);
    case "persistent-error":
      throw new BrowserParticipationScoreAssetUnavailableError(localBalanceMsat);
    case "limited":
      throw new BrowserParticipationScoreConsolidationRequiredError();
    default:
      throw new Error("Participation Score recovery outcome is invalid");
  }
}

/**
 * Return the whole Score that the wallet can pay now. The order flow calls this
 * after the order reserves its source proofs, so those funds are excluded. The
 * input fee for every candidate bounds the fee of any selected subset.
 */
export async function readBrowserParticipationScorePayableScore(mintUrl: string): Promise<number> {
  const context = captureBrowserMintPersistenceContext();
  const wallet = await getWalletForUnit(mintUrl, "msat");
  context.requireCapturedProfile();
  const proofs = await readParticipationScoreCandidates(mintUrl, context.scopeId);
  context.requireCapturedProfile();
  let inputFeeMsat: number;
  try {
    inputFeeMsat = amountToNumber(wallet.getFeesForProofs(proofs));
  } catch {
    // The send can load a missing keyset; this read cannot. Buy only the shortfall.
    return 0;
  }
  return Math.max(0, Math.floor((sumProofs(proofs) - inputFeeMsat) / 1_000));
}

async function readParticipationScoreCandidates(
  mintUrl: string,
  scopeId: string,
): Promise<StoredProof[]> {
  return getBoundedCanonicalRegularProofs(mintUrl, { scopeId, unit: "msat" });
}

/** Reconcile one exact existing delivery. This function never selects fresh proofs. */
export async function reconcileBrowserParticipationScoreDeliveryIfPresent(input: {
  readonly deliveryId: string;
  readonly accountSubject: string;
  readonly mintUrl: string;
}): Promise<BrowserParticipationScoreDeliveryResult | null> {
  const context = captureBrowserMintPersistenceContext();
  const existing = await readBrowserDurableOutgoingCashuTransfer({
    transferId: input.deliveryId,
    context,
  });
  if (existing === null) return null;
  const metadata: ParticipationScoreDeliveryInput = {
    ...input,
    mintUrl: existing.mintUrl,
    requestedAmount: existing.requestedAmount,
  };
  if (existing.token !== null) {
    return reconcileBrowserParticipationScoreDelivery({
      transfer: existing,
      metadata,
      readStatus: getDurableCashuDeliveryStatus,
      submit: submitDurableCashuDelivery,
      context,
    });
  }
  const wallet = await getWalletForUnit(existing.mintUrl, "msat");
  const recovered = await recoverBrowserDurableOutgoingCashuTransfer({
    transferId: existing.transferId,
    wallet,
    restoreExactOutputs: (restore) =>
      restoreBrowserDeterministicOutgoingCashuOutputs({
        wallet,
        restore,
        diagnosticLabel: "Participation Score",
      }),
    context,
  });
  if (recovered === null)
    throw new Error("Participation Score transfer disappeared during recovery");
  return reconcileBrowserParticipationScoreDelivery({
    transfer: recovered,
    metadata,
    readStatus: getDurableCashuDeliveryStatus,
    submit: submitDurableCashuDelivery,
    context,
  });
}

/** Reconcile status first. A retry presents only the stored byte-identical token. */
export async function reconcileBrowserParticipationScoreDelivery(input: {
  readonly transfer: DurableOutgoingCashuTransfer;
  readonly metadata: ParticipationScoreDeliveryInput;
  readonly readStatus: (deliveryId: string) => Promise<DurableRecipientDeliveryStatus | null>;
  readonly submit: (
    submission: DurableRecipientDeliverySubmission,
  ) => Promise<DurableRecipientDeliveryStatus>;
  readonly context: BrowserDurableOutgoingCashuContext;
}): Promise<BrowserParticipationScoreDeliveryResult> {
  if (input.transfer.token === null) {
    throw new Error("Participation Score transfer has no stored token");
  }
  const submission = createParticipationScoreDeliverySubmission({
    metadata: participationScoreMetadata(input.transfer, input.metadata),
    token: input.transfer.token.encodedToken,
  });
  const status = await reconcileDurableRecipientDelivery({
    client: {
      getDurableRecipientDeliveryStatus: input.readStatus,
      submitDurableRecipientDelivery: input.submit,
    },
    submission,
  });
  if (status === null) return { transfer: input.transfer, progress: "pending", delivery: null };
  return persistRecipientStatus(input, submission, status);
}

function persistedParticipationScoreMetadata(
  input: ParticipationScoreDeliveryInput,
  transfer: DurableOutgoingCashuTransfer,
): ParticipationScoreDeliveryInput {
  return {
    ...input,
    deliveryId: transfer.transferId,
    mintUrl: transfer.mintUrl,
    requestedAmount: transfer.requestedAmount,
  };
}

async function persistRecipientStatus(
  input: Parameters<typeof reconcileBrowserParticipationScoreDelivery>[0],
  submission: DurableRecipientDeliverySubmission,
  status: DurableRecipientDeliveryStatus,
): Promise<BrowserParticipationScoreDeliveryResult> {
  assertDurableRecipientDeliveryStatusAuthority({ expected: submission, status });
  if (status.state === "pending")
    return { transfer: input.transfer, progress: "pending", delivery: status };
  if (
    input.transfer.deliveryIntent.policy !== "durable-recipient-ack" ||
    input.transfer.token === null
  ) {
    throw new Error("Participation Score transfer is missing recipient delivery authority");
  }
  const result = status.result;
  const transfer = await acknowledgeBrowserDurableOutgoingCashuRecipient({
    transfer: input.transfer,
    receipt: {
      transferId: input.transfer.transferId,
      expectedSubject: input.transfer.deliveryIntent.expectedSubject,
      opaqueProductBinding: input.transfer.deliveryIntent.opaqueProductBinding,
      mintUrl: input.transfer.mintUrl,
      unit: input.transfer.unit,
      requestedAmount: input.transfer.requestedAmount,
      tokenSha256: input.transfer.token.sha256,
      tokenLength: input.transfer.token.encodedLength,
      receiveOperationId: result.receiveOperationId,
      durableResultFingerprint: deriveDurableRecipientDeliveryResultFingerprint(status),
    },
    context: input.context,
  });
  try {
    if (status.state === "credited") {
      const item = scorePurchaseActivity(
        deriveDurableCustodyWalletId(input.context.seed),
        status.delivery.deliveryId,
        status.result.creditedAmount,
        status.result.businessEventAt,
      );
      const log = useActivityLogStore.getState();
      if (item) log.replace(mergeActivityLogs([item], log.items));
    }
  } catch {
    // A display storage failure must not change a confirmed payment.
    console.warn("[activity] Participation Score purchase could not be recorded");
  }
  return { transfer, progress: status.state, delivery: status };
}

function participationScoreMetadata(
  transfer: DurableOutgoingCashuTransfer,
  metadata: ParticipationScoreDeliveryInput,
) {
  if (transfer.deliveryIntent.policy !== "durable-recipient-ack") {
    throw new Error("Participation Score transfer is missing recipient delivery authority");
  }
  if (
    metadata.deliveryId !== transfer.transferId ||
    metadata.accountSubject !== transfer.deliveryIntent.expectedSubject ||
    metadata.mintUrl !== transfer.mintUrl ||
    transfer.unit !== "msat" ||
    metadata.requestedAmount !== transfer.requestedAmount
  ) {
    throw new Error("Participation Score delivery metadata conflicts with the stored transfer");
  }
  const durableMetadata = createParticipationScoreDeliveryMetadata(metadata);
  if (durableMetadata.productBindingSha256 !== transfer.deliveryIntent.opaqueProductBinding) {
    throw new Error("Participation Score product binding conflicts with the stored transfer");
  }
  return durableMetadata;
}
