// @vitest-environment node
// Keep Node's Uint8Array for custody rows, and a DOM for the startup/reconnect hook.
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
import Dexie, { type Table } from "dexie";
import { IDBFactory } from "fake-indexeddb";
import { Wallet, Mint, type Proof } from "@cashu/cashu-ts";
import { NDKPrivateKeySigner } from "@nostr-dev-kit/ndk";
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { FunderSharePaymentRequest } from "@bitcaster/client-sdk/engineClient";
import {
  accountKey,
  browserAccountRecords,
  legacyWalletOnly,
  storeBrowserAccount,
} from "@/test/secretWriterTabs";
import { removalWorkCheck } from "@/test/seedHandoff";
import { installTestLockManager } from "@/test/webLocks";
import {
  FakeMint,
  MINT_URL,
  MNEMONIC,
  SEED,
  blindedOutput,
  indexEntry,
  regularKeyset,
  regularHolding,
  scopeId,
  selectableHoldings,
} from "@/test/seedRestoreFakeMint";
import type { recoverKeysetCountersForMint } from "../cashu";
import type { BitcasterDB } from "@/stores/proof-db";
import {
  SEQUENCE_KEYSET_IDS,
  boundary,
  checkFunderShareSequences,
  runningTask,
  storedPlan,
  waitForLock,
  type ShareWallet,
  type ShareWorld,
} from "../../../../bitcaster-client-sdk/test/support/funderShareSequences.ts";

const conditionId = "a".repeat(64);
const share = { conditionId, amountMsat: 6 };
const empty = { unfinished: [], paid: [], settled: [] as string[] };
const scope = scopeId();
const keyset = regularKeyset();
const association = {
  scopeId: scope,
  normalizedMint: MINT_URL,
  unit: "msat" as const,
  keysetId: keyset.id,
  recoveryComplete: true,
};
const signer = new NDKPrivateKeySigner(
  browserAccountRecords()["bitcaster-settings"].state.nsecSecret!,
);
const otherSigner = new NDKPrivateKeySigner("22".repeat(32));
const ndk = { signer };
let wallet: Wallet;
let walletOfPage = () => wallet;
const state = {
  mnemonic: MNEMONIC,
  pairedPubkey: accountKey,
  activeMintUrl: "https://other.example",
  mints: [{ url: MINT_URL }],
  getWalletForUnit: async () => walletOfPage(),
};
vi.mock("@/lib/nostr", () => ({ getNdk: () => ndk }));
const market = vi.hoisted(() => ({ DEFAULT_MINT_URL: "https://mint.example" }));
vi.mock("@/stores/wallet", () => ({
  get DEFAULT_MINT_URL() {
    return market.DEFAULT_MINT_URL;
  },
  useWalletStore: { getState: () => state },
  getWalletForMnemonicUnit: async () => walletOfPage(),
}));
vi.mock("@/lib/browserCtfRangeOrderSubmission", () => ({
  recoverBrowserCtfRangeOrders: async () => ({ recovered: 0, pending: [] }),
}));

type Outputs = FunderSharePaymentRequest["outputs"];
let mint: FakeMint;
let locks: ReturnType<typeof installTestLockManager>;
let db: BitcasterDB;
const connections: BitcasterDB[] = [];
const requests: Outputs[] = [];
/** The outputs of the one payment of each market. */
const payments = new Map<string, Outputs>();
const answers: string[] = [];
const onPayment = vi.fn();
const headers: Headers[] = [];

/** The mint signs the swap of a payment. This can also occur after the engine answered its request. */
function commit(source: Outputs, id = conditionId, foreign = false) {
  const outputs = source.map((output, i) => {
    const counter = foreign
      ? 10 + i
      : Array.from({ length: 8 }, (_, n) => n).find((n) => blindedOutput(keyset, n) === output.B_)!;
    mint.sign({ keyset, counter, amount: output.amount, state: "UNSPENT" });
    return { ...output, B_: blindedOutput(keyset, counter) };
  });
  payments.set(id, outputs);
  return outputs;
}

async function payment(conditionId: string, init: RequestInit) {
  const sent: Outputs = JSON.parse(String(init.body)).outputs;
  requests.push(sent);
  headers.push(new Headers(init.headers));
  await onPayment();
  const answer = answers.shift();
  if (answer === "pending") return new Response(null, { status: 202 });
  if (answer?.startsWith("funder-share-")) return Response.json({ code: answer }, { status: 409 });
  const outputs =
    payments.get(conditionId) ??
    commit(answer === "older" ? requests[0] : sent, conditionId, answer === "foreign");
  if (answer === "lost") throw new TypeError("lost response");
  const result = await mint.fetch(MINT_URL + "/v1/restore", {
    method: "POST",
    body: JSON.stringify({ outputs }),
  });
  const { signatures } = await result.json();
  return Response.json({
    conditionId,
    amountMsat: share.amountMsat,
    outputs: outputs.map((o, i) => ({ ...o, ...signatures[i] })),
  });
}

async function loadWallet(url = MINT_URL) {
  const loaded = new Wallet(new Mint(url), { unit: "msat", bip39seed: SEED });
  await loaded.loadMint();
  return loaded;
}

async function openTab(mnemonic = MNEMONIC, start = async () => {}) {
  vi.resetModules();
  await start();
  const profile = await import("../browserWalletProfile");
  profile.setActiveBrowserWalletProfile(mnemonic);
  const proofs = await import("@/stores/proof-db");
  proofs.activateBrowserWalletDatabase(profile.activeBrowserWalletScopeId()!);
  connections.push(proofs.db);
  await proofs.db.open();
  const api = await import("../browserFunderShare");
  const cashu = await import("../cashu");
  return {
    db: proofs.db,
    profile,
    pay: (id = conditionId, amountMsat = share.amountMsat) =>
      api.cashOutBrowserFunderShare(id, amountMsat),
    recover: async (...args: Parameters<typeof recoverKeysetCountersForMint>) =>
      cashu.recoverKeysetCountersForMint(...args),
    read: async () => {
      const { accountSubject, activation, ...shares } = await api.readBrowserFunderShares();
      expect(accountSubject).toBe(state.pairedPubkey);
      expect(activation).toBe(profile.activeBrowserWalletActivation());
      return shares;
    },
    activity: () => api.readFunderSharePayouts("wallet"),
  };
}
let tab: Awaited<ReturnType<typeof openTab>>;
function useAccount(account: NDKPrivateKeySigner) {
  ndk.signer = account;
  state.pairedPubkey = account.pubkey;
  storeBrowserAccount({ pairedPubkey: account.pubkey });
}
async function reload() {
  db.close();
  tab = await openTab();
  db = tab.db;
}
const cursor = async () => (await db.walletCounterCursors.get([scope, keyset.id]))?.next;
const open = () => db.proofOperations.where("state").equals("prepared").count();

beforeEach(async () => {
  locks = installTestLockManager();
  mint = new FakeMint(keyset, []);
  market.DEFAULT_MINT_URL = MINT_URL;
  ndk.signer = signer;
  Object.assign(state, {
    mnemonic: MNEMONIC,
    pairedPubkey: accountKey,
    mints: [{ url: MINT_URL }],
  });
  storeBrowserAccount({});
  requests.length = headers.length = answers.length = 0;
  payments.clear();
  onPayment.mockReset();
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    const match = String(url).match(/\/markets\/([a-f0-9]+)\/funder-share\/payment$/);
    return match ? payment(match[1], init!) : mint.fetch(url, init);
  });
  wallet = await loadWallet();
  walletOfPage = () => wallet;
  tab = await openTab();
  db = tab.db;
  await db.walletCounterAssociations.put(association);
});
afterEach(async () => {
  cleanup();
  locks.restore();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  const names = new Set(connections.map((c) => c.name));
  for (const c of connections.splice(0)) c.close();
  for (const name of names) await Dexie.delete(name);
});

async function credited(start = 0) {
  expect(await selectableHoldings(db)).toEqual([
    regularHolding(keyset, 2),
    regularHolding(keyset, 4),
  ]);
  expect(await db.proofs.count()).toBe(2);
  const backups = await db.custodyProofBackupAuthorities.toArray();
  expect(backups).toHaveLength(2);
  for (const counter of [start, start + 1])
    expect(backups).toContainEqual(
      expect.objectContaining({
        backupState: "local-only",
        derivationLocator: { schemaVersion: 1, kind: "nut13", keysetId: keyset.id, counter },
      }),
    );
  expect(await open()).toBe(0);
  expect(await tab.read()).toEqual({
    unfinished: [],
    paid: [{ ...share, paidAtMs: expect.any(Number) }],
    settled: [conditionId],
  });
}

it("does not list payouts for an unpaired legacy wallet", async () => {
  storeBrowserAccount(legacyWalletOnly(MNEMONIC));
  Object.assign(state, { pairedPubkey: null });
  await expect(tab.read()).rejects.toThrow();
});

it("checks the persisted pair and membership of the market mint before reading", async () => {
  const query = vi.spyOn(db.proofOperations, "where");
  storeBrowserAccount({ pairedPubkey: otherSigner.pubkey });
  await expect(tab.read()).rejects.toThrow();
  expect(query).not.toHaveBeenCalled();
  storeBrowserAccount({});
  state.mints = [{ url: state.activeMintUrl }];
  await expect(tab.read()).rejects.toThrow();
  state.mints.push({ url: MINT_URL });
  expect(await tab.read()).toEqual(empty);
});

it("rejects a late response after the database is reopened for the same profile", async () => {
  const proofs = await import("@/stores/proof-db");
  answers.push("pending");
  onPayment.mockImplementationOnce(() => {
    proofs.activateBrowserWalletDatabase("custody:wallet:" + "c".repeat(64));
    connections.push(proofs.db);
    proofs.activateBrowserWalletDatabase(scope);
    connections.push(proofs.db);
  });
  await expect(tab.pay()).rejects.toThrow();
  expect(requests).toHaveLength(1);
  expect(await proofs.db.proofOperations.where("state").equals("prepared").count()).toBe(1);
});

it("uses the market mint and paired signer, reserves before sending and imports once", async () => {
  const lock = vi.spyOn(locks.manager, "request");
  const remove = vi.spyOn(db.proofs, "bulkDelete");
  const held: boolean[] = [];
  db.proofOperations.hook("creating", () => {
    held.push(locks.manager.held("bitcaster:wallet-profile:" + scope));
  });
  onPayment.mockImplementationOnce(async () => {
    expect(await open()).toBe(1);
    expect(await cursor()).toBe(2);
  });
  expect(await tab.pay()).toBe("paid");
  expect(lock).toHaveBeenCalledWith(
    `bitcaster:funder-share:${scope}:${accountKey}:${MINT_URL}:${conditionId}`,
    { mode: "exclusive" },
    expect.any(Function),
  );
  expect(held).toEqual([true]);
  expect(remove).not.toHaveBeenCalled();
  expect(JSON.parse(atob(headers[0].get("authorization")!.slice(6))).pubkey).toBe(accountKey);
  await credited();
  expect(await tab.pay()).toBe("paid");
  expect(requests).toHaveLength(1);
});

it("derives one stable Activity entry from each paid share", async () => {
  answers.push("lost");
  await tab.pay();
  expect(await tab.activity()).toEqual([]);
  await tab.pay();
  const [entry, ...others] = await tab.activity();
  expect(others).toEqual([]);
  expect(entry).toEqual({
    id: `funder-share:${conditionId}`,
    walletId: "wallet",
    type: "payout_claimed",
    amountSubunits: share.amountMsat,
    baseAsset: "sat",
    date: new Date((await tab.read()).paid[0].paidAtMs).toISOString(),
    status: "completed",
    marketId: conditionId,
    txId: null,
    lightningInvoice: null,
  });
  await reload();
  await tab.pay();
  expect(await tab.activity()).toEqual([entry]);
});

it("replays the exact plan after a lost answer and a reload", async () => {
  answers.push("lost");
  expect(await tab.pay()).toBe("pending");
  await reload();
  expect(await tab.read()).toEqual({ ...empty, unfinished: [share] });
  expect(requests).toHaveLength(1);
  expect(await tab.pay()).toBe("paid");
  expect(requests[1]).toEqual(requests[0]);
  expect(await cursor()).toBe(2);
  await credited();
});

const replace = "funder-share-new-outputs-required";
it.each([
  ["older", 0],
  ["newest", 2],
] as const)("retains two attempts and imports only the %s winner", async (answer, start) => {
  answers.push(replace, "pending", answer);
  expect(await tab.pay()).toBe("pending");
  expect(await open()).toBe(2);
  expect(await tab.read()).toEqual({ ...empty, unfinished: [share] });
  expect(await tab.pay()).toBe("paid");
  expect(requests[0]).not.toEqual(requests[1]);
  expect(requests[2]).toEqual(requests[1]);
  expect(await cursor()).toBe(4);
  await credited(start);
  const rows = await db.proofOperations.toArray();
  expect(
    rows.find((row) => row.metadata.attemptIndex === (start === 0 ? 1 : 0))?.metadata.outcome,
  ).toBe("superseded");
  expect(await tab.pay()).toBe("paid");
  expect(requests).toHaveLength(3);
});
it("retains payment elsewhere without local credit or activity", async () => {
  answers.push(replace, "foreign");
  expect(await tab.pay()).toBe("paid-elsewhere");
  expect(await tab.pay()).toBe("paid-elsewhere");
  expect(requests).toHaveLength(2);
  expect(await open()).toBe(0);
  expect(await cursor()).toBe(4);
  expect(await db.custodyProofs.count()).toBe(0);
  expect(await tab.read()).toEqual({ ...empty, settled: [conditionId] });
});
it("ends both plans of a payment elsewhere in one step", async () => {
  answers.push(replace, "pending");
  await tab.pay();
  let writes = 0;
  db.proofOperations.hook("updating", () => {
    if (++writes === 2) throw new Error("stop");
  });
  answers.push("foreign");
  await expect(tab.pay()).rejects.toThrow("stop");
  await reload();
  expect(await open()).toBe(2);
  expect(await tab.pay()).toBe("paid-elsewhere");
  expect(await open()).toBe(0);
  expect(await db.custodyProofs.count()).toBe(0);
});
const refusals = ["not-final", "nothing-payable"].map((code) => "funder-share-" + code);
const unfinished = { ...empty, unfinished: [share] };
it.each(
  refusals.flatMap((code) => [
    { code, before: 1 },
    { code, before: 2 },
    { code, before: 3 },
  ]),
)("credits the swap that commits before answer $before of $code", async ({ code, before }) => {
  answers.push(code, code);
  onPayment.mockImplementation(() => {
    if (requests.length === before) commit(requests[0]);
  });
  for (const attempt of [1, 2]) {
    expect(await tab.pay()).toBe("pending");
    expect(await tab.read()).toEqual(unfinished);
    expect(await db.custodyProofs.count()).toBe(0);
    expect(requests).toHaveLength(attempt);
    await reload();
  }
  expect(await tab.pay()).toBe("paid");
  await reload();
  expect(await tab.pay()).toBe("paid");
  expect(requests).toEqual([requests[0], requests[0], requests[0]]);
  expect(await cursor()).toBe(2);
  await credited();
});
it.each(refusals)("ends without credit after %s if another wallet was paid", async (code) => {
  answers.push(code, "foreign");
  expect(await tab.pay()).toBe("pending");
  await reload();
  expect(await tab.pay()).toBe("paid-elsewhere");
  await reload();
  expect(await tab.pay()).toBe("paid-elsewhere");
  expect(requests).toHaveLength(2);
  expect(await db.custodyProofs.count()).toBe(0);
  expect(await tab.read()).toEqual({ ...empty, settled: [conditionId] });
});

it.each([
  ["first", 0],
  ["second", 1],
])("credits the %s of two plans if its swap commits after a refusal", async (_, winner) => {
  answers.push(replace, "pending", refusals[0]);
  expect(await tab.pay()).toBe("pending");
  await reload();
  expect(await tab.pay()).toBe("pending");
  expect(await open()).toBe(2);
  commit(requests[winner]);
  await reload();
  expect(await tab.pay()).toBe("paid");
  expect(requests.slice(2)).toEqual([requests[1], requests[1]]);
  expect(await cursor()).toBe(4);
  await credited(2 * winner);
});
it("imports a plan once if two retries end together", async () => {
  answers.push(refusals[0]);
  expect(await tab.pay()).toBe("pending");
  // Without the lock of the click, only the database stops the second import.
  const request = locks.manager.request.bind(locks.manager) as (...args: unknown[]) => unknown;
  vi.spyOn(locks.manager, "request").mockImplementation(((name: string, ...rest: unknown[]) =>
    name.startsWith("bitcaster:funder-share:")
      ? (rest.at(-1) as () => unknown)()
      : request(name, ...rest)) as typeof locks.manager.request);
  const other = await openTab();
  const results = await Promise.allSettled([tab.pay(), other.pay()]);
  // The second close finds no open plan, and it writes nothing.
  expect(
    results.map((r) => (r.status === "fulfilled" ? r.value : r.reason.message)).sort(),
  ).toEqual(["Open funder share plans changed", "paid"]);
  expect(requests).toHaveLength(3);
  expect(await other.pay()).toBe("paid");
  await credited();
});
it("ends without credit if another client of the seed was paid with one of its counters", async () => {
  answers.push("pending");
  expect(await tab.pay()).toBe("pending");
  const other = requests[0].map((o, i) => ({ ...o, B_: blindedOutput(keyset, 1 + i) }));
  expect(other[0].B_).toBe(requests[0][1].B_);
  commit(other);
  expect(await tab.pay()).toBe("paid-elsewhere");
  expect(await tab.read()).toEqual({ ...empty, settled: [conditionId] });
  expect(await db.custodyProofs.count()).toBe(0);
  // The plan does not hold the scan back any more, and the scan finds the ecash of the other client.
  const { rescanBrowserRegularKeyset } = await import("../cashu");
  await rescanBrowserRegularKeyset({ mintUrl: MINT_URL, keysetId: keyset.id, startCounter: 0 });
  expect(await selectableHoldings(db)).toEqual([
    regularHolding(keyset, 2),
    regularHolding(keyset, 4),
  ]);
  expect(await cursor()).toBeGreaterThanOrEqual(3);
}, 20000);
it("serializes two independent tabs and a double click", async () => {
  const other = await openTab();
  expect(await Promise.all([tab.pay(), other.pay(), tab.pay()])).toEqual(["paid", "paid", "paid"]);
  expect(requests).toHaveLength(1);
  expect(await db.proofOperations.count()).toBe(1);
  await credited();
});
it("keeps separate conditions on the same shared keyset cursor", async () => {
  const second = "b".repeat(64);
  answers.push(replace, "pending");
  expect(await tab.pay()).toBe("pending");
  expect(await tab.pay(second)).toBe("paid");
  expect(await tab.read()).toEqual({
    unfinished: [share],
    paid: [{ conditionId: second, amountMsat: 6, paidAtMs: expect.any(Number) }],
    settled: [second],
  });
  expect(await cursor()).toBe(6);
  expect(await open()).toBe(2);
  expect(await tab.pay()).toBe("paid");
  expect(await open()).toBe(0);
  expect((await tab.read()).paid).toHaveLength(2);
  expect(await db.custodyProofs.count()).toBe(4);
  expect(await cursor()).toBe(6);
});

it("isolates open and paid rows from another account or wallet", async () => {
  answers.push("pending");
  await tab.pay();
  for (const phase of ["open", "paid"]) {
    if (phase === "paid") await tab.pay();
    useAccount(otherSigner);
    expect(await tab.read()).toEqual(empty);
    useAccount(signer);
    state.mnemonic = "legal winner thank year wave sausage worth useful legal winner thank yellow";
    storeBrowserAccount({ mnemonic: state.mnemonic });
    const other = await openTab(state.mnemonic);
    expect(await other.read()).toEqual(empty);
    await other.db.proofOperations.bulkPut(await db.proofOperations.toArray());
    expect(await other.read()).toEqual(empty);
    state.mnemonic = MNEMONIC;
    storeBrowserAccount({});
  }
});
it("isolates open and paid rows from another mint", async () => {
  answers.push("pending");
  for (const result of ["pending", "paid"]) {
    expect(await tab.pay()).toBe(result);
    market.DEFAULT_MINT_URL = state.activeMintUrl;
    state.mints.push({ url: state.activeMintUrl });
    expect(await tab.read()).toEqual(empty);
    market.DEFAULT_MINT_URL = MINT_URL;
  }
});
it("refuses to read a share journal from a different activation or database", async () => {
  const other = "legal winner thank year wave sausage worth useful legal winner thank yellow";
  tab.profile.setActiveBrowserWalletProfile(other);
  await expect(tab.read()).rejects.toThrow();
  tab.profile.setActiveBrowserWalletProfile(MNEMONIC);
  const proofs = await import("@/stores/proof-db");
  proofs.activateBrowserWalletDatabase(tab.profile.browserWalletScopeIdFromMnemonic(other)!);
  connections.push(proofs.db);
  await expect(tab.read()).rejects.toThrow();
});

it("ignores a paid marker on a still prepared plan", async () => {
  answers.push("pending");
  await tab.pay();
  const [row] = await db.proofOperations.toArray();
  await db.proofOperations.update(row.operationId, { "metadata.outcome": "paid" });
  expect(await tab.read()).toEqual(unfinished);
  expect(await tab.pay()).toBe("paid");
  await credited();
});

it("does not treat a failed attempt as an open plan", async () => {
  answers.push("pending", "pending");
  await tab.pay();
  const [row] = await db.proofOperations.toArray();
  await db.proofOperations.update(row.operationId, { state: "Failed" });
  expect(await tab.pay()).toBe("pending");
  expect(requests[1]).not.toEqual(requests[0]);
  expect(await cursor()).toBe(4);
});

it("rejects invalid attempt indices and gaps before retrying", async () => {
  answers.push("pending");
  expect(await tab.pay()).toBe("pending");
  const [row] = await db.proofOperations.toArray();
  for (const index of [-1, 0.5, "0", 2 ** 53]) {
    await db.proofOperations.update(row.operationId, { "metadata.attemptIndex": index });
    await expect(tab.read()).rejects.toThrow();
  }
  await db.proofOperations.update(row.operationId, { "metadata.attemptIndex": 1 });
  await expect(tab.pay()).rejects.toThrow();
  expect(requests).toHaveLength(1);
  expect(await cursor()).toBe(2);
  expect(await open()).toBe(1);
});

it("refuses a signer from a different account before reserving counters", async () => {
  const lock = vi.spyOn(locks.manager, "request");
  ndk.signer = otherSigner;
  await expect(tab.pay()).rejects.toThrow();
  expect(lock).not.toHaveBeenCalled();
  expect(requests).toHaveLength(0);
  expect(await open()).toBe(0);
  expect(await cursor()).toBeUndefined();
});

it.each([
  "signer",
  "profile",
  "reactivation",
  "mint",
  "persisted account",
  "mnemonic",
  "account",
  "seed words",
  "mint URL",
  "signer instance",
  "signer revision",
])("rejects a changed %s before close", async (change) => {
  const { advanceNostrSignerRevision } = await import("../nostrSignerRevision");
  onPayment.mockImplementationOnce(() => {
    if (change === "signer") ndk.signer = new NDKPrivateKeySigner("22".repeat(32));
    if (change === "profile") tab.profile.setActiveBrowserWalletProfile("");
    if (change === "reactivation") tab.profile.setActiveBrowserWalletProfile(MNEMONIC);
    if (change === "mint") state.mints = [];
    if (change === "persisted account") localStorage.clear();
    if (change === "mnemonic") state.mnemonic = "";
    if (change === "account") state.pairedPubkey = otherSigner.pubkey;
    if (change === "seed words") storeBrowserAccount({ mnemonic: "other words" });
    if (change === "mint URL") market.DEFAULT_MINT_URL = state.activeMintUrl;
    if (change === "signer instance")
      ndk.signer = new NDKPrivateKeySigner(
        browserAccountRecords()["bitcaster-settings"].state.nsecSecret!,
      );
    if (change === "signer revision") advanceNostrSignerRevision();
  });
  await expect(tab.pay()).rejects.toThrow();
  expect(await open()).toBe(1);
  expect(await db.custodyProofs.count()).toBe(0);
});
it("discards a payout list if the account changes during the read", async () => {
  await tab.pay();
  db.proofOperations.hook("reading", (row) => {
    useAccount(otherSigner);
    return row;
  });
  await expect(tab.activity()).rejects.toThrow();
});

it.each(["append", "close"])("rolls back a signer change during %s", async (step) => {
  const change = () => {
    ndk.signer = otherSigner;
  };
  if (step === "append") db.proofOperations.hook("creating", change);
  else db.proofOperations.hook("updating", change);
  await expect(tab.pay()).rejects.toThrow();
  expect(await cursor()).toBe(step === "append" ? undefined : 2);
  expect(await open()).toBe(step === "append" ? 0 : 1);
  expect(await db.custodyProofs.count()).toBe(0);
});

it("rechecks the signer before reading a queued cash-out", async () => {
  const query = vi.spyOn(db.proofOperations, "where");
  const payment = tab.pay();
  ndk.signer = otherSigner;
  await expect(payment).rejects.toThrow();
  expect(query).not.toHaveBeenCalled();
});

it("refuses to allocate before recovery completes", async () => {
  await db.walletCounterAssociations.clear();
  mint.failRestore = true;
  await expect(tab.pay()).rejects.toThrow();
  expect(requests).toHaveLength(0);
  expect(await cursor()).toBeUndefined();
  expect(await open()).toBe(0);
  mint.failRestore = false;
  const retired = regularKeyset(2);
  mint.retired.push(retired);
  answers.push("pending");
  expect(await tab.pay()).toBe("pending");
  expect(mint.scanned(retired)).toBe(false);
});

it("does not start recovery after the signer changes during the counter check", async () => {
  await db.walletCounterAssociations.put({ ...association, recoveryComplete: false });
  db.walletCounterAssociations.hook("reading", (row) => {
    ndk.signer = otherSigner;
    return row;
  });
  await expect(tab.pay()).rejects.toThrow();
  expect(mint.scanned(keyset)).toBe(false);
});
it("rolls back cursor and journal together if the plan write fails", async () => {
  const stop = () => {
    throw new Error("stop");
  };
  db.proofOperations.hook("creating", stop);
  await expect(tab.pay()).rejects.toThrow("stop");
  db.proofOperations.hook("creating").unsubscribe(stop);
  expect(await cursor()).toBeUndefined();
  expect(await open()).toBe(0);
  expect(requests).toHaveLength(0);
  expect(await tab.pay()).toBe("paid");
  await credited();
});
it("interrupts each successive write of a two-plan close and retries the same payment", async () => {
  answers.push(replace, "pending");
  await tab.pay();
  let stopAt = 1;
  let writes = 0;
  const checkpoint = () => {
    if (++writes === stopAt) throw new Error("stop");
  };
  for (const table of db.tables) {
    // Start at the claim, after one-time creation of the empty scope.
    if (table.name !== "custodyScopes") table.hook("creating", checkpoint);
    table.hook("updating", checkpoint);
    table.hook("deleting", checkpoint);
  }
  for (; stopAt < 40; stopAt++) {
    writes = 0;
    answers.push("older");
    await expect(tab.pay()).rejects.toThrow("stop");
    expect(await cursor()).toBe(4);
    // The last write releases the scope after the atomic close already committed.
    if ((await open()) === 0) break;
    expect(await open()).toBe(2);
    for (const table of [
      db.proofs,
      db.custodyProofs,
      db.custodyProofBackupAuthorities,
      db.custodyOperations,
      db.custodyArtifacts,
    ])
      expect(await table.count()).toBe(0);
  }
  expect(stopAt).toBeGreaterThan(8);
  await credited();
  const sent = requests.length;
  expect(await tab.pay()).toBe("paid");
  expect(requests).toHaveLength(sent);
}, 30000);
it("blocks wallet and mint removal, covers the keyset and leaves the plan alone during recovery", async () => {
  answers.push("pending");
  await tab.pay();
  expect(await removalWorkCheck(db, scope)).toBe("active-wallet-work");
  const proofs = await import("@/stores/proof-db");
  expect(await proofs.hasOpenFunderShare(scope, MINT_URL)).toBe(true);
  expect(await proofs.hasOpenFunderShare(scope, state.activeMintUrl)).toBe(false);
  const index = await import("../browserRecoveryIndex");
  expect(await index.readBrowserRecoveryIndexLocalEntries(db, scope)).toEqual([indexEntry(keyset)]);
  const { recoverPendingWalletMints } = await import("../cashu");
  expect(await recoverPendingWalletMints()).toEqual({ pending: 0 });
  const pass = vi.spyOn(index, "uploadBrowserRecoveryIndexAfterRecovery");
  const { useBrowserCtfRangeOrderRecovery } =
    await import("@/hooks/useBrowserCtfRangeOrderRecovery");
  renderHook(() =>
    useBrowserCtfRangeOrderRecovery({
      nostrSignerReady: true,
      walletMnemonic: MNEMONIC,
      walletMintUrls: MINT_URL,
    }),
  );
  await vi.waitFor(() => expect(pass).toHaveBeenCalledTimes(1), { timeout: 10000 });
  window.dispatchEvent(new window.Event("online"));
  await vi.waitFor(() => expect(pass).toHaveBeenCalledTimes(2));
  expect(requests).toHaveLength(1);
  expect(await open()).toBe(1);
}, 20000);
it("recovers signed outputs by seed after loss of the local database", async () => {
  answers.push("lost");
  await tab.pay();
  await db.delete();
  tab = await openTab();
  db = tab.db;
  const { recoverKeysetCountersForMint } = await import("../cashu");
  await recoverKeysetCountersForMint(MINT_URL, { unit: "msat", keysetId: keyset.id });
  expect(await selectableHoldings(db)).toEqual([
    regularHolding(keyset, 2),
    regularHolding(keyset, 4),
  ]);
  expect(await cursor()).toBeGreaterThanOrEqual(2);
  expect(requests).toHaveLength(1);
}, 20000);

it("does not dispatch if the wallet changes while authorizing the POST", async () => {
  const sign = signer.sign.bind(signer);
  vi.spyOn(signer, "sign").mockImplementationOnce(async (event) => {
    const signature = await sign(event);
    tab.profile.setActiveBrowserWalletProfile("");
    return signature;
  });
  await expect(tab.pay()).rejects.toThrow();
  expect(requests).toHaveLength(0);
  expect(await open()).toBe(1);
});

it("keeps a rescan from admitting a lost payment before explicit retry", async () => {
  answers.push("lost");
  expect(await tab.pay()).toBe("pending");
  const { rescanBrowserRegularKeyset } = await import("../cashu");
  const result = await rescanBrowserRegularKeyset({
    mintUrl: MINT_URL,
    keysetId: keyset.id,
    startCounter: 0,
  });
  expect(result.postponedKeysets).toEqual([keyset.id]);
  expect(await db.custodyProofs.count()).toBe(0);
  expect(await open()).toBe(1);
  expect(await tab.pay()).toBe("paid");
  await credited();
}, 20000);

it("does not replace a plan that disappeared during payment", async () => {
  answers.push(replace);
  onPayment.mockImplementationOnce(() => db.proofOperations.clear());
  await expect(tab.pay()).rejects.toThrow();
  expect(requests).toHaveLength(1);
  expect(await cursor()).toBe(2);
  expect(await open()).toBe(0);
});

it("rejects reordered plans even when the count and first plan still match", async () => {
  answers.push(replace, "pending", replace, "pending", "older");
  await tab.pay();
  await tab.pay();
  onPayment.mockImplementationOnce(async () => {
    for (const row of await db.proofOperations.toArray()) {
      const index = row.metadata.attemptIndex;
      if (index === 1 || index === 2)
        await db.proofOperations.update(row.operationId, {
          "metadata.attemptIndex": index === 1 ? 2 : 1,
        });
    }
  });
  await expect(tab.pay()).rejects.toThrow();
  expect(await db.custodyProofs.count()).toBe(0);
  expect(await open()).toBe(3);
});

it.each([0, 1])(
  "rolls back admission when another writer removes plan %i during payment",
  async (index) => {
    answers.push(replace, "pending", "older");
    await tab.pay();
    onPayment.mockImplementationOnce(async () => {
      const row = (await db.proofOperations.toArray()).find(
        (row) => row.metadata.attemptIndex === index,
      )!;
      await db.proofOperations.update(row.operationId, { state: "Failed" });
    });
    await expect(tab.pay()).rejects.toThrow(/plans changed|Incomplete funder share/);
    expect(await db.custodyProofs.count()).toBe(0);
    expect(await db.proofs.count()).toBe(0);
    expect(await open()).toBe(1);
    expect(await cursor()).toBe(4);
  },
);

it("does not overwrite a competing reservation between snapshot and append", async () => {
  const { BrowserWalletCounterDexieStore } = await import("@/stores/browser-wallet-counter-db");
  const prototype = BrowserWalletCounterDexieStore.prototype;
  const snapshot = prototype.readSnapshotInContext;
  vi.spyOn(prototype, "readSnapshotInContext").mockImplementationOnce(async function (
    this: InstanceType<typeof BrowserWalletCounterDexieStore>,
    target,
    id,
  ) {
    const result = await snapshot.call(this, target, id);
    await db.walletCounterCursors.put({ scopeId: scope, keysetId: id, next: 4 });
    return result;
  });
  await expect(tab.pay()).rejects.toThrow();
  expect(await open()).toBe(0);
  expect(requests).toHaveLength(0);
  expect(await cursor()).toBe(4);
  expect(await tab.pay()).toBe("paid");
  await credited(4);
});

it("rejects a wallet of another mint even when the keys match", async () => {
  const original = mint;
  mint = new FakeMint(keyset, [], state.activeMintUrl);
  wallet = await loadWallet(state.activeMintUrl);
  mint = original;
  await expect(tab.pay()).rejects.toThrow();
  expect(await open()).toBe(1);
  expect(await db.custodyProofs.count()).toBe(0);
});

it("loads the winning keyset before crediting a stale wallet", async () => {
  const previous = regularKeyset(2);
  mint = new FakeMint(previous, []);
  wallet = await loadWallet();
  mint = new FakeMint(keyset, []);
  mint.retired.push(previous);
  expect(await tab.pay()).toBe("paid");
  await credited();
});

it("asks for a payment with a keyset that is newer than the wallet of the page", async () => {
  type Store = typeof import("@/stores/wallet");
  let store!: Store;
  tab = await openTab(MNEMONIC, async () => {
    store = await vi.importActual<Store>("@/stores/wallet");
  });
  db = tab.db;
  // The page keeps this wallet in the cache of the real store.
  const cached = () => store.getWalletForMnemonicUnit(MINT_URL, "msat", MNEMONIC);
  wallet = await cached();
  const newer = regularKeyset(2);
  mint = new FakeMint(newer, []);
  mint.retired.push(keyset);
  expect(await cached()).toBe(wallet);
  answers.push("pending");
  expect(await tab.pay()).toBe("pending");
  expect(requests).toEqual([[expect.objectContaining({ id: newer.id }), expect.anything()]]);
});

/** What a transaction is for, from its tables. */
function stepOf([first, ...others]: string[]) {
  if (first === "custodyScopes") return others.length ? "close" : "lease";
  if (first === "proofOperations") return others.length ? "append" : "close";
  return "counter";
}

/** One browser with two tabs and its own database. Each page keeps its wallet until a reload. */
async function sequenceBrowser(indexedDB: IDBFactory) {
  const { dependencies } = Dexie;
  const shared = dependencies.indexedDB;
  dependencies.indexedDB = indexedDB;
  const tabs = [await openTab(), await openTab()];
  const reader = new Dexie(tabs[0].db.name);
  dependencies.indexedDB = shared;
  connections.push(reader as BitcasterDB);
  await reader.open();
  const rows = (table: string) => reader.table(table).toArray();
  const tables = (args: unknown[]) =>
    (args.slice(1, -1).flat() as Table[]).map((table) => table.name);
  for (const { db } of tabs) {
    const transaction = db.transaction.bind(db) as (...args: unknown[]) => Promise<unknown>;
    db.transaction = ((...args: unknown[]) =>
      Dexie.currentTransaction
        ? transaction(...args)
        : boundary(stepOf(tables(args)), () => transaction(...args))) as typeof db.transaction;
  }
  const wallets: Wallet[] = [];
  const browser: ShareWallet = {
    async read() {
      const plans = (await rows("proofOperations"))
        .filter(({ kind }) => kind === "funder-share")
        .sort((a, b) => a.metadata.attemptIndex - b.metadata.attemptIndex)
        .map((row) => {
          const isPaid = row.metadata.outcome === "paid";
          return storedPlan(
            row.metadata,
            row.state === "prepared" ? "open" : isPaid ? "paid" : "ended",
            row,
          );
        });
      const cursors = await rows("walletCounterCursors");
      const storedProof = ({ secret, amount, id, C }: Proof, row: unknown) => {
        return { secret, amount: Number(amount), id, C, row };
      };
      const custody = (await rows("custodyProofs")).map((row) =>
        storedProof(JSON.parse(new TextDecoder().decode(row.proofBody)), row),
      );
      const spendable = (await rows("proofs")).map((row) => storedProof(row, row));
      const counters = Object.fromEntries(cursors.map((row) => [row.keysetId, row.next]));
      return { plans, counters, proofs: [custody, spendable] };
    },
    async restart(tab) {
      tabs[tab].db.close();
      await tabs[tab].db.open();
      wallets[tab] = await loadWallet();
    },
    async cashOut({ accountSubject, conditionId, amountMsat }, tab) {
      if (accountSubject !== state.pairedPubkey)
        useAccount(accountSubject === accountKey ? signer : otherSigner);
      return tabs[tab].pay(conditionId, amountMsat);
    },
    async recover(tab) {
      const completed: string[] = [];
      for (const keysetId of SEQUENCE_KEYSET_IDS) {
        const options = { unit: "msat", keysetId, force: true } as const;
        const result = await tabs[tab].recover(MINT_URL, options);
        if (result.complete) completed.push(keysetId);
      }
      return completed;
    },
  };
  return {
    wallets,
    async start() {
      await Promise.all(tabs[0].db.tables.map((table) => table.clear()));
      // The recovery of a keyset that the mint makes later is a part of the cash-out.
      const keysetId = SEQUENCE_KEYSET_IDS[0];
      await tabs[0].db.walletCounterAssociations.put({ ...association, keysetId });
      for (const tab of tabs.keys()) wallets[tab] = await loadWallet();
      return browser;
    },
  };
}

it("keeps the rules of the store in random sequences", async () => {
  let world: ShareWorld;
  vi.stubGlobal("fetch", (...args: Parameters<typeof fetch>) => world.fetch(...args));
  const request = locks.manager.request.bind(locks.manager) as (...args: unknown[]) => unknown;
  vi.spyOn(locks.manager, "request").mockImplementation(((name: string, ...rest: unknown[]) => {
    const action = rest.at(-1) as () => Promise<unknown>;
    if (name.startsWith("bitcaster:funder-share:")) return action();
    return waitForLock(
      (granted) => request(runningTask()?.wallet + name, granted) as Promise<unknown>,
      action,
    );
  }) as typeof locks.manager.request);
  const browsers = [
    await sequenceBrowser(new IDBFactory()),
    await sequenceBrowser(new IDBFactory()),
  ];
  walletOfPage = () => {
    const task = runningTask()!;
    return browsers[task.wallet].wallets[task.tab];
  };
  await checkFunderShareSequences(
    {
      seed: SEED,
      accounts: [accountKey, otherSigner.pubkey],
      open(next, i) {
        world = next;
        return browsers[i].start();
      },
      conflicts: [
        "Funder share plan changed",
        "Open funder share plans changed",
        "browser wallet counter snapshot changed",
      ],
      postpones: (plan, keysetId, isSigned) =>
        plan.some((output) => output.id === keysetId && isSigned(output)),
    },
    [28, 31, 53, 57],
  );
  // A long run by hand needs this time.
}, 1_800_000);
vi.mock("../browserCtfRangeOrderOutputCheck", () => ({
  browserSeedCounterRestoreClient: () => ({ restore: async () => ({ outputs: [] }) }),
}));
