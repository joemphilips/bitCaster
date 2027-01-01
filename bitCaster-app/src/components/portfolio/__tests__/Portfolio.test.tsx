import "fake-indexeddb/auto";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, it, expect, vi } from "vitest";
import { MemoryRouter } from "react-router";
import { Portfolio } from "../Portfolio";
import { I18nextProvider } from "react-i18next";
import i18n from "@/i18n";
import { PositionRow } from "../PositionRow";
import * as wallet from "@/stores/wallet";
import type {
  PortfolioProps,
  UserProfile,
  PLChartData,
  PortfolioStats,
  Position,
  Fund,
  ActivityItem,
  CreatedMarket,
} from "@/types/portfolio";

// The wallet recovery completed, and each local read began after it. An
// empty list is then final (issue #161).
const recovery = vi.hoisted(() => {
  const tag = { activation: { scopeId: "scope", epoch: 1 }, mintSetTag: "[]" };
  return {
    tag,
    status: { kind: "completed", tag, passSeq: 1, coverage: "full" } as const,
  };
});

vi.mock("@/hooks/useWalletRecoveryStatus", () => ({
  useWalletRecoveryStatus: () => recovery.status,
  useWalletProfileExpected: () => true,
}));

function currentRead<T>(value: readonly T[]) {
  return { kind: "ok", tag: recovery.tag, afterPassSeq: 1, value } as const;
}

const mockProfile: UserProfile = {
  displayName: "SatoshiTrader",
  avatarUrl: null,
  bio: "Independent Bitcoin market researcher.",
};

const mockPLData: PLChartData = {
  "1D": [
    { timestamp: "2026-01-22T00:00:00Z", cumulativePL: 220000 },
    { timestamp: "2026-01-23T00:00:00Z", cumulativePL: 234580 },
  ],
  "1W": [
    { timestamp: "2026-01-16T00:00:00Z", cumulativePL: 242780 },
    { timestamp: "2026-01-22T00:00:00Z", cumulativePL: 234580 },
  ],
  "1M": [
    { timestamp: "2025-12-23T00:00:00Z", cumulativePL: 147230 },
    { timestamp: "2026-01-22T00:00:00Z", cumulativePL: 234580 },
  ],
  ALL: [
    { timestamp: "2025-08-15T00:00:00Z", cumulativePL: 0 },
    { timestamp: "2026-01-22T00:00:00Z", cumulativePL: 234580 },
  ],
};

const mockStats: PortfolioStats = {
  positionsValueMsat: 445750,
  totalValueMsat: 618750,
  predictionsCount: 8,
};

const mockPositions: Position[] = [
  {
    id: "pos-001",
    marketId: "mkt-001",
    marketTitle: "Will Bitcoin reach $100K?",
    marketImageUrl: "/images/markets/bitcoin-100k.jpg",
    baseAsset: "sat",
    divisibility: 1_000,
    mintUrl: "https://mint.bitcaster.io",
    side: "yes",
    shares: 150,
    currentValueMsat: 101250,
    status: "active",
    isWinner: false,
    isLoser: false,
    isPending: false,
    acquiredDate: "2025-12-10T14:22:00Z",
  },
  {
    id: "pos-005",
    marketId: "mkt-resolved-001",
    marketTitle: "Will Ethereum merge complete?",
    marketImageUrl: "/images/markets/eth-merge.jpg",
    baseAsset: "sat",
    divisibility: 1_000,
    mintUrl: "https://mint.bitcaster.io",
    side: "yes",
    shares: 100,
    currentValueMsat: 100000,
    status: "closed",
    isWinner: true,
    isLoser: false,
    isPending: false,
    closedDate: "2025-12-31T23:59:59Z",
    acquiredDate: "2025-09-20T10:30:00Z",
  },
  {
    id: "pos-006",
    marketId: "mkt-resolved-002",
    marketTitle: "Will the Fed raise rates?",
    marketImageUrl: "/images/markets/fed-rates.jpg",
    baseAsset: "sat",
    divisibility: 1_000,
    mintUrl: "https://mint.bitcaster.io",
    side: "yes",
    shares: 250,
    currentValueMsat: 0,
    status: "closed",
    isWinner: false,
    isLoser: true,
    isPending: false,
    closedDate: "2025-12-18T19:00:00Z",
    acquiredDate: "2025-11-01T13:45:00Z",
  },
];

const mockFunds: Fund[] = [
  { id: "fund-001", unit: "sats", amount: 125000, mintUrl: "https://mint.bitcaster.io" },
  { id: "fund-002", unit: "sats", amount: 48000, mintUrl: "https://testnut.cashu.space" },
];

const mockActivity: ActivityItem[] = [
  {
    id: "act-001",
    walletId: "a".repeat(64),
    type: "deposit",
    baseAsset: "sat",
    amountSubunits: 500000,
    date: "2025-08-15T09:35:00Z",
    status: "completed",
    txId: "a1b2c3d4e5f6789012345678901234567890abcd",
    lightningInvoice: null,
  },
  {
    id: "act-002",
    walletId: "a".repeat(64),
    type: "Buy",
    baseAsset: "sat",
    amountSubunits: 93600,
    date: "2025-09-20T10:30:00Z",
    status: "completed",
    txId: null,
    lightningInvoice: null,
    marketId: "mkt-resolved-001",
    marketTitle: "Will Ethereum merge to PoS?",
    positionId: "pos-005",
  },
];

const mockCreatedMarkets: CreatedMarket[] = [
  {
    id: "mkt-user-001",
    title: "Will Lightning reach 100K channels?",
    imageUrl: "/images/markets/lightning-channels.jpg",
    baseAsset: "sat",
    divisibility: 1_000,
    status: "active",
    createdDate: "2025-11-20T14:00:00Z",
    volume: 456200,
  },
  {
    id: "mkt-user-003",
    title: "Will Nostr reach 10M users?",
    imageUrl: "/images/markets/nostr-users.jpg",
    baseAsset: "sat",
    divisibility: 1_000,
    status: "resolved",
    createdDate: "2025-06-10T08:30:00Z",
    resolvedDate: "2025-12-31T23:59:59Z",
    volume: 892100,
  },
];

function renderPortfolio(overrides: Partial<PortfolioProps> = {}) {
  const positions = overrides.positions ?? mockPositions;
  const funds = overrides.funds ?? mockFunds;
  const defaultProps: PortfolioProps = {
    walletState: "ready",
    baseCurrency: "BTC",
    selectedTimeRange: "ALL",
    profile: mockProfile,
    plChartData: mockPLData,
    stats: mockStats,
    positions,
    funds,
    holdings: { funds: currentRead(funds), positions: currentRead(positions) },
    activity: mockActivity,
    createdMarkets: mockCreatedMarkets,
    positionsTab: "active",
    ...overrides,
  };
  return render(<Portfolio {...defaultProps} />);
}

describe("PositionRow", () => {
  const INTERACTIVE =
    "button, a[href], input, select, textarea, [role='button'], [tabindex]:not([tabindex='-1'])";

  it.each([
    { name: "won", position: mockPositions[1], actions: { onClaim: vi.fn() } },
    { name: "lost", position: mockPositions[2], actions: { onDiscard: vi.fn() } },
    { name: "active", position: mockPositions[0], actions: { onSell: vi.fn() } },
  ])("opens a $name position from its title, with no control inside another", async (row) => {
    const onView = vi.fn();
    const user = userEvent.setup();
    const { container } = render(
      <PositionRow position={row.position} anchorId="anchor" onView={onView} {...row.actions} />,
    );

    for (const control of container.querySelectorAll(INTERACTIVE))
      expect(control.parentElement!.closest(INTERACTIVE)).toBeNull();
    const title = screen.getByRole("button", { name: row.position.marketTitle });
    // The focus ring follows the title, and the pointer shows that the row opens.
    expect(title).toHaveClass("w-fit", "max-w-full", "cursor-pointer");
    expect(container.querySelector("#anchor")).toHaveClass("cursor-pointer");
    await user.click(title);
    expect(onView).toHaveBeenCalledExactlyOnceWith(row.position.id);
    title.focus();
    await user.keyboard("{Enter}");
    expect(onView).toHaveBeenCalledTimes(2);
  });

  it("shows the retained unverified amount without wallet action buttons", () => {
    render(
      <PositionRow
        position={{
          ...mockPositions[1],
          retainedUnverifiedAmountSubunits: 1000,
          canClaimPayout: false,
          canDiscard: false,
          canSell: false,
          isWinner: false,
          isLoser: false,
          isPending: false,
          valueKnown: false,
        }}
        onClaim={vi.fn()}
        onDiscard={vi.fn()}
        onSell={vi.fn()}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("1,000 msat");
    expect(screen.getByRole("status")).toHaveTextContent(/outcome is unverified/);
    expect(screen.queryByRole("button", { name: /claim|remove|sell/i })).not.toBeInTheDocument();
  });

  it.each([
    { side: "yes", label: "Yes Alpha", color: "text-emerald-700" },
    { side: "no", label: "No Alpha", color: "text-rose-700" },
    { side: "Outcome", label: "Alpha or Gamma", color: "text-slate-700" },
  ] as const)("uses identity color for an active $side label", ({ side, label, color }) => {
    render(<PositionRow position={{ ...mockPositions[0], side, outcomeLabel: label }} />);
    expect(screen.getByText(label)).toHaveClass(color);
  });

  it("shows a categorical outcome swatch without changing Sell availability", () => {
    const position = {
      ...mockPositions[0],
      side: "Outcome" as const,
      outcomeId: "Alpha",
      outcomeLabel: "Alpha",
      outcomeColor: "#123ABC",
      canSell: true,
    };

    render(<PositionRow position={position} onSell={vi.fn()} />);

    expect(screen.getByTestId("outcome-color-swatch")).toHaveStyle({
      backgroundColor: "#123ABC",
    });
    expect(screen.getByRole("button", { name: /sell.*bitcoin/i })).toBeInTheDocument();
  });

  it("keeps a closed status neutral beside its categorical outcome swatch", () => {
    const position = {
      ...mockPositions[1],
      side: "Outcome" as const,
      outcomeId: "Alpha",
      outcomeLabel: "Alpha",
      outcomeColor: "#123ABC",
    };

    render(<PositionRow position={position} onClaim={vi.fn()} />);

    expect(screen.getByText(/Won/)).toHaveClass("bg-slate-100");
    expect(screen.getByTestId("outcome-color-swatch")).toHaveStyle({
      backgroundColor: "#123ABC",
    });
    expect(screen.getByLabelText(/cash out .*ethereum/i)).toBeInTheDocument();
  });

  it("counts shares in the interface language", () => {
    render(
      <I18nextProvider i18n={i18n.cloneInstance({ lng: "ja" })}>
        <PositionRow position={{ ...mockPositions[0], shares: 100 }} />
        <PositionRow position={{ ...mockPositions[0], id: "one", shares: 1 }} />
      </I18nextProvider>,
    );

    expect(screen.getByText("100 枚")).toBeInTheDocument();
    expect(screen.getByText("1 枚")).toBeInTheDocument();
    expect(screen.queryByText(/shares?$/)).not.toBeInTheDocument();
  });

  it("shows placeholders, not the condition ID or a missing price, while the market loads", () => {
    const { container } = render(
      <PositionRow
        position={{
          ...mockPositions[0],
          marketTitle: "Condition e7e7e7e7e7e7",
          side: "Outcome",
          outcomeLabel: "Yes",
          shares: undefined,
          valueKnown: false,
          marketLoading: true,
        }}
        onSell={vi.fn()}
        onView={vi.fn()}
      />,
    );

    expect(screen.queryByText(/Condition e7e7/)).not.toBeInTheDocument();
    expect(screen.queryByText("Price estimate unavailable")).not.toBeInTheDocument();
    expect(screen.getByText("Loading…")).toHaveClass("sr-only");
    expect(container.firstElementChild).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("button", { name: "Sell" })).toBeInTheDocument();
    expect(screen.queryByTestId("outcome-color-swatch")).not.toBeInTheDocument();
    expect(screen.getByText("YES")).toHaveClass("bg-slate-100");
  });

  it("keeps the fallback title out of action names while the market loads", () => {
    const loading = {
      marketTitle: "Condition e7e7e7e7e7e7",
      side: "Outcome" as const,
      outcomeLabel: "Yes",
      marketLoading: true,
    };
    render(
      <>
        <PositionRow
          position={{ ...mockPositions[1], ...loading, id: "won", canClaimPayout: true }}
          onClaim={vi.fn()}
        />
        <PositionRow
          position={{ ...mockPositions[2], ...loading, id: "lost", canDiscard: true }}
          onDiscard={vi.fn()}
        />
        <PositionRow
          position={{ ...mockPositions[2], ...loading, id: "confirm", canDiscard: true }}
          onDiscard={vi.fn()}
          confirmingRemoval
        />
      </>,
    );

    expect(screen.getByRole("button", { name: "Cash out" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove losing token" })).toHaveAttribute(
      "title",
      "Remove losing token",
    );
    expect(screen.getByRole("group", { name: "Remove losing token" })).toBeInTheDocument();
    for (const element of [...screen.getAllByRole("button"), ...screen.getAllByRole("group")]) {
      expect(element).not.toHaveAccessibleName(/Condition/);
    }
  });

  it("shows the missing price once the market read has finished", () => {
    const { container } = render(
      <PositionRow
        position={{ ...mockPositions[0], valueKnown: false, marketLoading: false }}
        onView={vi.fn()}
      />,
    );

    expect(screen.getByText("Will Bitcoin reach $100K?")).toBeInTheDocument();
    expect(screen.getByText("Price estimate unavailable")).toBeInTheDocument();
    expect(container.firstElementChild).toHaveAttribute("aria-busy", "false");
  });

  it("shows a winning payout value and Claim action without reporting profit", () => {
    const { container } = render(<PositionRow position={mockPositions[1]} onClaim={vi.fn()} />);

    expect(screen.getByText(/Won/)).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "100 sats" })).toBeInTheDocument();
    expect(screen.getByLabelText(/cash out .*ethereum/i)).toBeInTheDocument();
    expect(container.querySelector(".text-xs.font-mono")).not.toBeInTheDocument();
    expect(container).not.toHaveTextContent(/%/);
  });

  const actionScenarios = [
    {
      action: "Sell",
      kind: "sell",
      position: mockPositions[0],
      buttonName: /sell.*bitcoin/i,
    },
    {
      action: "Cash out",
      kind: "claim",
      position: mockPositions[1],
      buttonName: /^cash out .*ethereum/i,
    },
    {
      action: "Remove",
      kind: "discard",
      position: mockPositions[2],
      buttonName: /remove losing token.*fed/i,
    },
  ] as const;

  const actionInteractions = actionScenarios.flatMap((scenario) => [
    { ...scenario, interaction: "click" as const },
    { ...scenario, interaction: "Enter" as const },
    { ...scenario, interaction: "Space" as const },
  ]);

  it.each(actionInteractions)(
    "$action $interaction activates without navigating the parent row",
    async ({ kind, position, buttonName, interaction }) => {
      const onView = vi.fn();
      const onAction = vi.fn();
      const actionProps =
        kind === "sell"
          ? { onSell: onAction }
          : kind === "claim"
            ? { onClaim: onAction }
            : { onDiscard: onAction };
      const user = userEvent.setup();

      render(<PositionRow position={position} onView={onView} {...actionProps} />);
      const button = screen.getByRole("button", { name: buttonName });

      if (interaction === "click") {
        await user.click(button);
      } else {
        button.focus();
        await user.keyboard(interaction === "Enter" ? "{Enter}" : " ");
      }

      expect(onAction).toHaveBeenCalledOnce();
      expect(onAction).toHaveBeenCalledWith(position.id);
      expect(onView).not.toHaveBeenCalled();
    },
  );
});

describe("Portfolio", () => {
  describe("No Wallet State", () => {
    it("shows Get Started CTA when walletState is none", () => {
      renderPortfolio({ walletState: "none" });
      expect(screen.getByText("Welcome to bitCaster")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /get started/i })).toBeInTheDocument();
      expect(screen.queryByText("SatoshiTrader")).not.toBeInTheDocument();
    });

    it("calls onGetStarted when CTA is clicked", async () => {
      const onGetStarted = vi.fn();
      renderPortfolio({ walletState: "none", onGetStarted });
      await userEvent.click(screen.getByRole("button", { name: /get started/i }));
      expect(onGetStarted).toHaveBeenCalledOnce();
    });
  });

  describe("Full Dashboard", () => {
    it("shows no profile of its own, because My page shows the profile above it", () => {
      renderPortfolio();
      expect(screen.queryByText("SatoshiTrader")).toBeNull();
      expect(screen.queryByText("Independent Bitcoin market researcher.")).toBeNull();
    });

    it("shows the balance with its chart, then deposit and withdraw, then the tabs", () => {
      renderPortfolio();
      const order = (first: Element, second: Element) =>
        first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING;
      const deposit = screen.getByRole("button", { name: "Deposit" });
      const tabs = screen.getByTestId("portfolio-tabs");
      expect(order(screen.getByRole("button", { name: "1W" }), deposit)).toBeTruthy();
      expect(order(deposit, screen.getByRole("button", { name: "Withdraw" }))).toBeTruthy();
      expect(order(deposit, tabs)).toBeTruthy();
      for (const name of ["Positions", "Funds", "Activity"])
        expect(within(tabs).getByRole("tab", { name })).toBeVisible();
      expect(order(tabs, screen.getByTestId("liked-markets"))).toBeTruthy();
    });

    it("renders the stats row without a Score card", () => {
      renderPortfolio();
      expect(screen.queryByText(/score|スコア/i)).not.toBeInTheDocument();
      expect(screen.getByText("Predictions").parentElement?.parentElement?.children).toHaveLength(
        3,
      );
      expect(screen.getByText("Positions Value")).toBeInTheDocument();
      expect(screen.getByText("Total Value")).toBeInTheDocument();
      expect(screen.getByText("Predictions")).toBeInTheDocument();
    });

    it("shows the sats to spend apart from the total value, below deposit and withdraw", () => {
      renderPortfolio({
        spendableMsat: 10_000_000,
        stats: { ...mockStats, totalValueMsat: 15_000_000, positionsValueMsat: 5_000_000 },
      });
      const card = (label: string) => screen.getByText(label).parentElement!;
      expect(card("Balance")).toHaveTextContent(/^10,000\s*satsBalance$/);
      expect(card("Total Value")).toHaveTextContent(/^15,000\s*satsTotal Value$/);
      expect(card("Positions Value")).toHaveTextContent(/^5,000\s*satsPositions Value$/);
      expect(card("Balance").parentElement?.children).toHaveLength(4);
      expect(
        screen.getByRole("button", { name: "Withdraw" }).compareDocumentPosition(card("Balance")) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    });

    it("shows a balance that the wallet recovery has not settled as unknown", () => {
      renderPortfolio({ spendableMsat: null });
      expect(screen.getByText("Balance").parentElement).toHaveTextContent(/^—Balance$/);
    });

    it("renders deposit and withdraw buttons", () => {
      renderPortfolio();
      expect(screen.getByRole("button", { name: /deposit/i })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /withdraw/i })).toBeInTheDocument();
    });
  });

  describe("Main Tabs", () => {
    it("shows positions tab by default", () => {
      renderPortfolio();
      expect(screen.getByText("Active (1)")).toBeInTheDocument();
    });

    it("switches to funds tab", async () => {
      renderPortfolio();
      await userEvent.click(screen.getByRole("tab", { name: /funds/i }));
      expect(screen.getAllByText("Sats")).toHaveLength(2);
    });

    it("renders funds as non-interactive list rows", async () => {
      renderPortfolio();
      await userEvent.click(screen.getByRole("tab", { name: /funds/i }));

      expect(screen.getByRole("list", { name: "Funds" })).toBeInTheDocument();
      const rows = screen.getAllByRole("listitem");
      expect(rows).toHaveLength(2);
      expect(rows.every((row) => row.querySelector("button") === null)).toBe(true);
    });

    it("switches to activity tab", async () => {
      renderPortfolio();
      await userEvent.click(screen.getByRole("tab", { name: /activity/i }));
      // "Deposit" appears both as a button label and activity type label
      expect(screen.getAllByText("Deposit").length).toBeGreaterThanOrEqual(2);
    });
  });

  describe("Monitoring status", () => {
    it.each([null, "unavailable"] as const)(
      "shows one stale notice without a retained estimate note: %s",
      (error) => {
        renderPortfolio({
          stats: { ...mockStats, totalValueLoading: error === null },
          monitoring: {
            retainingDisplay: error !== null,
            stale: true,
            incomplete: false,
            building: error === null,
            unvaluedAssetCount: 0,
            hasPendingOutgoing: false,
            pendingOutgoingValueMsat: null,
            error,
            assetPageError: null,
            hasMoreAssets: false,
            loadingMoreAssets: false,
            liveUpdateCoverageLimited: false,
          },
        });
        const notice = screen.getByRole("status", { name: "" });
        // One message for one condition: the unavailable notice replaces the stale line.
        if (error) expect(screen.queryByText("Portfolio data may be out of date.")).toBeNull();
        else expect(screen.getByText("Portfolio data may be out of date.")).toBeVisible();
        expect(notice).not.toHaveTextContent(/last successful/);
        if (error) expect(notice).not.toHaveTextContent("Loading…");
        else expect(notice).toHaveTextContent("Loading…");
        expect(notice).not.toHaveTextContent("only this browser's wallet");
        if (error) expect(notice).toHaveTextContent("Portfolio monitoring is unavailable.");
      },
    );
    const currentMonitoring = {
      retainingDisplay: false,
      stale: false,
      incomplete: false,
      building: false,
      unvaluedAssetCount: 0,
      hasPendingOutgoing: false,
      pendingOutgoingValueMsat: null,
      assetPageError: null,
      hasMoreAssets: false,
      loadingMoreAssets: false,
      liveUpdateCoverageLimited: false,
    } as const;
    it("states what a Nostr login adds and offers one login action when no signer is connected", async () => {
      const login = vi.fn();
      renderPortfolio({
        monitoring: { ...currentMonitoring, error: null },
        showConnectNostrCta: true,
        onConnectNostr: login,
      });
      const notice = screen
        .getAllByRole("status")
        .find((element) => element.textContent?.includes("Log in with Nostr to see"));
      expect(notice).toHaveTextContent("Log in with Nostr to see the value of your positions.");
      expect(screen.queryByText(/Could not load the value/)).not.toBeInTheDocument();
      // The button below the notice is the one login action on the page.
      expect(within(notice!).queryByRole("button")).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "Log in with Nostr" }));
      expect(login).toHaveBeenCalledOnce();
      // The login button is plain, not the gradient call to action.
      expect(screen.getByRole("button", { name: "Log in with Nostr" })).not.toHaveClass(
        "bg-gradient-to-r",
      );
    });
    it("keeps the failed-read message when a signer is connected", () => {
      renderPortfolio({ monitoring: { ...currentMonitoring, error: "unavailable" } });
      const notice = screen
        .getAllByRole("status")
        .find((element) => element.textContent?.includes("Could not load"));
      expect(notice).toHaveTextContent(
        "Could not load the value of your positions. This page shows only this browser's wallet.",
      );
      expect(screen.queryByRole("button", { name: "Log in" })).not.toBeInTheDocument();
      expect(screen.queryByText(/Log in with Nostr to see/)).not.toBeInTheDocument();
    });
    it.each([true, false])("shows value-level loading only during a request: %s", (loading) => {
      renderPortfolio({
        stats: {
          ...mockStats,
          totalValueKnown: false,
          positionsValueKnown: false,
          totalValueLoading: loading,
          positionsValueLoading: loading,
        },
      });
      expect(screen.queryAllByRole("status", { name: /Total Value: Loading/ })).toHaveLength(
        loading ? 2 : 0,
      );
      expect(screen.queryAllByRole("status", { name: /Positions Value: Loading/ })).toHaveLength(
        loading ? 1 : 0,
      );
      expect(screen.getAllByText("—").length).toBeGreaterThanOrEqual(2);
    });
    it.each([null, 1_000])("does not add a banner for pending outgoing value %s", (value) => {
      renderPortfolio({
        monitoring: {
          stale: false,
          incomplete: false,
          building: false,
          unvaluedAssetCount: 0,
          hasPendingOutgoing: true,
          pendingOutgoingValueMsat: value,
          error: null,
          assetPageError: null,
          hasMoreAssets: false,
          loadingMoreAssets: false,
          liveUpdateCoverageLimited: false,
        },
      });

      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      expect(screen.getByText("Total Value")).toBeInTheDocument();
    });

    it.each([
      ["complete", false, false, false, null],
      ["building", true, false, false, null],
      ["stale", false, true, false, "Portfolio data may be out of date."],
      ["incomplete", false, false, true, "Some portfolio records are missing."],
    ] as const)(
      "distinguishes %s data from missing price estimates",
      (_state, building, stale, incomplete, notice) => {
        renderPortfolio({
          positions: [
            ...mockPositions,
            {
              ...mockPositions[0],
              id: "unpriced-position",
              marketTitle: "Unpriced position",
              valueKnown: false,
            },
          ],
          monitoring: {
            stale,
            incomplete,
            building,
            unvaluedAssetCount: 1,
            hasPendingOutgoing: false,
            pendingOutgoingValueMsat: null,
            error: null,
            assetPageError: null,
            hasMoreAssets: false,
            loadingMoreAssets: false,
            liveUpdateCoverageLimited: false,
          },
        });

        const status = screen.getByRole("status");
        expect(status).toHaveTextContent("One position has no price estimate yet.");
        if (notice) expect(screen.getByText(notice, { exact: false })).toBeVisible();
        expect(status).not.toHaveTextContent("Updating");
        expect(screen.getByText("Unpriced position")).toBeInTheDocument();
        expect(
          screen.getByText("A current price is not available for this position."),
        ).toBeInTheDocument();
      },
    );
  });

  describe("Positions", () => {
    it("keeps pending removal visible after a remount", () => {
      const position: Position = {
        ...mockPositions[0],
        status: "closed",
        isWinner: false,
        isLoser: true,
        removalPending: true,
      };
      const props = { positions: [position], positionsTab: "closed" as const };
      const view = renderPortfolio(props);
      expect(screen.getByText(/Removal is not finished/)).toBeInTheDocument();
      view.unmount();
      renderPortfolio(props);
      expect(screen.getByText(/Removal is not finished/)).toBeInTheDocument();
      expect(screen.getByText(position.marketTitle)).toBeInTheDocument();
    });

    it("keeps pending Claim visible and retryable after a remount", async () => {
      const position: Position = {
        ...mockPositions[0],
        status: "closed",
        isWinner: false,
        isLoser: false,
        isPending: true,
        canClaimPayout: true,
        claimRecoveryPending: true,
      };
      const onClaimPayout = vi.fn();
      const props = { positions: [position], positionsTab: "closed" as const, onClaimPayout };
      const view = renderPortfolio(props);
      expect(screen.getByText(/The claim is not finished/)).toBeInTheDocument();
      view.unmount();
      renderPortfolio(props);
      expect(screen.getByText(/The claim is not finished/)).toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: /^cash out /i }));
      expect(onClaimPayout).toHaveBeenCalledWith(position.id);
    });
    it("shows active positions by default", () => {
      renderPortfolio();
      expect(screen.getByText("Will Bitcoin reach $100K?")).toBeInTheDocument();
    });

    it("renders complement positions with a public NOT label", () => {
      renderPortfolio({
        positions: [
          {
            id: "cond-abc-A",
            marketId: "cond-abc-A",
            marketTitle: "Which team wins?",
            marketImageUrl: "",
            baseAsset: "sat",
            divisibility: 1_000,
            mintUrl: "https://mint.bitcaster.io",
            side: "Outcome",
            outcomeId: "A",
            outcomeLabel: "A",
            shares: 10,
            currentValueMsat: 10,
            status: "active",
            isWinner: false,
            isLoser: false,
            isPending: false,
            acquiredDate: "2026-01-01T00:00:00Z",
          },
          {
            id: "cond-abc-B|C",
            marketId: "cond-abc-B|C",
            marketTitle: "Which team wins?",
            marketImageUrl: "",
            baseAsset: "sat",
            divisibility: 1_000,
            mintUrl: "https://mint.bitcaster.io",
            side: "Outcome",
            outcomeId: "B|C",
            outcomeLabel: "Not A",
            shares: 25,
            currentValueMsat: 25,
            status: "active",
            isWinner: false,
            isLoser: false,
            isPending: false,
            acquiredDate: "2026-01-01T00:00:00Z",
          },
        ],
      });

      expect(screen.getByText("A")).toBeInTheDocument();
      expect(screen.getByText("Not A")).toBeInTheDocument();
      expect(screen.queryByText("B|C")).not.toBeInTheDocument();
      expect(screen.queryByText("OUTCOME")).not.toBeInTheDocument();
      expect(screen.queryByText("Complement")).not.toBeInTheDocument();
    });

    it("renders closed outcome labels without protocol side words", () => {
      renderPortfolio({
        positionsTab: "closed",
        positions: [
          {
            id: "cond-abc-B|C",
            marketId: "cond-abc-B|C",
            marketTitle: "Which team wins?",
            marketImageUrl: "",
            baseAsset: "sat",
            divisibility: 1_000,
            mintUrl: "https://mint.bitcaster.io",
            side: "Outcome",
            outcomeId: "B|C",
            outcomeLabel: "Not A",
            shares: 10,
            currentValueMsat: 10,
            status: "closed",
            isWinner: false,
            isLoser: false,
            isPending: false,
            acquiredDate: "2026-01-01T00:00:00Z",
          },
        ],
      });

      expect(screen.getByText("Not A")).toBeInTheDocument();
      expect(screen.queryByText("OUTCOME")).not.toBeInTheDocument();
      expect(screen.queryByText("Complement")).not.toBeInTheDocument();
      expect(screen.queryByText("B|C")).not.toBeInTheDocument();
    });

    it("uses readable fallback labels when catalogue outcome labels are missing", () => {
      renderPortfolio({
        positions: [
          {
            id: "cond-abc-B|C",
            marketId: "cond-abc-B|C",
            marketTitle: "Which team wins?",
            marketImageUrl: "",
            baseAsset: "sat",
            divisibility: 1_000,
            mintUrl: "https://mint.bitcaster.io",
            side: "Outcome",
            outcomeId: "B|C",
            shares: 10,
            currentValueMsat: 10,
            status: "active",
            isWinner: false,
            isLoser: false,
            isPending: false,
            acquiredDate: "2026-01-01T00:00:00Z",
          },
          {
            id: "cond-abc-unknown",
            marketId: "cond-abc-unknown",
            marketTitle: "Unknown position",
            marketImageUrl: "",
            baseAsset: "sat",
            divisibility: 1_000,
            mintUrl: "https://mint.bitcaster.io",
            side: "Outcome",
            shares: 1,
            currentValueMsat: 1,
            status: "active",
            isWinner: false,
            isLoser: false,
            isPending: false,
            acquiredDate: "2026-01-01T00:00:00Z",
          },
        ],
      });

      expect(screen.getByText("B or C")).toBeInTheDocument();
      expect(screen.getByText("Position")).toBeInTheDocument();
      expect(screen.queryByText("B|C")).not.toBeInTheDocument();
      expect(screen.queryByText("OUTCOME")).not.toBeInTheDocument();
      expect(screen.queryByText("Complement")).not.toBeInTheDocument();
    });

    it("switches to closed positions tab", async () => {
      const onPositionsTabChange = vi.fn();
      renderPortfolio({ onPositionsTabChange });
      await userEvent.click(screen.getByText("Closed (2)"));
      expect(onPositionsTabChange).toHaveBeenCalledWith("closed");
    });

    it("shows Sell button on active positions", () => {
      const onSellPosition = vi.fn();
      renderPortfolio({ onSellPosition });
      expect(screen.getByLabelText(/sell.*bitcoin/i)).toBeInTheDocument();
    });

    it("calls onSellPosition when Sell is clicked", async () => {
      const onSellPosition = vi.fn();
      renderPortfolio({ onSellPosition });
      await userEvent.click(screen.getByLabelText(/sell.*bitcoin/i));
      expect(onSellPosition).toHaveBeenCalledWith("pos-001");
    });

    it("shows Claim button on winning closed positions", async () => {
      const onClaimPayout = vi.fn();
      renderPortfolio({ positionsTab: "closed", onClaimPayout });
      // Winner classification authorizes Claim independently of displayed value.
      expect(screen.getByLabelText(/cash out .*ethereum/i)).toBeInTheDocument();
    });

    it("does not show Claim button on losing closed positions", () => {
      const onClaimPayout = vi.fn();
      renderPortfolio({ positionsTab: "closed", onClaimPayout });
      // Loser classification does not authorize Claim.
      expect(screen.queryByLabelText(/claim.*fed/i)).not.toBeInTheDocument();
    });

    it("shows Remove button on losing closed positions", async () => {
      const onDiscardLostPosition = vi.fn();
      renderPortfolio({ positionsTab: "closed", onDiscardLostPosition });
      await userEvent.click(screen.getByLabelText(/remove losing token.*fed/i));
      expect(onDiscardLostPosition).toHaveBeenCalledWith("pos-006");
    });

    it("shows empty state when no positions", () => {
      renderPortfolio({ positions: [] });
      expect(screen.getByText("No active positions")).toBeInTheDocument();
    });

    it("shows Japanese result text with decorative emoji and matching claim language", () => {
      render(
        <I18nextProvider i18n={i18n.cloneInstance({ lng: "ja" })}>
          <PositionRow position={mockPositions[1]} onClaim={vi.fn()} />
          <PositionRow position={mockPositions[2]} onDiscard={vi.fn()} />
        </I18nextProvider>,
      );
      for (const [text, emoji] of [
        ["当たり", "😋"],
        ["ハズレ", "😭"],
      ]) {
        const badge = screen.getByText(text);
        expect(badge).toHaveTextContent(text + emoji);
        expect(badge.querySelector('[aria-hidden="true"]')).toHaveTextContent(emoji);
      }
      const cashOut = screen.getByRole("button", {
        name: "Will Ethereum merge complete? を換金する",
      });
      expect(cashOut).toHaveTextContent(/^換金する$/);
    });

    it("uses explicit Won and Lost text with neutral closed-position colors", () => {
      renderPortfolio({ positionsTab: "closed", onViewPosition: vi.fn() });
      for (const label of [/Won/, /Lost/]) {
        const badge = screen.getByText(label);
        expect(badge).toHaveClass("bg-slate-100", "text-slate-700");
        const row = badge.closest("[aria-busy]");
        expect(row).not.toBeNull();
        expect(row?.className).not.toMatch(/bg-(emerald|rose|amber)-/);
      }
    });

    // P22 F2 — Remove is offered for LOST positions only.
    it("shows Remove button on losing closed positions", () => {
      const onDiscardLostPosition = vi.fn();
      renderPortfolio({ positionsTab: "closed", onDiscardLostPosition });
      expect(screen.getByLabelText(/remove losing token.*fed/i)).toBeInTheDocument();
    });

    // P22 F2 guard — Remove is NEVER offered on a winner (badge/action parity).
    it("does not show Remove button on winning closed positions", () => {
      const onDiscardLostPosition = vi.fn();
      renderPortfolio({ positionsTab: "closed", onDiscardLostPosition });
      expect(screen.queryByLabelText(/remove losing token.*ethereum/i)).not.toBeInTheDocument();
    });

    it("calls onDiscardLostPosition on a lost position", async () => {
      const onDiscardLostPosition = vi.fn();
      renderPortfolio({ positionsTab: "closed", onDiscardLostPosition });
      await userEvent.click(screen.getByLabelText(/remove losing token.*fed/i));
      expect(onDiscardLostPosition).toHaveBeenCalledWith("pos-006");
    });
  });

  describe("Funds Tab", () => {
    it("renders fund rows with correct info", async () => {
      renderPortfolio();
      await userEvent.click(screen.getByRole("tab", { name: /funds/i }));
      expect(screen.getByText("mint.bitcaster.io")).toBeInTheDocument();
      expect(screen.getByText("testnut.cashu.space")).toBeInTheDocument();
    });

    it("shows empty state when no funds", async () => {
      renderPortfolio({ funds: [] });
      await userEvent.click(screen.getByRole("tab", { name: /funds/i }));
      expect(screen.getByText("No funds")).toBeInTheDocument();
    });
  });

  describe("Activity Tab", () => {
    it("renders activity items", async () => {
      renderPortfolio();
      await userEvent.click(screen.getByRole("tab", { name: /activity/i }));
      // Activity type labels appear along with the Deposit button
      expect(screen.getByText("Buy")).toBeInTheDocument();
      expect(screen.getByText("Will Ethereum merge to PoS?")).toBeInTheDocument();
    });

    it("shows empty state when no activity", async () => {
      renderPortfolio({ activity: [] });
      await userEvent.click(screen.getByRole("tab", { name: /activity/i }));
      expect(screen.getByText("No activity yet")).toBeInTheDocument();
    });
  });

  describe("P/L Chart", () => {
    it("shows a range switch only in the chart box", () => {
      renderPortfolio({
        selectedTimeRange: "1W",
        plChartData: { ...mockPLData, "1W": [] },
        plChartLoading: true,
        stats: { ...mockStats, totalValueLoading: false, positionsValueLoading: false },
        monitoring: {
          retainingDisplay: false,
          stale: false,
          incomplete: false,
          building: false,
          unvaluedAssetCount: 0,
          hasPendingOutgoing: false,
          pendingOutgoingValueMsat: null,
          error: null,
          assetPageError: null,
          hasMoreAssets: false,
          loadingMoreAssets: false,
          liveUpdateCoverageLimited: false,
        },
      });

      expect(
        screen.getAllByRole("status").map((status) => status.getAttribute("aria-label")),
      ).toEqual(["Loading…"]);
      expect(screen.queryByText(/last successful/)).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "1W" })).toHaveAttribute("aria-pressed", "true");
    });

    it("calls onTimeRangeChange when time range is clicked", async () => {
      const onTimeRangeChange = vi.fn();
      renderPortfolio({ onTimeRangeChange });
      await userEvent.click(screen.getByRole("button", { name: "1W" }));
      expect(onTimeRangeChange).toHaveBeenCalledWith("1W");
    });
  });

  describe("My Markets", () => {
    it("renders created markets section", () => {
      renderPortfolio();
      expect(screen.getByText("My Markets (2)")).toBeInTheDocument();
      expect(screen.getByText("Will Lightning reach 100K channels?")).toBeInTheDocument();
    });

    it("hides section when no created markets", () => {
      renderPortfolio({ createdMarkets: [] });
      expect(screen.queryByText(/my markets/i)).not.toBeInTheDocument();
    });

    it("collapses and expands", async () => {
      renderPortfolio();
      expect(screen.getByText("Will Lightning reach 100K channels?")).toBeInTheDocument();
      // Click the collapse button (My Markets header)
      await userEvent.click(screen.getByText("My Markets (2)"));
      expect(screen.queryByText("Will Lightning reach 100K channels?")).not.toBeInTheDocument();
      // Expand again
      await userEvent.click(screen.getByText("My Markets (2)"));
      expect(screen.getByText("Will Lightning reach 100K channels?")).toBeInTheDocument();
    });
  });

  describe("Callbacks", () => {
    it("shows one shared asset-page control and calls it", async () => {
      const onLoadMoreAssets = vi.fn();
      renderPortfolio({
        monitoring: {
          stale: false,
          incomplete: true,
          building: false,
          unvaluedAssetCount: 0,
          hasPendingOutgoing: false,
          pendingOutgoingValueMsat: null,
          error: null,
          assetPageError: null,
          hasMoreAssets: true,
          loadingMoreAssets: false,
          liveUpdateCoverageLimited: false,
        },
        onLoadMoreAssets,
      });

      await userEvent.click(screen.getByRole("button", { name: "Load more" }));

      expect(onLoadMoreAssets).toHaveBeenCalledOnce();
    });

    it("keeps the quiet coverage note visible after the final page", async () => {
      const user = userEvent.setup();
      renderPortfolio({
        monitoring: {
          stale: false,
          incomplete: false,
          building: false,
          unvaluedAssetCount: 0,
          hasPendingOutgoing: false,
          pendingOutgoingValueMsat: null,
          error: null,
          assetPageError: null,
          hasMoreAssets: false,
          loadingMoreAssets: false,
          liveUpdateCoverageLimited: true,
        },
      });

      expect(screen.getByRole("note")).toHaveTextContent(
        "Live updates cover the first page. Reload Portfolio and load later pages again to update their values.",
      );
      expect(screen.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();
      expect(screen.queryByRole("status")).not.toBeInTheDocument();

      await user.click(screen.getByRole("tab", { name: "Funds" }));
      expect(screen.queryByRole("note")).not.toBeInTheDocument();
    });

    it("calls onDeposit when Deposit is clicked", async () => {
      const onDeposit = vi.fn();
      renderPortfolio({ onDeposit });
      await userEvent.click(screen.getByRole("button", { name: /deposit/i }));
      expect(onDeposit).toHaveBeenCalledOnce();
    });

    it("calls onWithdraw when Withdraw is clicked", async () => {
      const onWithdraw = vi.fn();
      renderPortfolio({ onWithdraw });
      await userEvent.click(screen.getByRole("button", { name: /withdraw/i }));
      expect(onWithdraw).toHaveBeenCalledOnce();
    });

    it("does not show the removed Settings gear", () => {
      renderPortfolio();
      expect(screen.queryByRole("button", { name: /settings/i })).not.toBeInTheDocument();
    });
  });

  it("shows the restore notice above the holdings of a new empty wallet", async () => {
    const unusedSeed = vi.spyOn(wallet, "unusedGeneratedSeed").mockResolvedValue(true);
    wallet.useWalletStore.setState({ walletBackupState: "needs_backup" });
    try {
      render(
        <MemoryRouter>
          <Portfolio
            walletState="ready"
            baseCurrency="BTC"
            selectedTimeRange="ALL"
            profile={mockProfile}
            plChartData={mockPLData}
            stats={{ positionsValueMsat: 0, totalValueMsat: 0, predictionsCount: 0 }}
            positions={[]}
            funds={[]}
            holdings={{ funds: currentRead<Fund>([]), positions: currentRead<Position>([]) }}
            activity={[]}
            createdMarkets={[]}
            positionsTab="active"
          />
        </MemoryRouter>,
      );
      const notice = await screen.findByRole("note");
      expect(notice).toHaveTextContent("Restore your wallet with its seed phrase.");
      expect(
        notice.compareDocumentPosition(screen.getAllByRole("tablist")[0]) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    } finally {
      unusedSeed.mockRestore();
      wallet.useWalletStore.setState({ walletBackupState: "none" });
      localStorage.removeItem("bitcaster-wallet");
    }
  });
});
