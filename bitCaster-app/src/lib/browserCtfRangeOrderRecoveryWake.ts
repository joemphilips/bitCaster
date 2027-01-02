const BROWSER_CTF_RANGE_RECOVERY_WAKE_EVENT = "bitcaster:ctf-range-recovery-wake";

export interface BrowserCtfRangeOrderRecoveryWake {
  readonly scopeId: string;
}

interface ActiveAttemptState {
  readonly operationIds: Set<string>;
  wakePending: boolean;
}

const activeAttempts = new Map<string, ActiveAttemptState>();

export function beginBrowserCtfRangeOrderAttempt(input: {
  readonly scopeId: string;
  readonly operationId: string;
}): void {
  const state = activeAttempts.get(input.scopeId) ?? {
    operationIds: new Set<string>(),
    wakePending: false,
  };
  state.operationIds.add(input.operationId);
  activeAttempts.set(input.scopeId, state);
}

export function deferBrowserCtfRangeOrderRecovery(scopeId: string): boolean {
  const state = activeAttempts.get(scopeId);
  if (state === undefined || state.operationIds.size === 0) return false;
  state.wakePending = true;
  return true;
}

export function endBrowserCtfRangeOrderAttempt(input: {
  readonly scopeId: string;
  readonly operationId: string;
  readonly retainedRecoveryWork: boolean;
}): void {
  const state = activeAttempts.get(input.scopeId);
  if (state === undefined) return;

  state.operationIds.delete(input.operationId);
  state.wakePending ||= input.retainedRecoveryWork;
  if (state.operationIds.size > 0) return;

  activeAttempts.delete(input.scopeId);
  if (state.wakePending) publishBrowserCtfRangeRecoveryWake({ scopeId: input.scopeId });
}

export function publishBrowserCtfRangeRecoveryWake(wake: BrowserCtfRangeOrderRecoveryWake): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<BrowserCtfRangeOrderRecoveryWake>(BROWSER_CTF_RANGE_RECOVERY_WAKE_EVENT, {
      detail: wake,
    }),
  );
}

export function listenForBrowserCtfRangeRecoveryWake(
  scopeId: string,
  listener: () => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const onWake = (event: Event) => {
    if (!(event instanceof CustomEvent)) return;
    const detail: unknown = event.detail;
    if (
      detail === null ||
      typeof detail !== "object" ||
      typeof (detail as { scopeId?: unknown }).scopeId !== "string"
    ) {
      return;
    }
    if ((detail as { scopeId: string }).scopeId !== scopeId) return;
    listener();
  };
  window.addEventListener(BROWSER_CTF_RANGE_RECOVERY_WAKE_EVENT, onWake);
  return () => window.removeEventListener(BROWSER_CTF_RANGE_RECOVERY_WAKE_EVENT, onWake);
}

/** Only foreground attempts publish. Recovery passes schedule their own retries. */
export async function wakeOnUnfinished<T>(
  scopeId: string,
  attempt: Promise<T>,
  pending?: (result: T) => boolean,
): Promise<T> {
  let unfinished = true;
  try {
    const result = await attempt;
    unfinished = pending?.(result) ?? false;
    return result;
  } finally {
    if (unfinished) publishBrowserCtfRangeRecoveryWake({ scopeId });
  }
}

export const RECOVERY_RETRY_MS = 15_000;
/** A longer time would make the timer run at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export function startWalletRecoveryLoop(
  scopeId: string,
  pass: (current: () => boolean) => Promise<number | null>,
  isCurrent: () => boolean = () => true,
): () => void {
  let stopped = false;
  let running = false;
  let rerun = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let dueAt = 0;

  const current = () => !stopped && isCurrent();
  const run = async () => {
    if (!current()) return;
    if (running) {
      rerun = true;
      return;
    }
    running = true;
    do {
      rerun = false;
      const wait = await pass(current).catch(() => RECOVERY_RETRY_MS);
      if (!current()) break;
      const delay = wait === null ? null : Math.min(wait, MAX_TIMER_MS);
      if (delay === null) {
        clearTimeout(timer);
        timer = undefined;
      } else if (timer === undefined || Date.now() + delay < dueAt) {
        clearTimeout(timer);
        dueAt = Date.now() + delay;
        timer = setTimeout(() => {
          timer = undefined;
          void run();
        }, delay);
      }
    } while (rerun);
    running = false;
  };
  const stopWake = listenForBrowserCtfRangeRecoveryWake(scopeId, run);
  window.addEventListener("online", run);
  void run();
  return () => {
    stopped = true;
    clearTimeout(timer);
    stopWake();
    window.removeEventListener("online", run);
  };
}
