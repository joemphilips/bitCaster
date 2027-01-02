import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { Amount, OutputData } from "@cashu/cashu-ts";

const mocks = vi.hoisted(() => ({
  reclaim: vi.fn(),
  classifyBearer: vi.fn(),
  executeOutgoing: vi.fn(),
  getBoundedCanonicalRegularProofs: vi.fn(),
  getWalletForUnit: vi.fn(),
  classifyFundedPlan: vi.fn(),
  readOutgoing: vi.fn(),
  registerCondition: vi.fn(),
  restoreExactMintOutputs: vi.fn(),
  requireCapturedProfile: vi.fn(),
  counterSource: null as import("@cashu/cashu-ts").CounterSource | null,
  wallet: null as ReturnType<typeof registrationWallet> | null,
}));

vi.mock("@/lib/browserDurableOutgoingCashuTransfer", () => ({
  classifyBrowserDurableOutgoingBearerTransfer: async (...args: unknown[]) => ({
    transfer: await mocks.classifyBearer(...args),
  }),
  executeBrowserDurableOutgoingCashuTransfer: (...args: unknown[]) =>
    mocks.executeOutgoing(...args),
  readBrowserDurableOutgoingCashuTransfer: (...args: unknown[]) => mocks.readOutgoing(...args),
}));

vi.mock("@/lib/browserBearerWithdrawal", () => ({ reclaimBrowserBearerWithdrawal: mocks.reclaim }));

vi.mock("@/lib/browserFundedPlan", () => ({
  classifyBrowserFundedPlan: (...args: unknown[]) => mocks.classifyFundedPlan(...args),
}));

vi.mock("@/lib/cashu", () => ({
  captureBrowserMintPersistenceContext: () => ({
    database: {},
    mnemonic: "test mnemonic",
    scopeId: "scope-1",
    seed: new Uint8Array(64).fill(1),
    requireCapturedProfile: mocks.requireCapturedProfile,
  }),
  getWalletForUnit: (...args: unknown[]) => mocks.getWalletForUnit(...args),
  restoreExactMintOutputs: (...args: unknown[]) => mocks.restoreExactMintOutputs(...args),
}));

vi.mock("@/lib/markets", () => ({
  MintError: class MintError extends Error {
    constructor(
      public readonly code: number,
      public readonly detail: string,
    ) {
      super(detail);
      this.name = "MintError";
    }
  },
  registerCondition: (...args: unknown[]) => mocks.registerCondition(...args),
}));

vi.mock("@/stores/proof-db", () => ({
  db: {},
  getBoundedCanonicalRegularProofs: (...args: unknown[]) =>
    mocks.getBoundedCanonicalRegularProofs(...args),
}));

vi.mock("@/stores/browser-wallet-counter-db", () => ({
  BrowserWalletCounterDexieStore: class {
    async readSnapshotInContext(_context: unknown, keysetId: string) {
      return { keysetId, nextCounter: 0 };
    }
  },
}));

vi.mock("@/stores/wallet", () => ({
  createUncachedWalletForSeedUnit: async (input: {
    counterSource: import("@cashu/cashu-ts").CounterSource;
  }) => {
    mocks.counterSource = input.counterSource;
    return mocks.wallet;
  },
}));

const {
  registerConditionWithFee,
  registrationFeeForPolicy,
  prepareConditionRegistrationFee,
  deliverPreparedConditionRegistrationFee,
  deriveConditionRegistrationFeeOperationRef,
  confirmConditionRegistrationFee,
} = await import("../marketRegistrationFee");

const request = {
  tags: [["title", "Registration fee"]],
  announcementHex: "announcement",
  collateral: "msat",
};
const V2_KEYSET_ID = `01${"1".repeat(64)}`;
const WALLET_SEED = new Uint8Array(64).fill(1);

function registrationProof(secret = "registration-input-proof") {
  return {
    id: V2_KEYSET_ID,
    amount: 4,
    secret,
    C: `02${"2".repeat(64)}`,
    mintUrl: "https://mint.example.test",
    baseAsset: "sat" as const,
    unit: "msat" as const,
  };
}

function registrationWallet(keysetId = V2_KEYSET_ID) {
  return {
    checkProofsStates: vi.fn().mockResolvedValue([{ Y: "y-registration-fee", state: "SPENT" }]),
    getKeyset: vi.fn(() => ({ id: keysetId, verify: () => true })),
    prepareSwapToSend: vi.fn(async (amount, proofs, config) => {
      const counters = await mocks.counterSource?.reserve(keysetId, 2);
      const start = counters?.start ?? 0;
      config.onCountersReserved({ keysetId, start, count: 2, next: start + 2 });
      return {
        amount: Amount.from(amount),
        fees: Amount.zero(),
        keysetId,
        inputs: proofs,
        sendOutputs: [
          OutputData.createSingleDeterministicData(amount, WALLET_SEED, start, keysetId),
        ],
        keepOutputs: [
          OutputData.createSingleDeterministicData(1, WALLET_SEED, start + 1, keysetId),
        ],
        unselectedProofs: [],
      };
    }),
  };
}

function transfer(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 2,
    recipientSequence: null,
    transferId: "ctf-condition-registration:test",
    walletScopeId: "scope-1",
    mintUrl: "https://mint.example.test",
    unit: "msat",
    requestedAmount: "3",
    deliveryIntent: {
      policy: "bearer-spend-classification",
      tokenBytesLimit: 61_440,
      tokenProofLimit: 512,
    },
    deliveryState: "delivery-pending",
    token: {
      encodedToken: "cashuBtoken",
      sha256: "a".repeat(64),
      encodedLength: 11,
      proofs: [
        {
          id: `01${"a".repeat(64)}`,
          amount: "3",
          secret: "exact-registration-fee-proof",
          C: "02deadbeef",
          dleq: null,
          p2pkE: null,
          witness: null,
        },
      ],
      unspentProofs: null,
      custodyRevisions: [],
    },
    recipientReceipt: null,
    reclaim: null,
    recovery: { dueAtMs: 0, attemptCount: 0 },
    revision: 1,
    ...overrides,
  };
}

describe("registerConditionWithFee", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.counterSource = null;
    mocks.wallet = registrationWallet();
    mocks.getWalletForUnit.mockResolvedValue(mocks.wallet);
    mocks.readOutgoing.mockResolvedValue(null);
    mocks.getBoundedCanonicalRegularProofs.mockResolvedValue([registrationProof()]);
    mocks.classifyFundedPlan.mockResolvedValue({
      kind: "ready",
      plan: { kind: "ready" },
    });
    mocks.executeOutgoing.mockImplementation(async ({ transfer: requested }) =>
      transfer({
        transferId: requested.transferId,
        mintUrl: requested.mintUrl,
        unit: requested.unit,
        requestedAmount: requested.requestedAmount,
      }),
    );
    mocks.classifyBearer.mockResolvedValue(transfer({ deliveryState: "bearer-spent" }));
    mocks.registerCondition.mockResolvedValue({
      condition_id: "cond-1",
      keysets: { Yes: "ks-yes", No: "ks-no" },
    });
  });

  afterEach(async () => {
    await i18n.changeLanguage("en");
  });

  it.each([
    [
      "en",
      "The mint's market creation fee is invalid. Supported fees range from 0.001 sats to 1,000 sats.",
    ],
    [
      "ja",
      "ミントのマーケット作成手数料が無効です。対応する手数料の範囲は 0.001 sats から 1,000 sats です。",
    ],
  ])("reports invalid fee bounds in sats before payment (%s)", async (language, expected) => {
    await i18n.changeLanguage(language);
    await expect(
      registerConditionWithFee({
        mintUrl: "https://mint.example.test",
        requiredFeeSubunits: 1_000_001,
        request,
      }),
    ).rejects.toThrow(expected);
    expect(mocks.getWalletForUnit).not.toHaveBeenCalled();
    expect(mocks.executeOutgoing).not.toHaveBeenCalled();
    expect(mocks.registerCondition).not.toHaveBeenCalled();
  });

  it("refuses a fee in a unit other than msat before it reads or sends funds", async () => {
    // The bearer reclaim of a fee token accepts only msat.
    await expect(
      prepareConditionRegistrationFee({
        mintUrl: "https://mint.example.test",
        requiredFeeSubunits: 3,
        request: { ...request, collateral: "sat" },
      }),
    ).rejects.toThrow("Condition registration fee unit 'sat' is not msat.");
    expect(mocks.readOutgoing).not.toHaveBeenCalled();
    expect(mocks.getWalletForUnit).not.toHaveBeenCalled();
    expect(mocks.executeOutgoing).not.toHaveBeenCalled();
  });

  it("charges one-vs-rest registration fees for every generated collection", () => {
    expect(
      registrationFeeForPolicy(
        ["A", "B", "C"],
        {
          defaultKeysetCreation: "one-vs-rest",
          registrationFees: [
            {
              unit: "msat",
              registrationFeeBase: 10000,
              registrationFeePerKeyset: 10000,
            },
          ],
        },
        "msat",
      ),
    ).toBe(70000);
  });

  it("submits an exact durable registration-fee token without legacy change outputs", async () => {
    await expect(
      registerConditionWithFee({
        mintUrl: "https://mint.example.test",
        requiredFeeSubunits: 3,
        request,
      }),
    ).resolves.toMatchObject({ condition_id: "cond-1" });

    const outgoing = mocks.executeOutgoing.mock.calls[0]![0];
    expect(outgoing).toMatchObject({
      reuseTransferId: true,
      transfer: {
        mintUrl: "https://mint.example.test",
        unit: "msat",
        requestedAmount: "3",
        deliveryIntent: {
          policy: "bearer-spend-classification",
          tokenBytesLimit: 61_440,
          tokenProofLimit: 512,
        },
      },
    });
    const submitted = mocks.registerCondition.mock.calls[0]![0];
    expect(submitted).toMatchObject(request);
    expect(submitted.fee).toHaveLength(1);
    expect(submitted.fee[0].secret).toBe("exact-registration-fee-proof");
    expect(String(submitted.fee[0].amount)).toBe("3");
    expect(submitted).not.toHaveProperty("outputs");
    expect(mocks.classifyBearer).toHaveBeenCalledWith(
      expect.objectContaining({
        transfer: expect.objectContaining({
          transferId: outgoing.transfer.transferId,
        }),
      }),
    );
  });

  it("reuses the exact durable transfer after a restart and does not select a fresh fee proof", async () => {
    const firstError = new Error("temporary registration failure");
    mocks.registerCondition.mockRejectedValueOnce(firstError).mockResolvedValueOnce({
      condition_id: "cond-1",
      keysets: { Yes: "ks-yes", No: "ks-no" },
    });

    await expect(
      registerConditionWithFee({
        mintUrl: "https://mint.example.test",
        requiredFeeSubunits: 3,
        request,
      }),
    ).rejects.toBe(firstError);
    await expect(
      registerConditionWithFee({
        mintUrl: "https://mint.example.test",
        requiredFeeSubunits: 3,
        request,
      }),
    ).resolves.toMatchObject({ condition_id: "cond-1" });

    const [first, second] = mocks.executeOutgoing.mock.calls.map(([input]) => input);
    expect(second.transfer.transferId).toBe(first.transfer.transferId);
    expect(second.transfer.requestedAmount).toBe("3");
    expect(mocks.getBoundedCanonicalRegularProofs).not.toHaveBeenCalled();
  });

  it("runs targeted preflight recovery and reloads canonical candidates for the final locked plan", async () => {
    await registerConditionWithFee({
      mintUrl: "https://mint.example.test",
      requiredFeeSubunits: 3,
      request,
    });

    const outgoing = mocks.executeOutgoing.mock.calls[0]![0];
    await outgoing.preflightFundedAsset();
    const recovery = mocks.classifyFundedPlan.mock.calls[0]![0];
    await expect(recovery.loadPlan()).resolves.toEqual({ kind: "ready" });
    expect(mocks.getBoundedCanonicalRegularProofs).toHaveBeenCalledWith(
      "https://mint.example.test",
      {
        unit: "msat",
        scopeId: "scope-1",
      },
    );

    const operation = await outgoing.prepareWalletSendOperation();
    expect(mocks.getBoundedCanonicalRegularProofs).toHaveBeenCalledTimes(2);
    expect(mocks.wallet?.prepareSwapToSend).toHaveBeenCalledWith(
      3,
      [expect.objectContaining({ secret: "registration-input-proof" })],
      expect.objectContaining({ includeFees: false, keysetId: V2_KEYSET_ID }),
      {
        send: { type: "deterministic", counter: 0 },
        keep: { type: "deterministic", counter: 0 },
      },
    );
    expect(operation.operationId).toBe(outgoing.transfer.transferId);
    expect(outgoing.keepProofDerivationLocators).toEqual([
      { schemaVersion: 1, kind: "nut13", keysetId: V2_KEYSET_ID, counter: 1 },
    ]);
  });

  it("maps targeted recovery outcomes and rejects non-V2 send keysets", async () => {
    await registerConditionWithFee({
      mintUrl: "https://mint.example.test",
      requiredFeeSubunits: 3,
      request,
    });
    const outgoing = mocks.executeOutgoing.mock.calls[0]![0];

    mocks.classifyFundedPlan.mockResolvedValueOnce({ kind: "unavailable" });
    await expect(outgoing.preflightFundedAsset()).rejects.toThrow(
      "Not enough regular msat proofs are available for the 3 msat condition registration fee.",
    );

    mocks.wallet = registrationWallet("00legacy");
    mocks.getWalletForUnit.mockResolvedValue(mocks.wallet);
    await registerConditionWithFee({
      mintUrl: "https://mint.example.test",
      requiredFeeSubunits: 3,
      request: { ...request, announcementHex: "non-v2-announcement" },
    });
    const nonV2Outgoing = mocks.executeOutgoing.mock.calls[1]![0];
    await expect(nonV2Outgoing.prepareWalletSendOperation()).rejects.toThrow(
      "Condition registration fee requires a canonical V2 keyset",
    );
  });

  it("restores persisted exact outputs in keep then send order and rejects incomplete restores", async () => {
    await registerConditionWithFee({
      mintUrl: "https://mint.example.test",
      requiredFeeSubunits: 3,
      request,
    });
    const outgoing = mocks.executeOutgoing.mock.calls[0]![0];
    const restore = {
      mintUrl: "https://mint.example.test",
      unit: "msat",
      outputs: {
        keep: [{ blindedMessage: { amount: "1", id: "keep", B_: "keep-B" } }],
        send: [{ blindedMessage: { amount: "3", id: "send", B_: "send-B" } }],
      },
    };
    mocks.restoreExactMintOutputs.mockResolvedValueOnce(["restored-keep", "restored-send"]);
    await expect(outgoing.restoreExactOutputs(restore)).resolves.toEqual({
      keep: ["restored-keep"],
      send: ["restored-send"],
    });
    expect(mocks.restoreExactMintOutputs).toHaveBeenCalledWith(expect.anything(), {
      mintUrl: "https://mint.example.test",
      unit: "msat",
      outputs: [restore.outputs.keep[0], restore.outputs.send[0]],
    });

    mocks.restoreExactMintOutputs.mockResolvedValueOnce(["only-one"]);
    await expect(outgoing.restoreExactOutputs(restore)).rejects.toThrow(
      "Condition registration fee restored output set is incomplete",
    );
  });

  it("keeps the refusal code and hides the mint body for reconciliation", async () => {
    const { MintError } = await import("@/lib/markets");
    mocks.registerCondition.mockRejectedValue(new MintError(13044, "private"));
    mocks.classifyBearer.mockResolvedValue(transfer());
    const input = { mintUrl: "https://mint.example.test", requiredFeeSubunits: 3, request };
    const prepared = await prepareConditionRegistrationFee(input);
    await expect(deliverPreparedConditionRegistrationFee(prepared, input)).rejects.toMatchObject({
      code: 13044,
      message: expect.not.stringContaining("private"),
    });
  });

  it("continues a bound return and never sends the reclaimed attempt again", async () => {
    const operationRef = await deriveConditionRegistrationFeeOperationRef(request, 3);
    const input = {
      mintUrl: "https://mint.example.test",
      requiredFeeSubunits: 3,
      request,
      operationRef,
    };
    const transferId = operationRef + ":attempt-1";
    let saved = transfer({ transferId, deliveryState: "reclaim-prepared" });
    mocks.readOutgoing.mockImplementation(async ({ transferId }) =>
      transferId === operationRef ? transfer({ deliveryState: "refused" }) : saved,
    );
    mocks.reclaim.mockImplementationOnce(async () => {
      saved = { ...saved, deliveryState: "reclaimed" };
      throw Error("lost answer");
    });
    await expect(prepareConditionRegistrationFee(input)).rejects.toThrow("lost answer");
    const { RegistrationFeeReturned } = await import("../marketRegistrationFee");
    await expect(prepareConditionRegistrationFee(input)).rejects.toBeInstanceOf(
      RegistrationFeeReturned,
    );
    expect(mocks.reclaim).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ transfer: expect.objectContaining({ transferId }) }),
    );
    expect(mocks.executeOutgoing).not.toHaveBeenCalled();
    expect(mocks.registerCondition).not.toHaveBeenCalled();
  });

  it("keeps the exact durable token after an unspent registration-fee failure", async () => {
    const { MintError } = await import("@/lib/markets");
    mocks.registerCondition.mockRejectedValue(new MintError(13044, "Token already spent"));
    mocks.classifyBearer.mockResolvedValue(transfer({ deliveryState: "delivery-pending" }));
    // This state is not a text. The classification must see it as the mint sent it.
    const states = [{ Y: "y-registration-fee", state: ["SPENT"] }];
    mocks.wallet!.checkProofsStates.mockResolvedValue(states as never);

    await expect(
      registerConditionWithFee({
        mintUrl: "https://mint.example.test",
        requiredFeeSubunits: 3,
        request,
      }),
    ).rejects.toThrow("Registration fee was missing or insufficient.");

    expect(mocks.classifyBearer.mock.calls).toEqual([[expect.objectContaining({ states })]]);
    expect(mocks.registerCondition).toHaveBeenCalledOnce();
  });

  it("recovers a lost successful registration response from the exact spent token", async () => {
    const { MintError } = await import("@/lib/markets");
    mocks.registerCondition
      .mockRejectedValueOnce(new MintError(13044, "Token already spent"))
      .mockResolvedValueOnce({
        condition_id: "cond-1",
        keysets: { Yes: "ks-yes", No: "ks-no" },
      });
    mocks.classifyBearer.mockResolvedValue(transfer({ deliveryState: "bearer-spent" }));

    await expect(
      registerConditionWithFee({
        mintUrl: "https://mint.example.test",
        requiredFeeSubunits: 3,
        request,
      }),
    ).resolves.toMatchObject({ condition_id: "cond-1" });

    expect(mocks.registerCondition.mock.calls).toHaveLength(2);
    expect(mocks.registerCondition.mock.calls[1]![0]).toEqual(request);
    expect(mocks.classifyBearer).toHaveBeenCalledOnce();
  });

  it("pays the fee with a new transfer after the mint refused the first one (ADR-036)", async () => {
    const operationRef = await deriveConditionRegistrationFeeOperationRef(request, 3);
    const input = { mintUrl: "https://mint.example.test", request, requiredFeeSubunits: 3 };
    const stored = new Map<string, unknown>();
    mocks.readOutgoing.mockImplementation(async ({ transferId }) => stored.get(transferId) ?? null);
    mocks.executeOutgoing.mockImplementationOnce(async ({ transfer: requested }) => {
      const refused = transfer({ transferId: requested.transferId, deliveryState: "refused" });
      stored.set(requested.transferId, { ...refused, token: null });
      return stored.get(requested.transferId);
    });

    // The refused transfer holds no token, and its inputs are back in the wallet.
    await expect(prepareConditionRegistrationFee({ ...input, operationRef })).rejects.toThrow(
      i18n.t("wallet.usedInAnotherBrowser"),
    );
    const retried = await prepareConditionRegistrationFee({ ...input, operationRef });
    const [first, second] = mocks.executeOutgoing.mock.calls.map(([call]) => call.transfer);
    expect(first.transferId).toBe(operationRef);
    expect(second.transferId).not.toBe(operationRef);
    await expect(deliverPreparedConditionRegistrationFee(retried, input)).resolves.toMatchObject({
      condition_id: "cond-1",
    });
    // Reconciliation reads the new transfer, not the refused one.
    stored.set(
      second.transferId,
      transfer({ transferId: second.transferId, deliveryState: "bearer-spent" }),
    );
    mocks.classifyBearer.mockClear();
    await confirmConditionRegistrationFee({ ...input, operationRef });
    expect(mocks.classifyBearer).not.toHaveBeenCalled();
  });

  it("retries a persisted terminal registration without constructing a mint wallet", async () => {
    mocks.readOutgoing.mockImplementation(({ transferId }) =>
      Promise.resolve(transfer({ transferId, deliveryState: "bearer-spent" })),
    );

    await expect(
      registerConditionWithFee({
        mintUrl: "https://mint.example.test",
        requiredFeeSubunits: 3,
        request,
      }),
    ).resolves.toMatchObject({ condition_id: "cond-1" });

    expect(mocks.readOutgoing).toHaveBeenCalledOnce();
    expect(mocks.getWalletForUnit).not.toHaveBeenCalled();
    expect(mocks.executeOutgoing).not.toHaveBeenCalled();
    expect(mocks.registerCondition).toHaveBeenCalledWith(request, {
      mintUrl: "https://mint.example.test",
    });
  });

  it("retains the same exact fee operation before separate registration delivery", async () => {
    const mintUrl = "https://mint.example.test";
    const operationRef = await deriveConditionRegistrationFeeOperationRef(request, 3);
    const input = { mintUrl, request, requiredFeeSubunits: 3, operationRef };
    const prepared = await prepareConditionRegistrationFee(input);
    expect(mocks.registerCondition).not.toHaveBeenCalled();
    expect(mocks.executeOutgoing.mock.calls[0][0].transfer.transferId).toBe(operationRef);
    await deliverPreparedConditionRegistrationFee(prepared, input);
    expect(mocks.registerCondition.mock.calls[0][0].fee[0].secret).toBe(
      transfer().token!.proofs[0].secret,
    );
    expect(mocks.registerCondition.mock.calls[0][1]).toEqual({ mintUrl });
    await expect(
      deliverPreparedConditionRegistrationFee(prepared, {
        ...input,
        mintUrl: "https://different-mint.example",
      }),
    ).rejects.toThrow("conflicts");
    await expect(
      deliverPreparedConditionRegistrationFee(prepared, {
        ...input,
        request: { ...request, tags: [["title", "Changed"]] },
      }),
    ).rejects.toThrow("conflicts");
    expect(mocks.registerCondition).toHaveBeenCalledOnce();
    await expect(
      prepareConditionRegistrationFee({ ...input, operationRef: "changed" }),
    ).rejects.toThrow("conflicts");
    expect(mocks.executeOutgoing).toHaveBeenCalledOnce();
  });

  it("reconciles the retained spent operation without preparing a replacement", async () => {
    const operationRef = await deriveConditionRegistrationFeeOperationRef(request, 3);
    mocks.readOutgoing.mockResolvedValue(
      transfer({ transferId: operationRef, deliveryState: "bearer-spent" }),
    );
    await confirmConditionRegistrationFee({
      mintUrl: "https://mint.example.test",
      request,
      requiredFeeSubunits: 3,
      operationRef,
    });
    expect(mocks.executeOutgoing).not.toHaveBeenCalled();
    expect(mocks.getWalletForUnit).not.toHaveBeenCalled();
    expect(mocks.registerCondition).not.toHaveBeenCalled();
  });

  it("passes the durable coordinator callbacks without a parallel registration-fee state machine", async () => {
    await registerConditionWithFee({
      mintUrl: "https://mint.example.test",
      requiredFeeSubunits: 3,
      request,
    });

    const outgoing = mocks.executeOutgoing.mock.calls[0]![0];
    expect(outgoing.preflightFundedAsset).toEqual(expect.any(Function));
    expect(outgoing.prepareWalletSendOperation).toEqual(expect.any(Function));
    expect(outgoing.keepProofDerivationLocators).toEqual([]);
    expect(mocks.executeOutgoing).toHaveBeenCalledOnce();
  });
});
vi.mock("../browserCtfRangeOrderOutputCheck", () => ({
  browserSeedCounterRestoreClient: () => ({ restore: async () => ({ outputs: [] }) }),
}));
