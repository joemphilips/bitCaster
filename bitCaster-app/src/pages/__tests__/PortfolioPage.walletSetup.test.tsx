import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ensureImplicitWallet = vi.fn();
const recoverFromMnemonic = vi.fn();
const navigate = vi.fn();
let mockWalletState: "none" | "ready" = "none";
let mockConnectionStatus: "connected" | "connecting" | "disconnected" = "disconnected";
let mockWalletBackupState: "none" | "needs_backup" | "confirmed" = "none";

vi.mock("react-router", () => {
  const location = { key: "default", pathname: "/portfolio", search: "" };
  const searchParams = new URLSearchParams();
  return {
    useNavigate: () => navigate,
    useLocation: () => location,
    useSearchParams: () => [searchParams],
  };
});

vi.mock("@/components/deposit-withdraw/DepositWithdrawOverlay", () => ({
  DepositWithdrawOverlay: ({ mode }: { mode: string }) => <div>{mode} overlay</div>,
}));

vi.mock("@/stores/settings", () => {
  const state = {
    nostrSignerMode: "nip07",
    nostrProfile: null,
    get signerConnectionStatus() {
      return mockConnectionStatus;
    },
  };
  return {
    useSettingsStore: Object.assign(
      (selector: (value: typeof state) => unknown) => selector(state),
      {
        getState: () => state,
        subscribe: () => () => {},
      },
    ),
  };
});

vi.mock("@/stores/activity-log", () => ({
  useActivityLogStore: (selector: (s: unknown) => unknown) => selector({ addActivity: vi.fn() }),
}));

vi.mock("@/stores/proof-db", () => ({}));

vi.mock("@/lib/browserPortfolioClaim", () => ({
  claimPortfolioPosition: vi
    .fn()
    .mockResolvedValue({ kind: "completed", committedPayoutAmount: 0 }),
}));
vi.mock("@/lib/browserPortfolioRemove", () => ({
  removePortfolioPosition: vi
    .fn()
    .mockResolvedValue({ kind: "completed", committedPayoutAmount: 0 }),
}));

vi.mock("@/stores/wallet", () => ({
  useWalletStore: {
    subscribe: () => () => {},
    getState: () => ({
      ensureImplicitWallet,
      recoverFromMnemonic,
      walletBackupState: mockWalletBackupState,
    }),
  },
}));

vi.mock("../usePortfolioState", () => ({
  usePortfolioState: () => ({
    walletState: mockWalletState,
    baseCurrency: "BTC",
    selectedTimeRange: "ALL",
    profile: { userId: "", displayName: "Anon", avatarUrl: null, registeredDate: "" },
    plChartData: { "1D": [], "1W": [], "1M": [], ALL: [] },
    stats: {
      positionsValueSats: 0,
      totalValueSats: 0,
      predictionsCount: 0,
    },
    positions: [],
    funds: [],
    holdings: { funds: { kind: "unhydrated" }, positions: { kind: "unhydrated" } },
    activity: [],
    createdMarkets: [],
    positionsTab: "active" as const,
    setSelectedTimeRange: vi.fn(),
    setPositionsTab: vi.fn(),
    saveProfile: vi.fn(),
  }),
}));

import { PortfolioPage } from "../PortfolioPage";

describe("PortfolioPage wallet setup", () => {
  beforeEach(() => {
    mockWalletState = "none";
    mockConnectionStatus = "disconnected";
    mockWalletBackupState = "none";
    navigate.mockReset();
    ensureImplicitWallet.mockReset();
    recoverFromMnemonic.mockReset();
  });

  it.each(["connected", "connecting", "disconnected"] as const)(
    "uses runtime %s state for the Nostr login action",
    (status) => {
      mockWalletState = "ready";
      mockConnectionStatus = status;
      render(<PortfolioPage />);
      expect(screen.queryByRole("button", { name: "Log in with Nostr" }) !== null).toBe(
        status === "disconnected",
      );
      expect(screen.queryByText(/Log in with Nostr to see the value/) !== null).toBe(
        status === "disconnected",
      );
      expect(screen.queryByText(/Connecting to Nostr/) !== null).toBe(status === "connecting");
    },
  );

  it("opens the wallet setup modal from the no-wallet portfolio CTA", async () => {
    render(<PortfolioPage />);

    await userEvent.click(screen.getByRole("button", { name: /get started/i }));

    expect(screen.getByRole("heading", { name: /wallet setup/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /create new wallet/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /import existing wallet/i })).toBeInTheDocument();
  });

  it("creates an implicit wallet, closes the modal, and shows the empty portfolio wallet", async () => {
    ensureImplicitWallet.mockImplementation(async () => {
      mockWalletState = "ready";
    });

    render(<PortfolioPage />);

    await userEvent.click(screen.getByRole("button", { name: /get started/i }));
    await userEvent.click(screen.getByRole("button", { name: /create new wallet/i }));

    await waitFor(() => expect(ensureImplicitWallet).toHaveBeenCalledOnce());
    await waitFor(() => {
      expect(screen.queryByRole("heading", { name: /wallet setup/i })).not.toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: /deposit/i })).toBeInTheDocument();
    expect(screen.getAllByText(/0 sats/i).length).toBeGreaterThan(0);
  });

  it("shows seedphrase input for importing an existing wallet", async () => {
    render(<PortfolioPage />);

    await userEvent.click(screen.getByRole("button", { name: /get started/i }));
    await userEvent.click(screen.getByRole("button", { name: /import existing wallet/i }));

    expect(screen.getByLabelText("Seed word 1")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /restore wallet/i })).toBeInTheDocument();
  });

  it("awaits an imported seed phrase before completing wallet setup", async () => {
    let resolveRecovery: ((value: { valid: boolean }) => void) | undefined;
    recoverFromMnemonic.mockImplementation(
      () =>
        new Promise<{ valid: boolean }>((resolve) => {
          resolveRecovery = resolve;
        }),
    );
    ensureImplicitWallet.mockImplementation(async () => {
      mockWalletState = "ready";
    });
    const words =
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

    render(<PortfolioPage />);

    await userEvent.click(screen.getByRole("button", { name: /get started/i }));
    await userEvent.click(screen.getByRole("button", { name: /import existing wallet/i }));
    const user = userEvent.setup();
    await user.click(screen.getByLabelText("Seed word 1"));
    await user.paste(words);
    await userEvent.click(screen.getByRole("button", { name: /restore wallet/i }));

    await waitFor(() => expect(recoverFromMnemonic).toHaveBeenCalledWith(words.split(" ")));
    expect(screen.getByRole("heading", { name: /wallet setup/i })).toBeInTheDocument();
    expect(ensureImplicitWallet).not.toHaveBeenCalled();

    resolveRecovery?.({ valid: true });

    await waitFor(() => {
      expect(screen.queryByRole("heading", { name: /wallet setup/i })).not.toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: /deposit/i })).toBeInTheDocument();
  });

  it("opens deposit for an unbacked wallet instead of blocking on backup", async () => {
    mockWalletState = "ready";
    mockWalletBackupState = "needs_backup";

    render(<PortfolioPage />);

    await userEvent.click(screen.getByRole("button", { name: /deposit/i }));

    expect(screen.getByText("deposit overlay")).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: /back up your wallet first/i }),
    ).not.toBeInTheDocument();
  });
});
