import { ParticipationScoreConsentChangedError } from "@bitcaster/client-sdk/participationScore";
import { createTestLockManager } from "@/test/webLocks";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TradingFeePaymentError } from "../participationScorePayment";
import { BrowserParticipationScoreConsolidationRequiredError } from "../browserParticipationScoreDelivery";
import { WalletOperationTooLargeError } from "@bitcaster/client-sdk/walletOperationSize";
import en from "@/i18n/locales/en.json";
import type { TradeTicket } from "@bitcaster/client-sdk/tradeTicket";
import type { CtfRangeOrderFeeFacts } from "@bitcaster/client-sdk/ctfRangeOrderFeeComposition";
import type { MarketDetail } from "@/types/market-detail";
import {
  BrowserCtfRangeScoreTopUpCancelledError,
  BrowserCtfRangeScoreTopUpRequiredError,
  estimateBrowserCtfRangeOrderFees,
  previewBrowserCtfRangeOrderFees,
  previewBrowserCtfRangeOrderScore,
  recoverBrowserCtfRangeOrder,
  recoverBrowserCtfRangeOrders,
  submitBrowserCtfRangeOrder,
  type BrowserCtfRangeOrderSubmission,
} from "../browserCtfRangeOrderSubmission";
import { BrowserCtfRangeOrderError } from "../browserCtfRangeOrderCoordinator";
import { CtfRangeOrderOutputCheckError } from "@bitcaster/client-sdk/ctfRangeOrderOutputCheck";
import { BrowserCtfRangeRecoverySchedule } from "../browserCtfRangeRecoverySchedule";
import { registerBrowserRecoveryIndex, type BrowserRecoveryIndex } from "../browserRecoveryIndex";
import {
  listenForBrowserCtfRangeRecoveryWake,
  publishBrowserCtfRangeRecoveryWake,
} from "../browserCtfRangeOrderRecoveryWake";

const KEYSET_KEYS = Object.fromEntries(
  [1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024, 2048, 4096, 8192, 16384].map((amount) => [
    String(amount),
    `02${"11".repeat(32)}`,
  ]),
);

// One share at divisibility 1,000 is 1,000 msat of conditional face value.
const ONE_SHARE_FACE_SUBUNITS = 1_000;
// A one-share Sell authorizes 1,000 = 512 + 256 + 128 + 64 + 32 + 8.
const ONE_SHARE_SELL_AUTHORIZATION_OUTPUTS = 6;
// A one-share Buy at 400 authorizes 401 = 256 + 128 + 16 + 1 (price plus fee).
const ONE_SHARE_BUY_AUTHORIZATION_OUTPUTS = 4;

const mocks = vi.hoisted(() => ({
  buildPreparation: vi.fn(),
  candidates: [{ id: "regular-keyset", amount: 10_000, secret: "secret", C: "02" }],
  coordinatorInput: null as unknown,
  sourceInputs: [] as unknown[],
  engine: {
    getSettlementCapabilityAdmissionPolicy: vi.fn(),
    getMarketRegistration: vi.fn(),
  },
  consolidateRound: vi.fn(),
  getBoundedCanonicalRangeProofsForKeyset: vi.fn(),
  getWalletForMnemonicUnit: vi.fn(),
  loadMintMetadata: vi.fn(),
  prepareAndSubmit: vi.fn(),
  planConsolidation: vi.fn(),
  recoverPage: vi.fn(),
  recoverClientOrder: vi.fn(),
  classifyFundedPlan: vi.fn(),
  readPreparation: vi.fn(),
  recordMessage: vi.fn(),
  raiseMessage: vi.fn(),
  resolveMessages: vi.fn(),
  readReconciledParticipationScore: vi.fn(),
  ensureParticipationScoreForNextMatch: vi.fn(),
  previewWorkFacts: vi.fn(),
  counterReady: vi.fn(),
  advanceCounterPastMint: vi.fn(),
  advanceCounterPastSignedOutputs: vi.fn(),
  reserveChecked: vi.fn(),
  reserveRollOrder: vi.fn((_row, reserve) => reserve()),
  checkMint: { kind: "test-check-mint" },
  scopeId: `custody:wallet:${"11".repeat(32)}`,
  database: {},
  wallet: {},
}));

vi.mock("@cashu/cashu-ts", async () => {
  const actual = await vi.importActual<object>("@cashu/cashu-ts");
  return { ...actual, Mint: vi.fn() };
});

vi.mock("@bitcaster/client-sdk/ctfRangeMintMetadata", () => ({
  loadCtfRangeMintMetadata: mocks.loadMintMetadata,
}));

vi.mock("@bitcaster/client-sdk/ctfRangeOrderProtocol", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@bitcaster/client-sdk/ctfRangeOrderProtocol")>();
  return {
    ...actual,
    decodeCtfRangeOrderPreparationFromRecord: (record: unknown) => record,
    reconstructCtfRangePreparation: () => ({}),
    // The SDK tests own the shape model. These tests own its use.
    previewCtfRangeSettlementCapabilityWorkFacts: mocks.previewWorkFacts,
  };
});

vi.mock("@bitcaster/client-sdk/ctfRangeSourceOperation", () => ({
  planCtfRangeSourceConsolidation: mocks.planConsolidation,
}));

vi.mock("@/lib/browserWalletProfile", () => ({
  browserWalletScopeIdFromMnemonic: () => mocks.scopeId,
  activeBrowserWalletScopeId: () => mocks.scopeId,
}));

vi.mock("@/stores/proof-db", () => ({
  db: mocks.database,
  getBoundedCanonicalRangeProofsForKeyset: mocks.getBoundedCanonicalRangeProofsForKeyset,
}));

vi.mock("@/stores/ctf-range-order-db", () => ({
  readCtfRangePreparation: mocks.readPreparation,
  reserveRollOrder: mocks.reserveRollOrder,
  readCtfRangePreparationForIntent: vi.fn().mockResolvedValue(null),
}));

vi.mock("@/stores/browser-wallet-counter-db", () => ({
  BrowserWalletCounterDexieStore: class {
    reserveCtfPreparationInContext = vi.fn(async ({ preparation }: { preparation: unknown }) => ({
      record: preparation,
      replayed: false,
    }));
  },
}));

vi.mock("@/stores/ctf-range-order-messages", () => ({
  raiseBrowserCtfRangeAttentionMessage: mocks.raiseMessage,
  recordBrowserCtfRangeMessage: mocks.recordMessage,
  resolveTerminalBrowserCtfRangeMessages: mocks.resolveMessages,
}));

vi.mock("@/stores/wallet", () => ({
  getWalletForMnemonicUnit: mocks.getWalletForMnemonicUnit,
  useWalletStore: {
    getState: () => ({
      mnemonic:
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
    }),
  },
}));

vi.mock("../markets", () => ({
  createAuthenticatedBrowserEngineClient: () => mocks.engine,
}));

vi.mock("../participationScorePayment", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../participationScorePayment")>()),
  readReconciledParticipationScore: mocks.readReconciledParticipationScore,
  ensureParticipationScoreForNextMatch: mocks.ensureParticipationScoreForNextMatch,
}));

vi.mock("../browserParticipationScoreDelivery", () => ({
  BrowserParticipationScoreConsolidationRequiredError: class extends Error {},
}));

vi.mock("../cashu", () => ({
  ensureWalletKeysetCounterReady: mocks.counterReady,
  advanceWalletKeysetCounterPastMint: mocks.advanceCounterPastMint,
  advanceWalletKeysetCounterPastSignedOutputs: mocks.advanceCounterPastSignedOutputs,
  WalletKeysetCounterPendingError: class extends Error {},
  WalletKeysetCounterReadinessError: class extends Error {},
}));

vi.mock("../browserCtfRangeOrderCoordinator", () => ({
  orderPreparationLock: (id: string) => "order:" + id,
  BROWSER_ORDER_OUTPUT_CHECK_FAILED_MESSAGE:
    "The wallet could not finish preparing this order. No order was submitted. Please try again.",
  buildBrowserCtfRangeOrderPreparation: mocks.buildPreparation,
  browserCtfRangeOrderErrorMessage: (code: string) => `message for ${code}`,
  BrowserCtfRangeOrderError: class extends Error {
    readonly stopCause: "user-cancelled" | null;
    constructor(
      readonly code: string,
      message: string,
      readonly shortfall: string | null = null,
      details: { readonly stopCause?: "user-cancelled" | null } = {},
    ) {
      super(message);
      this.stopCause = details.stopCause ?? null;
    }
  },
  BrowserCtfRangeOrderCoordinator: class {
    constructor(input: unknown) {
      mocks.coordinatorInput = input;
    }

    consolidateRound = mocks.consolidateRound;
    prepareAndSubmit = mocks.prepareAndSubmit;
    recoverPage = mocks.recoverPage;
    recoverClientOrder = mocks.recoverClientOrder;
  },
}));

vi.mock("../browserCtfRangeOrderOutputCheck", () => ({
  reserveCheckedBrowserCtfRangePreparation: mocks.reserveChecked,
  browserSeedCounterRestoreClient: () => mocks.checkMint,
}));

vi.mock("../browserFundedPlan", () => ({
  classifyBrowserFundedPlan: mocks.classifyFundedPlan,
}));

describe("submitBrowserCtfRangeOrder", () => {
  const locks = createTestLockManager();
  beforeEach(() => {
    vi.stubGlobal("navigator", { locks });
    vi.clearAllMocks();
    mocks.planConsolidation.mockReset();
    mocks.getBoundedCanonicalRangeProofsForKeyset.mockReset();
    mocks.classifyFundedPlan.mockReset();
    mocks.counterReady.mockResolvedValue(undefined);
    mocks.buildPreparation.mockImplementation(({ request }) => preparationFor(request));
    mocks.engine.getSettlementCapabilityAdmissionPolicy.mockResolvedValue({
      coordinatorPubkey: "11".repeat(32),
    });
    mocks.loadMintMetadata.mockResolvedValue({ maxOutputs: 256, observation: {} });
    mocks.candidates = [{ id: "regular-keyset", amount: 10_000, secret: "secret", C: "02" }];
    mocks.getBoundedCanonicalRangeProofsForKeyset.mockImplementation((_mintUrl, { keysetId }) =>
      keysetId === "conditional-keyset"
        ? [
            {
              id: keysetId,
              amount: ONE_SHARE_FACE_SUBUNITS,
              secret: "conditional-secret",
              C: "02",
            },
          ]
        : mocks.candidates,
    );
    mocks.planConsolidation.mockReturnValue({
      kind: "ready",
      consolidationRounds: [],
      selectedInputs: ["10000"],
      consolidationFee: "0",
      sourceFee: "0",
    });
    mocks.consolidateRound.mockResolvedValue(undefined);
    mocks.getWalletForMnemonicUnit.mockResolvedValue(mocks.wallet);
    mocks.sourceInputs = [];
    mocks.prepareAndSubmit.mockImplementation(
      async (input: { loadSourceInputs?: () => Promise<unknown> }) => {
        if (input.loadSourceInputs) mocks.sourceInputs.push(await input.loadSourceInputs());
        return { orderId: "order-1" };
      },
    );
    mocks.recoverPage.mockReset();
    mocks.recoverClientOrder.mockReset();
    mocks.readPreparation.mockResolvedValue(null);
    mocks.readPreparation.mockClear();
    mocks.advanceCounterPastMint.mockResolvedValue(undefined);
    mocks.advanceCounterPastSignedOutputs.mockResolvedValue(undefined);
    mocks.reserveChecked.mockImplementation(async ({ preparation }: { preparation: unknown }) => ({
      record: preparation,
      replayed: false,
    }));
    mocks.recordMessage.mockResolvedValue(undefined);
    mocks.raiseMessage.mockResolvedValue(undefined);
    mocks.resolveMessages.mockResolvedValue(undefined);
    mocks.ensureParticipationScoreForNextMatch.mockReset();
    mocks.readReconciledParticipationScore.mockResolvedValue({ enabled: true, balance: 0 });
    mocks.previewWorkFacts.mockReturnValue({
      inputCount: 7,
      manifestCount: 12,
      artifactByteCount: 12_000,
    });
    mocks.classifyFundedPlan.mockImplementation(async ({ loadPlan }) => ({
      kind: "ready",
      plan: await loadPlan(),
    }));
  });

  it("wakes existing recovery once after a failed active attempt retains work", async () => {
    let rejectAttempt!: (error: Error) => void;
    mocks.prepareAndSubmit.mockImplementationOnce(
      () => new Promise<never>((_resolve, reject) => (rejectAttempt = reject)),
    );
    mocks.readPreparation.mockResolvedValue({ lifecycleState: "prepared" });
    const wakes: string[] = [];
    const stopWake = listenForBrowserCtfRangeRecoveryWake(mocks.scopeId, () => {
      wakes.push("wake");
    });

    const submission = submitRangeOrder("client-retained-recovery");
    await vi.waitFor(() => expect(mocks.prepareAndSubmit).toHaveBeenCalledOnce());
    expect(locks.held("order:client-retained-recovery")).toBe(true);
    expect(wakes).toHaveLength(0);
    rejectAttempt(new Error("active attempt failed"));
    await expect(submission).rejects.toThrow("active attempt failed");

    expect(wakes).toEqual(["wake"]);
    stopWake();
  });

  it("does not wake for a successful or terminal active attempt", async () => {
    const wakes: string[] = [];
    const stopWake = listenForBrowserCtfRangeRecoveryWake(mocks.scopeId, () => {
      wakes.push("wake");
    });

    await expect(submitRangeOrder("client-success-no-recovery")).resolves.toEqual({
      orderId: "order-1",
    });
    expect(wakes).toHaveLength(0);

    mocks.prepareAndSubmit.mockRejectedValueOnce(new Error("terminal attempt failed"));
    mocks.readPreparation.mockResolvedValue({ lifecycleState: "terminal" });
    await expect(submitRangeOrder("client-terminal-no-recovery")).rejects.toThrow(
      "terminal attempt failed",
    );
    expect(wakes).toHaveLength(0);
    stopWake();
  });

  it("lets a recovery wake run recovery without submitting a new order", async () => {
    mocks.recoverPage.mockResolvedValue({
      recoveredOperationIds: [],
      pending: [],
      attention: [],
      refused: [],
      nextCursor: null,
    });
    const recovery = vi.fn(() =>
      recoverBrowserCtfRangeOrders({
        mnemonic:
          "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        mintUrls: ["https://mint.example"],
      }),
    );
    const stopWake = listenForBrowserCtfRangeRecoveryWake(mocks.scopeId, () => {
      void recovery();
    });

    publishBrowserCtfRangeRecoveryWake({ scopeId: mocks.scopeId });
    await vi.waitFor(() => expect(recovery).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(mocks.recoverPage).toHaveBeenCalledOnce());
    expect(mocks.prepareAndSubmit).not.toHaveBeenCalled();
    stopWake();
  });

  it("recovers an insufficient explicit submission before returning insufficient funds", async () => {
    mocks.candidates = [];
    mocks.planConsolidation.mockReturnValue({ kind: "insufficient" });
    mocks.classifyFundedPlan.mockResolvedValue({ kind: "unavailable" });

    await expect(
      submitBrowserCtfRangeOrder({
        market: market(),
        ticket: {
          marketId: "condition-1-YES",
          request: {
            outcomeId: "YES",
            tokenSide: "Outcome",
            side: "Buy",
            price: 400,
            maxQuotePaymentSubunits: 400,
            minQuotePaymentSubunits: null,
            amountSubunits: 1_000,
            timeInForce: "FOK",
          },
        },
        clientOrderId: "client-recover",
        mintUrl: "https://mint.example",
        mnemonic:
          "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        consentedFeeFacts: feeFacts(),
      }),
    ).rejects.toMatchObject({ code: "insufficient-funds", shortfall: "offered" });

    expect(mocks.classifyFundedPlan).toHaveBeenCalledOnce();
  });

  it("records a revision-zero durable funds error when exact recovery fails", async () => {
    mocks.candidates = [];
    mocks.planConsolidation.mockReturnValue({ kind: "insufficient" });
    mocks.classifyFundedPlan.mockResolvedValue({ kind: "persistent-error" });

    await expect(
      submitBrowserCtfRangeOrder({
        market: market(),
        ticket: {
          marketId: "condition-1-YES",
          request: {
            outcomeId: "YES",
            tokenSide: "Outcome",
            side: "Buy",
            price: 400,
            maxQuotePaymentSubunits: 400,
            minQuotePaymentSubunits: null,
            amountSubunits: 1_000,
            timeInForce: "FOK",
          },
        },
        clientOrderId: "client-recovery-error",
        mintUrl: "https://mint.example",
        mnemonic:
          "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        consentedFeeFacts: feeFacts(),
      }),
    ).rejects.toMatchObject({ code: "asset-recovery-failed" });

    expect(mocks.recordMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        operationId: "range-operation",
        revision: 0,
        code: "asset-recovery-failed",
        kind: "funds",
      }),
    );
  });

  it("submits a durable FOK ticket as GUI FOK", async () => {
    const ticket: TradeTicket = {
      marketId: "condition-1-YES",
      request: {
        outcomeId: "YES",
        tokenSide: "Outcome",
        side: "Buy",
        price: 400,
        maxQuotePaymentSubunits: 400,
        minQuotePaymentSubunits: null,
        amountSubunits: 1_000,
        timeInForce: "FOK",
      },
    };

    const orderComment = {
      comment: {
        id: "11".repeat(32),
        pubkey: "22".repeat(32),
        sig: "33".repeat(64),
        kind: 1 as const,
        createdAt: 20,
        tags: [["r", "https://example.test/markets/condition-1"]],
        content: "Reason",
      },
    };
    await submitBrowserCtfRangeOrder({
      market: market(),
      ticket,
      orderComment,
      clientOrderId: "client-1",
      mintUrl: "https://mint.example",
      mnemonic:
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      consentedFeeFacts: feeFacts(),
    });

    expect(mocks.buildPreparation).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({
          marketId: ticket.marketId,
          conditionId: "condition-1",
          clientOrderId: "client-1",
          minimumFillAmountSubunits: 1_000,
          baseAsset: "sat",
          collateralUnit: "msat",
          timeInForce: "FOK",
        }),
      }),
    );
    expect(mocks.prepareAndSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        orderComment,
        loadSourceInputs: expect.any(Function),
        preparation: expect.objectContaining({ operationId: "range-operation" }),
      }),
    );
    expect(mocks.counterReady).toHaveBeenCalledWith({
      scopeId: mocks.scopeId,
      mintUrl: "https://mint.example",
      unit: "msat",
      keyset: expect.objectContaining({ id: "regular-keyset" }),
    });
    expect(mocks.counterReady.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.prepareAndSubmit.mock.invocationCallOrder[0]!,
    );
    expect(mocks.getBoundedCanonicalRangeProofsForKeyset).toHaveBeenCalledWith(
      "https://mint.example",
      expect.objectContaining({
        scopeId: mocks.scopeId,
        keysetId: "regular-keyset",
        asset: { kind: "regular" },
      }),
    );
  });

  it("previews and submits exact held shares with cash for fees under the authenticated output bound", async () => {
    const offered = {
      id: "conditional-keyset",
      amount: ONE_SHARE_FACE_SUBUNITS,
      secret: "held-share",
      C: "held-C",
    };
    const cash = { id: "regular-keyset", amount: 1, secret: "fee-cash", C: "cash-C" };
    const maxOutputs = ONE_SHARE_SELL_AUTHORIZATION_OUTPUTS;
    mocks.loadMintMetadata.mockResolvedValue({ maxOutputs, observation: {} });
    mocks.getBoundedCanonicalRangeProofsForKeyset.mockImplementation((_mintUrl, { keysetId }) =>
      keysetId === "conditional-keyset" ? [offered] : [cash],
    );

    const preview = await previewBrowserCtfRangeOrderFees({
      market: market("condition-exact-mixed"),
      ticket: sellTicket("condition-exact-mixed"),
      mintUrl: "https://mint.example",
    });

    expect(preview).toEqual(
      feeFacts("Sell", {
        source: "1",
        sourceMode: "mixed-source-ctf-convert",
        sourcePreparationAsset: { kind: "regular", unit: "msat" },
        consolidation: "0",
      }),
    );
    expect(mocks.counterReady).not.toHaveBeenCalled();
    expect(mocks.consolidateRound).not.toHaveBeenCalled();
    expect(mocks.prepareAndSubmit).not.toHaveBeenCalled();

    await submitSellOrder("client-mixed-exact", preview, "condition-exact-mixed");

    expect(mocks.counterReady).toHaveBeenCalledTimes(2);
    expect(mocks.counterReady).toHaveBeenCalledWith(
      expect.objectContaining({ keyset: expect.objectContaining({ id: "conditional-keyset" }) }),
    );
    expect(mocks.counterReady).toHaveBeenCalledWith(
      expect.objectContaining({ keyset: expect.objectContaining({ id: "regular-keyset" }) }),
    );
    expect(mocks.prepareAndSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        loadSourceInputs: expect.any(Function),
      }),
    );
    expect(mocks.sourceInputs[0]).toEqual({
      candidates: [offered],
      collateralCandidates: [cash],
      maxOutputs,
      paidConsolidationFeeSubunits: "0",
      currentFeeFacts: preview,
    });
    expect(mocks.consolidateRound).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "held shares cover the face but no regular cash pays the fee",
      heldSubunits: [ONE_SHARE_FACE_SUBUNITS],
      regularSubunits: [],
      maxOutputs: 256,
      shortfall: "collateral",
      offeredAssetPlans: 0,
    },
    {
      name: "fee cash is present but the joint outputs exceed the mint bound",
      heldSubunits: [ONE_SHARE_FACE_SUBUNITS],
      regularSubunits: [2],
      maxOutputs: ONE_SHARE_SELL_AUTHORIZATION_OUTPUTS,
      shortfall: "mint-limits",
      offeredAssetPlans: 0,
    },
    {
      name: "cash covers face and fee but 125 held proofs exceed the input bound",
      heldSubunits: Array.from({ length: 125 }, () => 8),
      regularSubunits: [2 * ONE_SHARE_FACE_SUBUNITS],
      maxOutputs: 256,
      shortfall: "mint-limits",
      offeredAssetPlans: 0,
    },
    {
      name: "a partial holding cannot be completed from regular cash",
      heldSubunits: [999],
      regularSubunits: [ONE_SHARE_FACE_SUBUNITS + 10],
      maxOutputs: 256,
      shortfall: "offered",
      offeredAssetPlans: 1,
    },
    {
      name: "no held shares cannot be synthesized from regular cash",
      heldSubunits: [],
      regularSubunits: [ONE_SHARE_FACE_SUBUNITS + 10],
      maxOutputs: 256,
      shortfall: "offered",
      offeredAssetPlans: 1,
    },
  ])(
    "refuses a one-share Sell and names the shortfall when $name",
    async ({ heldSubunits, regularSubunits, maxOutputs, shortfall, offeredAssetPlans }) => {
      // Mint metadata is cached per condition, so each output bound uses its own condition.
      const conditionId = `condition-sell-refusal-${maxOutputs}`;
      mocks.loadMintMetadata.mockResolvedValue({ maxOutputs, observation: {} });
      mocks.planConsolidation.mockReturnValue({ kind: "insufficient" });
      mocks.getBoundedCanonicalRangeProofsForKeyset.mockImplementation((_mintUrl, { keysetId }) =>
        (keysetId === "conditional-keyset" ? heldSubunits : regularSubunits).map(
          (amount, index) => ({ id: keysetId, amount, secret: `${keysetId}-${index}`, C: "02" }),
        ),
      );

      await expect(
        previewBrowserCtfRangeOrderFees({
          market: market(conditionId),
          ticket: sellTicket(conditionId),
          mintUrl: "https://mint.example",
        }),
      ).rejects.toMatchObject({ code: "insufficient-funds", shortfall });
      await expect(
        submitSellOrder("client-sell-refusal", feeFacts("Sell"), conditionId),
      ).rejects.toMatchObject({ code: "insufficient-funds", shortfall });

      expect(mocks.classifyFundedPlan).toHaveBeenCalledTimes(offeredAssetPlans);
      expect(mocks.consolidateRound).not.toHaveBeenCalled();
      expect(mocks.prepareAndSubmit).toHaveBeenCalledOnce();
    },
  );

  it("keeps the consented fee-funded Sell mode after consolidating fragmented shares", async () => {
    const actualSourceOperation = await vi.importActual<
      typeof import("@bitcaster/client-sdk/ctfRangeSourceOperation")
    >("@bitcaster/client-sdk/ctfRangeSourceOperation");
    let held = Array.from({ length: 90 }, (_, index) => ({
      id: "conditional-keyset",
      amount: 12,
      secret: `held-fragment-${String(index).padStart(2, "0")}`,
      C: `held-C-${index}`,
    }));
    const cash = { id: "regular-keyset", amount: 2, secret: "fee-cash", C: "cash-C" };
    mocks.planConsolidation.mockImplementation(
      actualSourceOperation.planCtfRangeSourceConsolidation,
    );
    mocks.getBoundedCanonicalRangeProofsForKeyset.mockImplementation((_mintUrl, { keysetId }) =>
      keysetId === "conditional-keyset" ? held : [cash],
    );
    mocks.consolidateRound.mockImplementation(async ({ inputs, plannedRound }) => {
      const consumed = new Set(inputs.map((proof: { secret: string }) => proof.secret));
      held = [
        ...held.filter((proof) => !consumed.has(proof.secret)),
        ...plannedRound.outputs.map((amount: string, index: number) => ({
          id: "conditional-keyset",
          amount: Number(amount),
          secret: `held-consolidated-${index}`,
          C: `held-consolidated-C-${index}`,
        })),
      ];
    });

    const preview = await previewBrowserCtfRangeOrderFees({
      market: market("condition-fragmented-sell"),
      ticket: sellTicket("condition-fragmented-sell"),
      mintUrl: "https://mint.example",
    });
    expect(preview).toEqual(
      feeFacts("Sell", {
        source: "1",
        consolidation: "1",
        sourceMode: "conditional-keyset-swap",
      }),
    );

    await expect(
      submitSellOrder("client-fragmented-sell", preview, "condition-fragmented-sell"),
    ).resolves.toEqual({ orderId: "order-1" });

    expect(mocks.consolidateRound).toHaveBeenCalledOnce();
    expect(mocks.consolidateRound).toHaveBeenCalledWith(
      expect.objectContaining({ consentedFeeFacts: preview }),
    );
    expect(mocks.prepareAndSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        loadSourceInputs: expect.any(Function),
      }),
    );
    expect(mocks.sourceInputs[0]).toMatchObject({
      collateralCandidates: [],
      paidConsolidationFeeSubunits: "1",
      currentFeeFacts: feeFacts("Sell", {
        source: "1",
        consolidation: "0",
        sourceMode: "conditional-keyset-swap",
      }),
    });
  });

  it("does not start a consolidation whose final source exceeds the authenticated output bound", async () => {
    const actualSourceOperation = await vi.importActual<
      typeof import("@bitcaster/client-sdk/ctfRangeSourceOperation")
    >("@bitcaster/client-sdk/ctfRangeSourceOperation");
    const conditionId = "condition-final-output-bound";
    // 112 share proofs of 9 msat need 112 inputs. One round of 64 makes 575 msat in 7
    // outputs. The source then spends 53 inputs and keeps 3 msat in 2 outputs: 8 outputs with
    // the 6 of the authorization. The mint signs 7.
    const maxOutputs = ONE_SHARE_SELL_AUTHORIZATION_OUTPUTS + 1;
    const held = Array.from({ length: 112 }, (_, index) => ({
      id: "conditional-keyset",
      amount: 9,
      secret: `held-fragment-${String(index).padStart(3, "0")}`,
      C: `held-C-${index}`,
    }));
    const cash = { id: "regular-keyset", amount: 2, secret: "fee-cash", C: "cash-C" };
    mocks.loadMintMetadata.mockResolvedValue({ maxOutputs, observation: {} });
    mocks.planConsolidation.mockImplementation(
      actualSourceOperation.planCtfRangeSourceConsolidation,
    );
    mocks.getBoundedCanonicalRangeProofsForKeyset.mockImplementation((_mintUrl, { keysetId }) =>
      keysetId === "conditional-keyset" ? held : [cash],
    );

    await expect(
      previewBrowserCtfRangeOrderFees({
        market: market(conditionId),
        ticket: sellTicket(conditionId),
        mintUrl: "https://mint.example",
      }),
    ).rejects.toMatchObject({ code: "source-preparation-failed" });
    await expect(
      submitSellOrder(
        "client-final-output-bound",
        feeFacts("Sell", {
          source: "1",
          consolidation: "1",
          sourceMode: "conditional-keyset-swap",
        }),
        conditionId,
      ),
    ).rejects.toMatchObject({ code: "source-preparation-failed" });

    expect(mocks.planConsolidation).toHaveBeenCalledWith(expect.objectContaining({ maxOutputs }));
    expect(mocks.consolidateRound).not.toHaveBeenCalled();
  });

  it("refuses source output plans that exceed the current authenticated bound", async () => {
    mocks.loadMintMetadata.mockResolvedValue({
      maxOutputs: ONE_SHARE_SELL_AUTHORIZATION_OUTPUTS - 1,
      observation: {},
    });
    mocks.getBoundedCanonicalRangeProofsForKeyset.mockImplementation((_mintUrl, { keysetId }) =>
      keysetId === "conditional-keyset"
        ? [{ id: keysetId, amount: ONE_SHARE_FACE_SUBUNITS, secret: "held-share", C: "held-C" }]
        : [{ id: keysetId, amount: 1, secret: "fee-cash", C: "cash-C" }],
    );

    await expect(
      previewBrowserCtfRangeOrderFees({
        market: market("condition-output-bound"),
        ticket: sellTicket("condition-output-bound"),
        mintUrl: "https://mint.example",
      }),
    ).rejects.toThrow();
    expect(mocks.consolidateRound).not.toHaveBeenCalled();
    expect(mocks.prepareAndSubmit).not.toHaveBeenCalled();
  });

  it("awaits Score top-up before rerunning the exact required tariff", async () => {
    const score = { purchasedTotal: 0, balance: -3, enabled: true };
    mocks.ensureParticipationScoreForNextMatch
      .mockResolvedValueOnce({
        kind: "needs-regular-top-up",
        score,
        requiredSats: 3,
        balanceSats: 0,
        deficitSats: 3,
        recoveryStatus: "insufficient",
      })
      .mockResolvedValueOnce({ kind: "sufficient", score: { ...score, balance: 3 } });
    const prompt = scoreTopUpPrompt();
    const onScoreTopUpRequired = vi.fn(prompt.show);

    await submitBrowserCtfRangeOrder({
      market: market(),
      ticket: {
        marketId: "condition-1-YES",
        request: {
          outcomeId: "YES",
          tokenSide: "Outcome",
          side: "Buy",
          price: 400,
          maxQuotePaymentSubunits: 400,
          minQuotePaymentSubunits: null,
          amountSubunits: 1_000,
          timeInForce: "FOK",
        },
      },
      clientOrderId: "client-score-top-up",
      mintUrl: "https://mint.example",
      mnemonic:
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      consentedFeeFacts: feeFacts(),
      onScoreTopUpRequired,
    });
    const beforeCreateCapability = (
      mocks.coordinatorInput as {
        beforeCreateCapability: (input: {
          mintUrl: string;
          requiredScore: number;
        }) => Promise<void>;
      }
    ).beforeCreateCapability;
    const continuation = beforeCreateCapability({
      mintUrl: "https://mint.example",
      requiredScore: 7,
    });
    await prompt.requested;
    expect(onScoreTopUpRequired).toHaveBeenCalledWith({
      requiredSats: 3,
      balanceSats: 0,
      recoveryStatus: "insufficient",
    });
    expect(mocks.ensureParticipationScoreForNextMatch).toHaveBeenNthCalledWith(1, {
      mintUrl: "https://mint.example",
      requiredScore: 7,
    });
    let completed = false;
    void continuation.then(() => {
      completed = true;
    });
    await Promise.resolve();
    expect(completed).toBe(false);

    prompt.release();
    await continuation;
    expect(mocks.ensureParticipationScoreForNextMatch).toHaveBeenNthCalledWith(2, {
      mintUrl: "https://mint.example",
      requiredScore: 7,
    });
  });

  it("requires a new explicit continuation for every unavailable Score retry", async () => {
    const score = { purchasedTotal: 0, balance: -3, enabled: true };
    mocks.ensureParticipationScoreForNextMatch
      .mockResolvedValueOnce({
        kind: "needs-regular-top-up",
        score,
        requiredSats: 3,
        balanceSats: 0,
        deficitSats: 3,
        recoveryStatus: "unavailable",
      })
      .mockResolvedValueOnce({
        kind: "needs-regular-top-up",
        score,
        requiredSats: 3,
        balanceSats: 0,
        deficitSats: 3,
        recoveryStatus: "unavailable",
      })
      .mockResolvedValueOnce({ kind: "sufficient", score: { ...score, balance: 3 } });
    const first = scoreTopUpPrompt();
    const second = scoreTopUpPrompt();
    const onScoreTopUpRequired = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(first.show)
      .mockImplementationOnce(second.show);

    await submitBrowserCtfRangeOrder(scoreOrderInput(onScoreTopUpRequired));

    const beforeCreateCapability = (
      mocks.coordinatorInput as {
        beforeCreateCapability: (input: {
          mintUrl: string;
          requiredScore: number;
        }) => Promise<void>;
      }
    ).beforeCreateCapability;

    const continuation = beforeCreateCapability({
      mintUrl: "https://mint.example",
      requiredScore: 7,
    });
    await first.requested;
    expect(onScoreTopUpRequired).toHaveBeenCalledWith({
      requiredSats: 3,
      balanceSats: 0,
      recoveryStatus: "unavailable",
    });
    expect(onScoreTopUpRequired).toHaveBeenCalledTimes(1);
    expect(mocks.ensureParticipationScoreForNextMatch).toHaveBeenCalledTimes(1);
    let completed = false;
    void continuation.then(() => {
      completed = true;
    });
    await Promise.resolve();
    expect(completed).toBe(false);

    first.release();
    await second.requested;
    expect(onScoreTopUpRequired).toHaveBeenCalledTimes(2);
    expect(mocks.ensureParticipationScoreForNextMatch).toHaveBeenCalledTimes(2);
    expect(completed).toBe(false);

    second.release();
    await continuation;
    expect(mocks.ensureParticipationScoreForNextMatch).toHaveBeenCalledTimes(3);
    expect(mocks.ensureParticipationScoreForNextMatch).toHaveBeenNthCalledWith(1, {
      mintUrl: "https://mint.example",
      requiredScore: 7,
    });
    expect(mocks.ensureParticipationScoreForNextMatch).toHaveBeenNthCalledWith(2, {
      mintUrl: "https://mint.example",
      requiredScore: 7,
    });
    expect(mocks.ensureParticipationScoreForNextMatch).toHaveBeenNthCalledWith(3, {
      mintUrl: "https://mint.example",
      requiredScore: 7,
    });
    expect(mocks.prepareAndSubmit).toHaveBeenCalledOnce();
  });

  it.each([
    [new Error("Participation Score requested amount is invalid"), en.trade.feePaymentUnknown],
    [new TradingFeePaymentError("feePaymentPending"), en.trade.feePaymentPending],
    [new TradingFeePaymentError("feeUpdatePending"), en.trade.feeUpdatePending],
    [
      new TradingFeePaymentError("selectActiveMintBeforeSubmit"),
      en.trade.selectActiveMintBeforeSubmit,
    ],
    [new BrowserParticipationScoreConsolidationRequiredError(), en.deposit.tooManyProofsFixed],
    [new WalletOperationTooLargeError(), en.deposit.tooManyProofsFixed],
  ] as const)("localizes fee preflight failure %s", async (error, message) => {
    mocks.ensureParticipationScoreForNextMatch.mockRejectedValueOnce(error);
    await submitBrowserCtfRangeOrder(scoreOrderInput());
    const { beforeCreateCapability } = mocks.coordinatorInput as {
      beforeCreateCapability(input: { mintUrl: string; requiredScore: number }): Promise<void>;
    };
    await expect(
      beforeCreateCapability({ mintUrl: "https://mint.example", requiredScore: 7 }),
    ).rejects.toMatchObject({ message });
  });

  const roll = {
    row: {} as import("@bitcaster/client-sdk/numericRoll").Roll,
    rollDeadline: 42000,
    retryReady: async () => true,
  };

  it("refuses consolidation both at roll preview and after the proof inventory changes", async () => {
    const input = { ...scoreOrderInput(), roll, rollPlan: vi.fn() };
    mocks.readReconciledParticipationScore.mockResolvedValue({ enabled: true, balance: 20 });
    await estimateBrowserCtfRangeOrderFees(input);
    expect(input.rollPlan).toHaveBeenCalledWith(
      expect.objectContaining({ inputAmount: "401", reservedFeeHeadroom: "0" }),
    );
    mocks.candidates = fragmentedRegularCandidates();
    const refusal = { code: "insufficient-funds", shortfall: "mint-limits" };
    await expect(previewBrowserCtfRangeOrderFees(input)).rejects.toMatchObject(refusal);
    await expect(submitBrowserCtfRangeOrder(input)).rejects.toMatchObject(refusal);
    expect(mocks.planConsolidation).not.toHaveBeenCalled();
    expect(mocks.consolidateRound).not.toHaveBeenCalled();
  });

  it.each(["HI", "LO"])(
    "checks numeric %s before reservation and again after a debit",
    async (outcomeId) => {
      const base = scoreOrderInput();
      const order: BrowserCtfRangeOrderSubmission = {
        ...base,
        market: { ...base.market, type: "numeric", divisibility: 1_000_000 },
        ticket: {
          marketId: "condition-1-" + outcomeId,
          request: { ...base.ticket.request, outcomeId, amountSubunits: 1_000_000 },
        },
        reviewedPurchaseScore: 0,
      };
      mocks.buildPreparation.mockImplementation(({ request }) => ({
        ...preparationFor(request),
        divisibility: 1_000_000,
      }));
      const input = { ...order, consentedFeeFacts: await previewBrowserCtfRangeOrderFees(order) };
      mocks.readReconciledParticipationScore.mockResolvedValueOnce({ enabled: true, balance: 101 });
      await expect(submitBrowserCtfRangeOrder(input)).rejects.toBeInstanceOf(
        ParticipationScoreConsentChangedError,
      );
      expect(mocks.reserveChecked).not.toHaveBeenCalled();
      mocks.readReconciledParticipationScore.mockResolvedValueOnce({ enabled: true, balance: 102 });
      await submitBrowserCtfRangeOrder(input);
      expect(mocks.reserveChecked).toHaveBeenCalledOnce();
      const { beforeCreateCapability } = mocks.coordinatorInput as {
        beforeCreateCapability(input: {
          mintUrl: string;
          requiredScore: number;
          deposit: number;
        }): Promise<void>;
      };
      mocks.ensureParticipationScoreForNextMatch.mockImplementationOnce(async (args) => {
        const sdk = await import("@bitcaster/client-sdk/participationScore");
        const plan = sdk.planParticipationScoreTopUp(
          { enabled: true, balance: 101 },
          args.requiredScore,
          args.deposit,
        );
        return sdk.bindParticipationScoreTopUp(plan, args.reviewedPurchaseScore);
      });
      await expect(
        beforeCreateCapability({ mintUrl: input.mintUrl, requiredScore: 2, deposit: 100 }),
      ).rejects.toBeInstanceOf(ParticipationScoreConsentChangedError);
    },
  );

  it("never buys Score for a roll, even with a prior purchase limit", async () => {
    const input = { ...scoreOrderInput(), roll, reviewedPurchaseScore: 100 };
    await expect(submitBrowserCtfRangeOrder(input)).rejects.toBeInstanceOf(
      ParticipationScoreConsentChangedError,
    );
    expect(mocks.reserveChecked).not.toHaveBeenCalled();
    mocks.readReconciledParticipationScore.mockResolvedValue({ enabled: true, balance: 20 });
    mocks.reserveChecked.mockImplementationOnce(({ counterStore, preparation }) => {
      expect(locks.held("order:" + input.clientOrderId)).toBe(true);
      return counterStore.reserveCtfPreparationInContext({ preparation });
    });
    await submitBrowserCtfRangeOrder(input);
    expect(mocks.reserveRollOrder).toHaveBeenCalledWith(roll.row, expect.any(Function));
    expect(mocks.reserveChecked.mock.calls[0][0].intent.consolidateProofs).toBe(false);
    expect(mocks.prepareAndSubmit.mock.calls[0][0].roll).toBe(roll);
    const { beforeCreateCapability } = mocks.coordinatorInput as {
      beforeCreateCapability(input: { mintUrl: string; requiredScore: number }): Promise<void>;
    };
    mocks.ensureParticipationScoreForNextMatch.mockResolvedValue({ kind: "sufficient" });
    await beforeCreateCapability({ mintUrl: input.mintUrl, requiredScore: 7 });
    expect(mocks.ensureParticipationScoreForNextMatch).toHaveBeenCalledWith(
      expect.objectContaining({ reviewedPurchaseScore: 0 }),
    );
  });

  it.each([0, 1])(
    "stops before reservation when %i was reviewed and 2 is needed",
    async (reviewedPurchaseScore) => {
      const input = scoreOrderInput();
      await expect(
        submitBrowserCtfRangeOrder({ ...input, reviewedPurchaseScore }),
      ).rejects.toBeInstanceOf(ParticipationScoreConsentChangedError);
      expect(mocks.readReconciledParticipationScore).toHaveBeenCalledWith(input.mintUrl);
      expect(mocks.previewWorkFacts).toHaveBeenCalledWith(expect.objectContaining({ version: 2 }));
      expect(mocks.counterReady).not.toHaveBeenCalled();
      expect(mocks.reserveChecked).not.toHaveBeenCalled();
      expect(mocks.prepareAndSubmit).not.toHaveBeenCalled();
      expect(mocks.ensureParticipationScoreForNextMatch).not.toHaveBeenCalled();

      await submitBrowserCtfRangeOrder({ ...input, reviewedPurchaseScore: 100 });
      expect(mocks.reserveChecked).toHaveBeenCalledOnce();
      expect(mocks.prepareAndSubmit).toHaveBeenCalledOnce();
      expect(mocks.sourceInputs).toHaveLength(1);
    },
  );

  it.each([
    { enabled: false, balance: 0 },
    { enabled: true, balance: 2 },
  ])("allows a zero purchase for $enabled Score with balance $balance", async (score) => {
    mocks.readReconciledParticipationScore.mockResolvedValue(score);
    await submitBrowserCtfRangeOrder({ ...scoreOrderInput(), reviewedPurchaseScore: 0 });
    expect(mocks.prepareAndSubmit).toHaveBeenCalledOnce();
  });

  it("skips the early Score read without a reviewed purchase", async () => {
    await submitBrowserCtfRangeOrder(scoreOrderInput());
    expect(mocks.previewWorkFacts).not.toHaveBeenCalled();
    expect(mocks.readReconciledParticipationScore).not.toHaveBeenCalled();
    expect(mocks.prepareAndSubmit).toHaveBeenCalledOnce();
  });

  it("stops before reservation without exposing a failed Score read", async () => {
    mocks.readReconciledParticipationScore.mockRejectedValueOnce(new Error("private detail"));
    await expect(
      submitBrowserCtfRangeOrder({ ...scoreOrderInput(), reviewedPurchaseScore: 100 }),
    ).rejects.toThrow(en.trade.feePaymentUnknown);
    expect(mocks.reserveChecked).not.toHaveBeenCalled();
    expect(mocks.prepareAndSubmit).not.toHaveBeenCalled();
  });

  it("passes the reviewed purchase to preflight and preserves a consent change", async () => {
    const error = new ParticipationScoreConsentChangedError();
    mocks.ensureParticipationScoreForNextMatch.mockRejectedValueOnce(error);
    await submitBrowserCtfRangeOrder({ ...scoreOrderInput(), reviewedPurchaseScore: 2 });
    const { beforeCreateCapability } = mocks.coordinatorInput as {
      beforeCreateCapability(input: { mintUrl: string; requiredScore: number }): Promise<void>;
    };
    const input = { mintUrl: "https://mint.example", requiredScore: 3 };
    await expect(beforeCreateCapability(input)).rejects.toBe(error);
    expect(mocks.ensureParticipationScoreForNextMatch).toHaveBeenCalledWith({
      ...input,
      reviewedPurchaseScore: 2,
    });
  });

  it("throws the typed Score top-up error when no continuation is available", async () => {
    mocks.ensureParticipationScoreForNextMatch.mockResolvedValueOnce({
      kind: "needs-regular-top-up",
      score: { purchasedTotal: 0, balance: -3, enabled: true },
      requiredSats: 3,
      balanceSats: null,
      deficitSats: null,
      recoveryStatus: "unavailable",
    });

    await submitBrowserCtfRangeOrder(scoreOrderInput());
    const beforeCreateCapability = (
      mocks.coordinatorInput as {
        beforeCreateCapability: (input: {
          mintUrl: string;
          requiredScore: number;
        }) => Promise<void>;
      }
    ).beforeCreateCapability;

    await expect(
      beforeCreateCapability({ mintUrl: "https://mint.example", requiredScore: 7 }),
    ).rejects.toMatchObject({
      name: "BrowserCtfRangeScoreTopUpRequiredError",
      recoveryStatus: "unavailable",
      balanceSats: null,
    });
    expect(mocks.ensureParticipationScoreForNextMatch).toHaveBeenCalledOnce();
  });

  it("propagates Score top-up cancellation without another ensure", async () => {
    const cancellation = new BrowserCtfRangeScoreTopUpCancelledError();
    mocks.ensureParticipationScoreForNextMatch.mockResolvedValueOnce({
      kind: "needs-regular-top-up",
      score: { purchasedTotal: 0, balance: -3, enabled: true },
      requiredSats: 3,
      balanceSats: 0,
      deficitSats: 3,
      recoveryStatus: "unavailable",
    });
    const onScoreTopUpRequired = vi.fn().mockRejectedValue(cancellation);

    await submitBrowserCtfRangeOrder(scoreOrderInput(onScoreTopUpRequired));
    const beforeCreateCapability = (
      mocks.coordinatorInput as {
        beforeCreateCapability: (input: {
          mintUrl: string;
          requiredScore: number;
        }) => Promise<void>;
      }
    ).beforeCreateCapability;

    await expect(
      beforeCreateCapability({ mintUrl: "https://mint.example", requiredScore: 7 }),
    ).rejects.toBe(cancellation);
    expect(onScoreTopUpRequired).toHaveBeenCalledOnce();
    expect(mocks.ensureParticipationScoreForNextMatch).toHaveBeenCalledOnce();
  });

  it("records a retained-funds explanation for a cancelled Score continuation", async () => {
    const cancellation = new BrowserCtfRangeScoreTopUpCancelledError();
    mocks.readPreparation.mockResolvedValue({ revision: 3, lifecycleState: "prepared" });
    mocks.prepareAndSubmit.mockRejectedValueOnce(cancellation);

    await expect(submitRangeOrder("client-score-cancelled")).rejects.toBe(cancellation);

    expect(mocks.recordMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        operationId: "range-operation",
        revision: 3,
        code: "score-top-up-cancelled",
        kind: "order",
      }),
    );
    expect(mocks.recordMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        operationId: "range-operation",
        revision: 3,
        code: "recovery-pending",
        kind: "funds",
      }),
    );
  });

  it("records a retained-funds explanation for required Score continuation", async () => {
    const required = new BrowserCtfRangeScoreTopUpRequiredError({
      requiredSats: 3,
      balanceSats: 0,
      recoveryStatus: "insufficient",
    });
    mocks.readPreparation.mockResolvedValue({ revision: 4, lifecycleState: "prepared" });
    mocks.prepareAndSubmit.mockRejectedValueOnce(required);

    await expect(submitRangeOrder("client-score-required")).rejects.toBe(required);

    expect(mocks.recordMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        operationId: "range-operation",
        revision: 4,
        code: "score-top-up-required",
        kind: "order",
      }),
    );
    expect(mocks.recordMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        operationId: "range-operation",
        revision: 4,
        code: "recovery-pending",
        kind: "funds",
      }),
    );
  });

  it("records a terminal order explanation without stale pending-funds recovery", async () => {
    const ended = new BrowserCtfRangeOrderError(
      "order-attempt-ended",
      "The prepared order attempt ended before the order request. No order was submitted.",
    );
    mocks.readPreparation.mockResolvedValue({ revision: 5, lifecycleState: "terminal" });
    mocks.prepareAndSubmit.mockRejectedValueOnce(ended);

    await expect(submitRangeOrder("client-score-terminal")).rejects.toBe(ended);

    expect(mocks.recordMessage).toHaveBeenCalledTimes(1);
    expect(mocks.recordMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        operationId: "range-operation",
        revision: 5,
        code: "order-attempt-ended",
        kind: "order",
      }),
    );
  });

  it.each(["Outcome", "Complement"] as const)(
    "selects exact conditional %s proofs for a Sell order",
    async (tokenSide) => {
      const ticket: TradeTicket = {
        marketId: "condition-1-YES",
        request: {
          outcomeId: "YES",
          tokenSide,
          side: "Sell",
          price: 400,
          maxQuotePaymentSubunits: null,
          minQuotePaymentSubunits: 400,
          amountSubunits: 1_000,
          timeInForce: "FOK",
        },
      };

      await submitBrowserCtfRangeOrder({
        market: market(),
        ticket,
        clientOrderId: "client-sell",
        mintUrl: "https://mint.example",
        mnemonic:
          "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        consentedFeeFacts: feeFacts("Sell"),
      });

      expect(mocks.counterReady).toHaveBeenCalledWith({
        scopeId: mocks.scopeId,
        mintUrl: "https://mint.example",
        unit: "msat",
        keyset: expect.objectContaining({ id: "conditional-keyset" }),
        conditionalAsset: {
          conditionId: "11".repeat(32),
          outcomeCollection: "YES",
        },
      });
      expect(mocks.counterReady.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.prepareAndSubmit.mock.invocationCallOrder[0]!,
      );
      expect(mocks.counterReady).toHaveBeenCalledWith(
        expect.objectContaining({ keyset: expect.objectContaining({ id: "regular-keyset" }) }),
      );
      expect(mocks.getBoundedCanonicalRangeProofsForKeyset).toHaveBeenCalledWith(
        "https://mint.example",
        expect.objectContaining({
          keysetId: "conditional-keyset",
          asset: expect.objectContaining({ kind: "conditional" }),
        }),
      );
    },
  );

  it.each(["Buy", "Sell"] as const)(
    "does not prepare or submit %s when selected counter recovery fails",
    async (side) => {
      const input = scoreOrderInput();
      mocks.counterReady.mockRejectedValue(new Error("private upstream detail"));

      await expect(
        submitBrowserCtfRangeOrder({
          ...input,
          ticket: {
            ...input.ticket,
            request: {
              ...input.ticket.request,
              side,
              maxQuotePaymentSubunits: side === "Buy" ? 400 : null,
              minQuotePaymentSubunits: side === "Sell" ? 400 : null,
            },
          },
          consentedFeeFacts: feeFacts(side),
        }),
      ).rejects.toMatchObject({
        code: "source-preparation-failed",
        message:
          "The wallet could not finish preparing this order. No order was submitted. Please try again.",
      });
      expect(mocks.classifyFundedPlan).not.toHaveBeenCalled();
      expect(mocks.consolidateRound).not.toHaveBeenCalled();
      expect(mocks.prepareAndSubmit).not.toHaveBeenCalled();
      expect(mocks.recordMessage).not.toHaveBeenCalled();
    },
  );

  it("says that wallet funds are pending at the mint when they block the order", async () => {
    const { WalletKeysetCounterPendingError } = await import("../cashu");
    mocks.counterReady.mockRejectedValue(new WalletKeysetCounterPendingError());

    await expect(submitRangeOrder("client-pending-keyset")).rejects.toMatchObject({
      code: "source-preparation-failed",
      message:
        "Some funds of this wallet are still pending at the mint. No order was submitted. Try again later.",
    });
    expect(mocks.prepareAndSubmit).not.toHaveBeenCalled();
  });

  it("previews the exact proof consolidation fee for the trade pane", async () => {
    mocks.candidates = fragmentedRegularCandidatesWithRoundInputs();
    mocks.planConsolidation.mockReturnValueOnce({
      kind: "ready",
      consolidationRounds: [{ inputs: ["4", "2"], outputs: ["4", "1"], fee: "1" }],
      selectedInputs: ["10000"],
      consolidationFee: "1",
      sourceFee: "2",
    });

    await expect(
      previewBrowserCtfRangeOrderFees({
        market: market(),
        ticket: {
          marketId: "condition-1-YES",
          request: {
            outcomeId: "YES",
            tokenSide: "Outcome",
            side: "Buy",
            price: 400,
            maxQuotePaymentSubunits: 400,
            minQuotePaymentSubunits: null,
            amountSubunits: 1_000,
            timeInForce: "FOK",
          },
        },
        mintUrl: "https://mint.example",
      }),
    ).resolves.toEqual(feeFacts("Buy", { source: "2", consolidation: "1" }));
  });

  it("previews a below-face buy from 512 msat using the real source planner", async () => {
    mocks.getBoundedCanonicalRangeProofsForKeyset.mockResolvedValueOnce([
      { id: "regular-keyset", amount: 512, secret: "canonical-secret", C: "canonical-C" },
    ]);

    await expect(
      previewBrowserCtfRangeOrderFees({
        market: market(),
        ticket: {
          marketId: "condition-1-YES",
          request: {
            outcomeId: "YES",
            tokenSide: "Outcome",
            side: "Buy",
            price: 400,
            maxQuotePaymentSubunits: 400,
            minQuotePaymentSubunits: null,
            amountSubunits: 1_000,
            timeInForce: "FOK",
          },
        },
        mintUrl: "https://mint.example",
      }),
    ).resolves.toEqual(feeFacts("Buy", { source: "1", consolidation: "0" }));

    expect(mocks.getBoundedCanonicalRangeProofsForKeyset).toHaveBeenCalledWith(
      "https://mint.example",
      expect.objectContaining({ keysetId: "regular-keyset", unit: "msat" }),
    );
    expect(mocks.planConsolidation).not.toHaveBeenCalled();
  });

  it("executes each planned consolidation round before source preparation", async () => {
    const actualSourceOperation = await vi.importActual<
      typeof import("@bitcaster/client-sdk/ctfRangeSourceOperation")
    >("@bitcaster/client-sdk/ctfRangeSourceOperation");
    mocks.candidates = fragmentedRegularCandidates();
    mocks.planConsolidation.mockImplementation(
      actualSourceOperation.planCtfRangeSourceConsolidation,
    );
    mocks.consolidateRound.mockImplementation(async ({ inputs, plannedRound }) => {
      const consumed = new Set(inputs.map((proof: { secret: string }) => proof.secret));
      mocks.candidates = mocks.candidates.filter((proof) => !consumed.has(proof.secret));
      mocks.candidates.push(
        ...plannedRound.outputs.map((amount: string, index: number) => ({
          id: "regular-keyset",
          amount: Number(amount),
          secret: `consolidated-${index}`,
          C: `C-consolidated-${index}`,
        })),
      );
    });

    await submitBrowserCtfRangeOrder({
      market: market(),
      ticket: {
        marketId: "condition-1-YES",
        request: {
          outcomeId: "YES",
          tokenSide: "Outcome",
          side: "Buy",
          price: 400,
          maxQuotePaymentSubunits: 400,
          minQuotePaymentSubunits: null,
          amountSubunits: 1_000,
          timeInForce: "FOK",
        },
      },
      clientOrderId: "client-consolidated",
      mintUrl: "https://mint.example",
      mnemonic:
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      consentedFeeFacts: feeFacts("Buy", { source: "1", consolidation: "1" }),
    });

    expect(mocks.consolidateRound).toHaveBeenCalledOnce();
    expect(mocks.consolidateRound).toHaveBeenCalledWith(
      expect.objectContaining({
        round: 0,
        inputs: expect.arrayContaining([
          expect.objectContaining({ id: "regular-keyset", amount: 6 }),
        ]),
        plannedRound: expect.objectContaining({ fee: "1" }),
        consentedFeeFacts: feeFacts("Buy", { source: "1", consolidation: "1" }),
      }),
    );
    expect(mocks.prepareAndSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        loadSourceInputs: expect.any(Function),
      }),
    );
  });

  it("checks the authenticated output bound on each planned consolidation round before spending", async () => {
    const actualSourceOperation = await vi.importActual<
      typeof import("@bitcaster/client-sdk/ctfRangeSourceOperation")
    >("@bitcaster/client-sdk/ctfRangeSourceOperation");
    const conditionId = "condition-round-output-bound";
    mocks.candidates = fragmentedRegularCandidates();
    mocks.loadMintMetadata.mockResolvedValue({
      maxOutputs: ONE_SHARE_BUY_AUTHORIZATION_OUTPUTS,
      observation: {},
    });
    mocks.planConsolidation.mockImplementation(
      actualSourceOperation.planCtfRangeSourceConsolidation,
    );

    await expect(
      submitBrowserCtfRangeOrder({
        market: market(conditionId),
        ticket: {
          marketId: `${conditionId}-YES`,
          request: {
            outcomeId: "YES",
            tokenSide: "Outcome",
            side: "Buy",
            price: 400,
            maxQuotePaymentSubunits: 400,
            minQuotePaymentSubunits: null,
            amountSubunits: 1_000,
            timeInForce: "FOK",
          },
        },
        clientOrderId: "client-round-output-bound",
        mintUrl: "https://mint.example",
        mnemonic:
          "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        consentedFeeFacts: feeFacts("Buy", { source: "1", consolidation: "1" }),
      }),
    ).rejects.toMatchObject({ code: "source-preparation-failed" });

    expect(mocks.consolidateRound).not.toHaveBeenCalled();
    expect(mocks.prepareAndSubmit).toHaveBeenCalledOnce();
  });

  it("does not mutate proofs when the displayed consolidation fee is stale", async () => {
    mocks.candidates = fragmentedRegularCandidatesWithRoundInputs();
    mocks.planConsolidation.mockReturnValueOnce({
      kind: "ready",
      consolidationRounds: [{ inputs: ["4", "2"], outputs: ["4", "1"], fee: "1" }],
      selectedInputs: ["10000"],
      consolidationFee: "1",
      sourceFee: "1",
    });

    await expect(
      submitBrowserCtfRangeOrder({
        market: market(),
        ticket: {
          marketId: "condition-1-YES",
          request: {
            outcomeId: "YES",
            tokenSide: "Outcome",
            side: "Buy",
            price: 400,
            maxQuotePaymentSubunits: 400,
            minQuotePaymentSubunits: null,
            amountSubunits: 1_000,
            timeInForce: "FOK",
          },
        },
        clientOrderId: "client-declined",
        mintUrl: "https://mint.example",
        mnemonic:
          "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        consentedFeeFacts: feeFacts("Buy", { source: "1" }),
      }),
    ).rejects.toThrow("Wallet proof fees changed");

    expect(mocks.consolidateRound).not.toHaveBeenCalled();
    expect(mocks.prepareAndSubmit).toHaveBeenCalledOnce();
  });

  it.each([
    ["settlement input", { settlement: "2" }],
    ["source preparation", { source: "2" }],
    ["consolidation", { consolidation: "2" }],
  ] as const)("rejects a changed %s fee before the first consolidation", async (_label, change) => {
    mocks.candidates = fragmentedRegularCandidatesWithRoundInputs();
    mocks.planConsolidation.mockReturnValueOnce({
      kind: "ready",
      consolidationRounds: [{ inputs: ["4", "2"], outputs: ["4", "1"], fee: "1" }],
      selectedInputs: ["10000"],
      consolidationFee: "1",
      sourceFee: "1",
    });

    await expect(
      submitRangeOrderWithFacts(
        "client-changed-fee",
        feeFacts("Buy", { source: "1", consolidation: "1", ...change }),
      ),
    ).rejects.toMatchObject({ code: "source-preparation-failed" });

    expect(mocks.consolidateRound).not.toHaveBeenCalled();
    expect(mocks.prepareAndSubmit).toHaveBeenCalledOnce();
  });

  it("stops before another mint call when replanning exceeds the approved fee", async () => {
    mocks.candidates = fragmentedRegularCandidatesWithRoundInputs();
    mocks.planConsolidation
      .mockReturnValueOnce({
        kind: "ready",
        consolidationRounds: [{ inputs: ["4", "2"], outputs: ["4", "1"], fee: "1" }],
        selectedInputs: ["10000"],
        consolidationFee: "1",
        sourceFee: "1",
      })
      .mockReturnValueOnce({
        kind: "ready",
        consolidationRounds: [{ inputs: ["4", "1"], outputs: ["4"], fee: "1" }],
        selectedInputs: ["10000"],
        consolidationFee: "1",
        sourceFee: "1",
      });
    mocks.getBoundedCanonicalRangeProofsForKeyset.mockResolvedValue([
      { id: "regular-keyset", amount: 4, secret: "four", C: "C-four" },
      { id: "regular-keyset", amount: 2, secret: "two", C: "C-two" },
    ]);

    await expect(submitRangeOrder("client-replanned-fee", 1, "1")).rejects.toThrow(
      "Wallet proof fees changed",
    );

    expect(mocks.consolidateRound).toHaveBeenCalledOnce();
    expect(mocks.prepareAndSubmit).toHaveBeenCalledOnce();
  });

  it("reuses bounded recent mint metadata for the same condition", async () => {
    const ticket: TradeTicket = {
      marketId: "condition-cache-YES",
      request: {
        outcomeId: "YES",
        tokenSide: "Outcome",
        side: "Buy",
        price: 400,
        maxQuotePaymentSubunits: 400,
        minQuotePaymentSubunits: null,
        amountSubunits: 1_000,
        timeInForce: "FOK",
      },
    };
    const input = {
      market: { ...market(), id: "condition-cache" },
      ticket,
      mintUrl: "https://mint.example",
      mnemonic:
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      consentedFeeFacts: feeFacts(),
    };

    await submitBrowserCtfRangeOrder({ ...input, clientOrderId: "client-cache-1" });
    await submitBrowserCtfRangeOrder({ ...input, clientOrderId: "client-cache-2" });

    expect(mocks.loadMintMetadata).toHaveBeenCalledOnce();
    expect(mocks.prepareAndSubmit).toHaveBeenCalledTimes(2);
  });

  it("fails before wallet or network work when the seed is absent", async () => {
    await expect(
      submitBrowserCtfRangeOrder({
        market: market(),
        ticket: {
          marketId: "condition-1-YES",
          request: {
            outcomeId: "YES",
            tokenSide: "Outcome",
            side: "Buy",
            price: 400,
            maxQuotePaymentSubunits: 400,
            minQuotePaymentSubunits: null,
            amountSubunits: 1_000,
            timeInForce: "FOK",
          },
        },
        clientOrderId: "client-1",
        mintUrl: "https://mint.example",
        mnemonic: "",
        consentedFeeFacts: feeFacts(),
      }),
    ).rejects.toThrow(/seed is unavailable/);
    expect(mocks.engine.getSettlementCapabilityAdmissionPolicy).not.toHaveBeenCalled();
  });

  it("recovers active operations in bounded pages", async () => {
    mocks.recoverPage
      .mockResolvedValueOnce({
        recoveredOperationIds: ["range-1"],
        pending: [{ operationId: "range-2", revision: 2, code: "recovery-pending" }],
        attention: [],
        refused: [],
        nextCursor: { createdAtMs: 10, rangeOperationId: "range-2" },
      })
      .mockResolvedValueOnce({
        recoveredOperationIds: ["range-3"],
        pending: [],
        attention: [],
        refused: [],
        nextCursor: null,
      });

    await expect(
      recoverBrowserCtfRangeOrders({
        mnemonic:
          "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        mintUrls: ["https://mint.example"],
      }),
    ).resolves.toEqual({
      recovered: 2,
      pending: [{ operationId: "range-2", revision: 2, code: "recovery-pending" }],
    });
    expect(mocks.recordMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        scopeId: mocks.scopeId,
        operationId: "range-2",
        revision: 2,
        code: "recovery-pending",
        kind: "funds",
      }),
    );
    expect(mocks.recoverPage).toHaveBeenCalledTimes(2);
    expect(mocks.counterReady).not.toHaveBeenCalled();
    expect(mocks.recoverPage).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        limit: 64,
        after: { createdAtMs: 10, rangeOperationId: "range-2" },
      }),
    );
  });

  it.each([
    { state: "terminal", resolved: true },
    { state: "order-submitted", resolved: false },
  ] as const)(
    "resolves stale uncertain alerts only when recovery leaves a $state journal",
    async ({ state, resolved }) => {
      // The order call timed out, then the server confirmed the order. The
      // recovery pass settles the operation, so its earlier uncertainty is stale.
      mocks.recoverPage.mockResolvedValue({
        recoveredOperationIds: ["range-1"],
        pending: [],
        attention: [],
        refused: [],
        nextCursor: null,
      });
      mocks.recoverClientOrder.mockResolvedValue({
        recoveredOperationIds: ["range-1"],
        pending: [],
        attention: [],
        refused: [],
      });
      mocks.readPreparation.mockImplementation(async (scopeId: string, operationId: string) =>
        scopeId === mocks.scopeId && operationId === "range-1"
          ? { scopeId, rangeOperationId: operationId, lifecycleState: state, revision: 9 }
          : null,
      );
      const wallet = {
        mnemonic:
          "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        mintUrls: ["https://mint.example"],
      };

      await recoverBrowserCtfRangeOrders(wallet);
      await recoverBrowserCtfRangeOrder({ ...wallet, clientOrderId: "client-1" });

      const expected = {
        scopeId: mocks.scopeId,
        operationId: "range-1",
        resolvedAtMs: expect.any(Number),
      };
      if (resolved) {
        expect(mocks.resolveMessages).toHaveBeenCalledTimes(2);
        expect(mocks.resolveMessages).toHaveBeenNthCalledWith(1, expected);
        expect(mocks.resolveMessages).toHaveBeenNthCalledWith(2, expected);
      } else {
        expect(mocks.resolveMessages).not.toHaveBeenCalled();
      }
      expect(mocks.recordMessage).not.toHaveBeenCalled();
    },
  );

  // DurableWalletErrors shows "Funds recovery needs attention" for each active
  // funds message, so a recorded funds message is the visible warning.
  it.each([
    {
      state: "a cancelled FOK before authorization expiry",
      code: "awaiting-authorization-expiry",
      fundsWarning: "not visible",
    },
    {
      state: "an unclassified mint recovery",
      code: "recovery-pending",
      fundsWarning: "visible",
    },
  ] as const)(
    "keeps retrying $state and leaves the funds warning $fundsWarning",
    async ({ code, fundsWarning }) => {
      const pending = [{ operationId: "range-1", revision: 3, code }];
      mocks.recoverPage.mockResolvedValue({
        recoveredOperationIds: [],
        pending,
        attention: [],
        refused: [],
        nextCursor: null,
      });
      mocks.recoverClientOrder.mockResolvedValue({
        recoveredOperationIds: [],
        pending,
        attention: [],
        refused: [],
      });
      const wallet = {
        mnemonic:
          "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        mintUrls: ["https://mint.example"],
      };

      await expect(recoverBrowserCtfRangeOrders(wallet)).resolves.toEqual({
        recovered: 0,
        pending,
      });
      await expect(
        recoverBrowserCtfRangeOrder({ ...wallet, clientOrderId: "client-1" }),
      ).resolves.toEqual({ recovered: 0, pending });

      const fundsMessages = mocks.recordMessage.mock.calls.filter(
        ([message]) => message.kind === "funds",
      );
      expect(fundsMessages.length > 0 ? "visible" : "not visible").toBe(fundsWarning);
    },
  );

  it.each([11001, 11008])("reads the recovery index after a recovery refusal %s", async (code) => {
    mocks.recoverPage.mockResolvedValue({
      recoveredOperationIds: ["range-refused"],
      pending: [],
      attention: [],
      refused: [
        { operationId: "range-refused", revision: 1, mintError: { code, detail: "refused" } },
      ],
      nextCursor: null,
    });
    mocks.readPreparation.mockResolvedValue({ lifecycleState: "terminal", revision: 1 });
    const read = vi.fn(async () => ({ status: "skipped" }) as never);
    const unregister = registerBrowserRecoveryIndex(mocks.scopeId, {
      read,
    } as unknown as BrowserRecoveryIndex);
    try {
      await recoverBrowserCtfRangeOrders({
        mnemonic:
          "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        mintUrls: ["https://mint.example"],
      });
    } finally {
      unregister();
    }

    expect(read).toHaveBeenCalledWith("mint-refusal");
  });

  it("reads the recovery index once for a recovery pass with several refused orders", async () => {
    const refused = (operationId: string) => ({
      operationId,
      revision: 1,
      mintError: { code: 11008, detail: "Duplicate outputs" },
    });
    mocks.recoverPage
      .mockResolvedValueOnce({
        recoveredOperationIds: [],
        pending: [],
        attention: [],
        refused: [refused("range-a"), refused("range-b")],
        nextCursor: { createdAtMs: 1, rangeOperationId: "range-b" },
      })
      .mockResolvedValueOnce({
        recoveredOperationIds: [],
        pending: [],
        attention: [],
        refused: [refused("range-c")],
        nextCursor: null,
      });
    mocks.readPreparation.mockResolvedValue({ lifecycleState: "terminal", revision: 1 });
    const read = vi.fn(async () => ({ status: "skipped" }) as never);
    const unregister = registerBrowserRecoveryIndex(mocks.scopeId, {
      read,
    } as unknown as BrowserRecoveryIndex);
    try {
      await recoverBrowserCtfRangeOrders({
        mnemonic:
          "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        mintUrls: ["https://mint.example"],
      });
    } finally {
      unregister();
    }

    // Each index read is an engine presence observation (ADR-034 "Engine privacy").
    expect(read).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledWith("mint-refusal");
  });

  it("records each kind of recovery result with its stored mint code", async () => {
    const mintError = { code: 11008, detail: "Duplicate outputs" };
    mocks.recoverPage.mockResolvedValue({
      recoveredOperationIds: ["range-refused"],
      pending: [
        {
          operationId: "range-pending",
          revision: 4,
          code: "mint-source-uncertain",
          mintError: { code: 11001, detail: "Token already spent" },
        },
        { operationId: "range-waiting", revision: 1, code: "awaiting-mint-retry" },
      ],
      attention: [
        {
          operationId: "range-halted",
          revision: 2,
          mintError: { code: 11002, detail: "Token pending" },
        },
      ],
      refused: [{ operationId: "range-refused", revision: 1, mintError }],
      nextCursor: null,
    });
    mocks.readPreparation.mockImplementation(async (scopeId: string, operationId: string) =>
      operationId === "range-refused"
        ? { scopeId, rangeOperationId: operationId, lifecycleState: "terminal", revision: 1 }
        : null,
    );

    await recoverBrowserCtfRangeOrders({
      mnemonic:
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      mintUrls: ["https://mint.example"],
    });

    const recorded = mocks.recordMessage.mock.calls.map(([message]) => message);
    expect(recorded).toEqual([
      expect.objectContaining({
        operationId: "range-pending",
        revision: 4,
        code: "mint-source-uncertain",
        kind: "funds",
        mintError: { code: 11001, detail: "Token already spent" },
      }),
      // The released order is a definitive outcome, with no funds recovery left.
      expect.objectContaining({
        operationId: "range-refused",
        revision: 1,
        code: "order-attempt-ended",
        kind: "order",
        mintError,
        fundsReleased: true,
      }),
    ]);
    // A halted operation raises its alert again on every pass, even after Dismiss.
    expect(mocks.raiseMessage.mock.calls.map(([message]) => message)).toEqual([
      expect.objectContaining({
        operationId: "range-halted",
        revision: 2,
        code: "recovery-pending",
        kind: "funds",
        mintError: { code: 11002, detail: "Token pending" },
        retryable: true,
      }),
    ]);
    expect(mocks.resolveMessages).toHaveBeenCalledWith({
      scopeId: mocks.scopeId,
      operationId: "range-refused",
      resolvedAtMs: expect.any(Number),
    });
  });

  // The coordinator records a stopped wait as a refused request, because no
  // attempt committed. The user stopped it, so it is not an order failure.
  it("records no wallet alert when the user stopped the order wait", async () => {
    const stopped = new BrowserCtfRangeOrderError(
      "order-submission-rejected",
      "The engine rejected the order. It will not retry.",
      null,
      { stopCause: "user-cancelled" },
    );
    mocks.readPreparation.mockResolvedValue({
      revision: 3,
      lifecycleState: "order-request-rejected",
    });
    mocks.prepareAndSubmit.mockRejectedValueOnce(stopped);
    const stop = new AbortController();
    stop.abort();

    await expect(submitRangeOrder("client-stopped", 0, "1", stop.signal)).rejects.toBe(stopped);

    expect(mocks.readPreparation).toHaveBeenCalled();
    expect(mocks.recordMessage).not.toHaveBeenCalled();
  });

  it.each([
    ["an engine refusal", false, "order-request-rejected", "order-submission-rejected"],
    ["a refusal of a numeric market", false, "order-request-rejected", "numeric-near-bound"],
    ["a stop that interrupted an attempt", true, "order-requested", "order-submission-uncertain"],
  ] as const)("records the order alert after %s", async (_case, aborted, lifecycleState, code) => {
    const error = new BrowserCtfRangeOrderError(code, "message");
    mocks.readPreparation.mockResolvedValue({ revision: 3, lifecycleState });
    mocks.prepareAndSubmit.mockRejectedValueOnce(error);
    const control = new AbortController();
    if (aborted) control.abort();

    await expect(submitRangeOrder(`client-${code}`, 0, "1", control.signal)).rejects.toBe(error);

    expect(mocks.recordMessage).toHaveBeenCalledWith(
      expect.objectContaining({ revision: 3, code, kind: "order" }),
    );
  });

  it("keeps a definitive refusal when the user aborts during the journal read", async () => {
    const control = new AbortController();
    const error = new BrowserCtfRangeOrderError("order-submission-rejected", "refused");
    mocks.prepareAndSubmit.mockRejectedValueOnce(error);
    mocks.readPreparation.mockImplementationOnce(async () => {
      // This read occurs after the coordinator has already selected the failure.
      control.abort();
      return { revision: 3, lifecycleState: "order-request-rejected" };
    });

    await expect(submitRangeOrder("refused-before-abort", 0, "1", control.signal)).rejects.toBe(
      error,
    );
    expect(control.signal.aborted).toBe(true);
    expect(mocks.recordMessage).toHaveBeenCalledWith(
      expect.objectContaining({ revision: 3, code: "order-submission-rejected", kind: "order" }),
    );
  });

  it("stores the mint code of a refused submission with its order alert", async () => {
    const ended = new BrowserCtfRangeOrderError(
      "order-attempt-ended",
      "The mint refused this order. No order was submitted. The reserved funds, less any mint fee already paid, are available again.",
    );
    Object.assign(ended, {
      mintError: { code: 11008, detail: "Duplicate outputs" },
      released: true,
    });
    mocks.readPreparation.mockResolvedValue({ revision: 1, lifecycleState: "terminal" });
    mocks.prepareAndSubmit.mockRejectedValueOnce(ended);

    await expect(submitRangeOrder("client-refused-source")).rejects.toBe(ended);

    expect(mocks.recordMessage).toHaveBeenCalledTimes(1);
    expect(mocks.recordMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        revision: 1,
        code: "order-attempt-ended",
        kind: "order",
        mintError: { code: 11008, detail: "Duplicate outputs" },
        fundsReleased: true,
      }),
    );
  });

  it("checks the order outputs with the mint only at submit, before it reserves counters", async () => {
    await previewBrowserCtfRangeOrderFees({
      market: market(),
      ticket: {
        marketId: "condition-1-YES",
        request: {
          outcomeId: "YES",
          tokenSide: "Outcome",
          side: "Buy",
          price: 400,
          maxQuotePaymentSubunits: 400,
          minQuotePaymentSubunits: null,
          amountSubunits: 1_000,
          timeInForce: "FOK",
        },
      },
      mintUrl: "https://mint.example",
    }).catch(() => undefined);
    // A preview reserves nothing, so it shows the mint no output.
    expect(mocks.reserveChecked).not.toHaveBeenCalled();

    await submitRangeOrder("client-checked-preparation");

    expect(mocks.reserveChecked).toHaveBeenCalledTimes(1);
    const [input] = mocks.reserveChecked.mock.calls[0]!;
    expect(input).toMatchObject({
      mint: mocks.checkMint,
      preparation: expect.objectContaining({ operationId: "range-operation" }),
      intent: expect.objectContaining({
        scopeId: mocks.scopeId,
        request: expect.objectContaining({ clientOrderId: "client-checked-preparation" }),
      }),
    });
    expect(mocks.reserveChecked.mock.invocationCallOrder[0]!).toBeLessThan(
      mocks.prepareAndSubmit.mock.invocationCallOrder[0]!,
    );
    const receiveKeyset = preparationFor(sellRequest()).receiveKeyset;
    await input.skipSignedCounters(receiveKeyset, {
      keysetId: receiveKeyset.id,
      fromCounter: 7,
      lastSignedCounter: 11,
      nextCounter: 162,
    });
    // The checked range starts the deferral, so a later pass admits the signed outputs.
    expect(mocks.advanceCounterPastSignedOutputs).toHaveBeenCalledWith(
      expect.objectContaining({
        scopeId: mocks.scopeId,
        unit: "msat",
        keyset: receiveKeyset,
        fromCounter: 7,
        lastSignedCounter: 11,
        nextCounter: 162,
      }),
    );
  });

  it("gives the coordinator the same mint check and counter skip for the source request", async () => {
    await submitRangeOrder("client-source-check");

    const { sourceOutputCheck } = mocks.coordinatorInput as {
      sourceOutputCheck: {
        mint: (mintUrl: string) => unknown;
        skipSignedCounters: (keyset: unknown, skip: unknown) => Promise<void>;
      };
    };
    expect(sourceOutputCheck.mint("https://mint.example")).toBe(mocks.checkMint);
    const offerKeyset = preparationFor(sellRequest()).offerKeyset;
    await sourceOutputCheck.skipSignedCounters(offerKeyset, {
      keysetId: offerKeyset.id,
      fromCounter: 29,
      lastSignedCounter: 29,
      nextCounter: 180,
    });
    expect(mocks.advanceCounterPastSignedOutputs).toHaveBeenCalledWith(
      expect.objectContaining({
        scopeId: mocks.scopeId,
        mintUrl: "https://mint.example",
        keyset: offerKeyset,
        fromCounter: 29,
        lastSignedCounter: 29,
        nextCounter: 180,
      }),
    );
  });

  it("checks the outputs of a sell before it reserves counters", async () => {
    await submitSellOrder("client-checked-sell");

    expect(mocks.reserveChecked).toHaveBeenCalledTimes(1);
    expect(mocks.reserveChecked.mock.calls[0]![0]).toMatchObject({
      mint: mocks.checkMint,
      preparation: expect.objectContaining({ side: "Sell" }),
    });
    expect(mocks.reserveChecked.mock.invocationCallOrder[0]!).toBeLessThan(
      mocks.prepareAndSubmit.mock.invocationCallOrder[0]!,
    );
  });

  it.each([
    ["the mint check cannot finish", () => new CtfRangeOrderOutputCheckError("mint-check-failed")],
    [
      "the outputs stay signed after bounded checks",
      () => new CtfRangeOrderOutputCheckError("attempts-exhausted"),
    ],
  ])("refuses the order before any mint request when %s", async (_name, failure) => {
    mocks.reserveChecked.mockRejectedValueOnce(failure());

    await expect(submitRangeOrder("client-unchecked")).rejects.toMatchObject({
      code: "source-preparation-failed",
      message:
        "The wallet could not finish preparing this order. No order was submitted. Please try again.",
    });
    expect(mocks.prepareAndSubmit).not.toHaveBeenCalled();
    // Nothing was reserved, so no durable order alert is written.
    expect(mocks.recordMessage).not.toHaveBeenCalled();
  });

  it("keeps a counter store error of the checked reservation", async () => {
    const refused = new Error("wallet counter recovery is incomplete");
    mocks.reserveChecked.mockRejectedValueOnce(refused);

    await expect(submitRangeOrder("client-store-refused")).rejects.toBe(refused);
    expect(mocks.prepareAndSubmit).not.toHaveBeenCalled();
  });

  it.each([
    [11001, [["mint-refusal"]]],
    [11003, [["mint-refusal"]]],
    [11008, [["mint-refusal"]]],
    // Another refusal is no evidence of another client.
    [12002, []],
  ] as const)("after a mint refusal %s, reads the recovery index %j", async (code, reads) => {
    const refused = Object.assign(
      new BrowserCtfRangeOrderError("order-attempt-ended", "The mint refused this order."),
      { mintError: { code, detail: "refused" }, released: true },
    );
    mocks.prepareAndSubmit.mockRejectedValueOnce(refused);
    const read = vi.fn(async () => ({ status: "skipped" }) as never);
    const unregister = registerBrowserRecoveryIndex(mocks.scopeId, {
      read,
    } as unknown as BrowserRecoveryIndex);
    try {
      await expect(submitRangeOrder(`client-refused-${code}`)).rejects.toBe(refused);
    } finally {
      unregister();
    }

    // ADR-033: the index read finds a keyset that another client listed. No
    // probe runs above the cursors of the keysets in use.
    expect(read.mock.calls).toEqual(reads);
  });

  it("records no alert when an earlier sell of the market blocks a second sell", async () => {
    const blocked = new BrowserCtfRangeOrderError(
      "source-preparation-pending",
      "An earlier sell in this market is still preparing its funds. Wait until it finishes.",
    );
    mocks.readPreparation.mockResolvedValue({ revision: 1, lifecycleState: "terminal" });
    mocks.prepareAndSubmit.mockRejectedValueOnce(blocked);

    await expect(submitRangeOrder("client-second-sell")).rejects.toBe(blocked);

    // The refusal locked nothing. Its terminal journal needs no durable alert.
    expect(mocks.recordMessage).not.toHaveBeenCalled();
  });

  it("advances every output keyset past the mint for the coordinator", async () => {
    await submitRangeOrder("client-counter-wiring");
    const input = mocks.coordinatorInput as {
      recoverOutputCounters: (input: {
        mintUrl: string;
        keysets: readonly unknown[];
        fromCounters: Readonly<Record<string, number>>;
      }) => Promise<void>;
      recoverySchedule: unknown;
    };
    const preparation = preparationFor(sellRequest());

    // Only the offered keyset had a seed-derived output plan.
    await input.recoverOutputCounters({
      mintUrl: "https://mint.example",
      keysets: [preparation.offerKeyset, preparation.receiveKeyset],
      fromCounters: { [preparation.offerKeyset.id]: 3 },
    });

    expect(mocks.advanceCounterPastMint.mock.calls).toEqual([
      [
        {
          scopeId: mocks.scopeId,
          mintUrl: "https://mint.example",
          unit: "msat",
          keyset: preparation.offerKeyset,
          conditionalAsset: { conditionId: "11".repeat(32), outcomeCollection: "YES" },
          plannedFromCounter: 3,
        },
      ],
      [
        {
          scopeId: mocks.scopeId,
          mintUrl: "https://mint.example",
          unit: "msat",
          keyset: preparation.receiveKeyset,
        },
      ],
    ]);
    expect(input.recoverySchedule).toBeInstanceOf(BrowserCtfRangeRecoverySchedule);
  });

  it("recovers only the active preparation for one engine order", async () => {
    mocks.recoverClientOrder.mockResolvedValue({
      recoveredOperationIds: ["range-target"],
      pending: [{ operationId: "range-target", revision: 2, code: "recovery-pending" }],
      attention: [],
      refused: [],
    });

    await expect(
      recoverBrowserCtfRangeOrder({
        mnemonic:
          "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        mintUrls: ["https://mint.example"],
        clientOrderId: "client-target",
      }),
    ).resolves.toEqual({
      recovered: 1,
      pending: [{ operationId: "range-target", revision: 2, code: "recovery-pending" }],
    });
    expect(mocks.counterReady).not.toHaveBeenCalled();
    expect(mocks.recoverClientOrder).toHaveBeenCalledWith(
      expect.objectContaining({ clientOrderId: "client-target" }),
    );
    expect(mocks.recoverPage).not.toHaveBeenCalled();
    expect(mocks.recordMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        operationId: "range-target",
        revision: 2,
        code: "recovery-pending",
      }),
    );
  });
});

describe("previewBrowserCtfRangeOrderScore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.buildPreparation.mockImplementation(({ request }) => preparationFor(request));
    mocks.engine.getSettlementCapabilityAdmissionPolicy.mockResolvedValue({
      coordinatorPubkey: "11".repeat(32),
    });
    mocks.loadMintMetadata.mockResolvedValue({ maxOutputs: 256, observation: {} });
    // v1 = 1 + 7 + ceil(12/16) + ceil(12000/4096) = 12, so v2 = ceil(12/10) = 2.
    mocks.previewWorkFacts.mockReturnValue({
      inputCount: 7,
      manifestCount: 12,
      artifactByteCount: 12_000,
    });
  });

  it("charges the v2 tariff and starts no order", async () => {
    const preview = await previewBrowserCtfRangeOrderScore({
      market: market("condition-score"),
      ticket: {
        marketId: "condition-score-YES",
        request: {
          outcomeId: "YES",
          tokenSide: "Outcome",
          side: "Buy",
          price: 400,
          maxQuotePaymentSubunits: 400,
          minQuotePaymentSubunits: null,
          amountSubunits: 1_000,
          timeInForce: "FOK",
        },
      },
      mintUrl: "https://mint.example",
    });

    expect(preview).toEqual({ requiredScore: 2, deposit: 0 });
    expect(mocks.previewWorkFacts).toHaveBeenCalledWith(
      expect.objectContaining({ version: 2, side: "Buy", amountSubunits: 1_000 }),
    );
    expect(mocks.prepareAndSubmit).not.toHaveBeenCalled();
    expect(mocks.counterReady).not.toHaveBeenCalled();
  });

  it("estimates the most that a Buy can cost in fees without wallet funds", async () => {
    const estimate = await estimateBrowserCtfRangeOrderFees({
      market: market("condition-estimate"),
      ticket: {
        marketId: "condition-estimate-YES",
        request: {
          outcomeId: "YES",
          tokenSide: "Outcome",
          side: "Buy",
          price: 400,
          maxQuotePaymentSubunits: 400,
          minQuotePaymentSubunits: null,
          amountSubunits: 1_000,
          timeInForce: "FOK",
        },
      },
      mintUrl: "https://mint.example",
    });

    // 64 inputs at 1 ppk round up to 1 msat.
    expect(estimate).toMatchObject({
      settlementInputFeeSubunits: "1",
      sourcePreparationFeeSubunits: "1",
      consolidationFeeSubunits: "0",
      sourceMode: "wallet-send",
    });
    expect(mocks.counterReady).not.toHaveBeenCalled();
  });
});

function market(id = "condition-1"): MarketDetail {
  return {
    id,
    type: "yesno",
    baseAsset: "sat",
    divisibility: 1_000,
    outcomes: [
      { id: "yes-id", label: "YES", odds: 50 },
      { id: "no-id", label: "NO", odds: 50 },
    ],
  } as MarketDetail;
}

function sellRequest(): TradeTicket["request"] {
  return {
    outcomeId: "YES",
    tokenSide: "Outcome",
    side: "Sell",
    price: 400,
    maxQuotePaymentSubunits: null,
    minQuotePaymentSubunits: 400,
    amountSubunits: 1_000,
    timeInForce: "FOK",
  };
}

function sellTicket(conditionId = "condition-1"): TradeTicket {
  return { marketId: `${conditionId}-YES`, request: sellRequest() };
}

function submitSellOrder(
  clientOrderId: string,
  consentedFeeFacts: CtfRangeOrderFeeFacts = feeFacts("Sell"),
  conditionId = "condition-1",
) {
  return submitBrowserCtfRangeOrder({
    market: market(conditionId),
    ticket: sellTicket(conditionId),
    clientOrderId,
    mintUrl: "https://mint.example",
    mnemonic:
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
    consentedFeeFacts,
  });
}

function preparationFor(request: TradeTicket["request"]) {
  const regularKeyset = {
    id: "regular-keyset",
    canonicalMintUrl: "https://mint.example",
    unit: "msat" as const,
    active: true as const,
    inputFeePpk: 1,
    finalExpiry: null,
    keys: KEYSET_KEYS,
  };
  const offeredConditional = {
    id: "conditional-keyset",
    canonicalMintUrl: "https://mint.example",
    unit: "msat" as const,
    active: true as const,
    inputFeePpk: 1,
    finalExpiry: null,
    keys: KEYSET_KEYS,
    conditionId: "11".repeat(32),
    outcomeCollection: "YES",
    outcomeCollectionId: "22".repeat(32),
    registeredAt: 1,
  };
  const complementKeyset = {
    ...offeredConditional,
    id: "complement-keyset",
    outcomeCollection: "NO",
    outcomeCollectionId: "33".repeat(32),
  };
  return {
    version: 2 as const,
    operationId: "range-operation",
    sourceOperationId: "range-operation:source",
    authorizationId: "range-operation:authorization",
    mintUrl: "https://mint.example",
    conditionId: "11".repeat(32),
    coordinatorPublicKey: "44".repeat(32),
    side: request.side,
    priceNumerator: request.price,
    amountSubunits: request.amountSubunits,
    divisibility: 1_000,
    offerKeyset: request.side === "Sell" ? offeredConditional : regularKeyset,
    receiveKeyset: request.side === "Sell" ? regularKeyset : offeredConditional,
    complementKeyset,
    expiryObservation: {
      canonicalMintUrl: "https://mint.example",
      freshness: "fresh" as const,
      observedAt: 1,
      maxExpirySeconds: 1_000,
      conditionKeysetIds: ["conditional-keyset", "complement-keyset"],
      conditionalKeysets: [],
    },
    expiry: 300,
    maxPoolEntries: 64,
    maxInputs: 64,
    request,
  };
}

function scoreTopUpPrompt() {
  let notify!: () => void;
  let release!: () => void;
  const requested = new Promise<void>((resolve) => {
    notify = resolve;
  });
  const response = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    requested,
    release,
    show: () => {
      notify();
      return response;
    },
  };
}

function scoreOrderInput(
  onScoreTopUpRequired?: BrowserCtfRangeOrderSubmission["onScoreTopUpRequired"],
): BrowserCtfRangeOrderSubmission {
  return {
    market: market(),
    ticket: {
      marketId: "condition-1-YES",
      request: {
        outcomeId: "YES",
        tokenSide: "Outcome",
        side: "Buy",
        price: 400,
        maxQuotePaymentSubunits: 400,
        minQuotePaymentSubunits: null,
        amountSubunits: 1_000,
        timeInForce: "FOK",
      },
    },
    clientOrderId: "client-score-recovery-unavailable",
    mintUrl: "https://mint.example",
    mnemonic:
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
    consentedFeeFacts: feeFacts(),
    onScoreTopUpRequired,
  };
}

function submitRangeOrder(
  clientOrderId: string,
  consolidationFeeSubunits = 0,
  sourceFeeSubunits = "1",
  signal?: AbortSignal,
) {
  return submitBrowserCtfRangeOrder({
    ...(signal === undefined ? {} : { signal }),
    market: market(),
    ticket: {
      marketId: "condition-1-YES",
      request: {
        outcomeId: "YES",
        tokenSide: "Outcome",
        side: "Buy",
        price: 400,
        maxQuotePaymentSubunits: 400,
        minQuotePaymentSubunits: null,
        amountSubunits: 1_000,
        timeInForce: "FOK",
      },
    },
    clientOrderId,
    mintUrl: "https://mint.example",
    mnemonic:
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
    consentedFeeFacts: feeFacts("Buy", {
      source: sourceFeeSubunits,
      consolidation: String(consolidationFeeSubunits),
    }),
  });
}

function submitRangeOrderWithFacts(
  clientOrderId: string,
  consentedFeeFacts: ReturnType<typeof feeFacts>,
) {
  return submitBrowserCtfRangeOrder({
    market: market(),
    ticket: {
      marketId: "condition-1-YES",
      request: {
        outcomeId: "YES",
        tokenSide: "Outcome",
        side: "Buy",
        price: 400,
        maxQuotePaymentSubunits: 400,
        minQuotePaymentSubunits: null,
        amountSubunits: 1_000,
        timeInForce: "FOK",
      },
    },
    clientOrderId,
    mintUrl: "https://mint.example",
    mnemonic:
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
    consentedFeeFacts,
  });
}

function feeFacts(
  side: "Buy" | "Sell" = "Buy",
  overrides: {
    settlement?: string;
    source?: string;
    consolidation?: string;
    sourceMode?: "wallet-send" | "conditional-keyset-swap" | "mixed-source-ctf-convert";
    sourcePreparationAsset?: ReturnType<typeof preparationAssetForTest>;
    consolidationAsset?: ReturnType<typeof preparationAssetForTest>;
  } = {},
) {
  const sourceMode =
    overrides.sourceMode ?? (side === "Buy" ? "wallet-send" : "mixed-source-ctf-convert");
  const sourcePreparationAsset =
    overrides.sourcePreparationAsset ??
    (sourceMode === "conditional-keyset-swap"
      ? preparationAssetForTest("Sell")
      : { kind: "regular" as const, unit: "msat" as const });
  return {
    settlementInputFeeSubunits: overrides.settlement ?? "1",
    sourcePreparationFeeSubunits: overrides.source ?? "1",
    consolidationFeeSubunits: overrides.consolidation ?? "0",
    settlementAsset: { kind: "regular", unit: "msat" } as const,
    sourcePreparationAsset,
    consolidationAsset: overrides.consolidationAsset ?? preparationAssetForTest(side),
    sourceMode,
  };
}

function preparationAssetForTest(side: "Buy" | "Sell") {
  return side === "Buy"
    ? ({ kind: "regular", unit: "msat" } as const)
    : ({
        kind: "conditional",
        unit: "msat",
        conditionId: "11".repeat(32),
        outcomeCollection: "YES",
      } as const);
}

// The mocked consolidation rounds spend one 4-msat and one 2-msat proof. The
// 6-msat fragments make the shared planner require consolidation first.
function fragmentedRegularCandidatesWithRoundInputs() {
  return [
    { id: "regular-keyset", amount: 4, secret: "round-input-4", C: "C-round-4" },
    { id: "regular-keyset", amount: 2, secret: "round-input-2", C: "C-round-2" },
    ...fragmentedRegularCandidates(),
  ];
}

function fragmentedRegularCandidates() {
  return Array.from({ length: 80 }, (_, index) => ({
    id: "regular-keyset",
    amount: 6,
    secret: `fragment-${String(index).padStart(2, "0")}`,
    C: `C-${index}`,
  }));
}
