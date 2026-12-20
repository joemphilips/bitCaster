import type { Mutate, StateCreator, StoreApi } from "zustand";
import { persist, type PersistOptions } from "zustand/middleware";

const KEY = "bitcaster-cache";
const fields = ["mintConnectionStatuses", "nostrProfile", "nostrProfileFetchStatus"] as const;
type CacheField = (typeof fields)[number];
type Cache = Partial<Record<CacheField, unknown>>;

function readCache(): Cache {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    const cache: Cache = {};
    for (const field of fields) {
      if (Object.hasOwn(saved, field)) cache[field] = saved[field];
    }
    return cache;
  } catch {
    return {};
  }
}

function saveCache(cache: Cache) {
  try {
    localStorage.setItem(KEY, JSON.stringify(cache));
  } catch {
    // A display cache failure must never interrupt setup or restore.
  }
}

// Zustand persists every set, even if partialize omits all the changed fields.
// Use its original setter for cache updates, including direct store.setState calls.
export function persistWithCache<T extends object, P>(
  initialize: StateCreator<T>,
  options: PersistOptions<T, P> & {
    cacheFields: (CacheField & keyof T)[];
    sessionFields?: (keyof T & string)[];
    merge: (stored: unknown, current: T) => T;
  },
): StateCreator<T, [], [["zustand/persist", P]]> {
  const { cacheFields, sessionFields = [], merge, ...storage } = options;
  const transient = new Set<string>([...cacheFields, ...sessionFields]);
  return (set, get, api) =>
    persist<T, [], [], P>(
      (persistedSet) => {
        const update: StoreApi<T>["setState"] = (partial, replace?: boolean) => {
          const patch = typeof partial === "function" ? partial(get()) : partial;
          if (patch === get()) return;
          const changed = cacheFields.filter((field) => Object.hasOwn(patch, field));
          const cacheOnly =
            changed.length > 0 && Object.keys(patch).every((key) => transient.has(key));
          // Guarded records commit before subscribers can observe a new secret.
          const store = api as Mutate<StoreApi<T>, [["zustand/persist", P]]>;
          const target = store.persist?.getOptions().storage;
          if (target && "writePatch" in target && typeof target.writePatch === "function") {
            target.writePatch(patch);
            if (replace) set(patch as T, true);
            else set(patch);
          } else if (replace) persistedSet(patch as T, true);
          else if (cacheOnly) set(patch);
          else persistedSet(patch);

          if (changed.length) {
            const cache = readCache();
            for (const field of changed) cache[field] = get()[field];
            saveCache(cache);
          }
        };
        api.setState = update;
        return initialize(update, get, api);
      },
      {
        ...storage,
        merge: (stored, current) => {
          const state = { ...merge(stored, current) };
          const cache = readCache();
          let adopted = false;
          for (const field of cacheFields) {
            if (Object.hasOwn(cache, field)) {
              state[field] = cache[field] as T[typeof field];
            } else if (stored && Object.hasOwn(stored, field)) {
              cache[field] = state[field];
              adopted = true;
            }
          }
          if (adopted) saveCache(cache);
          return state;
        },
      },
    )(set, get, api);
}
