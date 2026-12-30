// @vitest-environment node
import "fake-indexeddb/auto";
import { deriveConditionalKeysetId } from "@cashu/cashu-ts";
import { loadCtfRangeMintMetadata } from "@bitcaster/client-sdk/ctfRangeMintMetadata";
import { buildPersistedCtfRangeOrderPreparation } from "@bitcaster/client-sdk/ctfRangeOrderProtocol";
import { createCtfRangePreparationIntent } from "@bitcaster/client-sdk/ctfRangeOrderCounterPreparation";
import { usePendingTradesStore } from "@/stores/pendingTrades";
import { BrowserWalletCounterDexieStore } from "@/stores/browser-wallet-counter-db";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { ctfNumericConditionId } from "@bitcaster/client-sdk/ctfNumericCondition";
import {
  encodeCtfRangeOrderPreparationArtifact,
  encodeCtfRangeOrderFeeConsentArtifact,
  type CtfRangeOrderPreparationRecord,
} from "@bitcaster/client-sdk/ctfRangeOrderJournal";
import type { PreviewFokOrderRequest } from "@bitcaster/client-sdk/fokOrderPreview";
import { ParticipationScoreConsentChangedError } from "@bitcaster/client-sdk/participationScore";
import {
  NUMERIC_ORACLE_KEY,
  OTHER_NUMERIC_MARKET as wide,
  OTHER_HI_KEYSET_ID,
  NUMERIC_KEYSET_KEYS,
  numericMint,
  numericRegistration,
  conditionalKeysetRecord,
  pricedNumericPreview,
  refusedNumericPreview,
} from "../../../../bitcaster-client-sdk/test/support/numericMarketFixture";
import { mulberry32 } from "../../../../bitcaster-client-sdk/test/support/changedSample";
import { createTestLockManager } from "@/test/webLocks";
import { db, BitcasterDB, activateBrowserWalletDatabase } from "@/stores/proof-db";
import {
  browserRollStore,
  insertCtfRangePreparation,
  reserveRollOrder,
} from "@/stores/ctf-range-order-db";
import {
  browserWalletIdFromMnemonic,
  setActiveBrowserWalletProfile,
  requireActiveBrowserWalletScopeId,
} from "../browserWalletProfile";
import type { BrowserCtfRangeOrderSubmission } from "../browserCtfRangeOrderSubmission";
import { BrowserCtfRangeOrderError } from "../browserCtfRangeOrderCoordinator";
import {
  payRollFee,
  previewBrowserRoll,
  readBrowserRolls,
  runBrowserRoll,
} from "../browserNumericRoll";

const mock = vi.hoisted(() => ({
  wallet: { mnemonic: "test wallet", activeMintUrl: "https://mint.example/" },
  submit: vi.fn(),
  fees: vi.fn(),
  estimate: vi.fn(),
  result: vi.fn(),
  wake: vi.fn(),
  getParticipationScore: vi.fn().mockResolvedValue({ enabled: true, balance: 10000 }),
  pay: vi.fn(),
  queryMarkets: vi.fn(),
  previewNumericOrder: vi.fn(),
  held: vi.fn(),
}));
vi.mock("../bip39", () => ({
  toSeed: (words: string[]) => new Uint8Array(32).fill(words[0] === "test" ? 1 : 2),
}));
vi.mock("@/stores/wallet", () => ({ useWalletStore: { getState: () => mock.wallet } }));
vi.mock("../markets", () => ({ createAuthenticatedBrowserEngineClient: () => mock }));
vi.mock("../participationScorePayment", () => ({ ensureParticipationScoreForNextMatch: mock.pay }));
vi.mock("../canonicalSellHoldings", () => ({ readCanonicalMarketSellHoldings: mock.held }));
vi.mock("../browserCtfRangeOrderRecoveryWake", () => ({
  publishBrowserCtfRangeRecoveryWake: mock.wake,
}));
vi.mock("../browserCtfRangeOrderSubmission", () => ({
  previewBrowserCtfRangeOrderFees: mock.fees,
  estimateBrowserCtfRangeOrderFees: mock.estimate,
  submitBrowserCtfRangeOrder: mock.submit,
}));
vi.mock("../browserCtfRangeOrderCoordinator", async (original) => ({
  ...(await original<object>()),
  BrowserCtfRangeOrderError: class extends Error {
    constructor(
      readonly code: string,
      message: string,
    ) {
      super(message);
    }
  },
  readBrowserRangeResult: mock.result,
}));

const mint = "https://mint.example",
  face = 1_000_000;
const markets = [1, 2].map((i) => {
  const slot = i === 1 ? "w202703261500" : "w209203251500",
    oracleEventId = "usd1-" + slot + "-000001",
    oraclePubkey = NUMERIC_ORACLE_KEY;
  const numeric = {
    feed: "usd1",
    unit: wide.unit,
    slot,
    oracleEventId,
    oraclePubkey,
    precision: 0,
    lower: 0,
    upper: wide.hi_bound,
    generation: i,
    endsAt: i === 1 ? new Date(wide.end * 1000).toISOString() : "2092-03-25T15:00:00Z",
  };
  const conditionId = ctfNumericConditionId(
    { eventId: oracleEventId, oraclePublicKey: oraclePubkey },
    { loBound: 0, hiBound: wide.hi_bound, precision: 0 },
  );
  return {
    numeric,
    conditionId,
    divisibility: face,
    state: "open",
    outcomes: ["HI", "LO"],
    latestConfirmedTrades: [],
  };
});
const [source, target] = markets;
const route = source.conditionId + "-HI";
const asset = { kind: "regular", unit: "msat" } as const;
const fees = {
  sourceMode: "wallet-send",
  sourcePreparationAsset: asset,
  settlementAsset: asset,
  consolidationAsset: asset,
  sourcePreparationFeeSubunits: "7",
  settlementInputFeeSubunits: "8",
  consolidationFeeSubunits: "0",
} as const;
let scopeId: string, ended: boolean, held: number, limit: number;
type Answer = "filled" | "released" | "uncertain" | "refused" | "accepted" | "score";
let answers: Answer[];
const sent: string[] = [];
const released = new Set<string>();
// Simulate the order and custody answers.
// The roll, fee artifact, preparation journal and nested Dexie transaction are real.
const terminal = (id: string) =>
  db.ctfRangePreparations.update([scopeId, id], { lifecycleState: "terminal" });
const execute = async () => runBrowserRoll(await previewBrowserRoll(route));
const last = () => sent.at(-1)!;

async function submit(input: BrowserCtfRangeOrderSubmission) {
  const answer = answers.shift() ?? "filled";
  if (answer === "score") throw new ParticipationScoreConsentChangedError();
  const {
    ticket: { marketId, request },
    clientOrderId,
    roll,
  } = input;
  const rangeOperationId = crypto.randomUUID();
  const identity = {
    scopeId,
    rangeOperationId,
    clientOrderId,
    sourceOperationId: rangeOperationId + ":source",
    authorizationId: rangeOperationId + ":authorization",
    orderRouteId: marketId,
    normalizedMint: input.mintUrl,
    conditionId: input.market.id,
    unit: "msat" as const,
    tokenSide: request.tokenSide,
    side: request.side,
    priceSubunits: request.price,
    amountSubunits: request.amountSubunits,
    minimumFillAmountSubunits: request.amountSubunits,
    divisibility: face,
    authorizationExpiresAtUnixSeconds: 2000000000,
    preparationBytes: encodeCtfRangeOrderPreparationArtifact({ version: 1 }),
    feeConsentBytes: encodeCtfRangeOrderFeeConsentArtifact(input.consentedFeeFacts),
    createdAtMs: Date.now(),
  } as const;
  await reserveRollOrder(roll!.row, async () => ({
    record: await insertCtfRangePreparation(identity),
    replayed: false,
  }));
  sent.push(rangeOperationId);
  if (answer === "uncertain")
    throw new BrowserCtfRangeOrderError("order-submission-uncertain", "uncertain");
  const accepted = { orderId: "order-" + rangeOperationId };
  if (answer === "accepted") return accepted;
  if (answer !== "filled") released.add(rangeOperationId);
  await terminal(rangeOperationId);
  if (answer === "refused")
    throw new BrowserCtfRangeOrderError("order-submission-rejected", "refused");
  return accepted;
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.spyOn(Date, "now").mockReturnValue((wide.end - 1000) * 1000);
  vi.stubGlobal("navigator", { locks: createTestLockManager() });
  mock.wallet.activeMintUrl = mint + "/";
  setActiveBrowserWalletProfile(mock.wallet.mnemonic);
  scopeId = requireActiveBrowserWalletScopeId();
  activateBrowserWalletDatabase(scopeId);
  await db.open();
  sent.length = 0;
  released.clear();
  answers = [];
  ended = false;
  held = 5;
  limit = 3;
  mock.queryMarkets.mockImplementation(({ ids }) => ({
    markets: markets
      .filter((m) => ids.includes(m.conditionId))
      .map((m) => {
        const closed = ended && m === target;
        return {
          ...m,
          state: closed ? "closed" : "open",
          numericStatus: {
            index: null,
            end: null,
            resultValue: closed ? 100 : null,
            currentConditionId: target.conditionId,
          },
        };
      }),
  }));
  mock.held.mockImplementation(() => ({
    byOutcomeSetId: new Map([
      ["HI", { selectableSubunits: held * face + 999999, reservedSubunits: 2 * face }],
      ["LO", { selectableSubunits: 2 * face }],
    ]),
  }));
  mock.previewNumericOrder.mockImplementation(async (r: PreviewFokOrderRequest) => {
    if (r.faceAmountSubunits > limit * face) {
      const p = refusedNumericPreview("insufficient_liquidity", "numeric-position-limit");
      p.numeric.maxFaceAmountSubunits = limit * face;
      return p;
    }
    const p = pricedNumericPreview(r, 500000);
    Object.assign(p.numeric, { readingIndex: wide.hi_bound / 2, carryRatePpm: 0 });
    return p;
  });
  for (const fn of [mock.fees, mock.estimate])
    fn.mockImplementation(({ rollPlan }) => {
      rollPlan({ reservedFeeHeadroom: "5", inputAmount: "505013" });
      return fees;
    });
  mock.submit.mockImplementation(submit);
  mock.result.mockImplementation((record: CtfRangeOrderPreparationRecord) => {
    if (released.has(record.rangeOperationId)) return "released";
    const sale = record.side === "Sell";
    const gross = record.amountSubunits / 2;
    return {
      exact: true,
      operation: { inputs: [{ amount: sale ? record.amountSubunits : gross + 23 }] },
      result: {
        receive: [{ amount: sale ? gross - 3 : record.amountSubunits }],
        change: [{ amount: sale ? 0 : 20 }],
      },
    };
  });
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await db.delete();
});

const done = { status: "done", sold: 5, bought: 4, goal: 5, cash: 499960, canContinue: false };
function checkOrders() {
  expect(
    mock.submit.mock.calls.map(([{ ticket }]) => [
      ticket.request.side,
      ticket.request.amountSubunits / face,
    ]),
  ).toEqual([
    ["Sell", 3],
    ["Buy", 2],
    ["Sell", 2],
    ["Buy", 2],
  ]);
  expect(new Set(sent).size).toBe(4);
  expect(new Set(mock.submit.mock.calls.map(([input]) => input.clientOrderId)).size).toBe(4);
}

it("rolls in parts with exact cash, fresh limits and only selectable whole shares", async () => {
  const preview = await previewBrowserRoll(route);
  expect(preview.row).toMatchObject({ shares: 5, mint });
  expect(mock.estimate).toHaveBeenCalledOnce();
  expect(mock.queryMarkets).toHaveBeenCalledWith(
    expect.objectContaining({
      ids: [source.conditionId],
      state: "All",
    }),
  );
  const progress = vi.fn();
  const result = await runBrowserRoll(preview, progress);
  expect(result).toMatchObject(done);
  expect(progress).toHaveBeenCalledWith(expect.objectContaining({ status: "running" }));
  expect(await readBrowserRolls()).toEqual([result]);
  expect(mock.submit.mock.calls[0][0].roll).toMatchObject({
    retryReady: expect.any(Function),
    rollDeadline: expect.any(Number),
  });
  expect(mock.wake).toHaveBeenCalledWith({ scopeId });
  checkOrders();
});

it("registers each accepted order for the order hub and the history", async () => {
  usePendingTradesStore.setState({ byOrderId: {} });
  answers = ["filled", "refused"];
  expect(await execute()).toMatchObject({ status: "stopped", sold: 3, bought: 0 });
  expect(await execute()).toMatchObject(done);
  const accepted = mock.submit.mock.calls
    .map(([{ ticket, clientOrderId }], i) => ({
      orderId: "order-" + sent[i],
      walletId: browserWalletIdFromMnemonic(mock.wallet.mnemonic),
      marketId: ticket.marketId,
      clientOrderId,
      side: ticket.request.side,
      tokenSide: ticket.request.tokenSide,
      amountSubunits: ticket.request.amountSubunits,
      divisibility: face,
    }))
    .filter((_, i) => i !== 1);
  const registered = Object.values(usePendingTradesStore.getState().byOrderId);
  expect(accepted).toHaveLength(4);
  expect(registered).toHaveLength(4);
  expect(registered).toEqual(accepted.map((order) => expect.objectContaining(order)));
  expect(registered.every((order) => order.marketTitle?.endsWith(" 1x"))).toBe(true);
});

it.each(["before sale", "saved sale", "after answer", "before purchase", "in purchase"])(
  "continues once from %s",
  async (step) => {
    const controller = new AbortController();
    if (step === "saved sale") answers = ["uncertain"];
    if (step === "after answer") {
      answers = ["accepted"];
      mock.wake.mockImplementationOnce(() => controller.abort());
    }
    if (step === "in purchase") answers = ["filled", "uncertain"];
    const stopped = await runBrowserRoll(
      await previewBrowserRoll(route),
      (p) => {
        if (step === "before sale" || (step === "before purchase" && p.sold)) controller.abort();
      },
      controller.signal,
    );
    expect(stopped.status).toBe(
      ["before sale", "before purchase"].includes(step) ? "stopped" : "recovering",
    );
    expect(sent.length).toBe(step === "before sale" ? 0 : step === "in purchase" ? 2 : 1);
    db.close();
    await db.open();
    if (stopped.status === "recovering") {
      const count = sent.length;
      expect(await execute()).toMatchObject({ status: "recovering", canContinue: false });
      expect(sent).toHaveLength(count);
      await terminal(last());
    }
    expect((await readBrowserRolls())[0].canContinue).toBe(true);
    expect(await execute()).toMatchObject(done);
    checkOrders();
  },
);

it.each([
  ["released", "failed"],
  ["refused", "refused"],
] as const)("counts no fill for a %s sale", async (answer, stopReason) => {
  answers = [answer];
  expect(await execute()).toMatchObject({
    status: "stopped",
    stopReason,
    canContinue: true,
    sold: 0,
    cash: 0,
  });
  expect(sent).toHaveLength(1);
  expect(await execute()).toMatchObject(done);
});
it.each([
  ["settlement-capability-score-required", "score"],
  ["numeric-market-ended", "market"],
  ["numeric-near-bound", "refused"],
  ["order-submission-uncertain", "interrupted"],
] as const)("stops for the refusal %s", async (code, reason) => {
  mock.submit.mockRejectedValueOnce(new BrowserCtfRangeOrderError(code, "refusal"));
  expect((await execute()).stopReason).toBe(reason);
});
it("stops for Score before a purchase", async () => {
  answers = ["filled", "score"];
  expect(await execute()).toMatchObject({
    sold: 3,
    bought: 0,
    cash: 1499990,
    stopReason: "score",
    canContinue: true,
  });
  expect(sent).toHaveLength(1);
  expect(await execute()).toMatchObject(done);
});
it("does not cross wallet activations between orders", async () => {
  const preview = await previewBrowserRoll(route);
  const result = await runBrowserRoll(preview, (p) => {
    if (p.sold) setActiveBrowserWalletProfile("another wallet");
  });
  expect(sent).toHaveLength(1);
  expect(result.status).toBe("stopped");
  setActiveBrowserWalletProfile(mock.wallet.mnemonic);
  await expect(runBrowserRoll(preview)).rejects.toMatchObject({ reason: "interrupted" });
  expect(await execute()).toMatchObject(done);
});
it("stops when the target ends", async () => {
  mock.wake.mockImplementationOnce(() => {
    ended = true;
  });
  expect(await execute()).toMatchObject({
    sold: 3,
    bought: 0,
    stopReason: "market",
    canContinue: false,
  });
  expect(sent).toHaveLength(1);
});
it("serializes competing tabs and refuses stale previews", async () => {
  const [a, b] = await Promise.all([previewBrowserRoll(route), previewBrowserRoll(route)]);
  const results = await Promise.all([runBrowserRoll(a), runBrowserRoll(b)]);
  expect(results).toContainEqual(expect.objectContaining(done));
  expect(await runBrowserRoll(b)).toMatchObject(done);
  expect(await db.numericRolls.count()).toBe(1);
  checkOrders();
});

it("rolls back the preparation and counters when another tab wins the revision", async () => {
  answers = ["uncertain"];
  await execute();
  const stale = mock.submit.mock.calls[0][0].roll.row;
  const record = (await db.ctfRangePreparations.toArray())[0];
  const second = new BitcasterDB(db.name);
  try {
    await expect(
      reserveRollOrder(
        stale,
        () =>
          second.transaction(
            "rw",
            [second.ctfRangePreparations, second.walletCounterCursors],
            async () => {
              const other = { ...record, rangeOperationId: "second" };
              await second.ctfRangePreparations.add(other);
              await second.walletCounterCursors.add({ scopeId, keysetId: "keyset", next: 2 });
              return { record: other, replayed: false };
            },
          ),
        second,
      ),
    ).rejects.toThrow("Roll changed");
    expect(await db.ctfRangePreparations.toArray()).toEqual([record]);
    expect(await db.walletCounterCursors.count()).toBe(0);
    const [saved] = await db.numericRolls.toArray();
    expect(saved.orders).toEqual([{ kind: "sale", operationId: last() }]);
    expect(saved.revision).toBe(3);
    expect(saved.stopReason).toBe("interrupted");
    await expect(
      browserRollStore(second, mint).stop({ ...saved, shares: 8 }, "done"),
    ).rejects.toThrow("Roll changed");
    await expect(reserveRollOrder(saved, async () => ({ record, replayed: true }))).rejects.toThrow(
      "already prepared",
    );
  } finally {
    second.close();
  }
});

it("reads the newest first even with equal timestamps and isolates mints", async () => {
  const preview = await previewBrowserRoll(route);
  mock.wallet.activeMintUrl = "https://second.example";
  await expect(runBrowserRoll(preview)).rejects.toMatchObject({ reason: "interrupted" });
  mock.wallet.activeMintUrl = mint;
  const row = { ...preview.row, revision: 1 };
  const newest = { ...row, rollId: "next" };
  await db.numericRolls.bulkAdd([
    row,
    newest,
    { ...row, rollId: "foreign", mint: "https://second.example" },
  ]);
  expect((await readBrowserRolls()).map((p) => p.rollId)).toEqual(["next", row.rollId]);
  const store = browserRollStore(db, mint);
  await expect(store.stop(row, "failed")).rejects.toThrow("Roll changed");
  expect(await store.start(row, row)).toEqual({ current: newest });
  const finished = await store.stop(newest, "done");
  await expect(store.start(finished, finished)).rejects.toThrow("Roll changed");
});

it.each([
  { normalizedMint: "https://other.example" },
  { conditionId: target.conditionId, orderRouteId: target.conditionId + "-HI" },
  { orderRouteId: source.conditionId + "-LO" },
  { side: "Buy" },
  { tokenSide: "Complement" },
  { feeConsentBytes: null },
])("rejects a substituted preparation %j", async (change) => {
  answers = ["uncertain"];
  await execute();
  await db.ctfRangePreparations.update(
    [scopeId, last()],
    change as Partial<CtfRangeOrderPreparationRecord>,
  );
  await expect(readBrowserRolls()).rejects.toThrow("Wrong roll preparation");
});

it("requires exact FOK application after a terminal preparation", async () => {
  answers = ["uncertain"];
  await execute();
  expect(mock.result).not.toHaveBeenCalled();
  await terminal(last());
  mock.result.mockReturnValueOnce("pending");
  expect((await readBrowserRolls())[0].status).toBe("recovering");
  const settlement = mock.result.getMockImplementation()!;
  mock.result.mockImplementationOnce((record) => ({ ...settlement(record), exact: false }));
  await expect(readBrowserRolls()).rejects.toThrow("Incomplete roll settlement");
});

function nextWake() {
  return new Promise<void>((resolve) => {
    mock.wake.mockImplementationOnce(() => resolve());
  });
}

it("wakes on terminal writes from another tab just before sixty seconds", async () => {
  answers = ["accepted"];
  const second = new BitcasterDB(db.name);
  try {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const wake = nextWake();
    const run = execute();
    await wake;
    vi.advanceTimersByTime(59999);
    vi.useRealTimers();
    expect((await readBrowserRolls())[0].status).toBe("recovering");
    await second.ctfRangePreparations.update([scopeId, last()], { lifecycleState: "terminal" });
    expect(await run).toMatchObject(done);
    checkOrders();
  } finally {
    second.close();
  }
});

it("interrupts at sixty seconds without inferring a release", async () => {
  answers = ["accepted"];
  const wake = nextWake();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const run = execute();
  await wake;
  vi.advanceTimersByTime(60000);
  expect(await run).toMatchObject({ status: "recovering", canContinue: false });
  vi.useRealTimers();
  await terminal(last());
  expect((await readBrowserRolls())[0]).toMatchObject({
    stopReason: "interrupted",
    canContinue: true,
  });
  expect(await execute()).toMatchObject(done);
  checkOrders();
});

it("uses the selected LO holding and the estimated fee headroom before sale", async () => {
  expect((await previewBrowserRoll(source.conditionId + "-LO")).row.shares).toBe(2);
  mock.estimate.mockImplementationOnce(({ rollPlan }) => {
    rollPlan({ reservedFeeHeadroom: "5000000", inputAmount: "5505008" });
    return fees;
  });
  await expect(previewBrowserRoll(route)).rejects.toMatchObject({ reason: "too-small" });
});

it("stops for funding shortfalls", async () => {
  mock.fees.mockRejectedValueOnce(new BrowserCtfRangeOrderError("insufficient-funds", "funds"));
  await expect(previewBrowserRoll(route)).rejects.toMatchObject({ reason: "funds" });
  expect(sent).toEqual([]);
});

it("conserves shares and cash across random stops, late answers and releases", async () => {
  const random = mulberry32(2311);
  const sample: Answer[] = ["filled", "uncertain", "refused", "released", "score"];
  for (let i = 0; i < 24; i++) {
    await db.numericRolls.clear();
    await db.ctfRangePreparations.clear();
    held = 3 + Math.floor(random() * 9);
    limit = 2 + Math.floor(random() * 5);
    answers = Array.from({ length: 6 }, () => sample[Math.floor(random() * sample.length)]);
    const initial = await previewBrowserRoll(route);
    for (let attempt = 0; attempt < 24; attempt++) {
      const abort = new AbortController();
      const preview = attempt ? await previewBrowserRoll(route) : initial;
      const p = await runBrowserRoll(
        preview,
        () => {
          if (attempt < 6 && random() < 0.25) abort.abort();
        },
        abort.signal,
      );
      expect(p.sold).toBeLessThanOrEqual(held);
      expect(p.bought).toBeLessThanOrEqual(p.goal);
      expect(p.goal).toBe(p.sold);
      expect(p.cash).toBeGreaterThanOrEqual(0);
      if (p.status === "recovering") {
        if (random() < 0.5) released.add(last());
        await terminal(last());
      }
      if (p.status === "done") break;
    }
    const count = sent.length;
    expect(await runBrowserRoll(initial)).toMatchObject({ status: "done", canContinue: false });
    expect(sent).toHaveLength(count);
    const records = await db.ctfRangePreparations.toArray();
    let credit = 0,
      debit = 0;
    for (const record of records) {
      if (released.has(record.rangeOperationId)) continue;
      if (record.side === "Sell") credit += record.amountSubunits / 2 - 10;
      else debit += record.amountSubunits / 2 + 10;
    }
    expect(debit).toBeLessThanOrEqual(credit);
    expect((await readBrowserRolls())[0].cash).toBe(credit - debit);
  }
  expect(new Set(sent).size).toBe(sent.length);
  expect(new Set(mock.submit.mock.calls.map(([input]) => input.clientOrderId)).size).toBe(
    mock.submit.mock.calls.length,
  );
}, 60000);

it.each(["restart", "live tab"])("recovers a linked preparation after %s", async (mode) => {
  const real = await vi.importActual<typeof import("../browserCtfRangeOrderCoordinator")>(
    "../browserCtfRangeOrderCoordinator",
  );
  const { buildBrowserRangeOrderRequest } = await vi.importActual<
    typeof import("../browserCtfRangeOrderSubmission")
  >("../browserCtfRangeOrderSubmission");
  const id = source.conditionId;
  const seed = new Uint8Array(32).fill(1);
  const lo = conditionalKeysetRecord("", id, "LO");
  lo.id = deriveConditionalKeysetId({
    ...lo,
    keys: NUMERIC_KEYSET_KEYS,
    conditionId: id,
    outcomeCollectionId: lo.outcome_collection_id,
  });
  const mintFacts = await loadCtfRangeMintMetadata({
    mint: numericMint({
      condition: {
        condition_id: id,
        announcements: [wide.announcement],
        lo_bound: 0,
        hi_bound: wide.hi_bound,
        keysets: { HI: OTHER_HI_KEYSET_ID, LO: lo.id },
      },
      keysets: (all) => [...all, lo],
    }),
    mintUrl: mint,
    conditionId: id,
    observedAt: 20,
    allowInsecureLoopbackHttp: false,
  });
  const recover = async () => {
    const database = new BitcasterDB(db.name);
    try {
      const coordinator = new real.BrowserCtfRangeOrderCoordinator({
        database,
        wallet: vi.fn<() => never>(),
        engine: {} as never,
        sourceOutputCheck: { mint: vi.fn(), skipSignedCounters: vi.fn() },
      });
      return await coordinator.recoverPage({ seed, limit: 8 });
    } finally {
      database.close();
    }
  };
  let during;
  mock.submit.mockImplementationOnce(async (input: BrowserCtfRangeOrderSubmission) => {
    const request = buildBrowserRangeOrderRequest(input);
    const preparation = buildPersistedCtfRangeOrderPreparation({
      request,
      market: { ...numericRegistration(), ...source },
      mintFacts,
      coordinatorPublicKey: NUMERIC_ORACLE_KEY,
      authorizationLifetimeSeconds: 300,
      nowUnixSeconds: 20,
      randomId: () => crypto.randomUUID(),
    });
    const counter = new BrowserWalletCounterDexieStore({ database: db, scopeId });
    const context = { mintUrl: mint, unit: "msat" as const };
    for (const key of [preparation.offerKeyset, preparation.receiveKeyset])
      await counter.restoreInContext(context, key.id, 0, false, () => undefined);
    const feeConsentBytes = encodeCtfRangeOrderFeeConsentArtifact(fees);
    const args = { scopeId, request, consolidateProofs: false, feeConsentBytes };
    const { intent } = createCtfRangePreparationIntent(args);
    const counterStarts = { offer: 0, receive: 0 };
    const save = { context, preparation, intent, seed, createdAtMs: 1, counterStarts };
    await reserveRollOrder(input.roll!.row, () => counter.reserveCtfPreparationInContext(save));
    // This mock replaces the submission that holds the preparation lock.
    if (mode === "live tab") {
      during = await navigator.locks.request(
        real.orderPreparationLock(input.clientOrderId),
        recover,
      );
    }
    db.close();
    throw Error("tab closed");
  });
  await expect(execute()).rejects.toMatchObject({ name: "DatabaseClosedError" });
  await db.open();
  const [stopped] = await readBrowserRolls();
  expect(stopped.status).toBe("recovering");
  const operationId = stopped.orders[0].operationId;
  if (mode === "live tab")
    expect(during).toMatchObject({ pending: [{ operationId, code: "recovery-pending" }] });
  expect((await recover()).recoveredOperationIds).toEqual([operationId]);
  expect(await db.custodyReservations.count()).toBe(0);
  expect(await db.custodyOperations.count()).toBe(0);
  mock.result.mockImplementation(real.readBrowserRangeResult);
  const resumed = await previewBrowserRoll(route);
  expect(resumed.progress).toMatchObject({ rollId: stopped.rollId, canContinue: true, sold: 0 });
  expect(resumed.order?.ticket.request.side).toBe("Sell");
});

it("observes only saved moves and linked preparations", async () => {
  const { subscribeBrowserRolls } = await import("../browserNumericRoll");
  answers = ["uncertain"];
  await execute();
  const second = new BitcasterDB(db.name);
  onTestFinished(() => second.close());
  const notify = vi.fn();
  const stop = subscribeBrowserRolls(notify);
  onTestFinished(stop);
  const next = () => new Promise<void>((resolve) => notify.mockImplementationOnce(() => resolve()));
  await next();
  const [row] = await second.numericRolls.toArray();
  const [record] = await db.ctfRangePreparations.toArray();
  await Promise.all([next(), browserRollStore(second, mint).stop(row, "score")]);
  const terminal = { lifecycleState: "terminal" as const };
  await Promise.all([next(), second.ctfRangePreparations.update([scopeId, last()], terminal)]);
  const flush = () => new Promise<void>((r) => onTestFinished(subscribeBrowserRolls(r)));
  await second.ctfRangePreparations.add({ ...record, rangeOperationId: "other" });
  await flush();
  await second.ctfRangePreparations.update([scopeId, "other"], terminal);
  await flush();
  expect(notify).toHaveBeenCalledTimes(3);
  stop();
  await second.numericRolls.clear();
  await flush();
  expect(notify).toHaveBeenCalledTimes(3);
});

it("sells nothing before the user paid the first-trade fee", async () => {
  mock.getParticipationScore.mockResolvedValue({ enabled: true, balance: 20 });
  const preview = await previewBrowserRoll(route);
  expect(preview.progress.purchaseScore).toBe(120);
  const result = await runBrowserRoll(preview);
  expect(result).toMatchObject({ stopReason: "score", orders: [], purchaseScore: 120 });
  expect(sent).toHaveLength(0);
  expect(mock.pay).not.toHaveBeenCalled();
  mock.pay.mockResolvedValueOnce({ kind: "paid" });
  await payRollFee(preview);
  expect(mock.pay).toHaveBeenCalledWith({
    mintUrl: mint,
    requiredScore: 20,
    numeric: true,
    reviewedPurchaseScore: 120,
  });
  mock.pay.mockResolvedValueOnce({ kind: "needs-regular-top-up" });
  await expect(payRollFee(preview)).rejects.toMatchObject({ reason: "funds" });
});
