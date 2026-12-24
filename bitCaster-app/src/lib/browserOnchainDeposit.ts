import Dexie, { liveQuery } from "dexie";
import { useNotificationsStore } from "@/stores/notifications";
import {
  type CounterSource,
  type MintQuoteOnchainResponse,
  type OperationCounters,
  type Proof,
  type Wallet as CashuWallet,
} from "@cashu/cashu-ts";
import {
  bindDurableOnchainMintQuoteOperation,
  decodeDurableOnchainMintQuote,
  type DurableOnchainMintQuote,
} from "@bitcaster/client-sdk/durableOnchainMintQuote";
import {
  hydrateDurableWalletMintPreview,
  restoreSignedMintOutputs,
  serializeDurableWalletMintOperation,
  toDurableCustodyProofOperationInput,
  type DurableWalletOutputData,
} from "@bitcaster/client-sdk/durableWalletOperation";
import { COLLATERAL_UNIT_REGISTRY } from "@bitcaster/client-sdk/marketUnits";
import { requireNut20QuoteKeyCounter } from "@bitcaster/client-sdk/nut20QuoteKey";
import { sumProofs } from "@bitcaster/client-sdk/proofSelection";
import type { ActivityDisplayItem } from "@/types/portfolio";
import {
  checkOnchainDeposits,
  isMintRefusal,
  mintOnchainDeposit,
  openOnchainDeposit,
  type OnchainPayment,
  type OnchainDepositContext,
  type OnchainDepositMintOutcome,
  type OnchainDepositMintPreparation,
  type OnchainDepositStore,
  type OnchainDepositWallet,
} from "@bitcaster/client-sdk/onchainDeposit";
import { createSpeculativeCounterTranscript } from "@bitcaster/client-sdk/speculativeCounterTranscript";
import {
  browserDurableWalletMintStore,
  captureBrowserMintPersistenceContext,
  recoverKeysetCountersForMint,
  type BrowserMintPersistenceContext,
} from "@/lib/cashu";
import {
  forgetBrowserMintPaymentLimits,
  readBrowserOnchainDepositSettings,
  type BrowserOnchainDepositSettings,
} from "@/lib/mintPaymentLimits";
import { pinMintKeyset, requirePinnedMintKeyset } from "@/lib/browserMintKeysetPin";
import { assertNever } from "@/lib/enumDiscipline";
import {
  claimDepositNotice,
  endDepositWait,
  markDepositWait,
  waitingDeposits,
} from "@/lib/onchainDepositMarks";
import { normalizeUrl } from "@/lib/url";
import { withWalletProfileLock } from "@/lib/walletProfileLock";
import { readPersistedWalletSecrets } from "./persistedWalletSecrets";
import {
  BrowserWalletCounterDexieStore,
  BrowserWalletCounterSnapshotConflictError,
} from "@/stores/browser-wallet-counter-db";
import {
  DURABLE_ONCHAIN_MINT_QUOTE_OPERATION_METADATA_KEY,
  db,
  getProofOperation,
  prepareProofOperation,
  type BitcasterDB,
  type BrowserOnchainMintQuoteRow,
  type StoredOutputData,
} from "@/stores/proof-db";
import { createUncachedWalletForMnemonicUnit, getWalletForMnemonicUnit } from "@/stores/wallet";

export type { BrowserOnchainDepositSettings } from "@/lib/mintPaymentLimits";

const UNIT = "msat" as const;
const BACKOFF_BASE_MS = 5 * 60 * 1_000;
const BACKOFF_MAX_MS = 60 * 60 * 1_000;
const PREPARATION_ATTEMPTS = 3;
const KEYSET_LABEL = "on-chain deposit mint";

/** The browser services of the on-chain deposit flow. Tests give fakes and a clock. */
export interface BrowserOnchainDepositRuntime {
  readonly context: ReturnType<typeof captureBrowserMintPersistenceContext>;
  readonly lockManager: Pick<LockManager, "request">;
  readonly backoff: BrowserOnchainRefusalBackoff;
  /** The msat wallet of the mint that sends the quote reads and the mint requests. */
  readonly walletFor: (mintUrl: string) => Promise<CashuWallet>;
  /** A wallet whose deterministic outputs come from `counterSource`, for one preparation. */
  readonly draftWalletFor: (mintUrl: string, counterSource: CounterSource) => Promise<CashuWallet>;
  readonly readSettings: (mintUrl: string) => Promise<BrowserOnchainDepositSettings | null>;
  /** Forget the cached mint info, so that the next read gets the current limits. */
  readonly forgetSettings: (mintUrl: string) => void;
  readonly now: () => number;
}

export interface OnchainDepositReference {
  readonly issuedAtOpen: string;
  readonly quoteRecordId: string;
}

export interface BrowserOnchainDepositAddress extends OnchainDepositReference {
  readonly payments?: readonly OnchainPayment[];
  readonly quoteId: string;
  readonly address: string;
  readonly expiryUnixSeconds: number | null;
}

export interface OnchainQuoteProgress {
  readonly amountPaid: string;
  readonly amountIssued: string;
  readonly active: boolean;
}

export interface OnchainDepositController {
  readSettings(mintUrl: string): Promise<BrowserOnchainDepositSettings | null>;
  open(mintUrl: string): Promise<BrowserOnchainDepositAddress>;
  resume(
    scopeId: string,
    mintUrl: string,
    pending: OnchainDepositReference,
  ): Promise<BrowserOnchainDepositAddress | null>;
  watchQuote(
    scopeId: string,
    quoteRecordId: string,
    notify: (progress: OnchainQuoteProgress | null) => void,
  ): () => void;
  mint(quoteRecordId: string): Promise<BrowserOnchainMintResult>;
}

async function readViewQuote(scopeId: string, quoteRecordId: string) {
  const row = await db.onchainMintQuotes.get([scopeId, quoteRecordId]);
  return row ? readQuoteRow(scopeId, row) : null;
}

export const browserOnchainDepositController: OnchainDepositController = {
  readSettings: readBrowserOnchainDepositSettings,
  open: (mintUrl) => openBrowserOnchainDeposit(mintUrl, captureBrowserOnchainDepositRuntime()),
  async resume(scopeId, mintUrl, pending) {
    const quote = await readViewQuote(scopeId, pending.quoteRecordId);
    if (!quote || quote.mintUrl !== normalizeUrl(mintUrl) || quote.amountPaid === "0") return null;
    const { quoteId, address, expiryUnixSeconds } = quote;
    return { ...pending, quoteId, address, expiryUnixSeconds };
  },
  watchQuote(scopeId, quoteRecordId, notify) {
    const subscription = liveQuery(() => readViewQuote(scopeId, quoteRecordId)).subscribe({
      next: (quote) =>
        notify(
          quote && {
            amountPaid: quote.amountPaid,
            amountIssued: quote.amountIssued,
            active: quote.activeMintOperation !== null,
          },
        ),
      error: () => notify(null),
    });
    return () => subscription.unsubscribe();
  },
  mint: (quoteRecordId) =>
    mintBrowserOnchainDeposit(quoteRecordId, captureBrowserOnchainDepositRuntime()),
};

type Refused = { readonly kind: "refused"; readonly retryAtMs: number };

export type BrowserOnchainMintResult =
  | { readonly kind: "outcome"; readonly outcome: OnchainDepositMintOutcome }
  /** The mint refused the mint requests again. The wallet asks again at `retryAtMs`. */
  | Refused;

export interface BrowserOnchainCheckSummary {
  readonly mintedMsat: string;
}

/**
 * The wait after a repeated mint refusal, for each quote record of this tab: 5 minutes,
 * doubled after each refusal, at most 1 hour. A mint request that succeeds clears it.
 */
export class BrowserOnchainRefusalBackoff {
  readonly #entries = new Map<string, { failures: number; retryAtMs: number }>();

  /** Count one refusal. Returns the wait in milliseconds. */
  record(scopeId: string, quoteRecordId: string, nowMs: number): number {
    const key = backoffKey(scopeId, quoteRecordId);
    const failures = (this.#entries.get(key)?.failures ?? 0) + 1;
    const delay = Math.min(BACKOFF_BASE_MS * 2 ** (failures - 1), BACKOFF_MAX_MS);
    this.#entries.set(key, { failures, retryAtMs: nowMs + delay });
    return delay;
  }

  /** The time of the next mint request, or null when the wallet can ask now. */
  retryAt(scopeId: string, quoteRecordId: string, nowMs: number): number | null {
    const entry = this.#entries.get(backoffKey(scopeId, quoteRecordId));
    return entry !== undefined && nowMs < entry.retryAtMs ? entry.retryAtMs : null;
  }

  clear(scopeId: string, quoteRecordId: string): void {
    this.#entries.delete(backoffKey(scopeId, quoteRecordId));
  }
}

function backoffKey(scopeId: string, quoteRecordId: string): string {
  return `${scopeId}\u0000${quoteRecordId}`;
}

const tabBackoff = new BrowserOnchainRefusalBackoff();

/** A quote can receive several payments. Only completed operations credited this wallet. */
export async function readOnchainDeposits(
  database: BitcasterDB,
  walletId: string,
): Promise<ActivityDisplayItem[]> {
  const items: ActivityDisplayItem[] = [];
  await database.proofOperations
    .where("kind")
    .equals("wallet-mint")
    .each((row) => {
      if (
        row.state !== "completed" ||
        row.metadata?.unit !== UNIT ||
        typeof row.metadata[DURABLE_ONCHAIN_MINT_QUOTE_OPERATION_METADATA_KEY] !== "string" ||
        !row.resultProofs?.receive?.length
      )
        return;
      try {
        items.push({
          id: `onchain-deposit:${row.operationId}`,
          walletId,
          type: "deposit",
          onchain: true,
          amountSubunits: sumProofs(row.resultProofs.receive),
          baseAsset: "sat",
          date: new Date(row.updatedAt).toISOString(),
          status: "completed",
          txId: null,
          lightningInvoice: null,
        });
      } catch {
        // An unreadable operation must not hide other payments.
      }
    });
  return items;
}

/** The runtime of the active wallet profile. */
export function captureBrowserOnchainDepositRuntime(): BrowserOnchainDepositRuntime {
  const context = captureBrowserMintPersistenceContext();
  const lockManager = globalThis.navigator?.locks;
  if (!lockManager) throw new Error("This browser cannot safely lock the wallet profile");
  return {
    context,
    lockManager,
    backoff: tabBackoff,
    walletFor: (mintUrl) => getWalletForMnemonicUnit(mintUrl, UNIT, context.mnemonic),
    draftWalletFor: (mintUrl, counterSource) =>
      createUncachedWalletForMnemonicUnit({
        mintUrl,
        unit: UNIT,
        mnemonic: context.mnemonic,
        scopeId: context.scopeId,
        database: context.database,
        requireCapturedProfile: context.requireCapturedProfile,
        counterSource,
      }),
    readSettings: readBrowserOnchainDepositSettings,
    forgetSettings: forgetBrowserMintPaymentLimits,
    now: () => Date.now(),
  };
}

/**
 * Give a deposit address of the mint. The quote record is in the database before the
 * address returns. An unpaid quote with 12 hours or more left is reused.
 */
export async function openBrowserOnchainDeposit(
  mintUrlInput: string,
  runtime: BrowserOnchainDepositRuntime,
): Promise<BrowserOnchainDepositAddress> {
  const mintUrl = normalizeUrl(mintUrlInput);
  return withOnchainDepositLock(runtime, mintUrl, async () => {
    const deposit = await depositContext(runtime, mintUrl);
    // The SDK reuses only a quote of this mint.
    const rows = await listQuoteRows(runtime.context);
    let payments: readonly OnchainPayment[] | undefined;
    const quote = await openOnchainDeposit({
      onPayments: (detected) => {
        payments = detected;
      },
      seed: runtime.context.seed,
      nowUnixSeconds: Math.floor(runtime.now() / 1_000),
      quotes: rows.map((row) => row.quote),
      wallet: deposit.wallet,
      store: deposit.store,
    });
    // Show only an address whose record reads back from the database.
    const stored = await deposit.store.loadQuote(quote.quoteRecordId);
    if (stored === null || stored.quoteId !== quote.quoteId || stored.address !== quote.address) {
      throw new Error("on-chain deposit quote record is not stored");
    }
    requireStoredProfile(runtime);
    return {
      payments,
      issuedAtOpen: stored.amountIssued,
      quoteRecordId: stored.quoteRecordId,
      quoteId: stored.quoteId,
      address: stored.address,
      expiryUnixSeconds: stored.expiryUnixSeconds,
    };
  });
}

/** Read the quote and mint each paid amount that the wallet did not mint yet. */
export async function mintBrowserOnchainDeposit(
  quoteRecordId: string,
  runtime: BrowserOnchainDepositRuntime,
): Promise<BrowserOnchainMintResult> {
  const { context } = runtime;
  context.requireCapturedProfile();
  const row = await context.database.onchainMintQuotes.get([context.scopeId, quoteRecordId]);
  if (row === undefined) throw new Error("on-chain deposit quote record is absent");
  const { mintUrl } = readQuoteRow(context.scopeId, row);
  return withRefusalBackoff(runtime, mintUrl, quoteRecordId, async (deposit, settings) => {
    const limits = settings?.limits ?? { state: "unsupported" as const };
    const outcome = await mintOnchainDeposit({ ...deposit, quoteRecordId, limits });
    showPayments(runtime, outcome, settings?.confirmations ?? null);
    return { kind: "outcome", outcome };
  });
}

/** The eligible payments that the mint did not credit. It credits the deepest payments first. */
function uncreditedPayments(
  payments: readonly OnchainPayment[],
  amountPaid: string,
  required: number | null,
): OnchainPayment[] {
  let credited = BigInt(amountPaid);
  const uncredited: OnchainPayment[] = [];
  for (const payment of [...payments].sort((a, b) => b.confirmations - a.confirmations)) {
    if (!payment.eligible) continue;
    credited -= BigInt(payment.amountMsat);
    if (credited < 0n || (required !== null && payment.confirmations < required))
      uncredited.push(payment);
  }
  return uncredited;
}

/**
 * Tell the bell about each payment once, when a read first lists it, and keep the quote waiting
 * while a payment has no credit. For display only: `amount_paid` alone decides what the wallet
 * mints. The caller holds the deposit lock, so two tabs cannot show one payment twice.
 */
function showPayments(
  runtime: BrowserOnchainDepositRuntime,
  { quote, payments }: OnchainDepositMintOutcome,
  required: number | null,
): void {
  const { quoteRecordId, amountPaid, amountIssued } = quote;
  const uncredited = uncreditedPayments(payments ?? [], amountPaid, required);
  try {
    // The mint can answer after a logout. Then store and show nothing.
    requireStoredProfile(runtime);
    if (quote.mintState === "unknown") return endDepositWait(quoteRecordId);
    // The mint must list the payments to end the wait: a missing list can hide a waiting payment.
    const credited = amountPaid !== "0" && amountPaid === amountIssued;
    if (uncredited.length > 0) markDepositWait(quoteRecordId, runtime.now());
    else if (payments && credited) endDepositWait(quoteRecordId);
    for (const payment of payments ?? []) {
      const id = `deposit-detected:${quoteRecordId}:${payment.outpoint}`;
      // One mark at a time: if a notice fails, the next read still shows the others.
      if (!claimDepositNotice(id)) continue;
      const waits =
        uncredited.includes(payment) && (required === null || payment.confirmations < required);
      // A credited payment, or one that has its confirmations, gets only the notice of the credit.
      if (payment.eligible && !waits) continue;
      useNotificationsStore.getState().add({
        id,
        kind: payment.eligible ? "deposit_detected" : "deposit_below_minimum",
        orderId: "",
        marketId: "",
        filledAmountSubunits: payment.amountMsat,
        remainingAmountSubunits: 0,
        unit: "sat",
        occurredAt: runtime.now(),
        read: false,
      });
    }
  } catch {
    // A browser storage error in the bell must not hide the result of the read.
  }
}

/**
 * The start check: read every on-chain quote record of the profile with the NUT-29 batch
 * check, and mint each new credit. A refused record waits for its backoff.
 */
export async function checkBrowserOnchainDeposits(
  runtime: BrowserOnchainDepositRuntime,
): Promise<BrowserOnchainCheckSummary> {
  const { context } = runtime;
  const byMint = new Map<string, DurableOnchainMintQuote[]>();
  for (const row of await listQuoteRows(context)) {
    let quote: DurableOnchainMintQuote;
    try {
      quote = readQuoteRow(context.scopeId, row);
    } catch {
      // A record that does not decode names no mint. It keeps the seed handoff closed.
      continue;
    }
    byMint.set(quote.mintUrl, [...(byMint.get(quote.mintUrl) ?? []), quote]);
  }
  let minted = 0n;
  for (const [mintUrl, quotes] of byMint) {
    try {
      minted += await checkMintDeposits(runtime, mintUrl, quotes);
    } catch {
      // The mint or its wallet is unavailable. The next start checks these records again.
    }
  }
  return { mintedMsat: minted.toString() };
}

/** Check the due records of one mint. Returns the minted msat. */
async function checkMintDeposits(
  runtime: BrowserOnchainDepositRuntime,
  mintUrl: string,
  quotes: readonly DurableOnchainMintQuote[],
): Promise<bigint> {
  const { scopeId } = runtime.context;
  return withOnchainDepositLock(runtime, mintUrl, async () => {
    // Another read can record a refusal while this check waits for the lock.
    const due = quotes.filter(
      ({ quoteRecordId }) =>
        runtime.backoff.retryAt(scopeId, quoteRecordId, runtime.now()) === null,
    );
    if (due.length === 0) return 0n;
    const settings = await runtime.readSettings(mintUrl);
    // Without on-chain settings the mint takes no on-chain mint request. A later start asks again.
    if (settings === null) return 0n;
    const results = await checkOnchainDeposits({
      ...(await depositContext(runtime, mintUrl)),
      quotes: due,
      limits: settings.limits,
      batchSize: settings.batchSize,
    });
    let minted = 0n;
    let refused = false;
    for (const result of results) {
      switch (result.kind) {
        case "checked":
          runtime.backoff.clear(scopeId, result.quoteRecordId);
          minted += BigInt(result.outcome.mintedMsat);
          showPayments(runtime, result.outcome, settings.confirmations);
          break;
        case "error":
          if (isMintRefusal(result.error)) {
            refused = true;
            runtime.backoff.record(scopeId, result.quoteRecordId, runtime.now());
            await keepRefusedWait(runtime, result.quoteRecordId);
          }
          break;
        default:
          assertNever(result);
      }
    }
    if (refused) runtime.forgetSettings(mintUrl);
    return minted;
  });
}

/**
 * The NUT-09 restore port of the SDK deposit operation. Returns the proofs of the outputs
 * that the mint signed, in request order: all, some, or none. Throws when the mint gives no
 * answer, or when the answer is malformed. An error never becomes "none".
 */
export async function restoreSignedOnchainMintOutputs(
  wallet: CashuWallet,
  input: {
    readonly mintUrl: string;
    readonly unit: string;
    readonly outputs: readonly DurableWalletOutputData[];
  },
): Promise<Proof[]> {
  if (normalizeUrl(wallet.mint.mintUrl) !== normalizeUrl(input.mintUrl)) {
    throw new Error("mint restore wallet belongs to another mint");
  }
  const keysetId = input.outputs[0]?.blindedMessage.id;
  if (keysetId === undefined || input.outputs.some((o) => o.blindedMessage.id !== keysetId)) {
    throw new Error("mint restore outputs are not of one keyset");
  }
  const preview = hydrateDurableWalletMintPreview({
    schemaVersion: 1,
    operationId: "restore-only",
    kind: "wallet-mint",
    mintUrl: input.mintUrl,
    unit: input.unit,
    preview: {
      method: "onchain",
      quoteExpiryUnixSeconds: null,
      payload: {
        quote: "restore-only",
        outputs: input.outputs.map((output) => output.blindedMessage),
        signature: null,
      },
      outputData: [...input.outputs],
      keysetId,
    },
  });
  return restoreSignedMintOutputs(wallet, input.unit, preview.outputData);
}

/**
 * After a refusal, a paid amount that is not minted waits, and a wait that did not end goes on. An
 * old address starts no wait. The caller records the backoff first, so the retry is due in time.
 */
async function keepRefusedWait(
  runtime: BrowserOnchainDepositRuntime,
  quoteRecordId: string,
): Promise<void> {
  const { database, scopeId } = runtime.context;
  try {
    const row = await database.onchainMintQuotes.get([scopeId, quoteRecordId]);
    requireStoredProfile(runtime);
    const nowMs = runtime.now();
    const owed = row !== undefined && row.quote.amountPaid !== row.quote.amountIssued;
    if (owed || waitingDeposits(nowMs).includes(quoteRecordId))
      markDepositWait(quoteRecordId, nowMs);
  } catch {
    // The wallet closed, or its storage failed. The refusal stays, and it must not hide a credit.
  }
}

/**
 * Run one mint action for a quote record under the deposit lock. While the record waits for its
 * backoff, the action does not run. A refusal can come from limits that changed: forget them,
 * and wait before the next try.
 */
async function withRefusalBackoff<T>(
  runtime: BrowserOnchainDepositRuntime,
  mintUrl: string,
  quoteRecordId: string,
  action: (
    deposit: OnchainDepositContext,
    settings: BrowserOnchainDepositSettings | null,
  ) => Promise<T>,
): Promise<T | Refused> {
  const { scopeId } = runtime.context;
  return withOnchainDepositLock(runtime, mintUrl, async () => {
    const waiting = runtime.backoff.retryAt(scopeId, quoteRecordId, runtime.now());
    if (waiting !== null) return { kind: "refused", retryAtMs: waiting };
    const settings = await runtime.readSettings(mintUrl);
    const deposit = await depositContext(runtime, mintUrl);
    try {
      const result = await action(deposit, settings);
      runtime.backoff.clear(scopeId, quoteRecordId);
      return result;
    } catch (error) {
      if (!isMintRefusal(error)) throw error;
      runtime.forgetSettings(mintUrl);
      const now = runtime.now();
      const retryAtMs = now + runtime.backoff.record(scopeId, quoteRecordId, now);
      await keepRefusedWait(runtime, quoteRecordId);
      return { kind: "refused", retryAtMs };
    }
  });
}

/** One on-chain deposit action of a mint at a time, across the tabs of the profile. */
async function withOnchainDepositLock<T>(
  runtime: BrowserOnchainDepositRuntime,
  mintUrl: string,
  action: () => Promise<T>,
): Promise<T> {
  runtime.context.requireCapturedProfile();
  return runtime.lockManager.request(
    `bitcaster:onchain-deposit:${runtime.context.scopeId}:${mintUrl}`,
    { mode: "exclusive" },
    action,
  );
}

async function depositContext(
  runtime: BrowserOnchainDepositRuntime,
  mintUrl: string,
): Promise<OnchainDepositContext> {
  const wallet = await runtime.walletFor(mintUrl);
  runtime.context.requireCapturedProfile();
  return {
    seed: runtime.context.seed,
    wallet: walletPort(wallet, mintUrl),
    store: browserOnchainDepositStore(runtime, mintUrl, wallet),
    restoreExactOutputs: (restore) => restoreSignedOnchainMintOutputs(wallet, restore),
  };
}

function walletPort(wallet: CashuWallet, mintUrl: string): OnchainDepositWallet {
  return {
    mint: { mintUrl },
    createMintQuoteOnchain: (pubkey) => wallet.createMintQuoteOnchain(pubkey),
    checkMintQuoteOnchain: (quoteId) => wallet.checkMintQuoteOnchain(quoteId),
    checkMintQuoteBatchOnchain: (quoteIds) =>
      wallet.checkMintQuoteBatch<MintQuoteOnchainResponse>("onchain", quoteIds),
    completeMint: (preview) => wallet.completeMint(preview),
  };
}

function requireStoredProfile({ context }: BrowserOnchainDepositRuntime) {
  context.requireCapturedProfile();
  if (readPersistedWalletSecrets(localStorage).seedWords?.join(" ") !== context.mnemonic)
    throw new Error("The wallet profile changed during deposit.");
}

function browserOnchainDepositStore(
  runtime: BrowserOnchainDepositRuntime,
  mintUrl: string,
  wallet: CashuWallet,
): OnchainDepositStore {
  const { context } = runtime;
  const { database, scopeId } = context;
  // Removal can run while the mint creates the quote. Recheck inside each write lock.
  const withQuoteWrite = <T>(write: () => Promise<T>) =>
    withWalletProfileLock(
      scopeId,
      () => {
        requireStoredProfile(runtime);
        return write();
      },
      runtime.lockManager,
    );
  const operations = browserDurableWalletMintStore({
    baseAsset: COLLATERAL_UNIT_REGISTRY[UNIT].baseAsset,
    context,
    unit: UNIT,
    wallet,
  });
  let refreshed = false;
  return {
    loadOperation: operations.loadOperation,
    persistCompletedResult: operations.persistCompletedResult,

    reserveQuoteKeyCounter: () =>
      withQuoteWrite(async () => {
        const pinned = pinMintKeyset(wallet, UNIT, KEYSET_LABEL);
        const counters = new BrowserWalletCounterDexieStore({ database, scopeId });
        await counters.readSnapshotInContext({ mintUrl, unit: UNIT }, pinned.id);
        requireStoredProfile(runtime);
        return database.transaction("rw", database.nut20QuoteKeyCounters, async () => {
          context.requireCapturedProfile();
          const next = (await database.nut20QuoteKeyCounters.get(scopeId))?.next ?? 0;
          requireNut20QuoteKeyCounter(next);
          await database.nut20QuoteKeyCounters.put({ scopeId, next: next + 1 });
          return next;
        });
      }),

    insertQuote: (input) =>
      withQuoteWrite(async () => {
        const quote = decodeDurableOnchainMintQuote(input);
        if (quote.mintUrl !== mintUrl) throw new Error("on-chain deposit quote is of another mint");
        await database.transaction(
          "rw",
          [database.onchainMintQuotes, database.nut20QuoteKeyCounters],
          async () => {
            context.requireCapturedProfile();
            await database.onchainMintQuotes.add(quoteRow(scopeId, quote));
            // A recovered record can come from a counter above the stored one. Never give it again.
            const next = (await database.nut20QuoteKeyCounters.get(scopeId))?.next ?? 0;
            if (next <= quote.quoteKeyCounter) {
              await database.nut20QuoteKeyCounters.put({
                scopeId,
                next: quote.quoteKeyCounter + 1,
              });
            }
          },
        );
        context.requireCapturedProfile();
      }),

    loadQuote: async (quoteRecordId) => {
      context.requireCapturedProfile();
      const row = await database.onchainMintQuotes.get([scopeId, quoteRecordId]);
      context.requireCapturedProfile();
      if (row === undefined) return null;
      const quote = readQuoteRow(scopeId, row);
      if (quote.quoteRecordId !== quoteRecordId) {
        throw new Error("on-chain deposit quote record is foreign");
      }
      return quote;
    },

    updateQuote: async ({ expectedRevision, quote: input }) => {
      const quote = decodeDurableOnchainMintQuote(input);
      context.requireCapturedProfile();
      const credited = await database.transaction("rw", database.onchainMintQuotes, async () => {
        context.requireCapturedProfile();
        const row = await database.onchainMintQuotes.get([scopeId, quote.quoteRecordId]);
        if (row === undefined) throw new Error("on-chain deposit quote record is absent");
        const previous = readQuoteRow(scopeId, row);
        requireNextRevision(previous, expectedRevision, quote);
        await database.onchainMintQuotes.put(quoteRow(scopeId, quote));
        return BigInt(quote.amountIssued) - BigInt(previous.amountIssued);
      });
      context.requireCapturedProfile();
      // Only the writer of the committed increase emits it, even with several observers.
      if (credited > 0n) {
        try {
          useNotificationsStore.getState().add({
            id: `deposit:${quote.quoteRecordId}:${quote.amountIssued}`,
            kind: "deposit_received",
            orderId: "",
            marketId: "",
            filledAmountSubunits: Number(credited),
            remainingAmountSubunits: 0,
            unit: "sat",
            occurredAt: runtime.now(),
            read: false,
          });
        } catch {
          // A browser storage error in the bell must not interrupt issuance.
        }
      }
    },

    prepareMintOperation: async (input) => {
      // Refresh the cached wallet once per paid check, even when the mint splits the credit.
      if (!refreshed) {
        await wallet.loadMint(true);
        context.requireCapturedProfile();
        refreshed = true;
      }
      return prepareMintOperation(runtime, mintUrl, wallet, input);
    },
  };
}

/**
 * Pin the active msat keyset. Under the wallet profile lock, reserve
 * deterministic outputs on a speculative counter transcript, and sign with the NUT-20 key.
 * One transaction then advances the counter, stores the wallet-mint operation, and binds it
 * to the quote record. The NUT-20 private key is never stored.
 */
async function prepareMintOperation(
  runtime: BrowserOnchainDepositRuntime,
  mintUrl: string,
  wallet: CashuWallet,
  input: OnchainDepositMintPreparation,
): Promise<DurableOnchainMintQuote> {
  const { context } = runtime;
  const { database, scopeId } = context;
  const quote = decodeDurableOnchainMintQuote(input.quote);
  if (quote.mintUrl !== mintUrl) throw new Error("on-chain deposit quote is of another mint");
  const pinned = pinMintKeyset(wallet, UNIT, KEYSET_LABEL);
  const counters = new BrowserWalletCounterDexieStore({
    database,
    scopeId,
    isCurrentProfile: () => {
      context.requireCapturedProfile();
      return true;
    },
  });
  // Counter recovery takes the profile lock. The snapshot below still requires a complete scan.
  if (!(await counters.isRecoveryComplete({ mintUrl, unit: UNIT }, pinned.id))) {
    context.requireCapturedProfile();
    await recoverKeysetCountersForMint(mintUrl, { unit: UNIT, keysetId: pinned.id });
  }
  return withWalletProfileLock(
    scopeId,
    async () => {
      context.requireCapturedProfile();
      for (let attempt = 0; attempt < PREPARATION_ATTEMPTS; attempt += 1) {
        const transcript = createSpeculativeCounterTranscript([
          await counters.readSnapshotInContext({ mintUrl, unit: UNIT }, pinned.id),
        ]);
        const draft = await runtime.draftWalletFor(mintUrl, transcript.counterSource);
        context.requireCapturedProfile();
        requirePinnedMintKeyset(draft, pinned, KEYSET_LABEL);
        let callbacks = 0;
        let reserved: OperationCounters | undefined;
        const preview = await draft.prepareMint(
          "onchain",
          input.amountMsat,
          { quote: quote.quoteId, pubkey: quote.quotePubkey },
          {
            keysetId: pinned.id,
            privkey: input.quoteSigningKey,
            onCountersReserved: (range) => {
              callbacks += 1;
              reserved = range;
            },
          },
        );
        context.requireCapturedProfile();
        const allocations = transcript.allocations();
        const allocation = allocations[0];
        if (
          callbacks !== 1 ||
          reserved === undefined ||
          reserved.count <= 0 ||
          allocations.length !== 1 ||
          allocation === undefined ||
          allocation.keysetId !== pinned.id ||
          reserved.keysetId !== pinned.id ||
          reserved.start !== allocation.start ||
          reserved.count !== allocation.count ||
          reserved.next !== allocation.start + allocation.count ||
          preview.outputData.length !== allocation.count ||
          preview.outputData.some((output) => output.blindedMessage.id !== pinned.id)
        ) {
          throw new Error("Cashu mint did not reserve a recovery range");
        }
        const range = { keysetId: reserved.keysetId, start: reserved.start, count: reserved.count };
        const operation = serializeDurableWalletMintOperation({
          operationId: input.operationId,
          mintUrl,
          unit: UNIT,
          preview,
        });
        const bound = bindDurableOnchainMintQuoteOperation(quote, operation);
        const custody = toDurableCustodyProofOperationInput(operation);
        try {
          await database.transaction(
            "rw",
            [
              database.onchainMintQuotes,
              database.proofOperations,
              database.walletCounterAssociations,
              database.walletCounterCursors,
              database.custodyProofs,
              database.custodyProofBackupAuthorities,
              database.custodyConditionalKeysets,
            ],
            async () => {
              context.requireCapturedProfile();
              const row = await database.onchainMintQuotes.get([scopeId, quote.quoteRecordId]);
              if (row === undefined) throw new Error("on-chain deposit quote record is absent");
              requireNextRevision(readQuoteRow(scopeId, row), quote.revision, bound);
              if ((await getProofOperation(operation.operationId, database)) !== null) {
                throw new Error("on-chain deposit mint operation exists");
              }
              const changes = transcript.changes();
              if (
                changes.length !== 1 ||
                changes[0]!.keysetId !== range.keysetId ||
                changes[0]!.nextCounter !== range.start + range.count ||
                (changes[0]!.expectedNextCounter ?? 0) !== range.start
              ) {
                throw new Error("on-chain deposit mint counter transcript is invalid");
              }
              await counters.compareAndAdvanceInCurrentTransaction(
                Dexie.currentTransaction!,
                { mintUrl, unit: UNIT },
                changes[0]!,
              );
              await prepareProofOperation(
                {
                  operationId: operation.operationId,
                  kind: "wallet-mint",
                  mintUrl,
                  inputs: [],
                  outputs: structuredClone(custody.outputs) as unknown as Record<
                    string,
                    StoredOutputData[]
                  >,
                  metadata: {
                    ...custody.metadata,
                    baseAsset: COLLATERAL_UNIT_REGISTRY[UNIT].baseAsset,
                    [DURABLE_ONCHAIN_MINT_QUOTE_OPERATION_METADATA_KEY]: quote.quoteRecordId,
                    keysetId: range.keysetId,
                    counterStart: range.start,
                    counterCount: range.count,
                  },
                },
                database,
              );
              context.requireCapturedProfile();
              await database.onchainMintQuotes.put(quoteRow(scopeId, bound));
            },
          );
          context.requireCapturedProfile();
          return bound;
        } catch (error) {
          if (
            !(error instanceof BrowserWalletCounterSnapshotConflictError) ||
            attempt === PREPARATION_ATTEMPTS - 1
          ) {
            throw error;
          }
        }
      }
      throw new Error("on-chain deposit mint preparation exhausted");
    },
    runtime.lockManager,
  );
}

/** Each SDK transition adds 1 to the revision and keeps the quote identity. */
function requireNextRevision(
  stored: DurableOnchainMintQuote,
  expectedRevision: number,
  next: DurableOnchainMintQuote,
): void {
  if (stored.revision !== expectedRevision) {
    throw new Error("on-chain deposit quote record revision is stale");
  }
  if (
    next.revision !== expectedRevision + 1 ||
    next.quoteRecordId !== stored.quoteRecordId ||
    next.mintUrl !== stored.mintUrl ||
    next.quoteId !== stored.quoteId ||
    next.address !== stored.address ||
    next.quoteKeyCounter !== stored.quoteKeyCounter ||
    next.quotePubkey !== stored.quotePubkey
  ) {
    throw new Error("on-chain deposit quote record update is foreign");
  }
}

/** Every on-chain quote row of the profile. */
async function listQuoteRows(
  context: BrowserMintPersistenceContext,
): Promise<BrowserOnchainMintQuoteRow[]> {
  context.requireCapturedProfile();
  const rows = await context.database.onchainMintQuotes
    .where("[scopeId+quoteRecordId]")
    .between([context.scopeId, Dexie.minKey], [context.scopeId, Dexie.maxKey], true, true)
    .toArray();
  context.requireCapturedProfile();
  return rows;
}

function quoteRow(scopeId: string, quote: DurableOnchainMintQuote): BrowserOnchainMintQuoteRow {
  return { scopeId, quoteRecordId: quote.quoteRecordId, quote };
}

function readQuoteRow(scopeId: string, row: BrowserOnchainMintQuoteRow): DurableOnchainMintQuote {
  const quote = decodeDurableOnchainMintQuote(row.quote);
  if (row.scopeId !== scopeId || row.quoteRecordId !== quote.quoteRecordId) {
    throw new Error("on-chain deposit quote row is foreign");
  }
  return quote;
}
