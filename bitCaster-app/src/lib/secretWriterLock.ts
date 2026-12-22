import { createJSONStorage, type StorageValue } from "zustand/middleware";
import i18n from "@/i18n";
import { reloadPage } from "./pageReload";

type SecretWriterLockManager = Pick<LockManager, "request">;

/** The Web Locks name. All tabs of the origin share it. */
export const SECRET_WRITER_LOCK_NAME = "bitcaster-secret-writer";

/** A writer waits this long for the lock. Then it refuses, and writes nothing. */
export const SECRET_WRITER_LOCK_WAIT_MS = 10_000;

/** No secret writer ran. The message is for the user. */
export class SecretWriterLockError extends Error {}

/** The browser has no Web Locks, so no secret writer runs. */
export class SecretWriterLockUnavailableError extends SecretWriterLockError {
  constructor() {
    super(i18n.t("auth.secretLockUnavailable"));
    this.name = "SecretWriterLockUnavailableError";
  }
}

/** Another tab held the lock for longer than the wait, or creates a passkey now. */
export class SecretWriterLockBusyError extends SecretWriterLockError {
  constructor() {
    super(i18n.t("auth.secretLockBusy"));
    this.name = "SecretWriterLockBusyError";
  }
}

/** The browser cannot store the key and the wallet, so no secret writer runs. */
export class SecretStorageUnavailableError extends SecretWriterLockError {
  constructor() {
    super(i18n.t("auth.secretStorageUnavailable"));
    this.name = "SecretStorageUnavailableError";
  }
}

/** The secret writer locks that this tab holds now. */
let heldLocks = 0;

/** Whether a secret writer of this tab holds the lock now. */
export function holdsSecretWriterLock(): boolean {
  return heldLocks > 0;
}

/**
 * A signal that aborts with a `TimeoutError` after `ms`. Safari 15.4 to 15.6
 * has Web Locks, but not `AbortSignal.timeout`, so a timer aborts the signal
 * there. `stop` ends that timer.
 */
export function timeoutSignal(
  ms: number,
  message: string,
): { readonly signal: AbortSignal; stop(): void } {
  if (typeof AbortSignal.timeout === "function") {
    return { signal: AbortSignal.timeout(ms), stop: () => undefined };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException(message, "TimeoutError")), ms);
  return { signal: controller.signal, stop: () => clearTimeout(timer) };
}

/** The bound of one lock wait. */
function lockWait(): { readonly signal: AbortSignal; stop(): void } {
  return timeoutSignal(SECRET_WRITER_LOCK_WAIT_MS, "The lock wait timed out.");
}

/**
 * Run one writer of the Nostr secret key or the wallet seed. Every such
 * writer in every tab takes this one lock (ADR-058). Another tab can change
 * the stored secrets before the lock is granted, so the writer reads them
 * again inside it with `syncStoredSecrets`. A writer that also takes the
 * wallet profile lock takes it inside this lock. A writer does not wait for
 * the user or for a mint inside the lock. A passkey writer waits for the
 * engine inside the lock, and each engine request stops after
 * `PASSKEY_ENGINE_REQUEST_TIMEOUT_MS`. A writer waits for the lock until
 * `signal` aborts, or for `SECRET_WRITER_LOCK_WAIT_MS` without a signal.
 */
export async function withSecretWriterLock<T>(
  writer: () => Promise<T>,
  lockManager: SecretWriterLockManager | undefined = globalThis.navigator?.locks,
  signal?: AbortSignal,
): Promise<T> {
  if (!lockManager) throw new SecretWriterLockUnavailableError();
  const wait = signal === undefined ? lockWait() : { signal, stop: () => undefined };
  let granted = false;
  try {
    return await lockManager.request(
      SECRET_WRITER_LOCK_NAME,
      { mode: "exclusive", signal: wait.signal },
      async () => {
        granted = true;
        wait.stop();
        heldLocks += 1;
        try {
          return await writer();
        } finally {
          heldLocks -= 1;
        }
      },
    );
  } catch (error) {
    // The signal stops only the wait. It does not stop a writer that runs.
    if (!granted && wait.signal.aborted) throw new SecretWriterLockBusyError();
    throw error;
  } finally {
    wait.stop();
  }
}

/**
 * A zustand store with the persist middleware. Without storage, the
 * middleware adds no `persist` API and keeps the state only in memory.
 */
interface PersistedSecretStore<S> {
  getState(): S;
  getInitialState(): S;
  persist?: {
    getOptions(): {
      partialize?: (state: S) => unknown;
      name?: string;
      storage?: { getItem(name: string): unknown };
    };
    setOptions(options: { storage: never }): void;
    rehydrate(): Promise<void> | void;
  };
}

interface StoredSecrets {
  readonly secrets: string;
  /** The record is absent: this is a new browser, or the user erased the site data. */
  readonly absent: boolean;
}

async function storedSecrets<S>(
  store: PersistedSecretStore<S>,
  secretsOf: (state: S) => string,
): Promise<StoredSecrets> {
  const { name, storage } = store.persist?.getOptions() ?? {};
  if (name === undefined || storage === undefined) throw new SecretStorageUnavailableError();
  let value;
  try {
    value = (await storage.getItem(name)) as { readonly state?: Partial<S> } | null;
  } catch {
    throw new SecretStorageUnavailableError();
  }
  // An absent field has its initial value, as at hydration.
  return {
    secrets: secretsOf({ ...store.getInitialState(), ...value?.state }),
    absent: value === null,
  };
}

/**
 * Show the stored secrets in this tab. The user erased the secrets of an
 * absent record, so start the page again: only that drops every copy in memory.
 */
async function adoptStoredSecrets<S>(
  store: PersistedSecretStore<S>,
  stored: StoredSecrets,
): Promise<void> {
  if (stored.absent) reloadPage();
  else await store.persist?.rehydrate();
}

/**
 * Load the stored state into this tab when this tab shows other secrets than
 * storage, for example after another tab wrote them or removed them.
 */
export async function loadStoredSecrets<S>(
  store: PersistedSecretStore<S>,
  secretsOf: (state: S) => string,
): Promise<"current" | "changed"> {
  const stored = await storedSecrets(store, secretsOf);
  if (stored.secrets === secretsOf(store.getState())) return "current";
  await adoptStoredSecrets(store, stored);
  return stored.absent ? "current" : "changed";
}

/**
 * For a writer inside the secret writer lock: compare the stored secrets with
 * `shown`, the secrets that the user saw when the writer started. Another tab
 * can have written the stored secrets. Then this tab loads them, and the
 * result is `changed`: the user saw other secrets, so a writer that the user
 * started writes nothing. An empty record can mean another tab logged out.
 */
export async function syncStoredSecrets<S>(
  store: PersistedSecretStore<S>,
  secretsOf: (state: S) => string,
  shown: string = secretsOf(store.getState()),
): Promise<"current" | "changed"> {
  const stored = await storedSecrets(store, secretsOf);
  if (stored.secrets !== secretsOf(store.getState())) await adoptStoredSecrets(store, stored);
  return stored.secrets === shown ? "current" : "changed";
}

/** Merge explicit fields into the latest record under the secret writer lock. */
export function guardStoredSecrets<S>(
  store: PersistedSecretStore<S>,
  input: {
    readonly secretsOf: (state: S) => string;
    /** The secrets, and the fields that go with them, such as the backup state. */
    readonly fields: readonly (keyof S & string)[];
    readonly reload: () => void;
  },
): void {
  const name = store.persist?.getOptions().name;
  const json = createJSONStorage<Record<string, unknown>>(() => localStorage);
  // Without storage, no write of this tab gets to another tab.
  if (store.persist === undefined || name === undefined || json === undefined) return;
  const secretsOf = (state: Record<string, unknown>) =>
    input.secretsOf({ ...store.getInitialState(), ...state });
  const initial = store.persist.getOptions().partialize!(store.getInitialState()) as Record<
    string,
    unknown
  >;
  const storage = {
    ...json,
    writePatch(patch: Record<string, unknown>) {
      const entries = Object.entries(patch).filter(([field]) => Object.hasOwn(initial, field));
      if (!entries.length) return;
      const shown = input.secretsOf(store.getState());
      const locked = holdsSecretWriterLock();
      const save = () => {
        try {
          const record = json.getItem(name) as StorageValue<Record<string, unknown>> | null;
          if (record && (!record.state || (record.version ?? 0) !== 0))
            throw new SecretStorageUnavailableError();
          const state = { ...(record?.state ?? initial) };
          const stale = shown !== secretsOf(state);
          // Never write a new record for erased secrets.
          if (!locked && stale && !record) return queueMicrotask(input.reload);
          const fields = entries.filter(
            ([field]) => !stale || !input.fields.includes(field as keyof S & string),
          );
          const next = { ...state, ...Object.fromEntries(locked ? entries : fields) };
          if (locked || (fields.length && secretsOf(next) === secretsOf(state))) {
            delete next.mintConnectionStatuses;
            delete next.nostrProfile;
            delete next.nostrProfileFetchStatus;
            json.setItem(name, { state: next, version: 0 });
          }
          if (!locked && stale) queueMicrotask(input.reload);
        } catch {
          throw new SecretStorageUnavailableError();
        }
      };
      if (locked) save();
      else void withSecretWriterLock(async () => save()).catch(() => undefined);
    },
  };
  store.persist.setOptions({ storage: storage as never });
  if (typeof window !== "undefined") {
    window.addEventListener("storage", (event) => {
      // A null key means that another tab cleared the storage.
      if (event.key === name || event.key === null) input.reload();
    });
    // The browser can erase the site data of an open page without an event.
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") input.reload();
    });
  }
}

/** The message of a writer that found other stored secrets. */
export function secretsChangedMessage(): string {
  return i18n.t("auth.secretsChanged");
}
