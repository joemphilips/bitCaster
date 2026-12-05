import { create } from "zustand";
import { persist } from "zustand/middleware";

export const PASSKEY_LIST_STORAGE_KEY = "bitcaster-passkeys";

/**
 * One passkey of the local passkey list (ADR-055 "Ceremonies"). It keeps no
 * PRF output, KEK, or locator key.
 */
export interface PasskeyListEntry {
  /** The credential id in lowercase hexadecimal. */
  readonly credentialId: string;
  readonly label: string;
  /** The UTC day of the last vault write, `YYYY-MM-DD`. */
  readonly day: string;
  /** The last vault write held the Nostr secret key. */
  readonly holdsNostrKey: boolean;
  /** The last vault write held the recovery phrase. */
  readonly holdsSeed: boolean;
}

/** The key and seed that the list belongs to. */
export interface PasskeyListOwner {
  /** The public key of the active signer, or null without a signer. */
  readonly publicKey: string | null;
  /** The scope id of the wallet seed, or null without a seed. */
  readonly seedScopeId: string | null;
}

interface PasskeyListState {
  entries: readonly PasskeyListEntry[];
  /** Null only for an empty list. */
  owner: PasskeyListOwner | null;
  /**
   * Each clear, also in another tab, starts a new epoch. A ceremony that
   * started in an older epoch writes and lists nothing.
   */
  epoch: number;
  /** ADR-055: logout, a key change, and a seed handoff clear the list. */
  clear: () => void;
  put: (entry: PasskeyListEntry, owner: PasskeyListOwner) => void;
  remove: (credentialId: string) => void;
}

/**
 * The local passkey list belongs to the current Nostr key and wallet seed.
 * Each passkey in it has a vault of those secrets. Each change starts from
 * the stored list, so that a stale tab does not write back an old list.
 */
export const usePasskeyListStore = create<PasskeyListState>()(
  persist(
    (set) => ({
      entries: [],
      owner: null,
      epoch: 0,
      clear: () => {
        refreshPasskeyList();
        set((state) => ({ entries: [], owner: null, epoch: state.epoch + 1 }));
      },
      put: (entry, owner) => {
        refreshPasskeyList();
        set((state) => ({
          owner,
          entries: [
            ...state.entries.filter(({ credentialId }) => credentialId !== entry.credentialId),
            entry,
          ],
        }));
      },
      remove: (credentialId) => {
        refreshPasskeyList();
        set((state) => ({
          entries: state.entries.filter((entry) => entry.credentialId !== credentialId),
        }));
      },
    }),
    {
      name: PASSKEY_LIST_STORAGE_KEY,
      partialize: (state) => ({ entries: state.entries, owner: state.owner, epoch: state.epoch }),
      // Drop a malformed entry, and a list without an owner. Their vaults stay.
      merge: (persisted, current) => {
        const stored = (persisted ?? {}) as Record<string, unknown>;
        const owner = isOwner(stored.owner) ? stored.owner : null;
        return {
          ...current,
          owner,
          entries:
            owner !== null && Array.isArray(stored.entries)
              ? stored.entries.filter(isPasskeyListEntry)
              : [],
          epoch: Number.isSafeInteger(stored.epoch) ? (stored.epoch as number) : current.epoch,
        };
      },
    },
  ),
);

/** Read the stored list into memory. The local storage read is synchronous. */
export function refreshPasskeyList(): void {
  void usePasskeyListStore.persist.rehydrate();
}

function isOwner(value: unknown): value is PasskeyListOwner {
  if (typeof value !== "object" || value === null) return false;
  const owner = value as Record<string, unknown>;
  return (
    (owner.publicKey === null || typeof owner.publicKey === "string") &&
    (owner.seedScopeId === null || typeof owner.seedScopeId === "string")
  );
}

function isPasskeyListEntry(value: unknown): value is PasskeyListEntry {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.credentialId === "string" &&
    /^(?:[0-9a-f]{2})+$/.test(entry.credentialId) &&
    typeof entry.label === "string" &&
    typeof entry.day === "string" &&
    typeof entry.holdsNostrKey === "boolean" &&
    typeof entry.holdsSeed === "boolean"
  );
}
