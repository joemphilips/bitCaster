import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installTestLockManager } from "@/test/webLocks";
import { openSecretWriterTab, storeBrowserAccount, accountKey } from "@/test/secretWriterTabs";
import { SECRET_WRITER_LOCK_NAME } from "@/lib/secretWriterLock";

vi.mock("@/lib/pageReload", () => ({ reloadPage: vi.fn() }));

let locks: ReturnType<typeof installTestLockManager>;
beforeEach(() => {
  localStorage.clear();
  locks = installTestLockManager();
});
afterEach(() => locks.restore());

/** All earlier writers of this tab have finished. */
const settled = async () => {
  await Promise.resolve();
  await navigator.locks.request(SECRET_WRITER_LOCK_NAME, async () => undefined);
  await Promise.resolve();
  await navigator.locks.request(SECRET_WRITER_LOCK_NAME, async () => undefined);
};

it.each(["wallet", "settings", "return", "clear event"])(
  "an open tab never writes erased secrets back (%s)",
  async (trigger) => {
    storeBrowserAccount({ pairedPubkey: accountKey, mode: "nsec" });
    const tab = await openSecretWriterTab();
    const { reloadPage } = await import("@/lib/pageReload");
    vi.mocked(reloadPage).mockClear();
    const { mnemonic } = tab.wallet.getState();
    const { nsecSecret } = tab.settings.getState();
    expect(mnemonic).not.toBe("");
    expect(nsecSecret).not.toBeNull();

    localStorage.clear();
    if (trigger === "wallet") tab.wallet.setState({ activeMintUrl: "https://other.example" });
    if (trigger === "settings") tab.settings.setState({ theme: "light" });
    if (trigger === "return") document.dispatchEvent(new Event("visibilitychange"));
    if (trigger === "clear event") window.dispatchEvent(new StorageEvent("storage", { key: null }));

    // The page starts again from the empty storage.
    await vi.waitFor(() => expect(reloadPage).toHaveBeenCalled());
    await settled();
    const stored = JSON.stringify(localStorage);
    expect(stored).not.toContain(mnemonic);
    expect(stored).not.toContain(nsecSecret);
  },
);

it.each([
  ["bitcaster-wallet", "bitcaster-settings"],
  ["bitcaster-settings", "bitcaster-wallet"],
])("an open tab adopts the new visitor records of another tab (%s first)", async (...keys) => {
  storeBrowserAccount({ pairedPubkey: accountKey, mode: "nsec" });
  const tab = await openSecretWriterTab();
  const { mnemonic } = tab.wallet.getState();
  const { nsecSecret } = tab.settings.getState();

  // The user erased the site data. Another tab started as a visitor and stored its default mint.
  localStorage.clear();
  storeBrowserAccount({ mode: "none", mnemonic: "" });
  for (const key of keys) window.dispatchEvent(new StorageEvent("storage", { key }));

  await vi.waitFor(() => {
    expect(tab.wallet.getState().mnemonic).toBe("");
    expect(tab.settings.getState().nsecSecret).toBeNull();
  });
  await settled();
  const stored = JSON.stringify(localStorage);
  expect(stored).not.toContain(mnemonic);
  expect(stored).not.toContain(nsecSecret);
});
