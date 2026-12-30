// @vitest-environment node
// Keep Node's Uint8Array for custody rows, and a DOM for the wallet stores.
await vi.hoisted(async () => {
  const { indexedDB, IDBKeyRange } = await import("fake-indexeddb");
  // @ts-expect-error jsdom has no declarations in this workspace.
  const { JSDOM } = await import("jsdom");
  const { window } = new JSDOM("<body></body>", { url: "https://app.example/" });
  Object.assign(window, { indexedDB, IDBKeyRange });
  Object.assign(globalThis, {
    window,
    document: window.document,
    location: window.location,
    localStorage: window.localStorage,
    indexedDB,
    IDBKeyRange,
    CustomEvent: window.CustomEvent,
  });
});
import Dexie from "dexie";
import { Amount, getEncodedTokenV4, OutputData } from "@cashu/cashu-ts";
import { NDKPrivateKeySigner } from "@nostr-dev-kit/ndk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deriveMarketFundingProductBinding,
  type MarketFundingDeliveryInput,
} from "@bitcaster/client-sdk/marketFundingDelivery";
import { deriveDurableCustodyProofId } from "@bitcaster/client-sdk/durableCustody";
import {
  deriveDurableRecipientTupleFingerprint,
  type DurableRecipientDeliverySubmission,
} from "@bitcaster/client-sdk/durableRecipientDelivery";
import type { DurableOutgoingCashuTransfer } from "@bitcaster/client-sdk/durableOutgoingCashuTransfer";
import { accountKey, browserAccountRecords, storeBrowserAccount } from "@/test/secretWriterTabs";
import { installTestLockManager } from "@/test/webLocks";
import {
  FakeMint,
  MINT_URL,
  MNEMONIC,
  regularKeyset,
  scopeId,
  selectableHoldings,
} from "@/test/seedRestoreFakeMint";
import type { BrowserRefusedFunding } from "../browserRefusedFunding";

const signer = new NDKPrivateKeySigner(
  browserAccountRecords()["bitcaster-settings"].state.nsecSecret!,
);
vi.mock("@/lib/nostr", async (original) => ({
  ...(await original<typeof import("@/lib/nostr")>()),
  getNdk: () => ({ signer }),
}));

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
const scope = scopeId();
// One msat for each input, so the fee shows how many proofs come back.
const amounts = [1, 2, 4, 90, 900, 1000];
const withFee = regularKeyset(1, amounts, 1000);
let keyset = withFee;
const market = "a".repeat(64);
/** Three pieces of ecash go to the market. */
const PAID = 3000;

let answer: "pending" | "received" | "credited" | "refused" | "offline";
/** The payments that are credited, also while the other ones have another answer. */
const keepsCredit = new Set<string>();
/** The payments that reached the engine, by delivery ID. */
const submissions = new Map<string, DurableRecipientDeliverySubmission>();
const engineRequests: string[] = [];
let onEngine = () => {};
/** Runs before an answer of the engine arrives. */
let onAnswer: () => unknown = () => {};
let businessEventId = "event-1";
let mint: FakeMint;
let locks: ReturnType<typeof installTestLockManager>;
/** Runs around each mint request. It can throw, as a stop does, or give another answer. */
let onMint: (step: "before" | "after", path: string) => unknown = () => {};
const offline = () => {
  throw new TypeError("Failed to fetch");
};

async function engine(id: string, init?: RequestInit): Promise<Response> {
  engineRequests.push(`${init?.method ?? "GET"} ${id}`);
  onEngine();
  if (init?.method === "POST") submissions.set(id, JSON.parse(String(init.body)));
  if (answer === "offline") return offline();
  const submission = submissions.get(id);
  if (submission === undefined) return new Response(null, { status: 404 });
  const state = keepsCredit.has(id) ? "credited" : answer;
  if (state === "refused")
    return Response.json({ code: "market-funding-rejected" }, { status: 409 });
  const { token: _token, ...delivery } = submission;
  const received = {
    creditedAmount: delivery.requestedAmount,
    receiveFee: "0",
    creditVerification: "net-of-receive-fee",
    receiveOperationId: "receive-1",
    receivedAt: "2026-08-11T00:00:00.000Z",
  };
  const event = { businessEventId, businessEventAt: "2026-08-11T00:01:00.000Z" };
  const result = state === "credited" ? { ...received, ...event } : received;
  return Response.json({
    delivery,
    tupleFingerprint: deriveDurableRecipientTupleFingerprint(delivery),
    state,
    result: state === "pending" ? null : result,
  });
}

async function openTab() {
  vi.resetModules();
  const { useWalletStore } = await import("@/stores/wallet");
  const proofs = await import("@/stores/proof-db");
  await proofs.db.open();
  const transfers = await import("../browserDurableOutgoingCashuTransfer");
  const funding = await import("../browserMarketFundingDelivery");
  const refused = await import("../browserRefusedFunding");
  const cashu = await import("../cashu");
  return {
    db: proofs.db,
    wallet: useWalletStore,
    activate: (await import("../browserWalletProfile")).setActiveBrowserWalletProfile,
    context: cashu.captureBrowserMintPersistenceContext,
    transfers,
    custody: await import("@/stores/durable-custody-db"),
    bearer: await import("../browserBearerWithdrawal"),
    receives: await import("../browserDurableWalletReceive"),
    fund: (previous: string | null = null, amount = PAID, conditionId = market) =>
      funding.executeBrowserMarketFundingDelivery({
        ...payment(),
        conditionId,
        outcomeCount: 2,
        attempt: {
          kind: "begin",
          expectedPreviousTransferId: previous,
          newAttemptId: crypto.randomUUID(),
          requestedAmount: String(amount),
        },
      }),
    status: (transferId: string) =>
      funding.executeBrowserMarketFundingDelivery({
        ...payment(),
        attempt: { kind: "refresh", transferId },
      }),
    check: (signal = new AbortController().signal, account = accountKey) =>
      refused.checkOpenBrowserFundings(signer, account, signal),
    refusal: funding.readBrowserFundingRefusal,
    rows: refused.readBrowserRefusedFundings,
    takeBack: refused.takeBackBrowserRefusedFunding,
  };
}
type Tab = Awaited<ReturnType<typeof openTab>>;
let tab: Tab;
const tabs: Tab[] = [];
async function newTab() {
  const opened = await openTab();
  tabs.push(opened);
  return opened;
}
/** Close the page and open it again. All that is not in the store is gone. */
async function reload() {
  tab.db.close();
  tab = await newTab();
}

function payment(): Omit<MarketFundingDeliveryInput, "deliveryId" | "requestedAmount"> {
  return {
    accountSubject: accountKey,
    conditionId: market,
    mintUrl: MINT_URL,
    unit: "msat",
    divisibility: 1000,
  };
}

const stored = async (id: string) => (await tab.db.outgoingCashuTransfers.get([scope, id]))!;
const transferOf = async (id: string) => (await stored(id)).transfer;
const balance = async () =>
  (await selectableHoldings(tab.db)).reduce((sum, { amount }) => sum + amount, 0);
const swaps = () => mint.requestsTo("/v1/swap").length;

/** Put ordinary ecash into the wallet, as a received token. */
async function receive(amounts: readonly number[]) {
  const context = tab.context();
  const proofs = amounts.map((amount) => {
    const output = OutputData.createSingleRandomData(amount, keyset.id);
    const signature = mint.signBlinded(keyset, output.blindedMessage.B_, amount);
    return output.toProof({ ...signature, amount: Amount.from(amount) }, keyset as never);
  });
  await tab.receives.receiveBrowserDurableWalletToken({
    token: getEncodedTokenV4({ mint: MINT_URL, unit: "msat", proofs }),
    mintUrl: MINT_URL,
    unit: "msat",
    wallet: await tab.wallet.getState().getWalletForUnit(MINT_URL, "msat"),
    context,
  });
}

/** Start a wallet with ordinary ecash of one keyset. */
async function startWallet(next = withFee) {
  mint = new FakeMint(next, []);
  // The page stays open between two tests of one keyset. Only its database is new.
  tab = (keyset === next && tabs.at(-1)) || (await newTab());
  keyset = next;
  if (!tab.db.isOpen()) await tab.db.open();
  await tab.db.walletCounterAssociations.put({
    scopeId: scope,
    normalizedMint: MINT_URL,
    unit: "msat",
    keysetId: keyset.id,
    recoveryComplete: true,
  });
  await receive([1000, 1000, 1000, 1000]);
}

/** The mint starts a new keyset. The next page has no keys of the earlier one. */
async function rotate() {
  mint.retired.push(keyset);
  keyset = mint.regular = regularKeyset(2, amounts, 1000);
  await reload();
}

/** A status read whose answer arrives when the returned function runs. */
async function slowStatus(transferId: string) {
  let arrive = () => {};
  const way = new Promise<void>((resolve) => (arrive = resolve));
  onAnswer = vi.fn(() => way);
  const result = tab.status(transferId);
  await vi.waitFor(() => expect(onAnswer).toHaveBeenCalled(), 30_000);
  onAnswer = () => {};
  return () => {
    arrive();
    return result;
  };
}

async function refusedPayment(): Promise<BrowserRefusedFunding> {
  answer = "refused";
  expect((await tab.fund()).progress).toBe("rejected");
  const [row] = await tab.rows();
  return row!;
}

beforeEach(async () => {
  locks = installTestLockManager();
  answer = "pending";
  businessEventId = "event-1";
  submissions.clear();
  keepsCredit.clear();
  engineRequests.length = 0;
  onEngine = () => {};
  onMint = () => {};
  storeBrowserAccount({}, MINT_URL);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const delivery = /^\/api\/v1\/cashu-deliveries\/(.+)$/.exec(url.pathname);
    if (delivery) {
      const reply = await engine(delivery[1]!, init);
      await onAnswer();
      return reply;
    }
    if (url.origin !== MINT_URL) return mint.fetch(input, init);
    const early = await onMint("before", url.pathname);
    if (early instanceof Response) return early;
    const response = await mint.fetch(input, init);
    const other = await onMint("after", url.pathname);
    return other instanceof Response ? other : response;
  });
  await startWallet();
});

afterEach(async () => {
  locks.restore();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const { db } of tabs) db.close();
  await Dexie.delete(tab.db.name);
  localStorage.clear();
});

/** Write a payment as each part of the wallet does, through the rules of the store. */
const write = (transfer: DurableOutgoingCashuTransfer) =>
  tab.db.transaction("rw", tab.db.outgoingCashuTransfers, (transaction) =>
    tab.custody.persistBrowserOutgoingCashuTransferRewrite(
      tab.db,
      transaction,
      tab.transfers.browserOutgoingCashuTransferRow(scope, transfer),
    ),
  );
const proofsOf = (transfer: DurableOutgoingCashuTransfer) => transfer.token!.proofs;
const mark = (state: "SPENT" | "PENDING" | "UNSPENT", proofs: readonly { secret: string }[]) =>
  proofs.forEach(({ secret }) => mint.setSecretState(secret, state));
/** Each step changes the revision of the stored payment. The row keeps its amounts. */
async function expectShown({ amountMsat, mintFeeMsat }: BrowserRefusedFunding) {
  expect(await tab.rows()).toMatchObject([{ amountMsat, mintFeeMsat }]);
}
/** The whole wallet has what it had before the payment, less what the mint took. */
async function expectReturned(id: string, before: number, amountMsat: number) {
  expect((await transferOf(id)).deliveryState).toBe("reclaimed");
  expect(await balance()).toBe(before + amountMsat);
  expect(await tab.rows()).toEqual([]);
  // An open funding step can offer the next payment.
  expect(await tab.refusal(id)).toEqual({ transferId: id, closed: true });
}

describe("the refusal of a payment", () => {
  it("is stored once and shows what comes back after the mint fee", async () => {
    const row = await refusedPayment();
    const before = await stored(row.transferId);
    expect(row).toEqual({
      transferId: [...submissions.keys()][0],
      revision: before.transfer.revision,
      conditionId: market,
      amountMsat: 2997,
      mintFeeMsat: 3,
    });
    // The next look at the funding step needs no answer of the engine.
    engineRequests.length = 0;
    expect((await tab.status(row.transferId)).progress).toBe("rejected");
    expect(await stored(row.transferId)).toEqual(before);
    expect(engineRequests).toEqual([]);
  });

  it("does not hide the payment that another tab took back before the answer", async () => {
    const { transfer } = await tab.fund();
    answer = "refused";
    const arrive = await slowStatus(transfer.transferId);
    await tab.check();
    await tab.takeBack((await tab.rows())[0]!);
    const { progress, transfer: shown } = await arrive();
    expect(progress).toBe("rejected");
    expect(shown).toEqual(await transferOf(transfer.transferId));
    expect(shown.deliveryState).toBe("reclaimed");
  });

  it("is found without the funding step, and without a second payment", async () => {
    // Another product of the wallet has an open token too.
    await receive([1000]);
    await tab.bearer.executeBrowserBearerWithdrawal({ amountMsat: 1000, mintUrl: MINT_URL });
    const { transfer } = await tab.fund();
    expect(await tab.rows()).toEqual([]);
    expect(await tab.refusal(transfer.transferId)).toBeNull();
    const pending = { transferId: transfer.transferId, amountMsat: 2997, mintFeeMsat: 3 };
    await expect(tab.takeBack(pending)).rejects.toThrow();
    engineRequests.length = 0;
    await tab.check(undefined, "another account");
    expect(engineRequests).toEqual([]);
    await tab.check();
    expect(await tab.rows()).toEqual([]);
    answer = "refused";
    await tab.check();
    expect(await tab.rows()).toHaveLength(1);
    expect(await tab.refusal(transfer.transferId)).toMatchObject({ closed: false });
    // A stored refusal is final, so the next read does not ask again.
    await tab.check();
    expect(engineRequests).toEqual([`GET ${transfer.transferId}`, `GET ${transfer.transferId}`]);
  });

  it.each([
    { first: "refused", late: "credited" },
    { first: "credited", late: "refused" },
    { first: "received", late: "refused" },
  ] as const)("$first stays after a late $late answer", async ({ first, late }) => {
    const { transfer } = await tab.fund();
    answer = late;
    const arrive = await slowStatus(transfer.transferId);
    answer = first;
    await tab.check();
    const before = await stored(transfer.transferId);
    await expect(arrive()).rejects.toThrow(/integrity conflict|stale/);
    answer = late;
    // A stored refusal needs no answer.
    const next = tab.status(transfer.transferId);
    if (first === "refused") expect((await next).progress).toBe("rejected");
    else await expect(next).rejects.toThrow("integrity conflict");
    // The conflict is also no work for a retry.
    const due = await tab.transfers.recoverBrowserDurableOutgoingCashuDuePage({
      mintUrl: MINT_URL,
      dueBeforeMs: Number.MAX_SAFE_INTEGER,
      cursor: null,
      walletForMint: offline,
      restoreExactOutputs: offline,
      context: tab.context(),
    });
    expect(due).toMatchObject({ transfers: [], failed: 0 });
    expect(await stored(transfer.transferId)).toEqual(before);
  });

  it("refuses a stale writer, a changed result and a dropped reclaim", async () => {
    const { transfer: open } = await tab.fund();
    const context = tab.context();
    const refuse = (rejected: DurableOutgoingCashuTransfer) =>
      tab.transfers.rejectBrowserDurableOutgoingCashuRecipient({ rejected, context });
    const refusal = {
      ...open,
      deliveryState: "recipient-rejected" as const,
      recipientRejection: "market-funding-rejected" as const,
      revision: open.revision + 1,
    };
    await expect(refuse({ ...refusal, revision: refusal.revision + 1 })).rejects.toThrow("stale");
    const recovery = { ...open.recovery, dueAtMs: 9 };
    await expect(refuse({ ...refusal, recovery })).rejects.toThrow("conflicts");
    expect(await transferOf(open.transferId)).toEqual(open);

    await refuse(refusal);
    await refuse(refusal);
    await expect(write({ ...open, revision: 50 })).rejects.toThrow("integrity conflict");
    const [row] = await tab.rows();
    onMint = (_, path) => path === "/v1/swap" && offline();
    await tab.takeBack(row!);
    onMint = () => {};
    await expect(write({ ...refusal, revision: 50 })).rejects.toThrow("drops a prepared reclaim");
    const { token } = await transferOf(open.transferId);
    await expect(
      write({ ...refusal, deliveryState: "bearer-spent", token, revision: 50 }),
    ).rejects.toThrow("leaves unspent proofs");
    expect(await tab.takeBack(row!)).toMatchObject({ state: "returned" });
    const back = await transferOf(open.transferId);
    await expect(write({ ...refusal, revision: 50 })).rejects.toThrow("already final");
    const retry = { dueAtMs: 9, attemptCount: 9 };
    await expect(write({ ...back, revision: 50, recovery: retry })).rejects.toThrow(
      "already final",
    );
    // A stale tab refuses again. The returned ecash stays returned.
    await refuse(refusal);
    expect(await transferOf(open.transferId)).toEqual(back);
  });
});

describe("the credit of a payment that has a receipt", () => {
  const receiptOf = async (id: string) => (await transferOf(id)).recipientReceipt!;

  it("is stored once, and another credit is an error", async () => {
    const { transferId } = (await tab.fund()).transfer;
    answer = "received";
    expect((await tab.status(transferId)).progress).toBe("received");
    const received = await stored(transferId);
    answer = "credited";
    expect((await tab.status(transferId)).progress).toBe("credited");
    const credited = await stored(transferId);
    expect(credited.transfer).toEqual({
      ...received.transfer,
      recipientReceipt: await receiptOf(transferId),
      revision: received.transfer.revision + 1,
    });
    expect(await receiptOf(transferId)).not.toEqual(received.transfer.recipientReceipt);
    // The credit is the only change of a finished payment.
    await tab.db.outgoingCashuTransfers.put(received);
    const recovery = { dueAtMs: 9, attemptCount: 9 };
    await expect(write({ ...credited.transfer, recovery })).rejects.toThrow("already final");
    await write(credited.transfer);
    await tab.status(transferId);
    businessEventId = "event-2";
    await expect(tab.status(transferId)).rejects.toThrow("integrity conflict");
    expect(await stored(transferId)).toEqual(credited);
  });

  it.each([
    { first: "received", late: "credited" },
    { first: "credited", late: "received" },
    { first: "credited", late: "credited" },
  ] as const)("stays when one tab stores $first before $late arrives", async ({ first, late }) => {
    const { transferId } = (await tab.fund()).transfer;
    answer = late;
    const arrive = await slowStatus(transferId);
    answer = first;
    await tab.check();
    const before = await receiptOf(transferId);
    const { transfer } = await arrive();
    expect(transfer).toEqual(await transferOf(transferId));
    const credit = await receiptOf(transferId);
    if (first === "credited") expect(credit).toEqual(before);
    else expect(credit).not.toEqual(before);
    answer = "credited";
    await tab.status(transferId);
    expect(await receiptOf(transferId)).toEqual(credit);
  });
});

describe("the read of the open payments", () => {
  it("asks about 20 of 21 payments, the oldest first, and then about the last one", async () => {
    const { transfer: oldest } = await tab.fund(null, 1000);
    const { transfer } = await tab.fund(null, 1000, "b".repeat(64));
    const { id: keysetId, secret } = proofsOf(oldest)[0]!;
    const authority = { scopeId: scope, normalizedMint: MINT_URL, unit: "msat", keysetId, secret };
    const proofId = deriveDurableCustodyProofId(authority);
    expect(await tab.db.custodyProofs.update([scope, proofId], { receivedAtMs: 1 })).toBe(1);
    const row = await stored(transfer.transferId);
    const heads = await tab.db.marketFundingHeads.toArray();
    const head = heads.find(({ transferId }) => transferId === transfer.transferId)!;
    for (let index = 0; index < 20; index += 1) {
      // The first one belongs to another account. It must not use a place of the limit.
      const accountSubject = index === 0 ? "c".repeat(64) : head.accountSubject;
      const conditionId = String(index).padStart(64, "0");
      const funding = { ...payment(), conditionId, accountSubject };
      const recipientBinding = deriveMarketFundingProductBinding(funding);
      const transferId = `00000000-0000-4000-8000-${conditionId.slice(-12)}`;
      const deliveryIntent = {
        ...transfer.deliveryIntent,
        expectedSubject: accountSubject,
        opaqueProductBinding: recipientBinding,
      };
      const copy = { ...transfer, transferId, deliveryIntent } as DurableOutgoingCashuTransfer;
      const id = { transferId, recipientBinding };
      await tab.db.outgoingCashuTransfers.put({ ...row, ...id, transfer: copy });
      await tab.db.marketFundingHeads.put({ ...head, ...id, conditionId, accountSubject });
    }
    engineRequests.length = 0;
    answer = "offline";
    // No payment gets an answer. A failed read does not stop the others.
    await tab.check();
    const first = engineRequests.splice(0);
    expect(first[0]).toBe(`GET ${oldest.transferId}`);
    expect(new Set(first).size).toBe(20);
    await tab.check();
    const [last, ...others] = engineRequests.splice(0);
    expect(first).not.toContain(last);
    expect(others).toEqual(first.slice(0, 19));
    await tab.check(undefined, "c".repeat(64));
    expect(engineRequests).toHaveLength(1);
  });

  it("goes on when it cannot read the age or the fee of one payment", async () => {
    const { transfer } = await tab.fund(null, 1000);
    await tab.fund(null, 1000, "b".repeat(64));
    vi.spyOn(tab.db.custodyProofs, "get").mockRejectedValueOnce(new Error("read failed"));
    answer = "refused";
    await tab.check();
    expect(await tab.rows()).toHaveLength(2);
    await tab.db.custodyOperations
      .filter((operation) => JSON.stringify(operation).includes(transfer.transferId))
      .delete();
    expect(await tab.rows()).toMatchObject([{ conditionId: "b".repeat(64) }]);
  });

  it("shows no row of a wallet that is not active any more", async () => {
    await refusedPayment();
    const rows = tab.rows();
    tab.activate(`${"zoo ".repeat(11)}wrong`);
    await expect(rows).rejects.toThrow();
    tab.activate(MNEMONIC);
  });

  it.each([
    { name: "the Portfolio closes", stop: (closed: AbortController) => closed.abort() },
    { name: "the wallet changes", stop: () => tab.activate(`${"zoo ".repeat(11)}wrong`) },
  ])("asks no more and stores nothing after $name", async ({ stop }) => {
    await tab.fund(null, 1000);
    await tab.fund(null, 1000, "b".repeat(64));
    const before = await tab.db.outgoingCashuTransfers.toArray();
    const signatures = vi.spyOn(signer, "sign");
    engineRequests.length = 0;
    const closed = new AbortController();
    onEngine = () => stop(closed);
    answer = "refused";
    await tab.check(closed.signal).catch(() => {});
    expect(engineRequests).toHaveLength(1);
    expect(signatures).toHaveBeenCalledOnce();
    tab.activate(MNEMONIC);
    expect(await tab.db.outgoingCashuTransfers.toArray()).toEqual(before);
  });
});

describe("the button", () => {
  it.each([
    { name: "a first press", saved: false },
    { name: "a saved plan", saved: true },
  ])("brings all of it back once to a wallet without its mint: $name", async ({ saved }) => {
    const row = await refusedPayment();
    const before = await balance();
    const count = swaps();
    onMint = (_, path) => path === "/v1/swap" && offline();
    if (saved) expect(await tab.takeBack(row)).toEqual({ state: "pending" });
    onMint = () => {};
    tab.wallet.setState({
      mints: [{ ...tab.wallet.getState().mints[0]!, url: "https://other" }],
    });
    expect(await tab.takeBack(row)).toEqual({ state: "returned", amountMsat: row.amountMsat });
    await expectReturned(row.transferId, before, row.amountMsat);
    // The balance shows the ecash of a mint only when the wallet has the mint.
    expect(tab.wallet.getState().mints.map(({ url }) => url)).toEqual(["https://other", MINT_URL]);
    expect(await tab.takeBack(row)).toEqual({ state: "returned", amountMsat: row.amountMsat });
    expect(swaps()).toBe(count + 1);
  });

  it("brings only the unspent rest back, after the row showed its amount", async () => {
    const row = await refusedPayment();
    const before = await balance();
    mark("SPENT", proofsOf(await transferOf(row.transferId)).slice(1));
    const count = swaps();
    const changed = await tab.takeBack(row);
    expect(swaps()).toBe(count);
    const [next] = await tab.rows();
    const rest = { amountMsat: 999, mintFeeMsat: 1, revision: next!.revision };
    expect(changed).toEqual({ state: "changed", ...rest });
    expect(next).toEqual({ ...row, ...rest });
    expect(await tab.takeBack(next!)).toEqual({ state: "returned", amountMsat: 999 });
    await expectReturned(row.transferId, before, 999);
  });

  it("ends without ecash when all of it was spent, and the next payment can start", async () => {
    const row = await refusedPayment();
    const before = await balance();
    mark("SPENT", proofsOf(await transferOf(row.transferId)));
    expect(await tab.takeBack(row)).toEqual({ state: "spent" });
    expect(await tab.rows()).toEqual([]);
    expect(await tab.refusal(row.transferId)).toMatchObject({ closed: true });
    expect(await balance()).toBe(before);
    await receive([1000]);
    answer = "pending";
    expect((await tab.fund(row.transferId, 1000)).progress).toBe("pending");
  });

  it("waits while a proof is pending or the mint gives no answer", async () => {
    const row = await refusedPayment();
    const [first] = proofsOf(await transferOf(row.transferId));
    const count = swaps();
    mark("PENDING", [first!]);
    expect(await tab.takeBack(row)).toEqual({ state: "pending" });
    mark("UNSPENT", [first!]);
    onMint = offline;
    expect(await tab.takeBack(row)).toEqual({ state: "pending" });
    onMint = (_, path) => (path === "/v1/checkstate" ? Response.json({}) : undefined);
    await expect(tab.takeBack(row)).rejects.toThrow();
    onMint = () => {};
    // A pending proof after a part was spent: the earlier rest is no permission to send.
    mark("SPENT", [first!]);
    expect((await tab.takeBack(row)).state).toBe("changed");
    const [rest] = await tab.rows();
    mark("PENDING", proofsOf(await transferOf(row.transferId)).slice(1));
    expect(await tab.takeBack(rest!)).toEqual({ state: "pending" });
    expect(swaps()).toBe(count);
    await expectShown(rest!);
  });

  /** Correct proof identifiers, but the state of some proofs is a list and not a text. */
  const listAsState = (isList: (index: number) => boolean) => {
    onMint = (step, path) => {
      if (step !== "after" || path !== "/v1/checkstate") return undefined;
      const { Ys } = JSON.parse(mint.requestsTo(path).at(-1)!.body) as { Ys: string[] };
      const state = (index: number) => (isList(index) ? ["SPENT"] : "SPENT");
      return Response.json({ states: Ys.map((Y, index) => ({ Y, state: state(index) })) });
    };
  };

  it.each([
    { name: "each state", isList: () => true },
    { name: "one state between two good ones", isList: (index: number) => index === 1 },
  ])("does not end the payment when $name is not a text", async ({ isList }) => {
    const row = await refusedPayment();
    await receive([1000, 1000, 1000]);
    const before = await balance();
    const count = swaps();
    listAsState(isList);
    expect(await tab.takeBack(row)).toEqual({ state: "pending" });
    // The status of a sent token has the same rule.
    const transfer = await transferOf(row.transferId);
    await tab.bearer.classifyBrowserBearerWithdrawal({ transfer });
    expect(swaps()).toBe(count);
    onMint = () => {};
    expect((await transferOf(row.transferId)).deliveryState).toBe("recipient-rejected");
    await expect(tab.fund(row.transferId)).rejects.toThrow("requires reclaim");
    expect(await tab.takeBack(row)).toEqual({ state: "returned", amountMsat: row.amountMsat });
    await expectReturned(row.transferId, before, row.amountMsat);
  });

  it.each([
    { name: "before the first press", isLost: false, hasKeys: false },
    { name: "after the answer of the swap got lost", isLost: true, hasKeys: false },
    { name: "and the page has the earlier keys", isLost: false, hasKeys: true },
  ])("brings it back when the mint starts a new keyset $name", async ({ isLost, hasKeys }) => {
    const row = await refusedPayment();
    const before = await balance();
    const count = swaps();
    onMint = (step, path) => step === "after" && path === "/v1/swap" && offline();
    if (isLost) expect(await tab.takeBack(row)).toEqual({ state: "pending" });
    onMint = () => {};
    await rotate();
    const wallet = await tab.wallet.getState().getWalletForUnit(MINT_URL, "msat");
    if (hasKeys) await wallet.ensureOperableKeysets([withFee.id]);
    expect(await tab.takeBack(row)).toEqual({ state: "returned", amountMsat: row.amountMsat });
    expect(swaps()).toBe(count + 1);
    await expectReturned(row.transferId, before, row.amountMsat);
  });

  it("brings all of it back from a mint without a fee", async () => {
    tab.db.close();
    await Dexie.delete(tab.db.name);
    await startWallet(regularKeyset(3, [1000]));
    const row = await refusedPayment();
    expect(row).toMatchObject({ amountMsat: PAID, mintFeeMsat: 0 });
    expect(await tab.takeBack(row)).toEqual({ state: "returned", amountMsat: PAID });
    await expectReturned(row.transferId, 1000, PAID);
  });

  it("sends nothing for another fee than the shown one, also for a saved operation", async () => {
    const row = await refusedPayment();
    const { amountMsat, mintFeeMsat } = row;
    const count = swaps();
    const pressAnother = async () => {
      for (const other of [{ amountMsat: amountMsat + 1 }, { mintFeeMsat: mintFeeMsat - 1 }]) {
        const result = await tab.takeBack({ ...row, ...other });
        expect(result).toMatchObject({ state: "changed", amountMsat, mintFeeMsat });
      }
    };
    await pressAnother();
    expect((await transferOf(row.transferId)).reclaim).toBeNull();
    onMint = (_, path) => path === "/v1/swap" && offline();
    expect(await tab.takeBack(row)).toEqual({ state: "pending" });
    onMint = () => {};
    await expectShown(row);
    await pressAnother();
    expect(swaps()).toBe(count);
    expect((await tab.takeBack(row)).state).toBe("returned");
  });

  it("does one operation when two tabs press at the same time", async () => {
    const row = await refusedPayment();
    const before = await balance();
    const count = swaps();
    const other = await newTab();
    const requests = vi.spyOn(locks.manager, "request");
    const results = await Promise.all([tab.takeBack(row), other.takeBack(row)]);
    expect(requests).toHaveBeenCalledWith(
      `bitcaster:refused-funding:${scope}:${row.transferId}`,
      { mode: "exclusive" },
      expect.any(Function),
    );
    const returned = { state: "returned", amountMsat: row.amountMsat };
    expect(results).toEqual([returned, returned]);
    expect(swaps()).toBe(count + 1);
    await expectReturned(row.transferId, before, row.amountMsat);
  });

  // One press asks for the proof states and the keysets, stores the plan, asks again, and swaps.
  it.each([
    { step: "after", path: "/v1/checkstate", nth: 1, saved: "recipient-rejected" },
    { step: "before", path: "/v1/keysets", nth: 1, saved: "recipient-rejected" },
    { step: "before", path: "/v1/checkstate", nth: 2, saved: "reclaim-prepared" },
    { step: "before", path: "/v1/swap", nth: 1, saved: "reclaim-prepared" },
    { step: "after", path: "/v1/swap", nth: 1, saved: "reclaim-prepared" },
  ])("continues after a stop $step $path $nth", async ({ step, path, nth, saved }) => {
    const row = await refusedPayment();
    const before = await balance();
    const count = swaps();
    let seen = 0;
    let stopped = false;
    onMint = (at, requested) => {
      if (at === step && requested === path && (seen += 1) === nth) stopped = true;
      if (stopped) offline();
    };
    expect(await tab.takeBack(row)).toEqual({ state: "pending" });
    expect(stopped).toBe(true);
    expect((await transferOf(row.transferId)).deliveryState).toBe(saved);
    expect(await balance()).toBe(before);
    onMint = () => {};
    await reload();
    await expectShown(row);
    expect(await tab.takeBack(row)).toEqual({ state: "returned", amountMsat: row.amountMsat });
    expect(swaps()).toBe(count + 1);
    await expectReturned(row.transferId, before, row.amountMsat);
  });
});

describe("a payment whose ecash was spent after the plan was stored", () => {
  const stopBeforeSwap = () => {
    onMint = (step, path) => step === "before" && path === "/v1/swap" && offline();
  };

  async function bearerToken() {
    const transfer = await tab.bearer.executeBrowserBearerWithdrawal({
      amountMsat: PAID,
      mintUrl: MINT_URL,
    });
    const press = async () => {
      const current = await transferOf(transfer.transferId);
      await tab.bearer.reclaimBrowserBearerWithdrawal({ transfer: current }).catch(() => {});
    };
    await press();
    return { id: transfer.transferId, press };
  }
  async function refusedFunding() {
    const row = await refusedPayment();
    return { id: row.transferId, press: async () => void (await tab.takeBack(row)) };
  }

  it.each([
    { name: "refused payment", start: refusedFunding },
    { name: "sent token", start: bearerToken },
  ])("ends the $name only after a complete empty answer of the mint", async ({ start }) => {
    const { id, press } = await start();
    const before = await balance();
    stopBeforeSwap();
    await press();
    onMint = () => {};
    const plan = await transferOf(id);
    expect(plan.deliveryState).toBe("reclaim-prepared");
    mark("SPENT", proofsOf(plan));
    const [output] = plan.reclaim!.walletReceiveOperation.preview.keepOutputs;
    const { id: keysetId, B_ } = output!.blindedMessage;
    const one = { outputs: [{ id: keysetId, amount: 1, B_ }] };
    const foreign = regularKeyset(2, [1, 2, 4, 90, 900, 1000]);
    const restore = async (body: object, status = 200) => {
      onMint = (_, path) => (path === "/v1/restore" ? Response.json(body, { status }) : undefined);
      await press();
    };
    await restore({ detail: "down" }, 503);
    expect(await transferOf(id)).toEqual(plan);
    const signatures = [mint.signBlinded(foreign, B_, 1)];
    const incomplete = [{}, { outputs: [] }, { outputs: [], signatures }];
    for (const body of [...incomplete, { ...one, signatures: [] }, { ...one, signatures }]) {
      await restore(body);
      expect(await transferOf(id)).toEqual(plan);
    }
    await restore({ outputs: [], signatures: [] });
    expect(await transferOf(id)).toMatchObject({ deliveryState: "bearer-spent", reclaim: null });
    expect(await balance()).toBe(before);
    expect(await tab.db.custodyActiveWork.count()).toBe(0);
  });

  it("stays open when only a part of it was spent", async () => {
    const row = await refusedPayment();
    stopBeforeSwap();
    await tab.takeBack(row);
    onMint = () => {};
    mark("SPENT", proofsOf(await transferOf(row.transferId)).slice(1));
    expect(await tab.takeBack(row)).toEqual({ state: "pending" });
    await expectShown(row);
  });
});

// These seeds reach each end: all, two, one or none of three proofs back, and an open plan.
const seeds = [1, 2, 3, 6, 8, 12, 35, 48];
it.each(seeds)("random answers and stops return each unspent proof once (%i)", async (seed) => {
  let random = seed;
  const below = (limit: number) => {
    random = (Math.imul(random, 1_103_515_245) + 12_345) & 0x7fffffff;
    return (random >>> 12) % limit;
  };
  let row: BrowserRefusedFunding | undefined = await refusedPayment();
  const { transferId } = row;
  const before = await balance();
  const proofs = proofsOf(await transferOf(transferId));
  const inState = (state: string) =>
    proofs.filter(({ secret }) => mint.secretState(secret) === state);
  /** The ecash that somebody else spent. */
  const others = new Set<unknown>();
  const press = async () => {
    const shown = row;
    if (shown === undefined) return;
    await Promise.allSettled([shown, shown].slice(below(2)).map(tab.takeBack));
    [row] = await tab.rows();
  };
  const check = async () => {
    const transfer = await transferOf(transferId);
    const own = inState("SPENT").filter((proof) => !others.has(proof));
    const returned = transfer.deliveryState === "reclaimed";
    // The wallet has the ecash of its own swap, or it has the plan that finds this ecash.
    expect(await balance()).toBe(before + (returned ? own.length * 999 : 0));
    if (!returned && own.length > 0) expect(transfer.deliveryState).toBe("reclaim-prepared");
    expect(proofsOf(transfer)).toEqual(proofs);
    // A finished payment leaves no unspent ecash behind.
    if (row === undefined) expect(inState("SPENT")).toHaveLength(proofs.length);
    return transfer.deliveryState;
  };
  for (let step = 0; step < 5; step += 1) {
    const event = below(4);
    const proof = inState("UNSPENT")[below(3)];
    if (event === 0 && proof) {
      mark("SPENT", [proof]);
      others.add(proof);
    } else if (event === 1 && proof) mark("PENDING", [proof]);
    else if (event === 2) await reload();
    // One random request fails, or each request from there on.
    const [at, first, lasts] = [below(2) === 0 ? "before" : "after", below(8), below(2) === 0];
    const damaged = () => Response.json({});
    const down = () => Response.json({ detail: "down" }, { status: 503 });
    const fault = [offline, damaged, down][below(3)]!;
    let seen = -1;
    onMint = (when) => {
      if (when !== at) return undefined;
      seen += 1;
      return seen === first || (lasts && seen > first) ? fault() : undefined;
    };
    await press();
    onMint = () => {};
    await check();
    mark("UNSPENT", inState("PENDING"));
  }
  for (let presses = 0; presses < 3; presses += 1) await press();
  // Only a plan that lost a part of its ecash to somebody else stays open.
  if (row !== undefined) expect(await check()).toBe("reclaim-prepared");
  if (row !== undefined) expect(others.size * inState("UNSPENT").length).toBeGreaterThan(0);
  await check();
});

describe("the next payment for the same market", () => {
  it("waits for the ecash of the refused one, and then starts once", async () => {
    const row = await refusedPayment();
    await receive([1000, 1000, 1000]);
    await expect(tab.fund(row.transferId)).rejects.toThrow("requires reclaim");
    expect(await tab.db.outgoingCashuTransfers.count()).toBe(1);
    await tab.takeBack(row);
    answer = "pending";
    const next = await Promise.all([tab.fund(row.transferId), tab.fund(row.transferId)]);
    expect(next[0]!.transfer.transferId).toBe(next[1]!.transfer.transferId);
    expect(next[0]!.progress).toBe("pending");
    expect(await tab.db.outgoingCashuTransfers.count()).toBe(2);
    const [head] = await tab.db.marketFundingHeads.toArray();
    expect(head).toMatchObject({ transferId: next[0]!.transfer.transferId, revision: 2 });
  });

  it("does not start when the stored refusal is open again at the last step", async () => {
    const row = await refusedPayment();
    const open = await stored(row.transferId);
    await tab.takeBack(row);
    await receive([1000, 1000, 1000]);
    // The mint answers between the check of the earlier payment and the write of the next one.
    let requests = 0;
    onMint = () => (requests += 1) && tab.db.outgoingCashuTransfers.put(open);
    await expect(tab.fund(row.transferId)).rejects.toThrow("requires reclaim");
    expect(requests).toBeGreaterThan(0);
    expect(await tab.db.outgoingCashuTransfers.count()).toBe(1);
  });

  // The check of the earlier payment runs inside the wallet lock, so it must not write.
  it("starts after a credit when the wallet lock refuses a second entry", async () => {
    const { transfer } = await tab.fund();
    answer = "credited";
    await tab.status(transfer.transferId);
    const { request } = locks.manager;
    const name = `bitcaster:wallet-profile:${scope}`;
    vi.spyOn(locks.manager, "request").mockImplementation(((lock: string, ...rest: never[]) => {
      if (lock === name && locks.manager.held(name)) throw new Error("second entry of the lock");
      return (request as (...args: unknown[]) => unknown)(lock, ...rest);
    }) as LockManager["request"]);
    await receive([1000, 1000, 1000]);
    expect((await tab.fund(transfer.transferId)).transfer.recipientSequence).toEqual({
      predecessorTransferId: transfer.transferId,
    });
  });
});

// The second payment of a market has a predecessor.
it.each(["first", "second"])("blocks the removals until the %s payment is back", async (nth) => {
  const mintBlocked = (mintUrl = MINT_URL) =>
    tab.transfers.hasBrowserNonterminalBearerTransfer({ scopeId: scope, mintUrl });
  const { hasPendingWalletWork } = await import("../browserRecoveryIndex");
  const blocked = async () => [
    await mintBlocked(),
    await hasPendingWalletWork(tab.db, scope as never),
  ];
  let { transfer } = await tab.fund();
  if (nth === "second") {
    keepsCredit.add(transfer.transferId);
    await tab.status(transfer.transferId);
    await receive([1000, 1000, 1000]);
    ({ transfer } = await tab.fund(transfer.transferId));
  }
  expect(await blocked()).toEqual([false, true]);
  answer = "refused";
  await tab.check();
  expect(await blocked()).toEqual([true, true]);
  expect(await mintBlocked("https://other")).toBe(false);
  const [row] = await tab.rows();
  expect(row!.transferId).toBe(transfer.transferId);
  onMint = (_, path) => path === "/v1/swap" && offline();
  await tab.takeBack(row!);
  onMint = () => {};
  expect((await transferOf(row!.transferId)).deliveryState).toBe("reclaim-prepared");
  expect(await blocked()).toEqual([true, true]);
  await tab.takeBack(row!);
  expect((await transferOf(row!.transferId)).deliveryState).toBe("reclaimed");
  expect(await blocked()).toEqual([false, false]);
});

describe("registration fee return", () => {
  async function savedCreation(page: Tab) {
    const { finalizeEvent } = await import("nostr-tools/pure");
    const { deriveDurableCustodyWalletId } = await import("@bitcaster/client-sdk");
    const { BrowserMarketCreationStore } = await import("@/stores/market-creation-db");
    const fee = await import("../marketRegistrationFee");
    const { completeBrowserMarketCreation } = await import("../browserMarketCreation");
    vi.spyOn(
      await import("../browserOracleBackup"),
      "preflightBrowserOracleCreation",
    ).mockResolvedValue(undefined);
    vi.spyOn(
      await import("../oracleRelayTransport"),
      "publishRetainedOracleEvent",
    ).mockResolvedValue("accepted");
    const event = finalizeEvent(
      { kind: 88, created_at: 1700000000, tags: [], content: "fixture" },
      new Uint8Array(32).fill(17),
    );
    const binding = {
      creatorId: event.pubkey,
      walletId: deriveDurableCustodyWalletId(page.context().seed),
      walletScopeId: scope,
      mintUrl: MINT_URL,
      engineBaseUrl: "https://app.example",
    };
    const store = new BrowserMarketCreationStore(page.db, binding, () => binding);
    const request = {
      tags: [
        ["title", "Saved"],
        ["description", "Original"],
      ],
      announcementHex: "aabb",
      collateral: "msat",
    };
    const id = await fee.deriveConditionRegistrationFeeOperationRef(request, PAID);
    const record =
      (await store.read("saved")) ??
      (await store.reserve({
        ...binding,
        creationId: "saved",
        eventId: "event",
        relayUrls: ["wss://relay.example"],
        metadata: {
          title: "Saved",
          description: "Original",
          baseAsset: "sat",
          outcomes: [{ name: "Yes" }, { name: "No" }],
          oracleAnnouncementHex: "aabb",
        },
        announcement: {
          conditionId: market,
          announcementTlvHex: "aabb",
          announcementNostrEventJson: JSON.stringify(event),
        },
        registration: { feeOperationRef: id, feeAmount: PAID, feeUnit: "msat" },
        thumbnail: null,
      }));
    return {
      id,
      fee,
      run: () =>
        completeBrowserMarketCreation(
          { binding, store, requireBinding: page.context().requireCapturedProfile },
          record,
          () => {},
        ),
    };
  }

  it.each(["tabs", "before", "after"])("takes the exact fee back once across %s", async (stop) => {
    const first = await savedCreation(tab);
    const { id } = first;
    let posts = 0;
    let interrupted = false,
      offlineNow = false;
    onMint = (step, path) => {
      if (path === "/v1/conditions") {
        posts++;
        return Response.json({ code: 13044, detail: "private" }, { status: 400 });
      }
      if (path === "/v1/conditions/" + market)
        return Response.json({ code: 13021 }, { status: 400 });
      if (posts && !interrupted && step === stop && path === "/v1/swap")
        offlineNow = interrupted = true;
      if (offlineNow) offline();
    };
    const count = swaps();
    const before = await balance();
    if (stop === "tabs") {
      const other = await savedCreation(await newTab());
      await Promise.all(
        [first, other].map((page) =>
          expect(page.run()).rejects.toBeInstanceOf(page.fee.RegistrationFeeReturned),
        ),
      );
    } else {
      await expect(first.run()).rejects.toThrow();
      expect((await transferOf(id)).deliveryState).toBe("reclaim-prepared");
      offlineNow = false;
      await reload();
      const again = await savedCreation(tab);
      await expect(again.run()).rejects.toBeInstanceOf(again.fee.RegistrationFeeReturned);
    }
    const saved = await transferOf(id);
    expect(saved.deliveryState).toBe("reclaimed");
    expect(saved.reclaim!.proofs).toEqual(saved.token!.proofs);
    expect(await balance()).toBe(before - Number(saved.walletSendOperation.preview.fees) - 3);
    expect(posts).toBe(1);
    expect(swaps()).toBe(count + 2);
  });
});
