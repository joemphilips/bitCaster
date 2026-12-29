/**
 * An in-memory Web Locks manager for unit tests: one exclusive queue for each
 * lock name. Two simulated tabs of one test share one manager, as the tabs of
 * one origin share the browser lock manager.
 */
export interface TestLockManager extends Pick<LockManager, "request"> {
  /** The requests of a lock name that wait behind another request. */
  waiting(name: string): number;
  /** Whether a request of the lock name holds the lock now. */
  held(name: string): boolean;
  /** Settles when the next request of the lock name arrives. */
  nextRequest(name: string): Promise<void>;
}

export function createTestLockManager(): TestLockManager {
  const tails = new Map<string, Promise<unknown>>();
  const waiting = new Map<string, number>();
  const held = new Map<string, number>();
  const arrivals = new Map<string, Array<() => void>>();
  const count = (counts: Map<string, number>, name: string, change: number) =>
    counts.set(name, (counts.get(name) ?? 0) + change);
  const request = (name: string, ...rest: unknown[]): Promise<unknown> => {
    const callback = rest[rest.length - 1] as LockGrantedCallback<unknown>;
    const { signal, ifAvailable } = (rest.length > 1 ? rest[0] : {}) as LockOptions;
    for (const arrived of arrivals.get(name)?.splice(0) ?? []) arrived();
    if (signal?.aborted) return Promise.reject(signal.reason);
    const previous = tails.get(name);
    if (ifAvailable && previous !== undefined) return Promise.resolve(callback(null));
    if (previous !== undefined) count(waiting, name, 1);
    let state: "waiting" | "granted" | "abandoned" = "waiting";
    const granted = new Promise<void>((grant, refuse) => {
      // An aborted request leaves the queue. A granted lock ignores the signal.
      signal?.addEventListener("abort", () => {
        if (state !== "waiting") return;
        state = "abandoned";
        if (previous !== undefined) count(waiting, name, -1);
        refuse(signal.reason);
      });
      void (previous ?? Promise.resolve()).then(() => {
        if (state !== "waiting") return;
        state = "granted";
        if (previous !== undefined) count(waiting, name, -1);
        grant();
      });
    });
    const result = granted.then(async () => {
      count(held, name, 1);
      try {
        return await callback({ name, mode: "exclusive" } as Lock);
      } finally {
        count(held, name, -1);
      }
    });
    // The next request waits for this one, or only for the previous one when this one left the queue.
    const tail = (previous ?? Promise.resolve())
      .then(() => (state === "abandoned" ? undefined : result))
      .then(
        () => undefined,
        () => undefined,
      );
    tails.set(name, tail);
    void tail.then(() => {
      if (tails.get(name) === tail) tails.delete(name);
    });
    return result;
  };
  return {
    request: request as LockManager["request"],
    waiting: (name) => waiting.get(name) ?? 0,
    held: (name) => (held.get(name) ?? 0) > 0,
    nextRequest: (name) =>
      new Promise<void>((arrived) => {
        arrivals.set(name, [...(arrivals.get(name) ?? []), arrived]);
      }),
  };
}

/** Install a manager as `navigator.locks`. The result restores the previous value. */
export function installTestLockManager(manager: TestLockManager = createTestLockManager()): {
  readonly manager: TestLockManager;
  restore(): void;
} {
  const previous = Object.getOwnPropertyDescriptor(navigator, "locks");
  Object.defineProperty(navigator, "locks", { configurable: true, value: manager });
  return {
    manager,
    restore() {
      if (previous) Object.defineProperty(navigator, "locks", previous);
      else Reflect.deleteProperty(navigator, "locks");
    },
  };
}
