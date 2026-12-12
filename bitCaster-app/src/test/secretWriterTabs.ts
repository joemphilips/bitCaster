import { vi } from "vitest";
import { getPublicKey, nip19 } from "nostr-tools";

export type SecretStoreName = "bitcaster-settings" | "bitcaster-wallet";

/**
 * One browser tab: its own stores, signer, and module state over the shared
 * localStorage and lock manager. The test file mocks the relay and the
 * oracle modules.
 */
export async function openSecretWriterTab(options: { readonly guardIdentity?: boolean } = {}) {
  vi.resetModules();
  const { default: NDK } = await import("@nostr-dev-kit/ndk");
  vi.spyOn(NDK.prototype, "connect").mockResolvedValue(undefined);
  const { useSettingsStore } = await import("@/stores/settings");
  const { useWalletStore } = await import("@/stores/wallet");
  const identity = await import("@/lib/identityOps");
  // The app entry does this at start.
  if (options.guardIdentity !== false) identity.guardStoredNostrIdentity();
  return { settings: useSettingsStore, wallet: useWalletStore, identity };
}

export type SecretWriterTab = Awaited<ReturnType<typeof openSecretWriterTab>>;

/** The state that localStorage holds for one persisted store. */
export function storedState(name: SecretStoreName): Record<string, unknown> {
  return (
    (JSON.parse(localStorage.getItem(name) ?? "{}") as { state?: Record<string, unknown> }).state ??
    {}
  );
}

/** Write a persisted state as an earlier page load or another tab did. */
export function storeState(name: SecretStoreName, state: Record<string, unknown>): void {
  localStorage.setItem(
    name,
    JSON.stringify({ state: { ...storedState(name), ...state }, version: 0 }),
  );
}

/** Settles at the first state of the store that `holds` accepts. */
export function until<S>(
  store: { getState(): S; subscribe(listener: (state: S) => void): () => void },
  holds: (state: S) => boolean,
): Promise<void> {
  return new Promise((resolve) => {
    if (holds(store.getState())) return resolve();
    const unsubscribe = store.subscribe((state) => {
      if (!holds(state)) return;
      unsubscribe();
      resolve();
    });
  });
}

export function publicKeyOf(nsec: unknown): string {
  const decoded = nip19.decode(nsec as string);
  if (decoded.type !== "nsec") throw new Error("not an nsec");
  return getPublicKey(decoded.data);
}
