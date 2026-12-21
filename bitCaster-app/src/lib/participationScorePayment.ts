import {
  BrowserParticipationScoreAssetUnavailableError,
  BrowserParticipationScoreInsufficientBalanceError,
  executeBrowserParticipationScoreDelivery,
  readBrowserParticipationScorePayableScore,
  reconcileBrowserParticipationScoreDeliveryIfPresent,
  type BrowserParticipationScoreRecoveryStatus,
} from "@/lib/browserParticipationScoreDelivery";
import {
  claimBrowserParticipationScoreDeliveryPointer,
  clearBrowserParticipationScoreDeliveryPointer,
  readBrowserParticipationScoreDeliveryPointer,
  type BrowserParticipationScoreDeliveryPointer,
} from "@/lib/browserParticipationScoreDeliveryPointer";
import { captureBrowserMintPersistenceContext } from "@/lib/cashu";
import { resolveCreatorPubkey } from "@/lib/identityOps";
import { getParticipationScore, type ParticipationScoreResponse } from "@/lib/markets";
import { requirePersistedSignerPair } from "@/lib/persistedWalletSecrets";
import i18n from "@/i18n";
import { useSettingsStore } from "@/stores/settings";
import {
  bindParticipationScoreTopUp,
  planExactParticipationScoreTopUp,
  planParticipationScoreTopUpFromWallet,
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
  const score = await getParticipationScore();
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
  /** In-memory limit from the confirmed order preview. */
  reviewedPurchaseScore?: number;
  /** Buy only the shortfall, with no buffer, and at most this many Score units. */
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
  // The order reserved its source proofs before this preflight, so the
  // payable Score excludes the order's own funds.
  const plan =
    input.exactMaxScore === undefined
      ? bindParticipationScoreTopUp(
          await planParticipationScoreTopUpFromWallet(score, input.requiredScore, async () =>
            input.reviewedPurchaseScore === undefined
              ? undefined
              : readBrowserParticipationScorePayableScore(input.mintUrl),
          ),
          input.reviewedPurchaseScore,
        )
      : planExactParticipationScoreTopUp(score, input.requiredScore, input.exactMaxScore);
  if (plan.kind === "disabled") return { kind: "disabled", score };
  if (plan.kind === "sufficient") return { kind: "sufficient", score };
  // The wallet must pay the shortfall, or the smaller exact purchase.
  const requiredSats = Math.min(plan.deficitScore, plan.topUpScore);
  input.signal?.throwIfAborted();
  input.onPaymentStart?.();
  const claim = (deliveryId: string, replaceUnsent?: BrowserParticipationScoreDeliveryPointer) =>
    claimBrowserParticipationScoreDeliveryPointer({
      deliveryId,
      purchaseEpoch: score.purchasedTotal,
      accountSubject,
      mintUrl: input.mintUrl,
      context,
      replaceUnsent,
    });
  const deliver = (deliveryId: string, purchaseScore: number) =>
    executeBrowserParticipationScoreDelivery({
      deliveryId,
      accountSubject,
      mintUrl: input.mintUrl,
      requestedAmount: (BigInt(purchaseScore) * 1_000n).toString(),
    });
  const claimed = await claim(input.paymentId ?? crypto.randomUUID());
  try {
    let delivery: Awaited<ReturnType<typeof deliver>>;
    try {
      delivery = await deliver(claimed.deliveryId, plan.topUpScore);
    } catch (error) {
      const buffered = plan.topUpScore > requiredSats;
      if (!buffered || !(error instanceof BrowserParticipationScoreInsufficientBalanceError))
        throw error;
      // Another action spent funds after the payable read, so the buffer does not
      // fit. Retry once with the exact shortfall. A delivery binds its amount, so
      // the retry gets a new ID. The pointer moves only while no transfer exists
      // for the original ID; otherwise another caller pays with it.
      const retryId = crypto.randomUUID();
      const retry = await claim(retryId, claimed);
      if (retry.deliveryId !== retryId) throw new TradingFeePaymentError("feePaymentPending");
      delivery = await deliver(retry.deliveryId, requiredSats);
    }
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
