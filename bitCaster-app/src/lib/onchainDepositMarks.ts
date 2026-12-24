/**
 * What this browser remembers about the on-chain deposits of its wallet: the quotes that wait for
 * a payment, and the payments that the bell showed. No payment decision reads these marks.
 *
 * The marks live only in browser storage, and each call reads it again. So the tabs agree, the
 * marks survive a reload, and a tab that wakes after a logout has nothing to write back.
 * There are two records, because only the caller of `claimDepositNotice` holds the deposit lock.
 */

/** Quote record ID to the Unix ms of its last sign. */
const WAITING_KEY = "bitcaster-onchain-deposit-waits";
/** The payments that the bell decided about, oldest first. */
const NOTICED_KEY = "bitcaster-onchain-deposit-notices";
/** A quote waits for this time after its last sign: a shown address, or an uncredited payment. */
export const DEPOSIT_WAIT_MS = 60 * 60 * 1_000;
/** A bound for browser storage. A wallet with normal use stays far below it. */
const NOTICED_MAX = 1_000;

/** Browser storage can hold any value. */
function read(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null");
  } catch {
    return null;
  }
}

function write(key: string, value: unknown): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function readWaiting(): Record<string, number> {
  return { ...(read(WAITING_KEY) as Record<string, number> | null) };
}

/** The quotes that still wait, by record ID. */
export function waitingDeposits(nowMs: number): string[] {
  const waiting = readWaiting();
  // The clock can go back. Then a sign lies in the future, and it ends like an old one.
  return Object.keys(waiting).filter((id) => Math.abs(nowMs - waiting[id]!) <= DEPOSIT_WAIT_MS);
}

/** Start or renew the wait of a quote, and drop the quotes that wait no more. */
export function markDepositWait(quoteRecordId: string, nowMs: number): void {
  const waiting = readWaiting();
  const current = waitingDeposits(nowMs).map((id) => [id, waiting[id]]);
  write(WAITING_KEY, { ...Object.fromEntries(current), [quoteRecordId]: nowMs });
}

/** Renew the wait of an open view. After a logout in another tab there is none to renew. */
export function renewDepositWait(quoteRecordId: string, nowMs: number): void {
  if (quoteRecordId in readWaiting()) markDepositWait(quoteRecordId, nowMs);
}

export function endDepositWait(quoteRecordId: string): void {
  const { [quoteRecordId]: ended, ...others } = readWaiting();
  if (ended !== undefined) write(WAITING_KEY, others);
}

/**
 * True for the first call with this ID, in any tab. Without storage it is false: a notice that
 * cannot be remembered would come back after each read.
 */
export function claimDepositNotice(id: string): boolean {
  const stored = read(NOTICED_KEY);
  const noticed: unknown[] = Array.isArray(stored) ? stored : [];
  return !noticed.includes(id) && write(NOTICED_KEY, [...noticed, id].slice(-NOTICED_MAX));
}

export function clearDepositMarks(): void {
  localStorage.removeItem(WAITING_KEY);
  localStorage.removeItem(NOTICED_KEY);
}
