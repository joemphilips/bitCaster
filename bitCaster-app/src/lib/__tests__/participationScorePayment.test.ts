import { EngineClientError, EngineFetchError } from "@bitcaster/client-sdk/engineClient";
import {
  ParticipationScoreConsentChangedError,
  planParticipationScoreTopUp,
} from "@bitcaster/client-sdk/participationScore";
import { useSettingsStore } from "@/stores/settings";
import { accountKey, storeBrowserAccount } from "@/test/secretWriterTabs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getParticipationScore: vi.fn(),
  executeBrowserParticipationScoreDelivery: vi.fn(),
  reconcileBrowserParticipationScoreDeliveryIfPresent: vi.fn(),
  readBrowserParticipationScoreDeliveryPointer: vi.fn(),
  claimBrowserParticipationScoreDeliveryPointer: vi.fn(),
  clearBrowserParticipationScoreDeliveryPointer: vi.fn(),
  captureBrowserMintPersistenceContext: vi.fn(),
}));

vi.mock("@/lib/markets", () => ({ getParticipationScore: mocks.getParticipationScore }));
vi.mock("@/lib/browserParticipationScoreDelivery", () => ({
  BrowserParticipationScoreAssetUnavailableError: class extends Error {
    readonly recoveryStatus = "unavailable" as const;

    constructor(readonly balanceMsat: number | null) {
      super("browser Participation Score asset recovery is unavailable");
    }
  },
  BrowserParticipationScoreInsufficientBalanceError: class extends Error {
    readonly recoveryStatus = "insufficient" as const;

    constructor(readonly balanceMsat: number | null) {
      super("browser Participation Score balance is insufficient");
    }
  },
  executeBrowserParticipationScoreDelivery: (...args: unknown[]) =>
    mocks.executeBrowserParticipationScoreDelivery(...args),
  reconcileBrowserParticipationScoreDeliveryIfPresent: (...args: unknown[]) =>
    mocks.reconcileBrowserParticipationScoreDeliveryIfPresent(...args),
}));
vi.mock("@/lib/browserParticipationScoreDeliveryPointer", () => ({
  readBrowserParticipationScoreDeliveryPointer: (...args: unknown[]) =>
    mocks.readBrowserParticipationScoreDeliveryPointer(...args),
  claimBrowserParticipationScoreDeliveryPointer: (...args: unknown[]) =>
    mocks.claimBrowserParticipationScoreDeliveryPointer(...args),
  clearBrowserParticipationScoreDeliveryPointer: (...args: unknown[]) =>
    mocks.clearBrowserParticipationScoreDeliveryPointer(...args),
}));
vi.mock("@/lib/cashu", () => ({
  captureBrowserMintPersistenceContext: (...args: unknown[]) =>
    mocks.captureBrowserMintPersistenceContext(...args),
}));

const {
  ensureParticipationScoreForNextMatch,
  reconcileParticipationScorePayment,
  readReconciledParticipationScore,
} = await import("../participationScorePayment");
const { BrowserParticipationScoreInsufficientBalanceError } =
  await import("../browserParticipationScoreDelivery");
const { BrowserParticipationScoreAssetUnavailableError } =
  await import("../browserParticipationScoreDelivery");

const baseScore = {
  pubkey: accountKey,
  balance: 0,
  purchasedTotal: 0,
  consumedTotal: 0,
  enabled: true,
};

describe("ensureParticipationScoreForNextMatch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getParticipationScore.mockResolvedValue(baseScore);
    mocks.reconcileBrowserParticipationScoreDeliveryIfPresent.mockResolvedValue(null);
    mocks.readBrowserParticipationScoreDeliveryPointer.mockResolvedValue(null);
    mocks.claimBrowserParticipationScoreDeliveryPointer.mockImplementation(async (input) => ({
      deliveryId: input.deliveryId,
      purchaseEpoch: input.purchaseEpoch,
      revision: 0,
    }));
    mocks.clearBrowserParticipationScoreDeliveryPointer.mockResolvedValue(undefined);
    mocks.captureBrowserMintPersistenceContext.mockReturnValue({
      seed: new Uint8Array(64),
      requireCapturedProfile: vi.fn(),
    });
    storeBrowserAccount({ mode: "nip07", pairedPubkey: accountKey });
    useSettingsStore.setState({
      nostrSignerMode: "nip07",
      signerSource: "nip07",
      nsecSecret: null,
      nostrProfile: null,
      signerConnectionStatus: "connected",
      signerPublicKey: accountKey,
    });
    mocks.executeBrowserParticipationScoreDelivery.mockImplementation(async (input) => ({
      progress: "credited",
      transfer: {
        transferId: input.deliveryId,
        requestedAmount: input.requestedAmount,
      },
      delivery: {
        result: {
          creditedAmount: input.requestedAmount,
          businessEventAt: "2026-08-11T00:00:00.000Z",
        },
      },
    }));
  });

  it("pays Score as the paired NIP-07 signer without a cached profile", async () => {
    await expect(
      ensureParticipationScoreForNextMatch({ mintUrl: "https://mint.example", requiredScore: 1 }),
    ).resolves.toMatchObject({ kind: "paid" });
    expect(mocks.executeBrowserParticipationScoreDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ accountSubject: accountKey }),
    );
  });

  it.each([
    ["disconnected", accountKey, "The active wallet identity is unavailable."],
    ["connected", "22".repeat(32), "The paired account changed."],
  ] as const)("refuses a %s NIP-07 signer without a live match", async (status, key, error) => {
    useSettingsStore.setState({
      signerConnectionStatus: status,
      signerPublicKey: key,
      nostrProfile: {
        pubkey: accountKey,
        displayName: "Cached profile",
        avatar: "",
        bio: "",
        nip05: "",
        nip05verified: false,
      },
    });
    await expect(
      ensureParticipationScoreForNextMatch({ mintUrl: "https://mint.example", requiredScore: 1 }),
    ).rejects.toThrow(error);
    expect(mocks.readBrowserParticipationScoreDeliveryPointer).not.toHaveBeenCalled();
    expect(mocks.getParticipationScore).not.toHaveBeenCalled();
    expect(mocks.executeBrowserParticipationScoreDelivery).not.toHaveBeenCalled();
  });

  it("does not select funds when Score is disabled or sufficient", async () => {
    mocks.getParticipationScore.mockResolvedValue({ ...baseScore, enabled: false });
    await expect(
      ensureParticipationScoreForNextMatch({ mintUrl: "https://mint.example", requiredScore: 1 }),
    ).resolves.toMatchObject({ kind: "disabled" });

    mocks.getParticipationScore.mockResolvedValue({
      ...baseScore,
      balance: 1,
      purchasedTotal: 1,
    });
    await expect(
      ensureParticipationScoreForNextMatch({ mintUrl: "https://mint.example", requiredScore: 1 }),
    ).resolves.toMatchObject({ kind: "sufficient" });

    expect(mocks.executeBrowserParticipationScoreDelivery).not.toHaveBeenCalled();
  });

  it("reads the Score again after a short fault, because an order has locked its inputs", async () => {
    vi.useFakeTimers();
    try {
      mocks.getParticipationScore
        .mockRejectedValueOnce(new EngineClientError(502, ""))
        .mockRejectedValueOnce(new EngineFetchError("Engine request failed"))
        .mockResolvedValue({ ...baseScore, balance: 1 });
      const result = ensureParticipationScoreForNextMatch({
        mintUrl: "https://mint.example",
        requiredScore: 1,
      });
      await vi.runAllTimersAsync();
      await expect(result).resolves.toMatchObject({ kind: "sufficient" });
      expect(mocks.executeBrowserParticipationScoreDelivery).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops before payment after a numeric balance drops below 102", async () => {
    const input = {
      mintUrl: "https://mint.example",
      deposit: 100,
      requiredScore: 2,
      reviewedPurchaseScore: 0,
    };
    mocks.getParticipationScore.mockResolvedValueOnce({ ...baseScore, balance: 102 });
    await expect(ensureParticipationScoreForNextMatch(input)).resolves.toMatchObject({
      kind: "sufficient",
    });
    mocks.getParticipationScore.mockResolvedValueOnce({ ...baseScore, balance: 101 });
    await expect(ensureParticipationScoreForNextMatch(input)).rejects.toBeInstanceOf(
      ParticipationScoreConsentChangedError,
    );
    expect(mocks.executeBrowserParticipationScoreDelivery).not.toHaveBeenCalled();
  });

  it("pays the reviewed numeric order purchase once", async () => {
    const input = {
      mintUrl: "https://mint.example",
      deposit: 100,
      requiredScore: 2,
      reviewedPurchaseScore: 122,
    };
    await expect(ensureParticipationScoreForNextMatch(input)).resolves.toMatchObject({
      kind: "paid",
      payment: { amountSats: 122, creditedScore: 122 },
    });
    expect(mocks.executeBrowserParticipationScoreDelivery).toHaveBeenCalledOnce();
  });

  it("prepays for 10 trades and needs no purchase for the second order", async () => {
    const mintUrl = "https://mint.example";
    const requiredScore = 2;
    const preview = planParticipationScoreTopUp(baseScore, requiredScore);
    if (preview.kind !== "needs-top-up") throw new Error("Expected a purchase");
    expect(preview.topUpScore).toBe(20);
    const result = await ensureParticipationScoreForNextMatch({
      mintUrl,
      paymentId: "3ab0f6ef-00f6-4ca3-bd69-1140528a0e83",
      requiredScore,
      reviewedPurchaseScore: preview.topUpScore,
    });
    expect(result).toMatchObject({
      kind: "paid",
      paymentId: "3ab0f6ef-00f6-4ca3-bd69-1140528a0e83",
      payment: { amountSats: 20, creditedScore: 20 },
    });
    expect(mocks.executeBrowserParticipationScoreDelivery).toHaveBeenCalledWith({
      deliveryId: "3ab0f6ef-00f6-4ca3-bd69-1140528a0e83",
      accountSubject: accountKey,
      mintUrl,
      requestedAmount: "20000",
    });
    mocks.getParticipationScore.mockResolvedValue({
      ...baseScore,
      balance: 18,
      purchasedTotal: 20,
      consumedTotal: 2,
    });
    await expect(
      ensureParticipationScoreForNextMatch({ mintUrl, requiredScore, reviewedPurchaseScore: 0 }),
    ).resolves.toMatchObject({ kind: "sufficient" });
    expect(mocks.executeBrowserParticipationScoreDelivery).toHaveBeenCalledOnce();
  });

  it.each([
    [100, 20],
    [4, 4],
    [undefined, 2],
  ])("limits the purchase with %s reviewed", async (reviewed, expected) => {
    await expect(
      ensureParticipationScoreForNextMatch({
        mintUrl: "https://mint.example",
        requiredScore: 2,
        reviewedPurchaseScore: reviewed,
      }),
    ).resolves.toMatchObject({ kind: "paid", payment: { amountSats: expected } });
  });

  it.each([0, 1])("stops before payment when the shortfall exceeds %i", async (reviewed) => {
    const onPaymentStart = vi.fn();
    await expect(
      ensureParticipationScoreForNextMatch({
        mintUrl: "https://mint.example",
        requiredScore: 2,
        reviewedPurchaseScore: reviewed,
        onPaymentStart,
      }),
    ).rejects.toBeInstanceOf(ParticipationScoreConsentChangedError);
    expect(onPaymentStart).not.toHaveBeenCalled();
    expect(mocks.claimBrowserParticipationScoreDeliveryPointer).not.toHaveBeenCalled();
    expect(mocks.executeBrowserParticipationScoreDelivery).not.toHaveBeenCalled();
  });

  describe("an exact purchase", () => {
    it("buys only the shortfall, where an order would fill the balance", async () => {
      mocks.getParticipationScore.mockResolvedValue({ ...baseScore, balance: 3 });

      await expect(
        ensureParticipationScoreForNextMatch({
          mintUrl: "https://mint.example",
          requiredScore: 10,
          exactMaxScore: 7,
        }),
      ).resolves.toMatchObject({ kind: "paid", payment: { amountSats: 7 } });
      expect(mocks.executeBrowserParticipationScoreDelivery).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ requestedAmount: "7000" }),
      );
    });

    it("never buys more than its maximum when Score was spent meanwhile", async () => {
      mocks.getParticipationScore.mockResolvedValue({ ...baseScore, balance: 1 });

      await ensureParticipationScoreForNextMatch({
        mintUrl: "https://mint.example",
        requiredScore: 10,
        exactMaxScore: 7,
      });
      expect(mocks.executeBrowserParticipationScoreDelivery).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ requestedAmount: "7000" }),
      );
    });

    it("asks a short wallet for the exact purchase, not the whole shortfall", async () => {
      mocks.getParticipationScore.mockResolvedValue({ ...baseScore, balance: 1 });
      mocks.executeBrowserParticipationScoreDelivery.mockRejectedValue(
        new BrowserParticipationScoreInsufficientBalanceError(2_000),
      );

      await expect(
        ensureParticipationScoreForNextMatch({
          mintUrl: "https://mint.example",
          requiredScore: 10,
          exactMaxScore: 7,
        }),
      ).resolves.toMatchObject({
        kind: "needs-regular-top-up",
        requiredSats: 7,
        balanceSats: 2,
        deficitSats: 5,
      });
    });
  });

  describe("a reconcile-only call", () => {
    const stored = { deliveryId: "d-1", purchaseEpoch: 0, revision: 0 };

    it("finishes a stored spent payment without selecting proofs and reports its credit", async () => {
      mocks.readBrowserParticipationScoreDeliveryPointer.mockResolvedValue(stored);
      mocks.reconcileBrowserParticipationScoreDeliveryIfPresent.mockResolvedValue({
        progress: "credited",
      });
      mocks.getParticipationScore.mockResolvedValue({
        ...baseScore,
        balance: 7,
        purchasedTotal: 7,
      });

      await expect(
        reconcileParticipationScorePayment({ mintUrl: "https://mint.example" }),
      ).resolves.toBe(true);
      expect(mocks.reconcileBrowserParticipationScoreDeliveryIfPresent).toHaveBeenCalledWith({
        deliveryId: "d-1",
        accountSubject: accountKey,
        mintUrl: "https://mint.example",
      });
      expect(mocks.clearBrowserParticipationScoreDeliveryPointer).toHaveBeenCalledOnce();
      expect(mocks.claimBrowserParticipationScoreDeliveryPointer).not.toHaveBeenCalled();
      expect(mocks.executeBrowserParticipationScoreDelivery).not.toHaveBeenCalled();
    });

    it("reports no credit when no payment is stored, and pays nothing", async () => {
      await expect(
        reconcileParticipationScorePayment({ mintUrl: "https://mint.example" }),
      ).resolves.toBe(false);
      expect(mocks.claimBrowserParticipationScoreDeliveryPointer).not.toHaveBeenCalled();
      expect(mocks.executeBrowserParticipationScoreDelivery).not.toHaveBeenCalled();
    });

    it("does not report a stored payment that is still pending as credited", async () => {
      mocks.readBrowserParticipationScoreDeliveryPointer.mockResolvedValue(stored);
      mocks.reconcileBrowserParticipationScoreDeliveryIfPresent.mockResolvedValue({
        progress: "received",
      });

      await expect(
        reconcileParticipationScorePayment({ mintUrl: "https://mint.example" }),
      ).rejects.toThrow("first-trade fee payment is not confirmed yet");
      expect(mocks.clearBrowserParticipationScoreDeliveryPointer).not.toHaveBeenCalled();
      expect(mocks.executeBrowserParticipationScoreDelivery).not.toHaveBeenCalled();
    });
  });

  it("stops at an abort before any funds operation starts", async () => {
    const controller = new AbortController();
    let readScore!: (score: typeof baseScore) => void;
    let scoreRequested!: () => void;
    const scoreRead = new Promise<void>((resolve) => {
      scoreRequested = resolve;
    });
    mocks.getParticipationScore.mockImplementation(() => {
      scoreRequested();
      return new Promise((resolve) => {
        readScore = resolve;
      });
    });
    const onPaymentStart = vi.fn();

    const result = ensureParticipationScoreForNextMatch({
      mintUrl: "https://mint.example",
      requiredScore: 10,
      exactMaxScore: 10,
      signal: controller.signal,
      onPaymentStart,
    });
    await scoreRead;
    controller.abort();
    readScore(baseScore);

    await expect(result).rejects.toBe(controller.signal.reason);
    expect(onPaymentStart).not.toHaveBeenCalled();
    expect(mocks.claimBrowserParticipationScoreDeliveryPointer).not.toHaveBeenCalled();
    expect(mocks.executeBrowserParticipationScoreDelivery).not.toHaveBeenCalled();
  });

  it("reports the payment start before it claims the delivery pointer", async () => {
    const onPaymentStart = vi.fn();
    await ensureParticipationScoreForNextMatch({
      mintUrl: "https://mint.example",
      requiredScore: 10,
      exactMaxScore: 10,
      signal: new AbortController().signal,
      onPaymentStart,
    });
    expect(onPaymentStart).toHaveBeenCalledOnce();
    expect(onPaymentStart.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.claimBrowserParticipationScoreDeliveryPointer.mock.invocationCallOrder[0],
    );
  });

  it("buys only the shortfall without a reviewed amount", async () => {
    mocks.getParticipationScore.mockResolvedValue({ ...baseScore, balance: -1 });

    await expect(
      ensureParticipationScoreForNextMatch({ mintUrl: "https://mint.example", requiredScore: 2 }),
    ).resolves.toMatchObject({ kind: "paid", payment: { amountSats: 3 } });
    expect(mocks.executeBrowserParticipationScoreDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ requestedAmount: "3000" }),
    );
  });

  it("reports a wallet that cannot pay the shortfall", async () => {
    mocks.getParticipationScore.mockResolvedValue({ ...baseScore, balance: -1 });
    mocks.executeBrowserParticipationScoreDelivery.mockRejectedValue(
      new BrowserParticipationScoreInsufficientBalanceError(2_000),
    );

    await expect(
      ensureParticipationScoreForNextMatch({ mintUrl: "https://mint.example", requiredScore: 3 }),
    ).resolves.toMatchObject({
      kind: "needs-regular-top-up",
      requiredSats: 4,
      balanceSats: 2,
      deficitSats: 2,
      recoveryStatus: "insufficient",
    });
    expect(mocks.executeBrowserParticipationScoreDelivery).toHaveBeenCalledOnce();
    expect(mocks.executeBrowserParticipationScoreDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ requestedAmount: "4000" }),
    );
  });

  it("reports the whole purchase for an insufficient balance", async () => {
    mocks.executeBrowserParticipationScoreDelivery.mockRejectedValue(
      new BrowserParticipationScoreInsufficientBalanceError(1_500),
    );

    const result = await ensureParticipationScoreForNextMatch({
      mintUrl: "https://mint.example",
      requiredScore: 2,
      reviewedPurchaseScore: 20,
    });

    expect(mocks.executeBrowserParticipationScoreDelivery).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ requestedAmount: "20000" }),
    );
    expect(result).toMatchObject({
      kind: "needs-regular-top-up",
      requiredSats: 20,
      balanceSats: 1.5,
      deficitSats: 18.5,
      recoveryStatus: "insufficient",
    });
  });

  it("returns unavailable recovery without attempting another payment", async () => {
    mocks.getParticipationScore.mockResolvedValue({ ...baseScore, balance: -1 });
    mocks.executeBrowserParticipationScoreDelivery.mockRejectedValue(
      new BrowserParticipationScoreAssetUnavailableError(500),
    );

    await expect(
      ensureParticipationScoreForNextMatch({ mintUrl: "https://mint.example", requiredScore: 4 }),
    ).resolves.toMatchObject({
      kind: "needs-regular-top-up",
      recoveryStatus: "unavailable",
      requiredSats: 5,
      balanceSats: 0.5,
      deficitSats: 4.5,
    });
    expect(mocks.executeBrowserParticipationScoreDelivery).toHaveBeenCalledOnce();
  });

  it("preserves an unknown balance for unavailable recovery", async () => {
    mocks.getParticipationScore.mockResolvedValue({ ...baseScore, balance: -1 });
    mocks.executeBrowserParticipationScoreDelivery.mockRejectedValue(
      new BrowserParticipationScoreAssetUnavailableError(null),
    );

    await expect(
      ensureParticipationScoreForNextMatch({ mintUrl: "https://mint.example", requiredScore: 4 }),
    ).resolves.toMatchObject({
      kind: "needs-regular-top-up",
      recoveryStatus: "unavailable",
      requiredSats: 5,
      balanceSats: null,
      deficitSats: null,
    });
  });

  it("claims a random canonical delivery id before the first payment", async () => {
    const result = await ensureParticipationScoreForNextMatch({
      mintUrl: "https://mint.example",
      requiredScore: 1,
    });

    const claimedId = mocks.claimBrowserParticipationScoreDeliveryPointer.mock.calls[0]?.[0]
      .deliveryId as string;
    expect(claimedId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(mocks.executeBrowserParticipationScoreDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ deliveryId: claimedId }),
    );
    expect(result).toMatchObject({ kind: "paid", paymentId: claimedId });
    expect(mocks.clearBrowserParticipationScoreDeliveryPointer).not.toHaveBeenCalled();
  });

  it("does not create a second payment when a debit leaves the existing delivery received", async () => {
    mocks.readBrowserParticipationScoreDeliveryPointer.mockResolvedValue({
      deliveryId: "3ab0f6ef-00f6-4ca3-bd69-1140528a0e83",
      purchaseEpoch: 0,
      revision: 0,
    });
    mocks.getParticipationScore.mockResolvedValue({ ...baseScore, consumedTotal: 1, balance: -1 });
    mocks.reconcileBrowserParticipationScoreDeliveryIfPresent.mockResolvedValue({
      progress: "received",
    });

    await expect(
      ensureParticipationScoreForNextMatch({ mintUrl: "https://mint.example", requiredScore: 1 }),
    ).rejects.toThrow(/first-trade fee payment is not confirmed yet/);

    expect(mocks.executeBrowserParticipationScoreDelivery).not.toHaveBeenCalled();
  });

  it("reads the balance after reconciling a stored delivery without buying the remaining shortfall", async () => {
    const pointer = {
      deliveryId: "3ab0f6ef-00f6-4ca3-bd69-1140528a0e83",
      purchaseEpoch: 0,
      revision: 0,
    };
    mocks.readBrowserParticipationScoreDeliveryPointer.mockResolvedValue(pointer);
    mocks.reconcileBrowserParticipationScoreDeliveryIfPresent.mockResolvedValue({
      progress: "credited",
    });
    const score = { ...baseScore, purchasedTotal: 1, balance: 1 };
    mocks.getParticipationScore.mockResolvedValue(score);

    await expect(readReconciledParticipationScore("https://mint.example")).resolves.toEqual(score);
    expect(mocks.reconcileBrowserParticipationScoreDeliveryIfPresent).toHaveBeenCalledBefore(
      mocks.getParticipationScore,
    );
    expect(mocks.clearBrowserParticipationScoreDeliveryPointer).toHaveBeenCalledWith(
      expect.objectContaining({ pointer }),
    );
    expect(mocks.claimBrowserParticipationScoreDeliveryPointer).not.toHaveBeenCalled();
    expect(mocks.executeBrowserParticipationScoreDelivery).not.toHaveBeenCalled();
  });

  it("reconciles an existing payment before a sufficient Score return", async () => {
    mocks.readBrowserParticipationScoreDeliveryPointer.mockResolvedValue({
      deliveryId: "3ab0f6ef-00f6-4ca3-bd69-1140528a0e83",
      purchaseEpoch: 0,
      revision: 0,
    });
    mocks.getParticipationScore.mockResolvedValue({
      ...baseScore,
      balance: 1,
      purchasedTotal: 1,
    });
    mocks.reconcileBrowserParticipationScoreDeliveryIfPresent.mockResolvedValue({
      progress: "credited",
    });

    await expect(
      ensureParticipationScoreForNextMatch({ mintUrl: "https://mint.example", requiredScore: 1 }),
    ).resolves.toMatchObject({ kind: "sufficient" });

    expect(mocks.reconcileBrowserParticipationScoreDeliveryIfPresent).toHaveBeenCalledOnce();
    expect(mocks.executeBrowserParticipationScoreDelivery).not.toHaveBeenCalled();
  });

  it("reconciles the prior pointer after purchasedTotal advances before returning sufficient", async () => {
    mocks.readBrowserParticipationScoreDeliveryPointer.mockResolvedValue({
      deliveryId: "3ab0f6ef-00f6-4ca3-bd69-1140528a0e83",
      purchaseEpoch: 0,
      revision: 0,
    });
    mocks.reconcileBrowserParticipationScoreDeliveryIfPresent.mockResolvedValue({
      progress: "credited",
    });
    mocks.getParticipationScore.mockResolvedValue({
      ...baseScore,
      purchasedTotal: 1,
      balance: 1,
    });

    await expect(
      ensureParticipationScoreForNextMatch({ mintUrl: "https://mint.example", requiredScore: 1 }),
    ).resolves.toMatchObject({ kind: "sufficient" });

    expect(mocks.reconcileBrowserParticipationScoreDeliveryIfPresent).toHaveBeenCalledWith(
      expect.objectContaining({ deliveryId: "3ab0f6ef-00f6-4ca3-bd69-1140528a0e83" }),
    );
    expect(mocks.clearBrowserParticipationScoreDeliveryPointer).toHaveBeenCalledOnce();
    expect(mocks.executeBrowserParticipationScoreDelivery).not.toHaveBeenCalled();
  });

  it("retries credited reconciliation after a crash before pointer clear", async () => {
    mocks.readBrowserParticipationScoreDeliveryPointer.mockResolvedValue({
      deliveryId: "3ab0f6ef-00f6-4ca3-bd69-1140528a0e83",
      purchaseEpoch: 0,
      revision: 0,
    });
    mocks.reconcileBrowserParticipationScoreDeliveryIfPresent.mockResolvedValue({
      progress: "credited",
    });
    mocks.getParticipationScore.mockResolvedValue({ ...baseScore, purchasedTotal: 1, balance: 1 });
    mocks.clearBrowserParticipationScoreDeliveryPointer
      .mockRejectedValueOnce(new Error("crash before clear"))
      .mockResolvedValueOnce(undefined);

    await expect(
      ensureParticipationScoreForNextMatch({ mintUrl: "https://mint.example", requiredScore: 1 }),
    ).rejects.toThrow(/crash before clear/);
    await expect(
      ensureParticipationScoreForNextMatch({ mintUrl: "https://mint.example", requiredScore: 1 }),
    ).resolves.toMatchObject({ kind: "sufficient" });

    expect(mocks.reconcileBrowserParticipationScoreDeliveryIfPresent).toHaveBeenCalledTimes(2);
    expect(mocks.clearBrowserParticipationScoreDeliveryPointer).toHaveBeenCalledTimes(2);
  });

  it("allows a later payment after authoritative purchase completion clears the prior pointer", async () => {
    const priorId = "3ab0f6ef-00f6-4ca3-bd69-1140528a0e83";
    mocks.readBrowserParticipationScoreDeliveryPointer.mockResolvedValue({
      deliveryId: priorId,
      purchaseEpoch: 0,
      revision: 0,
    });
    mocks.getParticipationScore.mockResolvedValue({ ...baseScore, purchasedTotal: 1, balance: 0 });
    mocks.reconcileBrowserParticipationScoreDeliveryIfPresent.mockResolvedValue({
      progress: "credited",
    });

    await ensureParticipationScoreForNextMatch({
      mintUrl: "https://mint.example",
      requiredScore: 1,
    });

    expect(mocks.executeBrowserParticipationScoreDelivery).toHaveBeenCalledOnce();
    expect(mocks.reconcileBrowserParticipationScoreDeliveryIfPresent).toHaveBeenCalledWith(
      expect.objectContaining({ deliveryId: priorId }),
    );
    const nextId = mocks.executeBrowserParticipationScoreDelivery.mock.calls[0]?.[0].deliveryId;
    expect(nextId).not.toBe(priorId);
    expect(mocks.clearBrowserParticipationScoreDeliveryPointer).toHaveBeenCalledOnce();
  });

  it("does not contain a direct payParticipationScoreEcash path", async () => {
    expect(mocks.executeBrowserParticipationScoreDelivery).toBeDefined();
    expect("payParticipationScoreEcash" in mocks).toBe(false);
  });
});
vi.mock("../browserCtfRangeOrderOutputCheck", () => ({
  browserSeedCounterRestoreClient: () => ({ restore: async () => ({ outputs: [] }) }),
}));
