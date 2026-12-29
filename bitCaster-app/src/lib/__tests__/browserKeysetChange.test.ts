// @vitest-environment node
await vi.hoisted(async () => {
  const { indexedDB, IDBKeyRange } = await import("fake-indexeddb");
  // @ts-expect-error jsdom has no declarations in this workspace.
  const { JSDOM } = await import("jsdom");
  const { window } = new JSDOM("<body></body>", { url: "https://app.example/" });
  Object.assign(window, { indexedDB, IDBKeyRange });
  Object.assign(globalThis, {
    window,
    document: window.document,
    localStorage: window.localStorage,
    indexedDB,
    IDBKeyRange,
    CustomEvent: window.CustomEvent,
  });
});
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { serializeDurableCustodyOutput } from "@bitcaster/client-sdk/durableCustodyProofOperation";
import {
  Amount,
  OutputData,
  createBlindSignature,
  createDLEQProof,
  pointFromHex,
} from "@cashu/cashu-ts";
import { bytesToHex } from "@noble/curves/utils.js";
import { storeBrowserAccount } from "@/test/secretWriterTabs";
import {
  FakeMint,
  MINT_URL,
  SEED,
  binaryMarket,
  blindedOutput,
  installLockManager,
  json,
  regularKeyset,
  scopeId,
  selectableHoldings,
} from "@/test/seedRestoreFakeMint";

import {
  deriveDurableRecipientTupleFingerprint,
  type DurableRecipientDeliverySubmission,
} from "@bitcaster/client-sdk/durableRecipientDelivery";

const submit = vi.hoisted(() =>
  vi.fn(async ({ token: _, ...delivery }: DurableRecipientDeliverySubmission) => ({
    delivery,
    tupleFingerprint: deriveDurableRecipientTupleFingerprint(delivery),
    state: "credited",
    result: {
      creditedAmount: delivery.requestedAmount,
      receiveFee: "0",
      creditVerification: "net-of-receive-fee",
      receiveOperationId: "receive-1",
      receivedAt: "2026-08-11T00:00:00.000Z",
      businessEventId: "event-1",
      businessEventAt: "2026-08-11T00:01:00.000Z",
    },
  })),
);
vi.mock("@/lib/markets", () => ({
  fetchEngineCatalogueEntry: async () => null,
  getDurableCashuDeliveryStatus: async () => null,
  submitDurableCashuDelivery: submit,
}));

vi.setConfig({ testTimeout: 60000, hookTimeout: 60000 });
const amounts = Array.from({ length: 11 }, (_, i) => 2 ** i);
const a = regularKeyset(1, amounts);
const b = regularKeyset(2, amounts);
const { yes } = binaryMarket("c".repeat(64));
const paymentQuote = {
  quote: "payment",
  request: "lnbc-test",
  state: "UNPAID" as const,
  expiry: 2000000000,
  unit: "msat",
  amount: 1022,
  fee_reserve: 2,
};
let quoteState: "UNPAID" | "PAID" | "ISSUED";
let staleMintRequests: number;
let changeOutputs: Output[];
let mint: FakeMint;
let loseAnswer: boolean;
type Output = { B_: string; id: string; amount: number };
let swaps: Output[][];

function sign({ B_, id, amount }: Output) {
  const point = pointFromHex(B_);
  const key = [a, b, yes].find((k) => k.id === id)!.privateKeys.get(amount)!;
  const dleq = createDLEQProof(point, key);
  return {
    id,
    amount,
    C_: createBlindSignature(point, key, id).C_.toHex(true),
    dleq: { e: bytesToHex(dleq.e), s: bytesToHex(dleq.s) },
  };
}

async function openPage() {
  vi.resetModules();
  const { useWalletStore } = await import("@/stores/wallet");
  const { db } = await import("@/stores/proof-db");
  const cashu = await import("../cashu");
  const bearer = await import("../browserBearerWithdrawal");
  const { quoteBrowserOnchainWithdrawal } = await import("../browserOnchainWithdrawal");
  const bolt11 = await import("../browserDurableBolt11MintQuote");
  const wallet = await useWalletStore.getState().getWalletForUnit(MINT_URL, "msat");
  const output = OutputData.createSingleDeterministicData(1024, SEED, 90, a.id);
  const proof = output.toProof(
    { ...sign({ ...output.blindedMessage, amount: 1024 }), amount: output.blindedMessage.amount },
    a,
  );
  const token = cashu.encodeToken([proof], MINT_URL, "msat");
  return {
    db,
    wallet,
    cashu,
    bolt11,
    quoteBrowserOnchainWithdrawal,
    ...bearer,
    receive: () =>
      cashu.receiveAndStoreTokenRecoverably(token, MINT_URL, "sat", "msat", "ctf-collateral-msat"),
    send: () => bearer.executeBrowserBearerWithdrawal({ amountMsat: 512, mintUrl: MINT_URL }),
    balance: async () => (await selectableHoldings(db)).reduce((sum, p) => sum + p.amount, 0),
  };
}
let page: Awaited<ReturnType<typeof openPage>>;

async function rotate(reload = false) {
  mint.retired.push(a);
  Object.assign(mint, { regular: b });
  if (reload) {
    page.db.close();
    page = await openPage();
    await scanned(b.id);
  }
}

async function scanned(keysetId: string) {
  await page.db.walletCounterAssociations.put({
    scopeId: scopeId(),
    normalizedMint: MINT_URL,
    unit: "msat",
    keysetId,
    recoveryComplete: true,
  });
}
beforeEach(async () => {
  installLockManager();
  storeBrowserAccount({});
  mint = new FakeMint(a, [{ ...yes }]);
  quoteState = "UNPAID";
  staleMintRequests = 0;
  changeOutputs = [];
  swaps = [];
  loseAnswer = false;
  submit.mockClear();
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    if (String(url).endsWith("/v1/info")) {
      const info = await (await mint.fetch(url, init)).json();
      for (const nut of ["4", "5"]) info.nuts[nut].methods.push({ method: "bolt11", unit: "msat" });
      info.nuts["5"].methods.push({ method: "onchain", unit: "msat" });
      return json(info);
    }
    if (String(url).endsWith("/v1/melt/quote/onchain"))
      return json({
        quote: "withdrawal",
        request: JSON.parse(String(init?.body)).request,
        amount: 1000,
        state: "UNPAID",
        expiry: 2000000000,
        unit: "msat",
        fee_options: [{ fee_index: 0, fee_reserve: 10, estimated_blocks: 1 }],
      });
    if (String(url).endsWith("/v1/melt/quote/bolt11")) return json(paymentQuote);
    if (String(url).endsWith("/v1/melt/bolt11")) {
      const { outputs } = JSON.parse(String(init?.body));
      changeOutputs = outputs;
      return json({
        ...paymentQuote,
        state: "PAID",
        change: [sign({ ...outputs[0], amount: 2 })],
      });
    }
    if (/\/v1\/mint\/quote\/bolt11(\/quote)?$/.test(String(url)))
      return json({
        quote: "quote",
        request: "lnbc10240p1pfake",
        state: quoteState,
        expiry: 2000000000,
        unit: "msat",
        amount: 1024,
      });
    const issuing = String(url).endsWith("/v1/mint/bolt11");
    if (!issuing && !String(url).endsWith("/v1/swap")) return mint.fetch(url, init);
    const { outputs }: { outputs: Output[] } = JSON.parse(String(init?.body));
    // CDK checks output activity before reading the quote, even if already issued.
    if (
      outputs.some(
        (o) => o.id !== mint.regular.id && !(o.id === yes.id && mint.conditional[0].active),
      )
    ) {
      if (issuing) staleMintRequests++;
      return json({ code: 12002, detail: "Inactive Keyset" }, 400);
    }
    if (issuing) {
      expect(quoteState).toBe("PAID");
      quoteState = "ISSUED";
    } else swaps.push(outputs);
    if (loseAnswer) {
      for (const output of outputs) {
        const counter = amounts.findIndex((_, n) => blindedOutput(a, n) === output.B_);
        mint.sign({ keyset: a, counter, amount: output.amount, state: "UNSPENT" });
      }
      if (!issuing) mint.setState(a, 90, "SPENT");
      throw new TypeError("lost response");
    }
    return json({ signatures: outputs.map(sign) });
  });
  page = await openPage();
  await scanned(a.id);
});
afterEach(async () => {
  await page?.db.delete();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it("receives a retired token after reload", async () => {
  await rotate(true);
  const received = await page.receive();
  expect(received.every((p) => p.id === b.id)).toBe(true);
  expect(await page.balance()).toBe(1024);
});

it("reclaims the earlier bearer after reload", async () => {
  await page.receive();
  const before = mint.requests.length;
  const transfer = await page.send();
  const reads = mint.requests.slice(before).map(({ url }) => url.pathname);
  // The existing draft loads info, active keys and the list. Only the list may repeat.
  expect(reads.filter((p) => p === "/v1/keysets").length).toBeLessThanOrEqual(2);
  expect(reads.filter((p) => p === "/v1/info")).toHaveLength(1);
  expect(reads.filter((p) => p.startsWith("/v1/keys/") || p === "/v1/keys")).toHaveLength(1);
  expect(await page.balance()).toBe(512);
  await rotate(true);
  const prepared = await page.reclaimBrowserBearerWithdrawal({ transfer });
  expect(prepared.deliveryState).toBe("reclaim-prepared");
  const result = await page.reclaimBrowserBearerWithdrawal({ transfer: prepared });
  expect(result.deliveryState).toBe("reclaimed");
  expect(await page.balance()).toBe(1024);
});

async function fund() {
  const { executeBrowserMarketFundingDelivery } = await import("../browserMarketFundingDelivery");
  const result = await executeBrowserMarketFundingDelivery({
    conditionId: "a".repeat(64),
    accountSubject: "subject-1",
    mintUrl: MINT_URL,
    unit: "msat",
    divisibility: 1000,
    attempt: {
      kind: "begin",
      newAttemptId: crypto.randomUUID(),
      expectedPreviousTransferId: null,
      requestedAmount: "1000",
    },
  });
  expect(result.progress).toBe("credited");
  expect(submit).toHaveBeenCalledOnce();
}

it("funds a market with retired proofs after reload", async () => {
  await page.receive();
  await rotate(true);
  await fund();
  expect(await page.balance()).toBe(24);
});

it("receives on B in the open page", async () => {
  await rotate();
  expect((await page.receive()).map((p) => p.id)).toEqual([b.id]);
  expect(await page.balance()).toBe(1024);
});

it("sends on B in the open page", async () => {
  await page.receive();
  await rotate();
  expect((await page.send()).walletSendOperation.preview.keysetId).toBe(b.id);
  expect(await page.balance()).toBe(512);
});

it("prepares the invoice on B in the open page", async () => {
  await rotate();
  const { createBrowserDurableBolt11MintQuote } = await import("../browserDurableBolt11MintQuote");
  const { quote } = await createBrowserDurableBolt11MintQuote({
    amount: 1024,
    unit: "msat",
    mintUrl: MINT_URL,
  });
  const record = await page.db.proofOperations.get(quote.walletMintOperationId);
  expect(record?.metadata.keysetId).toBe(b.id);
});

it("recovers exactly the signed A plan once after losing the answer and reloading", async () => {
  loseAnswer = true;
  await expect(page.receive()).rejects.toThrow();
  expect(swaps).toHaveLength(1);
  await rotate(true);
  const recover = () =>
    page.cashu.recoverPendingTokenReceives({
      repairCurrentInventory: false,
      afterOperationId: null,
    });
  const counters = await page.db.walletCounterCursors.toArray();
  await recover();
  await recover();
  expect(await page.db.walletCounterCursors.toArray()).toEqual(counters);
  expect(await page.balance()).toBe(1024);
  expect((await selectableHoldings(page.db)).map((p) => p.keysetId)).toEqual([a.id]);
  expect(swaps).toHaveLength(1);
});

it("leaves no plan or counters on failed key load and retries", async () => {
  await rotate(true);
  const cache = page.wallet.keyChain.cache;
  const counters = await page.db.walletCounterCursors.toArray();
  mint.failKeys.add(a.id);
  await expect(page.receive()).rejects.toThrow();
  expect(page.wallet.keyChain.cache).toEqual(cache);
  expect(await page.db.walletCounterCursors.toArray()).toEqual(counters);
  expect(await page.db.custodyOperations.count()).toBe(0);
  expect(await page.balance()).toBe(0);
  expect(swaps).toHaveLength(0);
  mint.failKeys.clear();
  await page.receive();
  expect(await page.balance()).toBe(1024);
});

async function pay() {
  const payment = await page.cashu.meltProofs(
    {
      ...paymentQuote,
      amount: Amount.from(paymentQuote.amount),
      fee_reserve: Amount.from(paymentQuote.fee_reserve),
      payment_preimage: null,
      inputFeeMsat: 0,
    },
    MINT_URL,
  );
  expect(payment.change.map((p) => p.id)).toEqual([b.id]);
}

it("makes Lightning change on B in the open page", async () => {
  await page.receive();
  await rotate();
  await pay();
  expect(await page.balance()).toBe(2);
});

it.each([
  ["send", 512],
  ["fund", 24],
  ["pay", 2],
] as const)("%s starts after B counters used on another device", async (action, remaining) => {
  await page.receive();
  await rotate();
  for (const counter of [0, 1]) mint.sign({ keyset: b, counter, amount: 4, state: "UNSPENT" });
  if (action === "send") await page.send();
  else if (action === "fund") await fund();
  else await pay();
  const outputs = action === "pay" ? changeOutputs : swaps[1];
  expect(outputs.length).toBeGreaterThan(0);
  expect(outputs.map((o) => o.B_).sort()).toEqual(
    outputs.map((_, i) => blindedOutput(b, i + 2)).sort(),
  );
  expect(await page.balance()).toBe(8 + remaining);
});

it("refuses an outcome that became inactive without saving a pending receive", async () => {
  const { ingressReceiveCashuToken } = await import("../walletOps");
  const receive = (counter: number) => {
    const output = OutputData.createSingleDeterministicData(8, SEED, counter, yes.id);
    const proof = output.toProof(
      { ...sign({ ...output.blindedMessage, amount: 8 }), amount: output.blindedMessage.amount },
      yes,
    );
    return ingressReceiveCashuToken(page.cashu.encodeToken([proof], MINT_URL, "msat"), "paste");
  };
  await receive(5);
  const before = await page.db.custodyOperations.count();
  Object.assign(mint.conditional[0], { active: false });
  await expect(receive(7)).rejects.toThrow();
  expect(await page.db.custodyActiveWork.count()).toBe(0);
  expect(await page.db.custodyOperations.count()).toBe(before);
});

it("recovers a Lightning deposit signed on A exactly once after 12002 on reload", async () => {
  await page.bolt11.createBrowserDurableBolt11MintQuote({
    amount: 1024,
    unit: "msat",
    mintUrl: MINT_URL,
  });
  quoteState = "PAID";
  loseAnswer = true;
  const recover = () => page.bolt11.recoverBrowserDurableBolt11MintQuotes();
  expect((await recover()).pending).toBe(1);
  expect(quoteState).toBe("ISSUED");
  expect(await page.balance()).toBe(0);
  loseAnswer = false;
  await rotate(true);
  expect((await recover()).pending).toBe(0);
  expect((await recover()).pending).toBe(0);
  expect(staleMintRequests).toBe(1);
  expect(await page.balance()).toBe(1024);
  expect((await selectableHoldings(page.db)).map((p) => p.keysetId)).toEqual([a.id]);
});

it.each(["Lightning quote", "Lightning payment", "on-chain quote"])(
  "%s in the older tab uses B proofs stored by another tab",
  async (action) => {
    await rotate();
    const other = await openPage();
    try {
      await other.receive();
    } finally {
      other.db.close();
    }
    expect(page.wallet.keyChain.hasKeyset(b.id)).toBe(false);
    if (action === "Lightning payment") {
      await pay();
      expect(await page.balance()).toBe(2);
    } else {
      const quoteFee = async () => {
        if (action === "Lightning quote")
          return (await page.cashu.createMeltQuote("lnbc-test", MINT_URL)).inputFeeMsat;
        const { inputFees } = await page.quoteBrowserOnchainWithdrawal({
          mintUrl: MINT_URL,
          address: "bcrt1qtest",
          amountMsat: 1000,
        });
        return inputFees.get(0);
      };
      expect(await quoteFee()).toBe(0);
      const reads = mint.requests.length;
      expect(await quoteFee()).toBe(0);
      expect(mint.requests).toHaveLength(reads);
    }
  },
);

it.each(["bolt11", "onchain"])(
  "restores a saved %s output of B in the old page",
  async (method) => {
    await rotate();
    mint.sign({ keyset: b, counter: 7, amount: 4, state: "UNSPENT" });
    const output = serializeDurableCustodyOutput(
      OutputData.createSingleDeterministicData(4, SEED, 7, b.id),
    );
    const restore =
      method === "bolt11"
        ? page.cashu.restoreExactMintOutputs
        : (await import("../browserOnchainDeposit")).restoreSignedOnchainMintOutputs;
    const proofs = await restore(page.wallet, {
      mintUrl: MINT_URL,
      unit: "msat",
      outputs: [
        { ...output, blindedMessage: { ...output.blindedMessage, amount: "4" }, ephemeralE: null },
      ],
    });
    expect(proofs.map((p) => p.id)).toEqual([b.id]);
  },
);
