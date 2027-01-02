import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, it, expect, vi } from "vitest";
import { I18nextProvider } from "react-i18next";
import i18n from "@/i18n";
import { MarketCard } from "../MarketCard";
import type { YesNoMarket, CategoricalMarket } from "@/types/market";

const yesNoMarket: YesNoMarket = {
  id: "mkt-1",
  title: "Will BTC reach 100K?",
  type: "yesno",
  state: "open",
  imageUrl: "",
  categoryTags: ["crypto"],
  metaTags: ["trending"],
  currentOdds: { yes: 650, no: 350 },
  volume: 100000,
  liquidity: 50000,
  liquiditySubunits: 50_000,
  ammBotBudgetSubunits: 50_000,
  volumeLifetimeSubunits: 100_000,
  closingDate: "2026-12-31T00:00:00Z",
  createdDate: "2026-01-01T00:00:00Z",
  activeSince: "2026-01-01T00:00:00Z",
  creatorFeePercent: 2,
  baseMarket: "sats",
  baseAsset: "sat",
  divisibility: 1_000,
};

const categoricalMarket: CategoricalMarket = {
  id: "mkt-2",
  title: "Who wins the championship?",
  type: "categorical",
  state: "open",
  imageUrl: "",
  categoryTags: ["sports"],
  metaTags: [],
  outcomes: [
    { id: "a", label: "Team A", odds: 4_000 },
    { id: "b", label: "Team B", odds: 3_500, color: "#1A2B3C" },
    { id: "c", label: "Team C", odds: 250 },
  ],
  volume: 50000,
  liquidity: 20000,
  liquiditySubunits: 20_000,
  ammBotBudgetSubunits: 20_000,
  volumeLifetimeSubunits: 50_000,
  closingDate: "2026-06-30T00:00:00Z",
  createdDate: "2026-01-01T00:00:00Z",
  activeSince: "2026-01-01T00:00:00Z",
  creatorFeePercent: 1.5,
  baseMarket: "sats",
  baseAsset: "sat",
  divisibility: 1_000,
};

describe("MarketCard", () => {
  it("renders yes/no market with odds and Buy buttons", () => {
    render(<MarketCard market={yesNoMarket} />);

    expect(screen.getByText("Will BTC reach 100K?")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Will BTC reach 100K?" })).toHaveAttribute(
      "href",
      "/markets/mkt-1",
    );
    expect(screen.getByText("65.0%")).toBeInTheDocument();
    expect(screen.getByText("Buy YES")).toBeInTheDocument();
    expect(screen.getByText("Buy NO")).toBeInTheDocument();
  });

  it("renders an accessible em dash instead of a zero price before the first trade", () => {
    render(
      <MarketCard
        market={{
          ...yesNoMarket,
          currentOdds: { yes: null, no: null },
          latestConfirmedTrades: [],
          latestConfirmedTradesValid: true,
        }}
      />,
    );

    expect(screen.getByText("—")).toHaveAttribute("aria-label", "No trades yet");
    expect(screen.queryByText("0.0%")).not.toBeInTheDocument();
  });

  it.each([
    ["binary", yesNoMarket],
    ["categorical", categoricalMarket],
  ] as const)(
    "shows a past-deadline %s market without an outcome as awaiting resolution",
    (_type, market) => {
      render(
        <MarketCard market={{ ...market, state: "closed", closingDate: "2026-01-01T00:00:00Z" }} />,
      );

      expect(screen.getByText("Awaiting resolution")).toBeInTheDocument();
      expect(screen.queryByText(/resolved/i)).not.toBeInTheDocument();
      expect(screen.queryByText("Closed")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /YES|NO/ })).not.toBeInTheDocument();
    },
  );

  it("labels the closed states and the buy buttons in Japanese", () => {
    const ja = i18n.cloneInstance({ lng: "ja" });
    render(
      <I18nextProvider i18n={ja}>
        <MarketCard market={{ ...yesNoMarket, state: "closed", finalOutcome: "Yes" }} />
        <MarketCard market={{ ...categoricalMarket, state: "closed" }} />
        <MarketCard market={yesNoMarket} />
      </I18nextProvider>,
    );
    expect(screen.getByRole("button", { name: "YES買い" })).toBeInTheDocument();
    expect(screen.getByText("結果判定済み")).toBeInTheDocument();
    expect(screen.getByText("結果判定待ち")).toBeInTheDocument();
  });

  it("renders resolved YES for a closed binary market without Chance or trade buttons", () => {
    render(<MarketCard market={{ ...yesNoMarket, state: "closed", finalOutcome: "Yes" }} />);

    expect(screen.getByText("Will BTC reach 100K?")).toBeInTheDocument();
    expect(screen.getByText("Resolved")).toBeInTheDocument();
    expect(screen.queryByText("Awaiting resolution")).not.toBeInTheDocument();
    expect(screen.getByText("YES")).toBeInTheDocument();
    expect(screen.queryByText("Chance")).not.toBeInTheDocument();
    expect(screen.queryByText("65.0%")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /YES|NO/ })).not.toBeInTheDocument();
  });

  it("renders resolved NO for a closed binary market in red", () => {
    render(<MarketCard market={{ ...yesNoMarket, state: "closed", finalOutcome: "No" }} />);

    const resolvedOutcome = screen.getByText("NO");
    expect(resolvedOutcome).toBeInTheDocument();
    expect(resolvedOutcome).toHaveClass("text-rose-600");
  });

  it("renders winning outcome name for a closed categorical market without outcome buttons", () => {
    render(
      <MarketCard market={{ ...categoricalMarket, state: "closed", finalOutcome: "Team B" }} />,
    );

    expect(screen.getByText("Team B")).toBeInTheDocument();
    expect(screen.getByTestId("outcome-color-swatch")).toHaveStyle({
      backgroundColor: "#1A2B3C",
    });
    expect(screen.queryByText("Chance")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /YES|NO/ })).not.toBeInTheDocument();
  });

  it("formats sat-market volume and liquidity from msat subunits", () => {
    render(<MarketCard market={yesNoMarket} />);

    expect(screen.getByText("100 sats")).toBeInTheDocument();
    expect(screen.getByText("50 sats")).toBeInTheDocument();
  });

  it.each([
    ["Volume", "Total traded volume so far"],
    ["Total funding", "Total funds contributed to this market's bot"],
  ])("explains %s across its icon and amount", async (label, description) => {
    const user = userEvent.setup();
    render(<MarketCard market={yesNoMarket} />);
    const control = screen.getByRole("button", { name: new RegExp(label) });
    await user.hover(control.querySelector("svg")!);
    expect(screen.getByRole("tooltip")).toHaveTextContent(description);
    await user.hover(within(control).getByRole("group"));
    expect(control).toHaveAccessibleDescription(description);
    expect(control.querySelector("[title]")).toBeNull();
  });

  it("shows zero bot budget for unfunded markets without inventing liquidity", () => {
    render(<MarketCard market={{ ...yesNoMarket, ammBotBudgetSubunits: 0 }} />);

    expect(screen.getByTestId("market-bot-budget")).toHaveTextContent("0 sats");
  });

  it("renders categorical market with outcome list", () => {
    render(<MarketCard market={categoricalMarket} />);

    expect(screen.getByText("Who wins the championship?")).toBeInTheDocument();
    expect(screen.getByText("Team A")).toBeInTheDocument();
    expect(screen.getByText("Team B")).toBeInTheDocument();
    expect(screen.getByText("Team C")).toBeInTheDocument();
  });

  it.each([
    [yesNoMarket, 0, "Buy YES", { side: "yes" }],
    [yesNoMarket, 0, "Buy NO", { side: "no" }],
    [categoricalMarket, 1, "YES", { side: "yes", outcomeId: "b" }],
    [categoricalMarket, 1, "NO", { side: "no", outcomeId: "b" }],
  ] as const)("opens the market with the pressed button", async (market, row, name, selection) => {
    const user = userEvent.setup();
    const onViewMarket = vi.fn();

    render(<MarketCard market={market} onViewMarket={onViewMarket} />);

    await user.click(screen.getAllByRole("button", { name })[row]);

    expect(onViewMarket).toHaveBeenCalledExactlyOnceWith(market.id, selection);
  });

  it("does not open the legacy wallet wizard when a no-wallet user clicks Buy", async () => {
    const user = userEvent.setup();
    const onViewMarket = vi.fn();

    render(<MarketCard market={yesNoMarket} walletReady={false} onViewMarket={onViewMarket} />);

    await user.click(screen.getByText("Buy YES"));

    expect(screen.queryByTestId("wallet-required-modal")).not.toBeInTheDocument();
    expect(onViewMarket).toHaveBeenCalledWith("mkt-1", { side: "yes" });
  });

  it("calls onViewMarket when card body is clicked", async () => {
    const user = userEvent.setup();
    const onViewMarket = vi.fn();

    render(<MarketCard market={yesNoMarket} onViewMarket={onViewMarket} />);

    // Click on the title (non-button area)
    await user.click(screen.getByText("Will BTC reach 100K?"));

    expect(onViewMarket).toHaveBeenCalledWith("mkt-1");
  });
  describe("on a phone", () => {
    // One column of cards: the window is narrower than the first breakpoint.
    function phone() {
      vi.stubGlobal("matchMedia", (query: string) => ({
        matches: query === "(max-width: 639px)",
        media: query,
        addEventListener() {},
        removeEventListener() {},
      }));
    }
    afterEach(() => vi.unstubAllGlobals());

    it("is as tall as its content and shows the chance once, beside the title", async () => {
      phone();
      const user = userEvent.setup();
      const onViewMarket = vi.fn();
      render(<MarketCard market={yesNoMarket} onViewMarket={onViewMarket} />);

      expect(screen.getByTestId("market-card-mkt-1").style.height).toBe("");
      expect(screen.getAllByText("65.0%")).toHaveLength(1);
      await user.click(screen.getByRole("button", { name: "Buy NO" }));
      expect(onViewMarket).toHaveBeenCalledExactlyOnceWith("mkt-1", { side: "no" });
    });

    it("keeps the fixed height in a list of several columns", () => {
      render(<MarketCard market={yesNoMarket} />);

      expect(screen.getByTestId("market-card-mkt-1").style.height).toBe("280px");
    });

    it("shows the three most likely outcomes of a market with several, and counts the rest", async () => {
      phone();
      const user = userEvent.setup();
      const onViewMarket = vi.fn();
      render(
        <MarketCard
          market={{
            ...categoricalMarket,
            outcomes: [
              ...categoricalMarket.outcomes,
              { id: "d", label: "Team D", odds: null },
              { id: "e", label: "Team E", odds: 5_000 },
            ],
          }}
          onViewMarket={onViewMarket}
        />,
      );

      const rows = within(screen.getByTestId("market-card-outcomes"));
      expect(rows.getAllByText(/^Team /).map((label) => label.textContent)).toEqual([
        "Team E",
        "Team A",
        "Team B",
      ]);
      expect(rows.getByText("+2")).toBeInTheDocument();
      await user.click(rows.getAllByRole("button", { name: "YES" })[0]);
      expect(onViewMarket).toHaveBeenCalledExactlyOnceWith("mkt-2", {
        side: "yes",
        outcomeId: "e",
      });
    });

    it("shows no chance beside the title after the result", () => {
      phone();
      render(<MarketCard market={{ ...yesNoMarket, state: "closed", finalOutcome: "Yes" }} />);

      expect(screen.queryByText("65.0%")).not.toBeInTheDocument();
      expect(screen.getByText("YES")).toBeInTheDocument();
    });
  });
});
