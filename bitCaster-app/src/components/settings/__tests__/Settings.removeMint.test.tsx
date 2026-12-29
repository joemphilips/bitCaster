import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ proofs: [] as Array<Record<string, unknown>> }));

vi.mock("@/lib/browserDurableOutgoingCashuTransfer", () => ({
  hasBrowserNonterminalBearerTransfer: vi.fn(async () => false),
}));
vi.mock("@/lib/browserDurableBolt11MintQuote", () => ({
  hasPaidUnmintedBrowserMintQuote: vi.fn(async () => false),
}));
vi.mock("@/stores/proof-db", () => ({
  hasOpenFunderShare: vi.fn(async () => false),
  getCanonicalCurrentProofs: vi.fn(async () => mocks.proofs),
  isCtfProof: (proof: { conditionId?: string }) => proof.conditionId !== undefined,
}));

import { Settings } from "../Settings";
import { DEFAULT_MINT_URL, useWalletStore } from "@/stores/wallet";
import { setActiveBrowserWalletProfile } from "@/lib/browserWalletProfile";
import type { MintConfig, SettingsState } from "@/types/settings";

const OTHER_MINT = "https://other-mint.example";
const MNEMONIC =
  "test words here abandon abandon abandon abandon abandon abandon abandon abandon abandon";

function mint(url: string, isDefault: boolean): MintConfig {
  return {
    url,
    isDefault,
    connectionStatus: "connected",
    supportsCTF: true,
    addedDate: "2026-12-04",
  };
}

function renderSettings(onRemoveMint: (url: string) => void) {
  const settings: SettingsState = {
    general: {
      baseCurrency: "BTC",
      language: "en",
      theme: "dark",
      appVersion: "test",
    },
    cashu: { mints: [mint(DEFAULT_MINT_URL, true), mint(OTHER_MINT, false)] },
    nostr: {
      signerMode: "none",
      connectionStatus: "disconnected",
      signerSource: "none",
      signerBackupState: "none",
      canRevealLocalNsec: false,
      profile: null,
      profileFetchStatus: "idle",
      relays: [],
      profileIndexerEnabled: true,
      tradeNotesEnabled: true,
    },
  };
  return render(
    <Settings activeCategory="cashu" settings={settings} onRemoveMint={onRemoveMint} />,
  );
}

beforeEach(() => {
  mocks.proofs = [];
  useWalletStore.setState({ mnemonic: MNEMONIC });
  setActiveBrowserWalletProfile(MNEMONIC);
});

afterEach(cleanup);

describe("Settings mint removal", () => {
  it("refuses removal while the mint holds a balance", async () => {
    mocks.proofs = [{ secret: "a", amount: 2_000, unit: "msat", mintUrl: OTHER_MINT }];
    const onRemoveMint = vi.fn();
    renderSettings(onRemoveMint);

    fireEvent.click(screen.getByTitle("Remove mint"));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This mint holds 2 sats. Withdraw it before you remove the mint.",
    );
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
    expect(onRemoveMint).not.toHaveBeenCalled();
  });

  it("removes an empty mint only after the confirmation", async () => {
    const onRemoveMint = vi.fn();
    renderSettings(onRemoveMint);

    fireEvent.click(screen.getByTitle("Remove mint"));
    expect(await screen.findByText("Remove this mint from your wallet?")).toBeInTheDocument();
    expect(onRemoveMint).not.toHaveBeenCalled();

    // The confirmation checks the mint again. Its mocked reads resolve inside act.
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Remove" })));

    expect(onRemoveMint).toHaveBeenCalledExactlyOnceWith(OTHER_MINT);
    expect(screen.queryByText("Remove this mint from your wallet?")).toBeNull();
  });
});
