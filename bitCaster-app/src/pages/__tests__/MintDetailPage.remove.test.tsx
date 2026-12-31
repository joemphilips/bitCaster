import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  proofs: [] as Array<Record<string, unknown>>,
  removeMint: vi.fn(),
  navigate: vi.fn(),
  retainedToken: false,
  paidDeposit: false,
  openShare: false,
}));

vi.mock("@/lib/browserDurableOutgoingCashuTransfer", () => ({
  hasBrowserNonterminalBearerTransfer: vi.fn(async () => mocks.retainedToken),
}));
vi.mock("@/lib/browserDurableBolt11MintQuote", () => ({
  hasPaidUnmintedBrowserMintQuote: vi.fn(async () => mocks.paidDeposit),
}));

vi.mock("@/stores/proof-db", () => ({
  hasOpenFunderShare: vi.fn(async () => mocks.openShare),
  getCanonicalCurrentProofs: vi.fn(async () => mocks.proofs),
  isCtfProof: (proof: { conditionId?: string }) => proof.conditionId !== undefined,
}));
vi.mock("@/lib/walletOps", () => ({ userRemoveMint: mocks.removeMint }));
vi.mock("react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-router")>()),
  useNavigate: () => mocks.navigate,
}));

import { MintDetailPage } from "../MintDetailPage";
import { DEFAULT_MINT_URL, useWalletStore } from "@/stores/wallet";
import { setActiveBrowserWalletProfile } from "@/lib/browserWalletProfile";

const OTHER_MINT = "https://other-mint.example";
const MNEMONIC =
  "test words here abandon abandon abandon abandon abandon abandon abandon abandon abandon";

function renderPage(mintUrl: string) {
  return render(
    <MemoryRouter initialEntries={[`/mint-details?mintUrl=${encodeURIComponent(mintUrl)}`]}>
      <MintDetailPage />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  mocks.proofs = [];
  mocks.retainedToken = false;
  mocks.paidDeposit = false;
  mocks.openShare = false;
  mocks.removeMint.mockReset();
  mocks.navigate.mockReset();
  useWalletStore.setState({
    mnemonic: MNEMONIC,
    mints: [
      { url: DEFAULT_MINT_URL, info: { name: "bitCaster" } },
      { url: OTHER_MINT, info: { name: "Other" } },
    ],
    activeMintUrl: DEFAULT_MINT_URL,
  });
  setActiveBrowserWalletProfile(MNEMONIC);
});

afterEach(cleanup);

describe("MintDetailPage removal", () => {
  it("never offers removal of the default bitCaster mint", () => {
    renderPage(DEFAULT_MINT_URL);
    expect(screen.queryByRole("button", { name: "Remove Mint" })).toBeNull();
  });

  it("refuses removal while the mint holds a balance and shows the balance", async () => {
    mocks.proofs = [
      { secret: "a", amount: 1_500, unit: "msat", mintUrl: OTHER_MINT },
      { secret: "b", amount: 2, unit: "sat", mintUrl: OTHER_MINT },
      { secret: "c", amount: 9_000, unit: "msat", mintUrl: DEFAULT_MINT_URL },
    ];
    renderPage(OTHER_MINT);

    fireEvent.click(screen.getByRole("button", { name: "Remove Mint" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This mint holds 3.5 sats. Withdraw it before you remove the mint.",
    );
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
    expect(mocks.removeMint).not.toHaveBeenCalled();
  });

  it("refuses removal while the mint holds positions", async () => {
    mocks.proofs = [
      { secret: "p", amount: 1_000, unit: "msat", mintUrl: OTHER_MINT, conditionId: "c1" },
    ];
    renderPage(OTHER_MINT);

    fireEvent.click(screen.getByRole("button", { name: "Remove Mint" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("This mint holds your positions.");
    expect(mocks.removeMint).not.toHaveBeenCalled();
  });

  it("removes an empty mint only after the confirmation", async () => {
    renderPage(OTHER_MINT);

    fireEvent.click(screen.getByRole("button", { name: "Remove Mint" }));
    expect(await screen.findByText("Remove this mint from your wallet?")).toBeInTheDocument();
    expect(mocks.removeMint).not.toHaveBeenCalled();

    // The confirmation checks the mint again. Its mocked reads resolve inside act.
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Remove" })));

    expect(mocks.removeMint).toHaveBeenCalledExactlyOnceWith(OTHER_MINT);
    expect(mocks.navigate).toHaveBeenCalledWith("/settings?category=cashu");
  });

  it.each([
    ["an Ecash token that is not redeemed", "retainedToken"],
    ["a paid deposit that is not minted", "paidDeposit"],
    ["an open funder share", "openShare"],
  ] as const)("refuses removal while the mint has %s", async (_case, holding) => {
    mocks[holding] = true;
    renderPage(OTHER_MINT);

    fireEvent.click(screen.getByRole("button", { name: "Remove Mint" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This mint has an unfinished transfer. Wait for it, or take the Ecash back in your Portfolio first.",
    );
    expect(mocks.removeMint).not.toHaveBeenCalled();
  });

  it("checks the mint again when the user confirms the removal", async () => {
    renderPage(OTHER_MINT);
    fireEvent.click(screen.getByRole("button", { name: "Remove Mint" }));
    expect(await screen.findByText("Remove this mint from your wallet?")).toBeInTheDocument();

    // A deposit arrives while the confirmation is open.
    mocks.proofs = [{ secret: "late", amount: 2_000, unit: "msat", mintUrl: OTHER_MINT }];
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This mint holds 2 sats. Withdraw it before you remove the mint.",
    );
    expect(mocks.removeMint).not.toHaveBeenCalled();
  });

  it("does not remove the mint after the wallet profile changes", async () => {
    renderPage(OTHER_MINT);
    fireEvent.click(screen.getByRole("button", { name: "Remove Mint" }));
    expect(await screen.findByText("Remove this mint from your wallet?")).toBeInTheDocument();

    const replacement =
      "legal winner thank year wave sausage worth useful legal winner thank yellow";
    useWalletStore.setState({ mnemonic: replacement });
    setActiveBrowserWalletProfile(replacement);
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "We could not confirm that this finished. Check your balance before you try again.",
    );
    expect(mocks.removeMint).not.toHaveBeenCalled();
  });
});
