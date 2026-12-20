import { describe, expect, it, vi } from "vitest";
import { hasInstalledNostrSigner } from "@/lib/nostr";
import {
  accountKey,
  browserAccountRecords,
  incompleteAccounts,
  storeBrowserAccount,
  type TestDevice,
} from "@/test/secretWriterTabs";
import { accountReady } from "../loginDialog";
import { useSettingsStore } from "../settings";

vi.mock("@/lib/nostr", () => ({ hasInstalledNostrSigner: vi.fn() }));

describe("accountReady", () => {
  type Options = { disconnected?: boolean; key?: string; installed?: boolean; oracle?: boolean };
  it.each<[string, TestDevice, Options, boolean]>([
    ["visitor", incompleteAccounts[0][1], {}, false],
    ["legacy wallet only", incompleteAccounts[1][1], {}, false],
    ["legacy signer only", incompleteAccounts[2][1], {}, false],
    ["disconnected account", {}, { disconnected: true }, false],
    ["connected account", { mode: "nip07" }, {}, true],
    ["different signer", {}, { key: "b".repeat(64) }, false],
    ["no installed signer", {}, { installed: false }, false],
    ["NIP-07 oracle", { mode: "nip07" }, { oracle: true }, false],
    ["user-nsec oracle", {}, { oracle: true }, true],
    ["implicit-generated oracle", { generated: true }, { oracle: true }, true],
  ])("%s", (_, device, options, expected) => {
    const { nsecSecret } = browserAccountRecords(device)["bitcaster-settings"].state;
    useSettingsStore.setState({
      nsecSecret,
      signerConnectionStatus: options.disconnected ? "disconnected" : "connected",
      signerPublicKey: options.key ?? accountKey,
    });
    storeBrowserAccount(device);
    vi.mocked(hasInstalledNostrSigner).mockReturnValue(options.installed ?? true);
    expect(accountReady(options.oracle)).toBe(expected);
  });
});
