import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import { describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { scorePurchaseActivity } from "@bitcaster/client-sdk/activityLog";
import type { ActivityItem, PortfolioProps } from "@/types/portfolio";

const controlled = vi.hoisted(() => ({ activity: [] as ActivityItem[] }));

vi.mock("@/hooks/useFunderShares", () => ({
  useFunderShares: () => ({ shares: [], cashOut: vi.fn() }),
}));
vi.mock("@/hooks/useRefusedFundings", () => ({
  useRefusedFundings: () => ({ fundings: [], takeBack: vi.fn() }),
}));
vi.mock("../usePortfolioState", () => ({
  usePortfolioState: () =>
    ({
      walletState: "ready",
      baseCurrency: "BTC",
      selectedTimeRange: "ALL",
      profile: {
        displayName: "Activity wallet",
        avatarUrl: null,
      },
      plChartData: { "1D": [], "1W": [], "1M": [], ALL: [] },
      stats: { positionsValueMsat: 0, totalValueMsat: 0, predictionsCount: 0 },
      positions: [],
      funds: [],
      holdings: { funds: { kind: "unhydrated" }, positions: { kind: "unhydrated" } },
      activity: controlled.activity,
      createdMarkets: [],
      positionsTab: "active",
    }) satisfies PortfolioProps,
}));
vi.mock("@/hooks/useLikedMarkets", () => ({
  useLikedMarkets: () => ({ markets: [], loading: false, error: false, refetch: vi.fn() }),
}));
vi.mock("@/stores/settings", () => {
  const state = {
    nostrSignerMode: "none",
    nsecSecret: null,
    nostrProfile: null,
    signerConnectionStatus: "disconnected",
    nostrProfileFetchStatus: "idle",
    relays: [],
  };
  return {
    useSettingsStore: Object.assign((selector: (state: unknown) => unknown) => selector(state), {
      getState: () => state,
      subscribe: () => () => {},
    }),
  };
});
vi.mock("@/stores/activity-log", () => ({
  useActivityLogStore: (selector: (state: unknown) => unknown) =>
    selector({ addActivity: vi.fn() }),
}));
vi.mock("@/stores/wallet", () => ({
  useBalance: () => 0,
  useWalletStore: Object.assign((select: (s: object) => unknown) => select({}), {
    subscribe: () => () => {},
    getState: () => ({ mnemonic: null }),
  }),
}));
vi.mock("@/lib/browserNumericRoll", () => ({
  readBrowserRolls: async () => [],
  subscribeBrowserRolls: () => () => {},
}));
vi.mock("@/lib/browserWalletProfile", () => {
  // The wallet recovery status reads the activation. No profile is active here.
  const noActivation = Object.freeze({ scopeId: null, epoch: 0 });
  return {
    activeBrowserWalletScopeId: () => "activity-wallet",
    activeBrowserWalletActivation: () => noActivation,
    subscribeBrowserWalletActivation: () => () => {},
    browserWalletIdFromMnemonic: vi.fn(),
    isActiveBrowserWalletId: vi.fn(),
  };
});
vi.mock("@/lib/browserPortfolioClaim", () => ({ claimPortfolioPosition: vi.fn() }));
vi.mock("@/lib/browserPortfolioRemove", () => ({ removePortfolioPosition: vi.fn() }));
vi.mock("@/components/deposit-withdraw/DepositWithdrawOverlay", () => ({
  DepositWithdrawOverlay: () => null,
}));

import { PortfolioPage } from "../PortfolioPage";

function fill(fillId: string, amountSubunits: number, faceAmountSubunits: number): ActivityItem {
  return {
    id: `trade:${fillId}`,
    walletId: "a".repeat(64),
    type: "Sell",
    amountSubunits,
    baseAsset: "sat",
    date: "2026-09-27T12:00:00.000Z",
    status: "completed",
    txId: null,
    lightningInvoice: null,
    marketId: `${"c".repeat(64)}-YES`,
    marketTitle: "Recorded market",
    tradeDetails: {
      orderId: "submitted-order",
      fillId,
      outcomeId: "YES",
      tokenSide: "Outcome",
      faceAmountSubunits,
      divisibility: 1_000,
    },
  };
}

describe("Portfolio route Activity records", () => {
  it.each(["en", "ja"])(
    "shows each prepaid fee payment as a wallet expense in sats in %s",
    async (language) => {
      await i18n.changeLanguage(language);
      const id = "11111111-1111-4111-8111-111111111111";
      controlled.activity = [
        scorePurchaseActivity("a".repeat(64), id, "21000", "2026-09-27T12:00:00.000Z")!,
      ];
      render(
        <MemoryRouter>
          <PortfolioPage />
        </MemoryRouter>,
      );
      await userEvent.click(screen.getByRole("tab", { name: i18n.t("portfolio.activity") }));
      const row = screen.getByRole("article");
      expect(row).toHaveTextContent(language === "en" ? "Prepaid fee" : "前払い手数料");
      expect(row).toHaveTextContent("-");
      expect(within(row).getByRole("group", { name: "21 sats" })).toBeVisible();
    },
  );
  it.each([
    ["en", "Activity", "2 recorded fills", "Trade value before fees", "Outcome YES", "shares"],
    ["ja", "アクティビティ", "記録された約定 2 件", "手数料適用前の取引額", "YES のトークン", "枚"],
  ] as const)(
    "expands the real route's exact fill facts in %s",
    async (language, tab, header, qualifier, token, shareUnit) => {
      await i18n.changeLanguage(language);
      controlled.activity = [fill("fill-one", 1_003, 2_500), fill("fill-two", 1_250, 3_000)];
      render(
        <MemoryRouter initialEntries={["/portfolio"]}>
          <Routes>
            <Route path="/portfolio" element={<PortfolioPage />} />
            <Route path="/markets/:id" element={<h1>Activity market destination</h1>} />
          </Routes>
        </MemoryRouter>,
      );
      await userEvent.click(screen.getByRole("tab", { name: tab }));
      const panel = screen.getByRole("tabpanel");
      const groups = panel.querySelectorAll("details");
      expect(groups).toHaveLength(1);
      expect(groups[0].open).toBe(false);
      await userEvent.click(within(panel).getByText(new RegExp(header)));
      expect(groups[0].open).toBe(true);
      const records = within(panel).getAllByRole("article");
      expect(records).toHaveLength(2);
      for (const [index, [amount, shares]] of [
        ["1.003 sats", "2.5"],
        ["1.25 sats", "3"],
      ].entries()) {
        const record = within(records[index]);
        expect(record.getByText("Recorded market")).toBeVisible();
        expect(record.getByText(`${token} · ${shares} ${shareUnit}`)).toBeVisible();
        expect(record.getByRole("group", { name: amount })).toBeVisible();
        expect(record.getByText(qualifier)).toBeVisible();
        expect(record.getByTestId("activity-execution-price")).toHaveAttribute(
          "data-price-numerator",
          index === 0 ? "1003" : "5",
        );
        expect(record.getByTestId("activity-execution-price")).toHaveAttribute(
          "data-price-denominator",
          index === 0 ? "2500" : "12",
        );
        expect(records[index].textContent).toContain("+");
        expect(records[index]).not.toHaveAttribute("tabindex");
      }
      expect(within(panel).queryByRole("button")).not.toBeInTheDocument();
      expect(within(panel).getAllByRole("link", { name: "Recorded market" })).toHaveLength(3);
      expect(within(panel).getByTestId("activity-average-price")).toHaveAttribute(
        "data-price-numerator",
        "2253",
      );
      expect(within(panel).getByTestId("activity-average-price")).toHaveAttribute(
        "data-price-denominator",
        "5500",
      );
      expect(within(panel).getByTestId("activity-average-price")).toHaveTextContent(
        language === "ja"
          ? "加重平均約定単価：0.409636 sats/枚 (概算)"
          : "Weighted execution price: 0.409636 sats/share (approximate)",
      );
      expect(groups[0].querySelector("summary a")).toBeNull();
      await userEvent.click(within(panel).getAllByRole("link", { name: "Recorded market" })[0]);
      expect(screen.getByRole("heading", { name: "Activity market destination" })).toBeVisible();
    },
  );
});
