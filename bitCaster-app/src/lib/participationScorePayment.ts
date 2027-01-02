import {
  BrowserParticipationScoreAssetUnavailableError,
  BrowserParticipationScoreInsufficientBalanceError,
  executeBrowserParticipationScoreDelivery,
  reconcileBrowserParticipationScoreDeliveryIfPresent,
  type BrowserParticipationScoreRecoveryStatus,
} from "@/lib/browserParticipationScoreDelivery";
import {
  claimBrowserParticipationScoreDeliveryPointer,
  clearBrowserParticipationScoreDeliveryPointer,
  readBrowserParticipationScoreDeliveryPointer,
} from "@/lib/browserParticipationScoreDeliveryPointer";
import { captureBrowserMintPersistenceContext } from "@/lib/cashu";
import { resolveCreatorPubkey } from "@/lib/identityOps";
import { getParticipationScore, type ParticipationScoreResponse } from "@/lib/markets";
import { requirePersistedSignerPair } from "@/lib/persistedWalletSecrets";
import { retryEngineRead } from "@bitcaster/client-sdk/engineClient";
import i18n from "@/i18n";
import { useSettingsStore } from "@/stores/settings";
import {
  bindParticipationScoreTopUp,
  planExactParticipationScoreTopUp,
  planParticipationScoreTopUp,
} from "@bitcaster/client-sdk/participationScore";

export class TradingFeePaymentError extends Error {
  constructor(
    key:
      | "feePaymentPending"
      | "feeUpdatePending"
      | "feePaymentUnknown"
      | "selectActiveMintBeforeSubmit",
    options?: ErrorOptions,
  ) {
    super(i18n.t(`trade.${key}`), options);
  }
}

export interface ParticipationScorePaymentResult {
  paymentId: string;
  status: "credited";
  amountSats: number;
  creditedScore: number;
  creditedAt: string;
}

export type ParticipationScorePreflightResult =
  | {
      kind: "disabled" | "sufficient";
      score: ParticipationScoreResponse;
    }
  | {
      kind: "needs-regular-top-up";
      score: ParticipationScoreResponse;
      requiredSats: number;
      balanceSats: number | null;
      deficitSats: number | null;
      recoveryStatus: BrowserParticipationScoreRecoveryStatus;
    }
  | {
      kind: "paid";
      score: ParticipationScoreResponse;
      payment: ParticipationScorePaymentResult;
      paymentId: string;
    };

interface PaymentTarget {
  readonly mintUrl: string;
  readonly accountSubject: string;
  readonly context: ReturnType<typeof captureBrowserMintPersistenceContext>;
}

function paymentTarget(mintUrl: string): PaymentTarget {
  if (!mintUrl) {
    throw new TradingFeePaymentError("selectActiveMintBeforeSubmit");
  }
  const settings = useSettingsStore.getState();
  const accountSubject = resolveCreatorPubkey(settings);
  if (!accountSubject) throw new Error("The active wallet identity is unavailable.");
  requirePersistedSignerPair(accountSubject);
  return { mintUrl, accountSubject, context: captureBrowserMintPersistenceContext() };
}

/**
 * Finish the stored earlier payment, if any, and read the Score. This never
 * selects proofs. `credited` is true when the stored payment is now credited.
 */
async function reconcileStoredPayment(
  target: PaymentTarget,
): Promise<{ score: ParticipationScoreResponse; credited: boolean }> {
  const { mintUrl, accountSubject, context } = target;
  const pointer = await readBrowserParticipationScoreDeliveryPointer({
    accountSubject,
    mintUrl,
    context,
  });
  let creditedPointer = null as typeof pointer;
  if (pointer !== null) {
    const current = await reconcileBrowserParticipationScoreDeliveryIfPresent({
      deliveryId: pointer.deliveryId,
      accountSubject,
      mintUrl,
    });
    if (current !== null && current.progress !== "credited") {
      throw new TradingFeePaymentError("feePaymentPending");
    }
    if (current?.progress === "credited") {
      creditedPointer = pointer;
    }
  }
  // An order can have locked its inputs before this read, so a short fault must not end it.
  const score = await retryEngineRead(getParticipationScore);
  if (creditedPointer !== null) {
    if (score.purchasedTotal <= creditedPointer.purchaseEpoch) {
      throw new TradingFeePaymentError("feeUpdatePending");
    }
    await clearBrowserParticipationScoreDeliveryPointer({
      pointer: creditedPointer,
      accountSubject,
      mintUrl,
      context,
    });
  }
  return { score, credited: creditedPointer !== null };
}

/**
 * Finish a stored earlier payment only, for example after its delivery status
 * read failed. This never selects proofs or starts a payment. True when that
 * payment is now credited.
 */
export async function reconcileParticipationScorePayment(input: {
  mintUrl: string;
}): Promise<boolean> {
  return (await reconcileStoredPayment(paymentTarget(input.mintUrl))).credited;
}

/** Reconcile a prior delivery without selecting proofs or starting a payment. */
export async function readReconciledParticipationScore(
  mintUrl: string,
): Promise<ParticipationScoreResponse> {
  return (await reconcileStoredPayment(paymentTarget(mintUrl))).score;
}

export async function ensureParticipationScoreForNextMatch(input: {
  mintUrl: string;
  paymentId?: string;
  requiredScore: number;
  /** Score that the balance must have on top of the required Score. */
  deposit?: number;
  /** In-memory limit from the confirmed order preview. */
  reviewedPurchaseScore?: number;
  /** Buy only the shortfall, and at most this many Score units. */
  exactMaxScore?: number;
  /** Checked before any funds operation starts. A started payment is never abandoned. */
  signal?: AbortSignal;
  /** Called once a payment can start, before the delivery pointer claim. */
  onPaymentStart?: () => void;
}): Promise<ParticipationScorePreflightResult> {
  input.signal?.throwIfAborted();
  const target = paymentTarget(input.mintUrl);
  const { accountSubject, context } = target;
  const { score } = await reconcileStoredPayment(target);
  const plan =
    input.exactMaxScore === undefined
      ? bindParticipationScoreTopUp(
          planParticipationScoreTopUp(score, input.requiredScore, input.deposit),
          input.reviewedPurchaseScore,
        )
      : planExactParticipationScoreTopUp(score, input.requiredScore, input.exactMaxScore);
  if (plan.kind === "disabled") return { kind: "disabled", score };
  if (plan.kind === "sufficient") return { kind: "sufficient", score };
  const requiredSats = plan.topUpScore;
  input.signal?.throwIfAborted();
  input.onPaymentStart?.();
  const claimed = await claimBrowserParticipationScoreDeliveryPointer({
    deliveryId: input.paymentId ?? crypto.randomUUID(),
    purchaseEpoch: score.purchasedTotal,
    accountSubject,
    mintUrl: input.mintUrl,
    context,
  });
  try {
    const delivery = await executeBrowserParticipationScoreDelivery({
      deliveryId: claimed.deliveryId,
      accountSubject,
      mintUrl: input.mintUrl,
      requestedAmount: (BigInt(requiredSats) * 1_000n).toString(),
    });
    if (delivery.progress !== "credited") {
      throw new TradingFeePaymentError("feePaymentPending");
    }
    const result = delivery.delivery?.result;
    if (result === null || result === undefined || result.businessEventAt === undefined) {
      throw new TradingFeePaymentError("feePaymentUnknown");
    }
    return {
      kind: "paid",
      score,
      paymentId: delivery.transfer.transferId,
      payment: {
        paymentId: delivery.transfer.transferId,
        status: "credited",
        amountSats: Number(delivery.transfer.requestedAmount) / 1_000,
        creditedScore: Number(result.creditedAmount) / 1_000,
        creditedAt: result.businessEventAt,
      },
    };
  } catch (error) {
    if (error instanceof BrowserParticipationScoreInsufficientBalanceError) {
      const balanceSats = error.balanceMsat === null ? null : error.balanceMsat / 1_000;
      return {
        kind: "needs-regular-top-up",
        score,
        requiredSats,
        balanceSats,
        deficitSats: balanceSats === null ? null : requiredSats - balanceSats,
        recoveryStatus: error.recoveryStatus,
      };
    }
    if (error instanceof BrowserParticipationScoreAssetUnavailableError) {
      const balanceSats = error.balanceMsat === null ? null : error.balanceMsat / 1_000;
      return {
        kind: "needs-regular-top-up",
        score,
        requiredSats,
        balanceSats,
        deficitSats: balanceSats === null ? null : requiredSats - balanceSats,
        recoveryStatus: error.recoveryStatus,
      };
    }
    throw error;
  }
}
