// @vitest-environment node
import { expect, it, vi } from "vitest";
import {
  numericMint,
  numericRegistration,
  numericPreviewRequest,
  pricedNumericPreview,
  NUMERIC_D,
  NUMERIC_CONDITION_ID as id,
  NUMERIC_MINT_URL as mintUrl,
  LO_KEYSET_ID,
  REGULAR_KEYSET_ID,
} from "../../../../bitcaster-client-sdk/test/support/numericMarketFixture";
import * as orders from "../browserCtfRangeOrderSubmission";
import { loadMarketCatalogue } from "../marketCatalogueBatches";
import { createTestLockManager } from "@/test/webLocks";

const mocks = vi.hoisted(() => ({
  getMarketRegistration: vi.fn(),
  previewNumericOrder: vi.fn(),
  proofs: vi.fn(),
  mint: vi.fn(),
}));
vi.mock("../markets", () => ({
  createAuthenticatedBrowserEngineClient: () => ({
    ...mocks,
    getSettlementCapabilityAdmissionPolicy: async () => ({
      coordinatorPubkey: "f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9",
    }),
  }),
}));
vi.mock("../nostr", async (original) => ({
  ...(await original<object>()),
  getNdk: () => ({ signer: {} }),
}));
vi.mock("@cashu/cashu-ts", async (original) => ({
  ...(await original<object>()),
  Mint: class {
    constructor() {
      return mocks.mint();
    }
  },
}));
vi.mock("@/stores/proof-db", async (original) => ({
  ...(await original<object>()),
  getBoundedCanonicalRangeProofsForKeyset: mocks.proofs,
}));
vi.mock("../browserWalletProfile", async (original) => ({
  ...(await original<object>()),
  activeBrowserWalletScopeId: () => "scope",
}));

const registration = numericRegistration();
const market = { id, type: "numeric", baseAsset: "sat", divisibility: NUMERIC_D } as const;
mocks.getMarketRegistration.mockResolvedValue(registration);
mocks.previewNumericOrder.mockImplementation((request) => pricedNumericPreview(request, 500000));

it("prices whole numeric orders on the selected side and keeps explicit limits", async () => {
  for (const side of ["Buy", "Sell"] as const)
    for (const outcome of ["HI", "LO"] as const)
      for (const shares of [1, 2, 7, 40]) {
        const size = shares * NUMERIC_D;
        const buy = side === "Buy";
        const price = buy ? 505000 : 495000;
        const { ticket } = await orders.previewBrowserNumericOrder(market, outcome, side, size);
        const request = numericPreviewRequest({
          marketId: id + "-" + outcome,
          side,
          faceAmountSubunits: size,
          price: buy ? NUMERIC_D - 1 : 1,
        });
        expect(mocks.previewNumericOrder.mock.lastCall![0]).toEqual(request);
        expect(ticket?.request).toMatchObject({
          price,
          outcomeId: outcome,
          minimumFillAmountSubunits: size,
          [buy ? "maxQuotePaymentSubunits" : "minQuotePaymentSubunits"]: shares * price,
        });
        expect(
          (await orders.previewBrowserNumericOrder(market, outcome, side, size, 500001)).ticket
            ?.request.price,
        ).toBe(buy ? 500001 : undefined);
      }
});

it("checks changed mint facts and every fresh registration, including with cached mint data", async () => {
  const { ticket } = await orders.previewBrowserNumericOrder(market, "HI", "Buy", 2 * NUMERIC_D);
  const input = { market, ticket: ticket!, mintUrl };
  const estimate = (order = input) => orders.estimateBrowserCtfRangeOrderFees(order);
  mocks.mint.mockReturnValueOnce(numericMint({ condition: { precision: 1 } }));
  await expect(estimate()).rejects.toThrow();
  const mint = numericMint();
  const read = vi.spyOn(mint, "getCtfCondition");
  mocks.mint.mockReturnValue(mint);
  await estimate();
  const changed = { ...market, numeric: { ...registration.numeric, lower: 0 } };
  await expect(estimate({ ...input, market: changed })).rejects.toThrow(/disagrees/);
  const unbound = ["feed", "slot", "generation"];
  for (const field of Object.keys(registration.numeric).filter((k) => !unbound.includes(k))) {
    mocks.getMarketRegistration.mockResolvedValueOnce({
      ...registration,
      numeric: { ...registration.numeric, [field]: null },
    });
    await expect(estimate()).rejects.toThrow(/disagrees/);
  }
  expect(read).toHaveBeenCalledOnce();
  for (const change of [
    { minimumFillAmountSubunits: NUMERIC_D },
    { tokenSide: "Complement" as const },
  ]) {
    await expect(
      orders.estimateBrowserCtfRangeOrderFees({
        ...input,
        ticket: { ...ticket!, request: { ...ticket!.request, ...change } },
      }),
    ).rejects.toThrow(/fill completely/);
  }
  vi.stubGlobal("navigator", { locks: createTestLockManager() });
  for (const orderComment of [{ comment: {} }, { nostrNote: {} }, { nostrNoteDeletion: {} }]) {
    await expect(
      orders.submitBrowserCtfRangeOrder({ ...input, orderComment } as never),
    ).rejects.toMatchObject({ code: "order-invalid-comment" });
  }
  vi.unstubAllGlobals();
});
it("pays the preparation fee of a whole LO sale from sats", async () => {
  mocks.mint.mockReturnValue(numericMint());
  const { ticket } = await orders.previewBrowserNumericOrder(market, "LO", "Sell", NUMERIC_D);
  mocks.proofs.mockImplementation((_, { keysetId }) =>
    (keysetId === LO_KEYSET_ID
      ? [64, 512, 16384, 65536, 131072, 262144, 524288]
      : keysetId === REGULAR_KEYSET_ID
        ? [4]
        : []
    ).map((amount) => ({ id: keysetId, amount, secret: String(amount), C: "02" })),
  );
  const fees = await orders.previewBrowserCtfRangeOrderFees({ market, ticket: ticket!, mintUrl });
  expect(fees).toMatchObject({
    sourceMode: "mixed-source-ctf-convert",
    sourcePreparationAsset: { kind: "regular", unit: "msat" },
    sourcePreparationFeeSubunits: "1",
  });
});

it("drops a named numeric winner and keeps zero as a result", async () => {
  const row = {
    ...registration,
    state: "closed",
    latestConfirmedTrades: [],
    numericStatus: { index: null, resultValue: 0, currentConditionId: null, end: null },
  };
  let valid = true;
  const fetch = vi.fn(async (url: string) => {
    const market = valid ? row : { ...row, finalOutcome: "LO" };
    return Response.json({ markets: url.includes("numeric=include") ? [market] : [] });
  });
  vi.stubGlobal("fetch", fetch);
  try {
    const read = () => loadMarketCatalogue([id]);
    expect((await read()).get(id)).toEqual(row);
    expect(fetch.mock.calls[0][0]).toContain("numeric=include");
    valid = false;
    expect((await read()).size).toBe(0);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("rechecks the confirmed limit before locking anything", async () => {
  const review = await orders.previewBrowserNumericOrder(market, "LO", "Buy", NUMERIC_D);
  mocks.previewNumericOrder.mockImplementationOnce((r) => pricedNumericPreview(r, 505001));
  expect(await review.place!({} as never)).toMatchObject({
    order: null,
    preview: { worstPrice: 505001 },
  });
  expect(mocks.previewNumericOrder.mock.lastCall![0].price).toBe(505000);
});

it("locks nothing when the user leaves during the last quote", async () => {
  const review = await orders.previewBrowserNumericOrder(market, "LO", "Buy", NUMERIC_D);
  const controller = new AbortController();
  mocks.previewNumericOrder.mockImplementationOnce((r) => {
    controller.abort();
    return pricedNumericPreview(r, 505000);
  });
  const onQuoted = vi.fn();
  await expect(
    review.place!({ signal: controller.signal, onQuoted } as never),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(onQuoted).not.toHaveBeenCalled();
});
