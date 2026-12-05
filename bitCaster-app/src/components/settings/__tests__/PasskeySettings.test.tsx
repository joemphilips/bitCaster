import {
  act,
  fireEvent,
  render,
  screen,
  waitForElementToBeRemoved,
  within,
} from "@testing-library/react";
import { bytesToHex } from "@noble/hashes/utils.js";
import { nip19 } from "nostr-tools";
import { generateSecretKey } from "nostr-tools/pure";
import { beforeEach, describe, expect, it } from "vitest";
import { derivePasskeyVaultKeys } from "@bitcaster/client-sdk/passkeyVault";
import { createPasskeyVaultStore } from "@bitcaster/client-sdk/passkeyVaultStore";
import i18n from "@/i18n";
import * as bip39 from "@/lib/bip39";
import type { PasskeyVaultRuntime } from "@/lib/browserPasskeyVault";
import { PasskeyVaultRuntimeContext } from "@/hooks/usePasskeyVault";
import { usePasskeyListStore } from "@/stores/passkeys";
import { useSettingsStore } from "@/stores/settings";
import { useWalletStore } from "@/stores/wallet";
import {
  FakePasskeyAuthenticator,
  fakePasskeyRuntime,
  fakeVaultEngine,
} from "@/test/fakePasskeyAuthenticator";
import { PasskeySettings } from "../PasskeySettings";

let authenticator: FakePasskeyAuthenticator;
let engine: ReturnType<typeof fakeVaultEngine>;
let runtime: PasskeyVaultRuntime;

async function renderSettings() {
  render(
    <PasskeyVaultRuntimeContext.Provider value={runtime}>
      <PasskeySettings />
    </PasskeyVaultRuntimeContext.Provider>,
  );
  await act(async () => {
    await runtime.enrollmentOffer;
  });
}

async function addPasskey() {
  fireEvent.click(screen.getByRole("button", { name: "Add passkey" }));
  fireEvent.click(await screen.findByRole("button", { name: "Confirm passkey" }));
  return screen.findByRole("listitem");
}

async function storedEntropy(credentialIdHex: string): Promise<string | null> {
  const read = await createPasskeyVaultStore({
    engineBaseUrl: engine.baseUrl,
    keys: derivePasskeyVaultKeys(authenticator.prfOutput(credentialIdHex), "bitcaster-local"),
    fetchImpl: engine.fetch,
  }).read();
  if (read.status !== "found") return null;
  return read.content.recoveryEntropy === null ? null : bytesToHex(read.content.recoveryEntropy);
}

beforeEach(async () => {
  localStorage.clear();
  await i18n.changeLanguage("en");
  usePasskeyListStore.getState().clear();
  authenticator = new FakePasskeyAuthenticator();
  engine = fakeVaultEngine("https://engine.example.com");
  runtime = fakePasskeyRuntime(authenticator, engine);
  useSettingsStore.setState({
    nostrSignerMode: "nsec",
    signerSource: "user-nsec",
    signerBackupState: "confirmed",
    nsecSecret: nip19.nsecEncode(generateSecretKey()),
  });
  useWalletStore.setState({ mnemonic: "", walletBackupState: "none" });
});

describe("PasskeySettings", () => {
  it("adds a passkey, updates its stale vault, and removes it", async () => {
    await renderSettings();

    const row = await addPasskey();
    expect(row.textContent).toContain("bitCaster npub1");
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull();

    // A new seed is not in the vault yet, so the vault is stale.
    const words = bip39.generate();
    act(() =>
      useWalletStore.setState({ mnemonic: words.join(" "), walletBackupState: "confirmed" }),
    );
    const update = screen.getByRole("button", { name: "Update" });
    fireEvent.click(update);
    await waitForElementToBeRemoved(update);
    const [entry] = usePasskeyListStore.getState().entries;
    expect(await storedEntropy(entry!.credentialId)).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await waitForElementToBeRemoved(row);
    expect(await storedEntropy(entry!.credentialId)).toBeNull();
    expect(usePasskeyListStore.getState().entries).toEqual([]);
  });

  it("keeps the end of the npub outside the part of the label that a narrow row cuts", async () => {
    await renderSettings();
    const row = await addPasskey();
    const { label } = usePasskeyListStore.getState().entries[0]!;

    // The label is "bitCaster", the npub start, "…", and the npub end.
    const end = label.slice(label.lastIndexOf("…") + 1);
    expect(end).toHaveLength(4);
    const shown = within(row).getByText(end);
    expect(shown.closest(".truncate")).toBeNull();
    expect(row.textContent).toContain(label);
  });

  it("excludes each listed passkey when it adds another one", async () => {
    await renderSettings();
    await addPasskey();
    const [entry] = usePasskeyListStore.getState().entries;

    fireEvent.click(screen.getByRole("button", { name: "Add passkey" }));
    await screen.findByRole("button", { name: "Confirm passkey" });

    const options = authenticator.container.create.mock.calls[1]![0].publicKey!;
    expect(options.excludeCredentials!.map(({ id }) => bytesToHex(id as Uint8Array))).toEqual([
      entry!.credentialId,
    ]);
  });
});
