import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { nip19 } from "nostr-tools";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ShellRoutes } from "../App";

// The bar of a phone through the real routes: its five buttons with the real bell,
// the pages that hide it, and the page that its last button marks as current.

const OWN_KEY = "a1".repeat(32);
const OTHER_KEY = "b2".repeat(32);
const account = vi.hoisted(() => ({ key: null as string | null }));

vi.mock("@/hooks/useWalletRecoveryStatus", () => ({
  useWalletRecoveryStatus: () => ({
    kind: "completed",
    tag: { activation: { scopeId: "scope", epoch: 1 }, mintSetTag: "[]" },
    passSeq: 1,
    coverage: "full",
  }),
  useWalletProfileExpected: () => true,
}));
vi.mock("@/components/shell", async () => {
  const actual = await vi.importActual<typeof import("@/components/shell")>("@/components/shell");
  return { ...actual, DurableWalletErrors: () => null };
});
vi.mock("@/components/shell/SettlementProgress", () => ({ SettlementProgress: () => null }));
vi.mock("@/pages/MarketsViews", () => ({ MarketsViews: () => <div>Markets</div> }));
vi.mock("@/pages/MarketDetailPage", () => ({ MarketDetailPage: () => <div>Market detail</div> }));
vi.mock("@/pages/FuturesAssetPage", () => ({ FuturesAssetPage: () => <div>Futures detail</div> }));
vi.mock("@/pages/MyPage", () => ({
  MyPage: () => <div>My page</div>,
  UserRoute: () => <div>User page</div>,
}));
vi.mock("@/pages/CreatorPage", () => ({ CreatorPage: () => <div>Creator page</div> }));
vi.mock("@/pages/SettingsPage", () => ({ SettingsPage: () => <div>Settings page</div> }));
vi.mock("@/pages/MintDetailPage", () => ({ MintDetailPage: () => <div>Mint page</div> }));
vi.mock("@/stores/settings", () => {
  const state = {
    nostrProfile: null,
    get signerConnectionStatus() {
      return account.key ? "connected" : "disconnected";
    },
    get signerPublicKey() {
      return account.key;
    },
  };
  return {
    useSettingsStore: Object.assign(
      (selector: (value: typeof state) => unknown) => selector(state),
      { getState: () => state, subscribe: () => () => {} },
    ),
  };
});
vi.mock("@/stores/wallet", () => ({
  DEFAULT_MINT_URL: "https://mint.example",
  useBalance: () => 0,
  useWalletStore: (selector: (state: { mnemonic: string; mints: [] }) => unknown) =>
    selector({ mnemonic: "", mints: [] }),
}));

function barAt(path: string) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <ShellRoutes canReadOrderStatus={false} nostrIdentityRestored />
    </MemoryRouter>,
  );
  return screen.getByTestId("mobile-nav");
}

beforeEach(() => {
  account.key = null;
});

describe("ShellRoutes phone bar", () => {
  it("has markets, search, new market, notifications and My page, in this order", () => {
    const bar = barAt("/markets");

    expect(
      within(bar)
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual(["Markets", "Search", "New market", "Notifications", "My page"]);
  });

  it.each([
    ["/markets/abc", true],
    ["/markets/abc/", true],
    ["/futures/usd", true],
    ["/futures/usd/", true],
    ["/settings", true],
    ["/settings/", true],
    ["/settings?category=security", true],
    ["/markets", false],
    ["/futures", false],
    ["/portfolio", false],
    ["/creator", false],
    ["/mint-details", false],
    [`/user/${nip19.npubEncode(OTHER_KEY)}`, false],
  ])("shows no bar on a page with its own way back: %s is %s", (path, hidden) => {
    expect(barAt(path).classList.contains("hidden")).toBe(hidden);
  });

  it.each([
    "/portfolio",
    `/user/${nip19.npubEncode(OWN_KEY)}`,
    `/user/${nip19.npubEncode(OWN_KEY)}/`,
    `/user/${OWN_KEY}`,
    `/user/${OWN_KEY.toUpperCase()}`,
  ])("marks My page as the current page on %s", (path) => {
    account.key = OWN_KEY;

    expect(within(barAt(path)).getByRole("button", { name: "My page" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it.each([`/user/${nip19.npubEncode(OTHER_KEY)}`, `/user/${OTHER_KEY}`, "/markets"])(
    "does not mark My page on %s",
    (path) => {
      account.key = OWN_KEY;

      expect(within(barAt(path)).getByRole("button", { name: "My page" })).not.toHaveAttribute(
        "aria-current",
      );
    },
  );

  it("does not mark My page on the own key without a connected account", () => {
    expect(
      within(barAt(`/user/${OWN_KEY}`)).getByRole("button", { name: "My page" }),
    ).not.toHaveAttribute("aria-current");
  });

  it.each([
    ["/markets?search=usd", "/markets"],
    // Without a typed search, Cancel leaves the page as it is.
    ["/futures", "/futures"],
  ])("ends the search of %s with Cancel of the search box", async (path, after) => {
    function Address() {
      const { pathname, search } = useLocation();
      return <output data-testid="address">{pathname + search}</output>;
    }
    render(
      <MemoryRouter initialEntries={[path]}>
        <ShellRoutes canReadOrderStatus={false} nostrIdentityRestored />
        <Address />
      </MemoryRouter>,
    );
    fireEvent.click(
      within(screen.getByTestId("mobile-nav")).getByRole("button", { name: "Search" }),
    );
    fireEvent.click(within(screen.getByRole("search")).getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(screen.getByTestId("address").textContent).toBe(after));
    expect(screen.queryByRole("search")).not.toBeInTheDocument();
  });
});
