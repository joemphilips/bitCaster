import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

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
vi.mock("@/lib/browserNumericRoll", () => ({
  readBrowserRolls: async () => [],
  subscribeBrowserRolls: () => () => {},
}));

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
  useBalance: () => 0,
  useWalletStore: Object.assign((select: (s: object) => unknown) => select({}), {
    subscribe: () => () => {},
    getState: () => ({
      recoverFromMnemonic,
      walletBackupState: mockWalletBackupState,
    }),
  }),
}));

vi.mock("@/hooks/useFunderShares", () => ({
  useFunderShares: () => ({ shares: [], cashOut: vi.fn() }),
}));
vi.mock("@/hooks/useRefusedFundings", () => ({
  useRefusedFundings: () => ({ fundings: [], takeBack: vi.fn() }),
}));
vi.mock("../usePortfolioState", () => ({
  usePortfolioState: () => ({
    walletState: mockWalletState,
    baseCurrency: "BTC",
    selectedTimeRange: "ALL",
    profile: { userId: "", displayName: "Anon", avatarUrl: null, registeredDate: "" },
    plChartData: { "1D": [], "1W": [], "1M": [], ALL: [] },
    stats: {
      positionsValueMsat: 0,
      totalValueMsat: 0,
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

import { useLoginDialogStore } from "@/stores/loginDialog";
import { incompleteAccounts, storeBrowserAccount } from "@/test/secretWriterTabs";
import { PortfolioPage } from "../PortfolioPage";

describe("PortfolioPage wallet setup", () => {
  beforeEach(() => {
    mockWalletState = "none";
    mockConnectionStatus = "disconnected";
    mockWalletBackupState = "none";
    navigate.mockReset();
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

  it.each(incompleteAccounts)("opens %s from Portfolio", async (_, device) => {
    storeBrowserAccount(device);
    useLoginDialogStore.getState().closeLogin();
    mockWalletState = device.mnemonic ? "ready" : "none";
    render(<PortfolioPage />);

    const name = device.mnemonic ? /log in with nostr/i : /get started/i;
    await userEvent.click(screen.getByRole("button", { name }));

    expect(useLoginDialogStore.getState().isOpen).toBe(true);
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
