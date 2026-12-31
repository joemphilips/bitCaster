import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  classify: vi.fn(),
  prepareReceive: vi.fn(),
  bindReceive: vi.fn(),
  receive: vi.fn(),
  read: vi.fn(),
  prepareReclaim: vi.fn(),
  completeReclaim: vi.fn(),
  capture: vi.fn(),
  getWalletForUnit: vi.fn(),
  execute: vi.fn(),
  find: vi.fn(),
  recover: vi.fn(),
  wallet: { checkProofsStates: vi.fn(), getKeyset: vi.fn() },
}));

vi.mock("@bitcaster/client-sdk/durableOutgoingCashuTransfer", async (importOriginal) => ({
  ...(await importOriginal()),
  prepareDurableOutgoingCashuReclaim: mocks.prepareReclaim,
  completeDurableOutgoingCashuReclaim: mocks.completeReclaim,
}));

vi.mock("@/lib/cashu", () => ({
  captureBrowserMintPersistenceContext: mocks.capture,
  getWalletForUnit: (...args: unknown[]) => mocks.getWalletForUnit(...args),
  restoreExactMintOutputs: vi.fn(),
}));
vi.mock("@/lib/browserDurableOutgoingCashuTransfer", () => ({
  BEARER_WITHDRAWAL_TRANSFER_PREFIX: "bearer-withdrawal:",
  classifyBrowserDurableOutgoingBearerTransfer: async (...args: unknown[]) => ({
    transfer: await mocks.classify(...args),
    classification: { kind: "partial" },
  }),
  browserOutgoingCashuTransferRow: vi.fn((scopeId, transfer) => ({ scopeId, transfer })),
  executeBrowserDurableOutgoingCashuTransfer: mocks.execute,
  findBrowserDurableOutgoingBearerTransfer: mocks.find,
  readBrowserDurableOutgoingCashuTransfer: mocks.read,
  recoverBrowserDurableOutgoingCashuTransfer: mocks.recover,
}));
vi.mock("@/lib/browserDurableWalletReceive", () => ({
  abortPreparedBrowserDurableWalletReceive: vi.fn(),
  bindPreparedBrowserDurableWalletReceiveOperation: mocks.bindReceive,
  prepareBrowserDurableWalletReceiveOperation: mocks.prepareReceive,
  receiveBrowserDurableWalletToken: mocks.receive,
}));
vi.mock("@/stores/proof-db", () => ({ getBoundedCanonicalRegularProofs: vi.fn() }));
vi.mock("@/stores/wallet", () => ({ useWalletStore: { getState: () => ({ mints: [] }) } }));

import {
  executeBrowserBearerWithdrawal,
  reclaimBrowserBearerWithdrawal,
  resumeBrowserBearerWithdrawal,
} from "../browserBearerWithdrawal";
import { WalletUserError } from "../walletOperationError";

describe("browser bearer withdrawal reclaim", () => {
  afterEach(() => vi.restoreAllMocks());

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.find.mockResolvedValue(null);
    mocks.getWalletForUnit.mockResolvedValue(mocks.wallet);
    mocks.capture.mockReturnValue({
      scopeId: "scope",
      mnemonic: "test mnemonic",
      database: {} as never,
      seed: new Uint8Array(32),
      activeMintUrl: "https://mint.example",
      requireCapturedProfile: vi.fn(),
    });
    mocks.wallet.getKeyset.mockReturnValue({ id: `01${"11".repeat(32)}` });
    mocks.prepareReclaim.mockImplementation(({ transfer, reclaimId, walletReceiveOperation }) => ({
      ...transfer,
      deliveryState: "reclaim-prepared",
      reclaim: {
        reclaimId,
        proofs: transfer.token.unspentProofs,
        walletReceiveOperation,
      },
    }));
    mocks.completeReclaim.mockImplementation(({ transfer }) => ({
      ...transfer,
      deliveryState: "reclaimed",
    }));
    mocks.bindReceive.mockImplementation(async ({ operation, outgoingTransfer }) => {
      outgoingTransfer(operation);
      return operation;
    });
  });

  it("marks all SPENT terminal without preparing or receiving", async () => {
    mocks.wallet.checkProofsStates.mockResolvedValue(states("SPENT", "SPENT"));
    mocks.classify.mockResolvedValue({ ...transfer(), deliveryState: "bearer-spent" });
    await expect(
      reclaimBrowserBearerWithdrawal({ transfer: transfer() as never }),
    ).resolves.toMatchObject({
      deliveryState: "bearer-spent",
    });
    expect(mocks.prepareReceive).not.toHaveBeenCalled();
    expect(mocks.receive).not.toHaveBeenCalled();
  });

  it("refuses a new token while an earlier token of the mint is not redeemed", async () => {
    mocks.find.mockResolvedValue({ ...transfer(), deliveryState: "delivery-pending" });

    const refusal = await executeBrowserBearerWithdrawal({
      amountMsat: 1_000,
      mintUrl: "https://mint.example",
    }).catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(WalletUserError);
    expect((refusal as WalletUserError).messageKey).toBe("wallet.previousTokenPending");
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it("finishes an interrupted send before it resumes its token", async () => {
    const admitted = { ...transfer(), deliveryState: "delivery-pending" };
    mocks.find.mockResolvedValue(preparedSend());
    mocks.recover.mockResolvedValue(admitted);

    await expect(resumeBrowserBearerWithdrawal("https://mint.example")).resolves.toBe(admitted);
    expect(mocks.recover).toHaveBeenCalledWith(
      expect.objectContaining({ transferId: "bearer-withdrawal:interrupted" }),
    );
  });

  it("reports an unfinished earlier send when the mint does not complete it", async () => {
    mocks.find.mockResolvedValue(preparedSend());
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.recover.mockRejectedValue(new Error("private-marker"));

    const refusal = await resumeBrowserBearerWithdrawal("https://mint.example").catch(
      (error: unknown) => error,
    );

    expect(refusal).toBeInstanceOf(WalletUserError);
    expect((refusal as WalletUserError).messageKey).toBe("wallet.previousSendUnfinished");
    expect(warn.mock.calls.some((call) => call.length > 1)).toBe(false);
  });

  it("finishes an interrupted send instead of starting a second one", async () => {
    mocks.find.mockResolvedValue(preparedSend());
    mocks.recover.mockResolvedValue({ ...transfer(), deliveryState: "delivery-pending" });

    const refusal = await executeBrowserBearerWithdrawal({
      amountMsat: 1_000,
      mintUrl: "https://mint.example",
    }).catch((error: unknown) => error);

    expect((refusal as WalletUserError).messageKey).toBe("wallet.previousTokenPending");
    expect(mocks.recover).toHaveBeenCalledOnce();
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it("checks for a retained token again inside the wallet lock", async () => {
    // Another tab admits its token after the first check and before the lock.
    mocks.find
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ ...transfer(), deliveryState: "delivery-pending" });
    mocks.execute.mockImplementation(
      async (input: { prepareWalletSendOperation: () => Promise<unknown> }) =>
        input.prepareWalletSendOperation(),
    );

    const refusal = await executeBrowserBearerWithdrawal({
      amountMsat: 1_000,
      mintUrl: "https://mint.example",
    }).catch((error: unknown) => error);

    expect((refusal as WalletUserError).messageKey).toBe("wallet.previousTokenPending");
  });

  it("passes an msat bearer withdrawal through the required funded preflight seam", async () => {
    mocks.execute.mockResolvedValue({ transferId: "withdrawal" });

    await executeBrowserBearerWithdrawal({ amountMsat: 1_000, mintUrl: "https://mint.example" });

    expect(mocks.getWalletForUnit).toHaveBeenCalledWith("https://mint.example", "msat");
    expect(mocks.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        preflightFundedAsset: expect.any(Function),
        transfer: expect.objectContaining({ unit: "msat", requestedAmount: "1000" }),
      }),
    );
  });

  it("rejects a legacy sat bearer transfer before proof-state I/O", async () => {
    await expect(
      reclaimBrowserBearerWithdrawal({ transfer: { ...transfer(), unit: "sat" } as never }),
    ).rejects.toThrow("Bearer withdrawal requires an msat transfer");
    expect(mocks.wallet.checkProofsStates).not.toHaveBeenCalled();
  });

  it.each(["PENDING", "UNKNOWN", "MALFORMED"])(
    "retains authority for %s evidence without receiving",
    async (kind) => {
      mocks.wallet.checkProofsStates.mockResolvedValue(
        kind === "PENDING" ? states("PENDING", "SPENT") : [],
      );
      mocks.classify.mockResolvedValue({
        ...transfer(),
        token: { ...transfer().token, unspentProofs: null },
      });
      await reclaimBrowserBearerWithdrawal({ transfer: transfer() as never });
      expect(mocks.prepareReceive).not.toHaveBeenCalled();
      expect(mocks.receive).not.toHaveBeenCalled();
    },
  );

  it("keeps complete authority after a transport-indeterminate classification", async () => {
    mocks.wallet.checkProofsStates.mockRejectedValueOnce(new Error("transport failed"));
    await expect(reclaimBrowserBearerWithdrawal({ transfer: transfer() as never })).rejects.toThrow(
      "transport failed",
    );
    expect(mocks.classify).not.toHaveBeenCalled();
    expect(mocks.receive).not.toHaveBeenCalled();
  });

  it("journals an all-UNSPENT reclaim before it executes the exact receive operation", async () => {
    const current = transfer();
    const unspent = current.token.proofs;
    mocks.wallet.checkProofsStates.mockResolvedValue(states("UNSPENT"));
    mocks.classify.mockResolvedValue({
      ...current,
      token: { ...current.token, unspentProofs: unspent },
    });
    const operation = { operationId: "bearer-reclaim:1", preview: { fees: "1" } };
    mocks.prepareReceive.mockResolvedValue(operation);
    await expect(
      reclaimBrowserBearerWithdrawal({ transfer: current as never }),
    ).resolves.toMatchObject({ deliveryState: "reclaim-prepared" });
    expect(mocks.prepareReclaim).toHaveBeenCalledWith(
      expect.objectContaining({ walletReceiveOperation: operation }),
    );
    expect(mocks.bindReceive).toHaveBeenCalledWith(
      expect.objectContaining({ operation, outgoingTransfer: expect.anything() }),
    );
    expect(mocks.prepareReceive).toHaveBeenCalledWith(
      expect.objectContaining({ unit: "msat" }),
      expect.any(Function),
    );
    expect(mocks.receive).not.toHaveBeenCalled();
  });

  it("returns an existing reclaim transfer when the saved receive winner skips its callback", async () => {
    const current = transfer();
    const reclaimId = "bearer-reclaim:00000000-0000-4000-8000-000000000001";
    const operation = { operationId: reclaimId };
    const saved = {
      ...current,
      deliveryState: "reclaim-prepared",
      reclaim: {
        reclaimId,
        proofs: current.token.proofs,
        walletReceiveOperation: operation,
      },
    };
    vi.spyOn(crypto, "randomUUID").mockReturnValue("00000000-0000-4000-8000-000000000001");
    mocks.wallet.checkProofsStates.mockResolvedValue(states("UNSPENT"));
    mocks.classify.mockResolvedValue({
      ...current,
      token: { ...current.token, unspentProofs: current.token.proofs },
    });
    mocks.prepareReceive.mockResolvedValue(operation);
    mocks.bindReceive.mockImplementationOnce(async ({ operation: selected }) => selected);
    mocks.read.mockResolvedValueOnce(saved);

    await expect(
      reclaimBrowserBearerWithdrawal({ transfer: current as never }),
    ).resolves.toMatchObject({
      deliveryState: "reclaim-prepared",
      reclaim: { walletReceiveOperation: operation },
    });
    expect(mocks.bindReceive).toHaveBeenCalledOnce();
    expect(mocks.prepareReclaim).not.toHaveBeenCalled();
  });

  it("reclaims only the exact unspent subset after a mixed result", async () => {
    const current = transferWithTwoProofs();
    const unspent = [current.token.proofs[1]];
    mocks.wallet.checkProofsStates.mockResolvedValue(states("SPENT", "UNSPENT"));
    mocks.classify.mockResolvedValue({
      ...current,
      deliveryState: "bearer-partial",
      token: { ...current.token, unspentProofs: unspent },
    });
    await reclaimBrowserBearerWithdrawal({ transfer: current as never, wholeToken: true });
    expect(mocks.prepareReceive).not.toHaveBeenCalled();
    mocks.prepareReceive.mockResolvedValue({ operationId: "bearer-reclaim:partial" });
    await reclaimBrowserBearerWithdrawal({ transfer: current as never });

    expect(mocks.receive).not.toHaveBeenCalled();
    expect(mocks.prepareReclaim).toHaveBeenCalledWith(
      expect.objectContaining({
        transfer: expect.objectContaining({ deliveryState: "bearer-partial" }),
      }),
    );
  });

  it("reuses the persisted reclaim receive operation without NUT-07", async () => {
    const prepared = reclaimPreparedTransfer();
    mocks.prepareReceive.mockResolvedValue(prepared.reclaim!.walletReceiveOperation);
    mocks.receive.mockResolvedValue([{ id: `01${"11".repeat(32)}`, secret: "new", C: "C-new" }]);
    mocks.read.mockResolvedValue({ ...prepared, deliveryState: "reclaimed" });
    await reclaimBrowserBearerWithdrawal({ transfer: prepared as never });
    expect(mocks.wallet.checkProofsStates).not.toHaveBeenCalled();
    expect(mocks.receive).toHaveBeenCalledWith(
      expect.objectContaining({ skipBind: true, unit: "msat" }),
    );
  });
});

function states(...state: string[]) {
  return state.map((value, index) => ({ Y: `Y-${index}`, state: value }));
}

function transfer(): Record<string, any> {
  return {
    transferId: "withdrawal",
    mintUrl: "https://mint.example",
    unit: "msat",
    deliveryState: "delivery-pending",
    token: {
      encodedToken: "cashuB-original",
      proofs: [
        {
          id: `01${"11".repeat(32)}`,
          amount: "1000",
          secret: "one",
          C: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
          dleq: null,
        },
      ],
      unspentProofs: null,
    },
  };
}

function transferWithTwoProofs(): Record<string, any> {
  const current = transfer();
  return {
    ...current,
    token: {
      ...current.token,
      proofs: [
        ...current.token.proofs,
        {
          ...current.token.proofs[0],
          secret: "two",
          C: "02c6047f9441ed7d6d3045406e95c07cd85aecd1cbdc9c778e4b8cef3ca7abac09",
        },
      ],
    },
  };
}

function reclaimPreparedTransfer(): Record<string, any> {
  return {
    ...transfer(),
    deliveryState: "reclaim-prepared",
    reclaim: {
      reclaimId: "reclaim",
      proofs: [
        {
          id: `01${"11".repeat(32)}`,
          amount: "1000",
          secret: "one",
          C: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
          dleq: null,
        },
      ],
      walletReceiveOperation: { operationId: "reclaim" },
    },
  };
}

function preparedSend() {
  return {
    ...transfer(),
    transferId: "bearer-withdrawal:interrupted",
    deliveryState: "prepared",
    token: null,
  };
}
vi.mock("../browserCtfRangeOrderOutputCheck", () => ({
  browserSeedCounterRestoreClient: () => ({ restore: async () => ({ outputs: [] }) }),
}));
