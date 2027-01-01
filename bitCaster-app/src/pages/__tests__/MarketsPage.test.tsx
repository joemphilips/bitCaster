import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation, useNavigate } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BitcasterEngineClient } from "@bitcaster/client-sdk/engineClient";
import { MarketsPage } from "@/pages/MarketsPage";
import { filterMarkets, getMarkets } from "@/lib/markets";
import type { Market } from "@/types/market";

vi.mock("@/lib/markets", () => ({
  getMarkets: vi.fn(),
  getMarketThumbnail: vi.fn(() => ""),
  filterMarkets: vi.fn((markets) => markets),
}));

const futuresOfSearch = vi.hoisted(() => ({ found: [] as { asset: string }[] }));
vi.mock("@/components/futures/FuturesSearchResults", () => ({
  useFuturesSearch: (query: string) => (query ? futuresOfSearch.found : []),
  FuturesSearchResults: ({
    found,
    predictions,
  }: {
    found: { asset: string }[];
    predictions: boolean;
  }) =>
    found.length > 0 && (
      <p data-testid="futures-of-search" data-predictions={predictions}>
        {found.map(({ asset }) => asset).join(" ")}
      </p>
    ),
}));

const mockedGetMarkets = vi.mocked(getMarkets);

type MarketsResult = Awaited<ReturnType<typeof getMarkets>>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((nextResolve) => {
    resolve = nextResolve;
  });
  return { promise, resolve };
}

function makeMarket(id: string, title: string, categoryTags = ["sports"]): Market {
  return {
    id,
    title,
    type: "yesno",
    state: "open",
    imageUrl: "",
    categoryTags,
    metaTags: [],
    currentOdds: { yes: 600, no: 400 },
    volume: 1_000,
    liquidity: 500,
    liquiditySubunits: 500,
    ammBotBudgetSubunits: 500,
    volumeLifetimeSubunits: 1_000,
    closingDate: "2026-12-31T23:59:59Z",
    createdDate: "2026-01-01T00:00:00Z",
    activeSince: "2026-01-01T00:00:00Z",
    creatorFeePercent: 2,
    baseMarket: "sats",
    baseAsset: "sat",
    divisibility: 1_000,
  };
}

function SearchNavigationProbe() {
  const navigate = useNavigate();
  return <button onClick={() => navigate("/markets?search=new")}>Change search</button>;
}

function NavigationProbe() {
  const { pathname, state } = useLocation();
  return <output data-testid="navigation">{`${pathname} ${JSON.stringify(state ?? null)}`}</output>;
}

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location-search">{location.search}</output>;
}

describe("MarketsPage", () => {
  beforeEach(() => {
    futuresOfSearch.found = [];
    mockedGetMarkets.mockReset();
    vi.spyOn(BitcasterEngineClient.prototype, "getMarketTags").mockResolvedValue([
      { tag: "sports", marketCount: 12 },
      { tag: "other", marketCount: 7 },
    ]);
  });

  it("shows a create-market empty state when the catalogue response is valid but empty", async () => {
    mockedGetMarkets.mockResolvedValue({
      markets: [],
      nextCursor: null,
      lastSuccessfulRefreshAt: new Date("2026-07-02T00:00:00Z").toISOString(),
    });

    render(
      <MemoryRouter initialEntries={["/markets"]}>
        <MarketsPage />
      </MemoryRouter>,
    );

    expect(screen.getByText("Loading markets...")).toBeInTheDocument();
    expect(screen.getByTestId("market-discovery-bar")).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByText("No markets yet")).toBeInTheDocument();
    });

    expect(screen.getByText("Create one to get started.")).toBeInTheDocument();
    expect(
      screen.queryByText(
        "Failed to load markets. Please check that the matching engine is running.",
      ),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /create market/i })).toBeInTheDocument();
  });

  it("shows a catalogue-refreshing state while an empty catalogue has no successful refresh timestamp", async () => {
    mockedGetMarkets.mockResolvedValue({
      markets: [],
      nextCursor: null,
      lastSuccessfulRefreshAt: "0001-01-01T00:00:00+00:00",
    });

    render(
      <MemoryRouter initialEntries={["/markets"]}>
        <MarketsPage />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText("Catalogue refreshing...")).toBeInTheDocument();
    });

    expect(screen.getByTestId("market-discovery-bar")).toBeInTheDocument();
    expect(screen.queryByText("No markets yet")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /create market/i })).not.toBeInTheDocument();
  });

  it("shows the last complete list until the engine answers, and keeps only a complete list", async () => {
    const answer = (title: string): MarketsResult => ({
      markets: [makeMarket(title, title)],
      nextCursor: null,
      lastSuccessfulRefreshAt: "2026-07-02T00:00:00Z",
    });
    const list = { current: answer("Old market") };
    const next = deferred<MarketsResult>();
    mockedGetMarkets.mockReturnValueOnce(next.promise).mockResolvedValue(answer("Found market"));
    render(
      <MemoryRouter initialEntries={["/markets"]}>
        <MarketsPage list={list} />
        <SearchNavigationProbe />
      </MemoryRouter>,
    );
    expect(screen.getByText("Old market")).toBeInTheDocument();
    await act(async () => next.resolve(answer("New market")));
    expect(screen.getByText("New market")).toBeInTheDocument();
    expect(screen.queryByText("Old market")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Change search" }));
    expect(await screen.findByText("Found market")).toBeInTheDocument();
    expect(list.current.markets[0]!.title).toBe("New market");
  });

  it("distinguishes no search matches from an empty catalogue", async () => {
    mockedGetMarkets.mockResolvedValue({
      markets: [],
      nextCursor: null,
      lastSuccessfulRefreshAt: new Date("2026-07-02T00:00:00Z").toISOString(),
    });

    render(
      <MemoryRouter initialEntries={["/markets?search=bitcoin"]}>
        <MarketsPage />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText("No markets match these filters.")).toBeInTheDocument();
    });

    expect(screen.queryByText("No markets yet")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /create market/i })).not.toBeInTheDocument();
    expect(screen.getByTestId("market-discovery-clear-all")).toBeInTheDocument();
  });

  it("shows the Futures of a search above its Predictions, and none without a search", async () => {
    mockedGetMarkets.mockResolvedValue({
      markets: [makeMarket("found", "Found market")],
      nextCursor: null,
      lastSuccessfulRefreshAt: "2026-07-02T00:00:00Z",
    });
    futuresOfSearch.found = [{ asset: "usd" }];
    const { unmount } = render(
      <MemoryRouter initialEntries={["/markets?search=%2010x%20"]}>
        <MarketsPage />
      </MemoryRouter>,
    );

    const futures = screen.getByTestId("futures-of-search");
    expect(futures).toHaveTextContent(/^usd$/);
    expect(futures).toHaveAttribute("data-predictions", "true");
    const prediction = await screen.findByText("Found market");
    expect(futures.compareDocumentPosition(prediction)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    unmount();

    render(
      <MemoryRouter initialEntries={["/markets"]}>
        <MarketsPage />
      </MemoryRouter>,
    );
    expect(await screen.findByText("Found market")).toBeInTheDocument();
    expect(screen.queryByTestId("futures-of-search")).not.toBeInTheDocument();
  });

  it("shows no empty state when a search finds only a Futures market", async () => {
    mockedGetMarkets.mockResolvedValue({
      markets: [],
      nextCursor: null,
      lastSuccessfulRefreshAt: "2026-07-02T00:00:00Z",
    });
    futuresOfSearch.found = [{ asset: "usd" }];
    const { unmount } = render(
      <MemoryRouter initialEntries={["/markets?search=10x"]}>
        <MarketsPage />
      </MemoryRouter>,
    );
    await waitFor(() =>
      expect(screen.getByTestId("futures-of-search")).toHaveAttribute("data-predictions", "false"),
    );
    expect(screen.queryByText("No markets match these filters.")).not.toBeInTheDocument();
    expect(screen.queryByText("No markets found")).not.toBeInTheDocument();
    unmount();

    // Without a Futures market in the results, the empty state stays.
    futuresOfSearch.found = [];
    render(
      <MemoryRouter initialEntries={["/markets?search=nothing"]}>
        <MarketsPage />
      </MemoryRouter>,
    );
    expect(await screen.findByText("No markets match these filters.")).toBeInTheDocument();
    expect(screen.queryByTestId("futures-of-search")).not.toBeInTheDocument();
  });

  it("shows no Predictions part when the filters hide every Prediction of a search with a Futures market", async () => {
    mockedGetMarkets.mockResolvedValue({
      markets: [makeMarket("found", "Found market")],
      nextCursor: null,
      lastSuccessfulRefreshAt: "2026-07-02T00:00:00Z",
    });
    vi.mocked(filterMarkets).mockReturnValue([]);
    futuresOfSearch.found = [{ asset: "usd" }];
    try {
      render(
        <MemoryRouter initialEntries={["/markets?search=10x"]}>
          <MarketsPage />
        </MemoryRouter>,
      );
      await waitFor(() =>
        expect(screen.getByTestId("futures-of-search")).toHaveAttribute(
          "data-predictions",
          "false",
        ),
      );
      expect(screen.queryByText("No markets found")).not.toBeInTheDocument();
    } finally {
      vi.mocked(filterMarkets).mockImplementation((markets) => markets);
    }
  });

  it("keeps the engine-unavailable response in the error state", async () => {
    mockedGetMarkets.mockRejectedValue(new Error("HTTP 503"));

    render(
      <MemoryRouter initialEntries={["/markets"]}>
        <MarketsPage />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(
        screen.getByText(
          "Failed to load markets. Please check that the matching engine is running.",
        ),
      ).toBeInTheDocument();
    });

    expect(screen.getByTestId("market-discovery-bar")).toBeInTheDocument();
    expect(screen.queryByText("No markets yet")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument();
  });

  it("keeps a selected tag removable after the response no longer contains that tag", async () => {
    const user = userEvent.setup();
    const emptyResponse: MarketsResult = {
      markets: [],
      nextCursor: null,
      lastSuccessfulRefreshAt: new Date("2026-07-02T00:00:00Z").toISOString(),
    };
    mockedGetMarkets
      .mockResolvedValueOnce({
        markets: [makeMarket("sports-1", "Sports market")],
        nextCursor: null,
        lastSuccessfulRefreshAt: new Date("2026-07-01T00:00:00Z").toISOString(),
      })
      .mockResolvedValueOnce(emptyResponse)
      .mockResolvedValue(emptyResponse);

    render(
      <MemoryRouter initialEntries={["/markets"]}>
        <MarketsPage />
      </MemoryRouter>,
    );

    const sportsTag = await screen.findByRole("button", { name: /sports12/ });
    expect(screen.getByRole("button", { name: /other7/ })).toBeInTheDocument();
    await user.click(sportsTag);
    await waitFor(() =>
      expect(screen.getByText("No markets match these filters.")).toBeInTheDocument(),
    );

    expect(screen.getByRole("button", { name: /sports12/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByTestId("market-tag-clear")).toBeInTheDocument();

    await user.click(screen.getByTestId("market-tag-clear"));
    expect(screen.queryByTestId("market-tag-clear")).not.toBeInTheDocument();
  });

  it("opens a market with the side of the pressed card button", async () => {
    const user = userEvent.setup();
    mockedGetMarkets.mockResolvedValue({
      markets: [makeMarket("sports-1", "Sports market")],
      nextCursor: null,
      lastSuccessfulRefreshAt: new Date("2026-07-01T00:00:00Z").toISOString(),
    });
    render(
      <MemoryRouter initialEntries={["/markets"]}>
        <MarketsPage />
        <NavigationProbe />
      </MemoryRouter>,
    );

    await user.click(await screen.findByRole("button", { name: "Buy NO" }));
    expect(screen.getByTestId("navigation")).toHaveTextContent(
      '/markets/sports-1 {"tradeSelection":{"side":"no"}}',
    );
    await user.click(screen.getByRole("link", { name: "Sports market" }));
    expect(screen.getByTestId("navigation").textContent).toBe("/markets/sports-1 null");
  });

  it("clears tags, advanced filters, and the URL search together", async () => {
    const user = userEvent.setup();
    mockedGetMarkets.mockResolvedValue({
      markets: [makeMarket("sports-1", "Sports market")],
      nextCursor: null,
      lastSuccessfulRefreshAt: new Date("2026-07-01T00:00:00Z").toISOString(),
    });

    render(
      <MemoryRouter initialEntries={["/markets?search=bitcoin"]}>
        <MarketsPage />
        <LocationProbe />
      </MemoryRouter>,
    );

    await screen.findByText("Sports market");
    await user.click(screen.getByRole("button", { name: /sports12/ }));
    await user.click(screen.getByTitle("Show filters"));
    await user.click(screen.getByRole("button", { name: "YES / NO" }));
    await user.click(screen.getByTestId("market-filter-clear-all"));

    await waitFor(() => expect(screen.getByTestId("location-search").textContent).toBe(""));
    const latestCall = mockedGetMarkets.mock.calls.at(-1)?.[0];
    expect(latestCall?.search).toBeUndefined();
    expect(latestCall?.tags).toBeUndefined();
    expect(latestCall?.state).toBe("Open");
    expect(screen.queryByTestId("market-discovery-clear-all")).not.toBeInTheDocument();
    expect(screen.queryByTestId("market-filter-clear-all")).not.toBeInTheDocument();
  });

  it("makes clear all reachable when only the URL search and a tag are active", async () => {
    const user = userEvent.setup();
    mockedGetMarkets.mockResolvedValue({
      markets: [makeMarket("sports-1", "Sports market")],
      nextCursor: null,
      lastSuccessfulRefreshAt: new Date("2026-07-01T00:00:00Z").toISOString(),
    });

    render(
      <MemoryRouter initialEntries={["/markets?search=bitcoin"]}>
        <MarketsPage />
        <LocationProbe />
      </MemoryRouter>,
    );

    await screen.findByText("Sports market");
    await user.click(screen.getByRole("button", { name: /sports12/ }));
    await user.click(screen.getByTestId("market-discovery-clear-all"));

    await waitFor(() => expect(screen.getByTestId("location-search").textContent).toBe(""));
    const latestCall = mockedGetMarkets.mock.calls.at(-1)?.[0];
    expect(latestCall?.search).toBeUndefined();
    expect(latestCall?.tags).toBeUndefined();
  });

  it("does not let an old query response overwrite the current query", async () => {
    const first = deferred<MarketsResult>();
    const second = deferred<MarketsResult>();
    mockedGetMarkets
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);

    render(
      <MemoryRouter initialEntries={["/markets?search=old"]}>
        <MarketsPage />
        <SearchNavigationProbe />
      </MemoryRouter>,
    );

    await waitFor(() => expect(mockedGetMarkets).toHaveBeenCalledTimes(1));
    await userEvent.setup().click(screen.getByRole("button", { name: "Change search" }));
    await waitFor(() => expect(mockedGetMarkets).toHaveBeenCalledTimes(2));

    await act(async () => {
      second.resolve({
        markets: [makeMarket("new", "New query market")],
        nextCursor: null,
        lastSuccessfulRefreshAt: new Date("2026-07-01T00:00:00Z").toISOString(),
      });
      await second.promise;
    });
    expect(screen.getByText("New query market")).toBeInTheDocument();

    await act(async () => {
      first.resolve({
        markets: [makeMarket("old", "Old query market")],
        nextCursor: null,
        lastSuccessfulRefreshAt: new Date("2026-07-01T00:00:00Z").toISOString(),
      });
      await first.promise;
    });
    expect(screen.queryByText("Old query market")).not.toBeInTheDocument();
    expect(screen.getByText("New query market")).toBeInTheDocument();
  });

  it("does not append a stale pagination response after a new query starts", async () => {
    class TestIntersectionObserver {
      observedTarget: Element | undefined;

      constructor(private readonly callback: IntersectionObserverCallback) {}

      observe(target: Element) {
        this.observedTarget = target;
        paginationObserver = this;
      }

      unobserve(target: Element) {
        if (this.observedTarget === target) {
          this.observedTarget = undefined;
          if (paginationObserver === this) paginationObserver = undefined;
        }
      }

      disconnect() {
        this.observedTarget = undefined;
        if (paginationObserver === this) paginationObserver = undefined;
      }

      intersectObservedTarget() {
        const target = this.observedTarget;
        if (!target || !document.contains(target)) {
          throw new Error("IntersectionObserver must be observing the mounted pagination sentinel");
        }
        this.callback(
          [{ target, isIntersecting: true } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        );
      }
    }
    let paginationObserver: TestIntersectionObserver | undefined;

    vi.stubGlobal(
      "IntersectionObserver",
      TestIntersectionObserver as unknown as typeof IntersectionObserver,
    );

    const initial = Promise.resolve<MarketsResult>({
      markets: [makeMarket("initial", "Initial market")],
      nextCursor: "page-2",
      lastSuccessfulRefreshAt: new Date("2026-07-01T00:00:00Z").toISOString(),
    });
    const pagination = deferred<MarketsResult>();
    const currentQuery = deferred<MarketsResult>();
    mockedGetMarkets
      .mockImplementationOnce(() => initial)
      .mockImplementationOnce(() => pagination.promise)
      .mockImplementationOnce(() => currentQuery.promise);

    render(
      <MemoryRouter initialEntries={["/markets"]}>
        <MarketsPage />
        <SearchNavigationProbe />
      </MemoryRouter>,
    );

    await screen.findByText("Initial market");
    const paginationSentinelText = await screen.findByText("Loading more markets...");
    const paginationSentinel = paginationSentinelText.parentElement;
    expect(paginationSentinel).not.toBeNull();
    await waitFor(() => {
      expect(paginationObserver?.observedTarget).toBe(paginationSentinel);
    });

    const attachedPaginationObserver = paginationObserver;
    expect(attachedPaginationObserver?.observedTarget).toBe(paginationSentinel);
    await act(async () => {
      attachedPaginationObserver?.intersectObservedTarget();
    });
    await waitFor(() => expect(mockedGetMarkets).toHaveBeenCalledTimes(2));

    await userEvent.setup().click(screen.getByRole("button", { name: "Change search" }));
    await waitFor(() => expect(mockedGetMarkets).toHaveBeenCalledTimes(3));

    await act(async () => {
      currentQuery.resolve({
        markets: [makeMarket("current", "Current query market")],
        nextCursor: null,
        lastSuccessfulRefreshAt: new Date("2026-07-01T00:00:00Z").toISOString(),
      });
      await currentQuery.promise;
    });
    expect(screen.getByText("Current query market")).toBeInTheDocument();

    await act(async () => {
      pagination.resolve({
        markets: [makeMarket("stale-page", "Stale page market")],
        nextCursor: null,
        lastSuccessfulRefreshAt: new Date("2026-07-01T00:00:00Z").toISOString(),
      });
      await pagination.promise;
    });
    expect(screen.queryByText("Stale page market")).not.toBeInTheDocument();
    expect(screen.getByText("Current query market")).toBeInTheDocument();
  });
});
