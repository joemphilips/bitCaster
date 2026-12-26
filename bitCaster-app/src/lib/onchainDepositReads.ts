import i18n from "@/i18n";
import {
  browserOnchainDepositController,
  type BrowserOnchainMintResult,
} from "@/lib/browserOnchainDeposit";
import {
  DEPOSIT_WAIT_MS,
  markDepositWait,
  renewDepositWait,
  waitingDeposits,
} from "@/lib/onchainDepositMarks";
import { useToastStore } from "@/stores/toast";

/** A shown address reads its quote at this interval. */
export const ONCHAIN_DEPOSIT_POLL_INTERVAL_MS = 5_000;
/** Without an open view, a quote that waits is read at this interval. */
export const ONCHAIN_DEPOSIT_CLOSED_INTERVAL_MS = 30_000;
/** Failed reads double the interval up to this. */
const FAILED_INTERVAL_MAX_MS = 60_000;

export interface OnchainDepositClock {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemClock: OnchainDepositClock = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Gets each result, or null when the read failed. */
type DepositView = (result: BrowserOnchainMintResult | null) => void;

interface FollowedQuote {
  readonly views: Set<DepositView>;
  reading: boolean;
  intervalMs: number;
  dueAtMs: number;
  /** After a sleep, the quote is read until this time or until the mint answers. */
  graceUntilMs?: number;
  timer?: unknown;
}

export type OnchainDepositReads = ReturnType<typeof createOnchainDepositReads>;

/**
 * The one owner of the repeated quote reads. An open deposit view shows its quote here. After the
 * view closes, the same loop reads the quote more slowly while it waits for a payment or a credit
 * (see `onchainDepositMarks`). It reads nothing in a hidden tab, and nothing that does not wait.
 */
export function createOnchainDepositReads(input: {
  readonly mint: (quoteRecordId: string) => Promise<BrowserOnchainMintResult>;
  /** A read without an open view minted a credit. */
  readonly onCredit: () => void;
  readonly clock?: OnchainDepositClock;
}) {
  const clock = input.clock ?? systemClock;
  const quotes = new Map<string, FollowedQuote>();

  const baseInterval = ({ views }: FollowedQuote) =>
    views.size > 0 ? ONCHAIN_DEPOSIT_POLL_INTERVAL_MS : ONCHAIN_DEPOSIT_CLOSED_INTERVAL_MS;

  const waitsAt = (id: string, { views, graceUntilMs = 0 }: FollowedQuote, atMs: number) =>
    views.size > 0 || atMs < graceUntilMs || waitingDeposits(atMs).includes(id);

  /** False in a hidden tab. Also false, and forgets the quote, when it waits no more. */
  const mayRead = (id: string, quote: FollowedQuote, atMs: number) => {
    if (document.visibilityState === "hidden") return false;
    const waits = waitsAt(id, quote, atMs);
    if (!waits) quotes.delete(id);
    return waits;
  };

  /**
   * A read is much too late after a sleep of the computer or a long time in a hidden tab. Its wait
   * can be over. Then one failed read must not end it.
   */
  const giveGrace = () => {
    const nowMs = clock.now();
    for (const [id, quote] of quotes) {
      const late = !quote.reading && nowMs - quote.dueAtMs > FAILED_INTERVAL_MAX_MS;
      if (late && waitsAt(id, quote, quote.dueAtMs)) quote.graceUntilMs = nowMs + DEPOSIT_WAIT_MS;
    }
  };

  const schedule = (id: string, quote: FollowedQuote) => {
    clock.clearTimeout(quote.timer);
    if (quote.reading || !mayRead(id, quote, clock.now())) return;
    quote.timer = clock.setTimeout(
      () => void read(id, quote),
      Math.max(0, quote.dueAtMs - clock.now()),
    );
  };

  /** Start the interval again, after a view opened or closed. */
  const restart = (id: string, quote: FollowedQuote) => {
    quote.intervalMs = baseInterval(quote);
    quote.dueAtMs = clock.now() + quote.intervalMs;
    schedule(id, quote);
  };

  const follow = (id: string): FollowedQuote => {
    const quote = quotes.get(id) ?? { views: new Set(), reading: false, intervalMs: 0, dueAtMs: 0 };
    quotes.set(id, quote);
    return quote;
  };

  const read = async (id: string, quote: FollowedQuote) => {
    giveGrace();
    // The wait can have ended after the timer started. A retry of a refusal is due within the wait.
    if (!mayRead(id, quote, quote.dueAtMs)) return;
    quote.reading = true;
    const shown = quote.views.size > 0;
    if (shown) renewDepositWait(id, clock.now());
    let result: BrowserOnchainMintResult | null = null;
    try {
      result = await input.mint(id);
    } catch {
      // The mint gave no answer. Ask again later.
    }
    quote.reading = false;
    if (quotes.get(id) !== quote) return;
    quote.intervalMs = result
      ? baseInterval(quote)
      : Math.min(FAILED_INTERVAL_MAX_MS, 2 * Math.max(quote.intervalMs, baseInterval(quote)));
    quote.dueAtMs = clock.now() + quote.intervalMs;
    if (result?.kind === "refused") quote.dueAtMs = Math.max(quote.dueAtMs, result.retryAtMs);
    else if (result) {
      quote.graceUntilMs = 0;
      // The credit can close the view before this answer comes.
      const viewed = shown || quote.views.size > 0;
      if (!viewed && result.outcome.mintedMsat !== "0") input.onCredit();
    }
    for (const view of quote.views) view(result);
    schedule(id, quote);
  };

  document.addEventListener("visibilitychange", () => {
    // The start check reads each quote when the tab becomes visible. Let it go first.
    giveGrace();
    const firstMs = clock.now() + ONCHAIN_DEPOSIT_POLL_INTERVAL_MS;
    for (const [id, quote] of quotes) {
      quote.dueAtMs = Math.max(quote.dueAtMs, firstMs);
      schedule(id, quote);
    }
  });

  return {
    /** An open view shows the address of this quote. Returns the function that closes it. */
    show(id: string, view: DepositView): () => void {
      markDepositWait(id, clock.now());
      const quote = follow(id);
      quote.views.add(view);
      restart(id, quote);
      return () => {
        quote.views.delete(view);
        if (quotes.get(id) === quote) restart(id, quote);
      };
    },
    /** Read each quote that waits, also one that waited before a reload. */
    followWaiting(): void {
      for (const id of waitingDeposits(clock.now())) if (!quotes.has(id)) restart(id, follow(id));
    },
    /** The wallet closes. */
    stop(): void {
      for (const quote of quotes.values()) clock.clearTimeout(quote.timer);
      quotes.clear();
    },
  };
}

/** The bell gets the notice of the credit. This toast tells it now. */
export function showDepositToast(): void {
  useToastStore
    .getState()
    .addToast({ type: "success", message: i18n.t("deposit.paymentReceived") });
}

export const browserOnchainDepositReads = createOnchainDepositReads({
  mint: (quoteRecordId) => browserOnchainDepositController.mint(quoteRecordId),
  onCredit: showDepositToast,
});
