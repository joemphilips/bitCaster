import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fetchMarketDetail,
  fetchEngineCatalogueEntry,
  fetchConditions,
  fetchMarketPriceHistory,
  fetchMarketComments,
  filterMarkets,
  getMarkets,
  getTagValue,
  getTagValues,
  extractCategoryTagIds,
  getMarketThumbnail,
  mapCatalogueEntryToMarket,
  latestConfirmedTradesAuthorityValid,
  windowPriceHistory,
  applyMarketPriceHistory,
  applyMarketComments,
  priceNumeratorToPercent,
  createAuthenticatedBrowserEngineClient,
  getDurableCashuDeliveryStatus,
  generateNip98Header,
  signTradeComment,
  validateLatestConfirmedTrades,
  registerCondition,
  fetchMarketRegistrationForRecovery,
  MintError,
} from "../markets";
import i18n from "@/i18n";
import { useSettingsStore } from "@/stores/settings";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { BitcasterEngineClient, EngineClientError } from "@bitcaster/client-sdk";
import { applyConfirmedTradeDelta } from "@/lib/marketHub";
import { marketResolutionState } from "@/lib/marketResolution";
import { outcomeSetIdsForMarketBooks, resolveOutcomeSets } from "@/lib/outcomeSets";
import type { MarketCatalogueEntry, MarketCommentsResponse } from "../markets";
import type { FilterState, Market } from "@/types/market";
import type { MarketDetail } from "@/types/market-detail";

describe("complete condition catalogue", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("follows a cursor after a short page and does not return a partial list on failure", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          conditions: [{ condition_id: "first" }],
          next_cursor: "opaque+?/=",
        }),
      )
      .mockResolvedValueOnce(
        Response.json({ conditions: [{ condition_id: "second" }], next_cursor: null }),
      );
    vi.stubGlobal("fetch", fetchMock);
    expect((await fetchConditions()).map((condition) => condition.condition_id)).toEqual([
      "first",
      "second",
    ]);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/v1/conditions?limit=100",
      "/v1/conditions?limit=100&cursor=opaque%2B%3F%2F%3D",
    ]);
    fetchMock
      .mockResolvedValueOnce(
        Response.json({ conditions: [{ condition_id: "first" }], next_cursor: "second" }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(fetchConditions()).rejects.toThrow("Failed to fetch conditions: 503");
  });
});

describe("condition registration adapter", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("uses the local mint proxy and shared wire mapping", async () => {
    const response = { condition_id: "condition-1", keysets: { YES: "keyset-1" } };
    const fetchMock = vi.fn().mockResolvedValue(Response.json(response));
    vi.stubGlobal("fetch", fetchMock);
    expect(
      await registerCondition({ tags: [], announcementHex: "abcd", collateral: "msat" }),
    ).toEqual(response);
    expect(fetchMock).toHaveBeenCalledWith("/v1/conditions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tags: [], announcements: ["abcd"], collateral: "msat" }),
    });
  });

  it("keeps the shared MintError identity used by fee recovery", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          Response.json({ code: 13048, detail: "Unsupported collateral" }, { status: 400 }),
        ),
    );
    await expect(registerCondition({ tags: [], announcementHex: "abcd" })).rejects.toBeInstanceOf(
      MintError,
    );
  });
});

describe("market registration recovery adapter", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reads exact registration metadata through the shared anonymous client", async () => {
    const registration = {
      conditionId: "condition/one",
      creatorPubkey: null,
      outcomes: ["Yes", "No"],
      baseAsset: "sat",
      divisibility: 1_000,
      thumbnailUrl: null,
      outcomeDetails: [{ name: "Yes", color: null }, { name: "No" }],
    };
    const fetchMock = vi.fn().mockResolvedValue(Response.json(registration));
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchMarketRegistrationForRecovery("condition/one")).resolves.toEqual(
      registration,
    );
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${window.location.origin}/api/v1/markets/condition%2Fone/registration`);
    expect(init.method).toBeUndefined();
    expect(new Headers(init.headers).get("authorization")).toBeNull();
  });

  it("propagates an unavailable exact registration read", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async () => new Response("unavailable", { status: 503 })),
    );
    let caught: unknown;
    try {
      await fetchMarketRegistrationForRecovery("condition-1");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(EngineClientError);
    expect((caught as EngineClientError).status).toBe(503);
  });
});

const mocks = vi.hoisted(() => ({
  eventSign: vi.fn(),
  globalSigner: { sign: vi.fn() },
}));

vi.mock("@/lib/nostr", () => ({
  getNdk: () => ({
    signer: mocks.globalSigner,
  }),
}));

vi.mock("@nostr-dev-kit/ndk", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@nostr-dev-kit/ndk")>();
  return {
    ...mod,
    NDKEvent: class MockNDKEvent {
      kind = 0;
      created_at = 0;
      content = "";
      tags: string[][] = [];
      async sign(signer?: unknown) {
        mocks.eventSign(signer);
      }
      rawEvent() {
        return {
          kind: this.kind,
          created_at: this.created_at,
          content: this.content,
          tags: this.tags,
          id: "mock",
          pubkey: "mock",
          sig: "mock",
        };
      }
    },
  };
});

const yesNoEntry: MarketCatalogueEntry = {
  conditionId: "abc123",
  outcomes: ["YES", "NO"],
  title: "Will BTC hit 100K?",
  thumbnailUrl: null,
  creatorPubkey: null,
  deadline: "2030-12-31T23:59:59Z",
  state: "open",
  createdAt: "2026-01-01T00:00:00Z",
  volume24hSubunits: 12_000,
  volume30dSubunits: 340_000,
  liquiditySubunits: 88_000,
  ammBotBudgetSubunits: 88_000,
  fundingRevision: null,
  volumeLifetimeSubunits: 980_000,
  baseAsset: "sat",
  divisibility: 1_000,
  latestConfirmedTrades: [
    {
      primitiveOutcomeId: "YES",
      fillId: "00000000-0000-0000-0000-000000000001",
      executedAt: "2026-05-02T09:58:00Z",
      eventOrder: "0001",
      priceTick: 620,
      divisibility: 1_000,
      faceAmountSubunits: 1000,
    },
  ],
  categoryTags: ["crypto"],
  lastSuccessfulRefreshAt: "2026-05-02T09:58:00Z",
};

const categoricalEntry: MarketCatalogueEntry = {
  conditionId: "def456",
  outcomes: ["Alice", "Bob", "Charlie"],
  title: "Who wins the election?",
  thumbnailUrl: null,
  creatorPubkey: null,
  deadline: "2030-12-31T23:59:59Z",
  state: "open",
  createdAt: "2026-02-01T00:00:00Z",
  volume24hSubunits: 0,
  volume30dSubunits: 0,
  liquiditySubunits: 12_000,
  ammBotBudgetSubunits: 12_000,
  fundingRevision: null,
  volumeLifetimeSubunits: 45_000,
  baseAsset: "sat",
  divisibility: 1_000,
  latestConfirmedTrades: [],
  categoryTags: ["politics"],
  lastSuccessfulRefreshAt: "2026-05-02T09:58:00Z",
};

const creatorPubkey = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

describe("mapCatalogueEntryToMarket", () => {
  it("maps a 2-outcome YES/NO entry to a yesno market", () => {
    const market = mapCatalogueEntryToMarket({ ...yesNoEntry, creatorPubkey });
    expect(market.creatorPubkey).toBe(creatorPubkey);

    expect(market.id).toBe("abc123");
    expect(market.title).toBe("Will BTC hit 100K?");
    expect(market.type).toBe("yesno");
    expect(market.baseAsset).toBe("sat");
    expect(market.divisibility).toBe(1_000);
    expect(market.baseMarket).toBe("sats");
    expect(market.fundingRevision).toBeNull();
    expect(market.registeredPrimitiveOutcomeIds).toEqual(["YES", "NO"]);
    if (market.type === "yesno") {
      expect(market.currentOdds).toEqual({ yes: 620, no: 380 });
      expect(market.latestConfirmedTrades).toEqual(yesNoEntry.latestConfirmedTrades);
      expect(market.latestConfirmedTradesValid).toBe(true);
    }
  });

  it("maps the funding total with its exact source revision", () => {
    const market = mapCatalogueEntryToMarket({
      ...yesNoEntry,
      ammBotBudgetSubunits: 98_765,
      fundingRevision: "funding-revision-2",
    });

    expect(market).toMatchObject({
      ammBotBudgetSubunits: 98_765,
      fundingRevision: "funding-revision-2",
    });
  });

  it("uses confirmed trades for yes/no list odds and leaves no-trade odds nullable", () => {
    // Confirmed trades are available to later displayed-price work, but do not
    // provide visible odds in this mapper yet.
    const marketWithTrades = mapCatalogueEntryToMarket({
      ...yesNoEntry,
      divisibility: 1_000,
      latestConfirmedTrades: [
        {
          primitiveOutcomeId: "YES",
          fillId: "00000000-0000-0000-0000-000000000002",
          executedAt: "2026-05-02T09:58:00Z",
          eventOrder: "0002",
          priceTick: 620,
          divisibility: 1_000,
          faceAmountSubunits: 1_000,
        },
      ],
    });

    expect(marketWithTrades.type).toBe("yesno");
    if (marketWithTrades.type === "yesno") {
      expect(marketWithTrades.currentOdds).toEqual({ yes: 620, no: 380 });
    }

    // Without confirmed trades, the adapter keeps the existing neutral display.
    const marketNoTrades = mapCatalogueEntryToMarket({
      ...yesNoEntry,
      divisibility: 1_000,
      latestConfirmedTrades: [],
    });

    expect(marketNoTrades.type).toBe("yesno");
    if (marketNoTrades.type === "yesno") {
      expect(marketNoTrades.currentOdds).toEqual({ yes: null, no: null });
    }
  });

  it("preserves finalOutcome from the catalogue entry for closed market cards", () => {
    const market = mapCatalogueEntryToMarket({
      ...yesNoEntry,
      state: "closed",
      finalOutcome: "No",
    });

    expect(market.state).toBe("closed");
    expect(market.finalOutcome).toBe("No");
  });

  it("does not invent a yes/no price when no confirmed trade exists", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const market = mapCatalogueEntryToMarket({
      ...yesNoEntry,
      latestConfirmedTrades: [],
    });

    expect(market.type).toBe("yesno");
    if (market.type === "yesno") {
      expect(market.currentOdds).toEqual({ yes: null, no: null });
    }
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("maps a >2 outcome entry to a categorical market", () => {
    const market = mapCatalogueEntryToMarket(categoricalEntry);

    expect(market.id).toBe("def456");
    expect(market.type).toBe("categorical");
    if (market.type === "categorical") {
      expect(market.outcomes).toHaveLength(3);
      expect(market.outcomes[0].label).toBe("Alice");
      expect(market.outcomes.map((outcome) => outcome.odds)).toEqual([null, null, null]);
      expect(market.registeredPrimitiveOutcomeIds).toEqual(["Alice", "Bob", "Charlie"]);
    }
  });

  it("maps catalogue colors by exact outcome name rather than detail ordering", () => {
    const market = mapCatalogueEntryToMarket({
      ...categoricalEntry,
      outcomeDetails: [
        { name: "Charlie", color: "#AABBCC" },
        { name: "Alice", color: "#112233" },
      ],
    });

    expect(market.type).toBe("categorical");
    if (market.type === "categorical") {
      expect(Object.fromEntries(market.outcomes.map(({ label, color }) => [label, color]))).toEqual(
        {
          Alice: "#112233",
          Bob: undefined,
          Charlie: "#AABBCC",
        },
      );
    }
  });

  it("treats nullable legacy outcome colors as unavailable display accents", () => {
    const market = mapCatalogueEntryToMarket({
      ...categoricalEntry,
      outcomeDetails: [{ name: "Alice", color: null }, { name: "Bob" }],
    });

    expect(market.type).toBe("categorical");
    if (market.type === "categorical") {
      expect(market.outcomes.map(({ label, color }) => [label, color])).toEqual([
        ["Alice", undefined],
        ["Bob", undefined],
        ["Charlie", undefined],
      ]);
    }
  });

  it("preserves exact registered primitive outcome IDs for live list routes", () => {
    const market = mapCatalogueEntryToMarket({
      ...categoricalEntry,
      outcomes: ["North Star", "lowercase", "Finalist 3"],
    });

    expect(market.registeredPrimitiveOutcomeIds).toEqual(["North Star", "lowercase", "Finalist 3"]);
  });

  it("fails closed for malformed or unknown latest trade facts", () => {
    const market = mapCatalogueEntryToMarket({
      ...yesNoEntry,
      latestConfirmedTrades: [
        {
          ...yesNoEntry.latestConfirmedTrades[0],
          primitiveOutcomeId: "Yes",
        },
      ],
    });

    expect(market.type).toBe("yesno");
    expect(market.latestConfirmedTrades).toEqual([]);
    expect(market.latestConfirmedTradesValid).toBe(false);
    if (market.type === "yesno") expect(market.currentOdds).toEqual({ yes: null, no: null });
  });

  it("uses lifetime catalogue metrics for displayed market stats", () => {
    const market = mapCatalogueEntryToMarket(yesNoEntry);
    expect(market.volume).toBe(980_000);
    expect(market.volumeLifetimeSubunits).toBe(980_000);
    expect(market.liquidity).toBe(88_000);
    expect(market.liquiditySubunits).toBe(88_000);
  });

  it('falls back to "Untitled Market" when title is null', () => {
    const market = mapCatalogueEntryToMarket({ ...yesNoEntry, title: null });
    expect(market.title).toBe("Untitled Market");
  });

  it("preserves engine category tags", () => {
    const market = mapCatalogueEntryToMarket(yesNoEntry);
    expect(market.categoryTags).toEqual(["crypto"]);
  });

  it("preserves a null deadline", () => {
    const market = mapCatalogueEntryToMarket({ ...yesNoEntry, deadline: null });
    expect(market.closingDate).toBeNull();
  });
});

describe("latest confirmed trade authority validation", () => {
  it("rejects noncanonical order, malformed UUID/date-time, and keeps valid empty distinct", () => {
    const yes = yesNoEntry.latestConfirmedTrades[0];
    const no = {
      ...yes,
      primitiveOutcomeId: "NO",
      fillId: "00000000-0000-0000-0000-000000000002",
      executedAt: "2026-05-02T10:00:00Z",
      eventOrder: "0002",
      priceTick: 380,
    };

    expect(latestConfirmedTradesAuthorityValid([], ["YES", "NO"], 1_000)).toBe(true);
    expect(validateLatestConfirmedTrades([yes, no], ["YES", "NO"], 1_000)).toEqual([]);
    expect(
      validateLatestConfirmedTrades([{ ...yes, fillId: "not-a-uuid" }], ["YES", "NO"], 1_000),
    ).toEqual([]);
    expect(
      validateLatestConfirmedTrades([{ ...yes, executedAt: "2026-05-02" }], ["YES", "NO"], 1_000),
    ).toEqual([]);
    expect(latestConfirmedTradesAuthorityValid([no, yes], ["YES", "NO"], 1_000)).toBe(true);
  });
});

describe("tag helpers (mintd condition mapping — detail page only)", () => {
  it("getTagValue returns first value for key", () => {
    const tags = [
      ["description", "hello"],
      ["n", "BTC"],
    ];
    expect(getTagValue(tags, "description")).toBe("hello");
    expect(getTagValue(tags, "n")).toBe("BTC");
    expect(getTagValue(tags, "missing")).toBeUndefined();
  });

  it("getTagValues returns all values after key", () => {
    const tags = [["n", "BTC", "ETH"]];
    expect(getTagValues(tags, "n")).toEqual(["BTC", "ETH"]);
    expect(getTagValues(tags, "missing")).toEqual([]);
  });

  it("extractCategoryTagIds excludes known keys", () => {
    const tags = [
      ["description", "x"],
      ["n", "BTC"],
      ["category", "crypto"],
      ["sport", "NBA"],
    ];
    expect(extractCategoryTagIds(tags)).toEqual(["crypto", "NBA"]);
  });
});

describe("filterMarkets (client-side stop-gap)", () => {
  const markets: Market[] = [
    mapCatalogueEntryToMarket(yesNoEntry),
    mapCatalogueEntryToMarket(categoricalEntry),
  ];

  const baseFilter: FilterState = {
    searchQuery: "",
    selectedTags: [],
    marketTypes: [],
    volumeRange: {},
  };

  it("returns all markets with empty filter", () => {
    const result = filterMarkets(markets, baseFilter);
    expect(result).toHaveLength(2);
  });

  it("filters by search query", () => {
    const result = filterMarkets(markets, {
      ...baseFilter,
      searchQuery: "btc",
    });
    expect(result).toHaveLength(1);
    expect(result[0].title).toBe("Will BTC hit 100K?");
  });

  it("filters by market type", () => {
    const result = filterMarkets(markets, {
      ...baseFilter,
      marketTypes: ["categorical"],
    });
    expect(result).toHaveLength(1);
    expect(result[0].type).toBe("categorical");
  });

  it("excludes markets without a deadline from a closing-window filter", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      const noDeadline = mapCatalogueEntryToMarket({
        ...yesNoEntry,
        deadline: null,
      });
      const closingSoon = mapCatalogueEntryToMarket({
        ...yesNoEntry,
        conditionId: "closing-soon",
        deadline: "2026-01-02T00:00:00Z",
      });
      const closingLater = mapCatalogueEntryToMarket({
        ...yesNoEntry,
        conditionId: "closing-later",
        deadline: "2026-01-10T00:00:00Z",
      });

      const result = filterMarkets([noDeadline, closingSoon, closingLater], {
        ...baseFilter,
        closingInDays: 3,
      });

      expect(result.map((market) => market.id)).toEqual(["closing-soon"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("getMarketThumbnail (T4.3.c)", () => {
  it("returns the engine thumbnail URL when imageUrl resolved", () => {
    const url = getMarketThumbnail({
      id: "cond1",
      imageUrl: "/api/v1/cond1/thumbnail",
    });
    expect(url).toBe("/api/v1/cond1/thumbnail");
  });

  it("returns null when imageUrl is empty string (no broken url() in CSS)", () => {
    expect(getMarketThumbnail({ id: "cond1", imageUrl: "" })).toBeNull();
  });

  it("returns null when imageUrl is whitespace-only", () => {
    expect(getMarketThumbnail({ id: "cond1", imageUrl: "   " })).toBeNull();
  });

  it("returns null when imageUrl is omitted entirely", () => {
    expect(getMarketThumbnail({ id: "cond1" })).toBeNull();
  });
});

describe("getMarkets (engine catalogue proxy wiring)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let originalFetch: typeof globalThis.fetch;

  function makeResponse(market: unknown = yesNoEntry): Response {
    const body = {
      markets: [market],
      nextCursor: null,
      lastSuccessfulRefreshAt: yesNoEntry.lastSuccessfulRefreshAt,
    };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    fetchMock = vi.fn(() => Promise.resolve(makeResponse()));
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  function lastCallUrl(): string {
    const [url] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1] as [string];
    return url;
  }

  it("hits /api/v1/markets/query (NOT the deprecated /v1/conditions mintd path)", async () => {
    await getMarkets();
    const url = lastCallUrl();
    expect(url).toMatch(/^\/api\/v1\/markets\/query/);
    expect(url).not.toMatch(/\/v1\/conditions/);
    expect(url).not.toContain("numeric=");
  });

  it("forwards the sort dimension as the engine `sort=` enum (Trending|Popular|New)", async () => {
    await getMarkets({ sort: "new" });
    expect(lastCallUrl()).toContain("sort=New");
    await getMarkets({ sort: "popular" });
    expect(lastCallUrl()).toContain("sort=Popular");
    await getMarkets({ sort: "trending" });
    expect(lastCallUrl()).toContain("sort=Trending");
  });

  it("forwards repeatable tag filters as multiple ?tag= params (OR semantics)", async () => {
    await getMarkets({ tags: ["politics", "tech"] });
    const url = lastCallUrl();
    expect(url).toContain("tag=politics");
    expect(url).toContain("tag=tech");
  });

  it("finds a numeric condition for a detail read", async () => {
    const row = { ...yesNoEntry, outcomes: ["HI", "LO"] };
    fetchMock.mockImplementation((url: string) =>
      Response.json({ markets: url.includes("numeric=include") ? [row] : [] }),
    );
    expect(await fetchEngineCatalogueEntry(row.conditionId)).toEqual(row);
  });

  it("keeps the asset and the range of a numeric market", async () => {
    const numeric = { feed: "usd1", unit: "msats/USD", slot: "n10" };
    fetchMock.mockResolvedValueOnce(
      Response.json({ markets: [yesNoEntry, { ...yesNoEntry, outcomes: ["HI", "LO"], numeric }] }),
    );
    const { markets } = await getMarkets();
    expect(markets.map((market) => market.numeric)).toEqual([undefined, numeric]);
  });

  it("forwards bulk-fetch IDs as a single comma-joined ?ids= param", async () => {
    await getMarkets({ ids: ["abc", "def", "123"] });
    expect(lastCallUrl()).toContain("ids=abc%2Cdef%2C123");
  });

  it("forwards the cursor and page_size for follow-up pages", async () => {
    await getMarkets({ cursor: "opaque-hmac", pageSize: 50 });
    const url = lastCallUrl();
    expect(url).toContain("cursor=opaque-hmac");
    expect(url).toContain("page_size=50");
  });

  it("forwards the creator filter as ?creator_pubkey=", async () => {
    await getMarkets({ creatorPubkey: "ab".repeat(32), state: "All" });
    expect(lastCallUrl()).toContain(`creator_pubkey=${"ab".repeat(32)}`);
    expect(lastCallUrl()).toContain("state=All");
  });

  it("requests only the oracle's markets and rejects unrelated results from older servers", async () => {
    const oraclePubkey = "cd".repeat(32);
    const result = await getMarkets({ oraclePubkey, state: "All" });
    expect(lastCallUrl()).toContain(`oracle_pubkey=${oraclePubkey}`);
    expect(lastCallUrl()).not.toContain("creator_pubkey");
    expect(result.markets).toHaveLength(0);
    fetchMock.mockResolvedValueOnce(makeResponse({ ...yesNoEntry, oraclePubkey }));
    expect((await getMarkets({ oraclePubkey })).markets).toHaveLength(1);
  });

  it("forwards normalized search text as ?search=", async () => {
    await getMarkets({ search: "  bitcoin oracle  " });
    expect(lastCallUrl()).toContain("search=bitcoin+oracle");
  });

  it("shapes the response into Market objects with engine-derived fields", async () => {
    const result = await getMarkets();
    expect(result.markets).toHaveLength(1);
    expect(result.markets[0].id).toBe("abc123");
    expect(result.markets[0].volumeLifetimeSubunits).toBe(980_000);
    expect(result.markets[0].volume).toBe(980_000);
    expect(result.markets[0].liquiditySubunits).toBe(88_000);
    expect(result.nextCursor).toBeNull();
    expect(result.lastSuccessfulRefreshAt).toBe(yesNoEntry.lastSuccessfulRefreshAt);
  });

  it.each(["open", "closed"] as const)("accepts exact engine state %s", async (state) => {
    fetchMock.mockResolvedValueOnce(makeResponse({ ...yesNoEntry, state }));

    const result = await getMarkets();

    expect(result.markets[0]?.state).toBe(state);
  });

  it.each([
    ["PascalCase", "Open"],
    ["uppercase", "CLOSED"],
    ["leading whitespace", " open"],
    ["trailing whitespace", "closed "],
    ["unknown value", "settling"],
    ["null", null],
    ["missing", undefined],
  ] as const)("rejects %s engine state at list ingress", async (_label, state) => {
    fetchMock.mockResolvedValueOnce(makeResponse({ ...yesNoEntry, state }));

    await expect(getMarkets()).rejects.toThrow("Unsupported engine market state");
  });

  it("throws on non-2xx so the page can render an error/retry affordance", async () => {
    fetchMock.mockResolvedValueOnce(new Response("boom", { status: 500 }));
    await expect(getMarkets()).rejects.toThrow(/Failed to query markets: 500/);
  });
});

describe("legacy mintd-list path (markets list) is fully removed", () => {
  it("no longer exports a fetchMarkets() function", async () => {
    const mod = await import("../markets");
    expect(Object.prototype.hasOwnProperty.call(mod, "fetchMarkets")).toBe(false);
  });

  it("no longer exports a mapConditionToMarket() function", async () => {
    const mod = await import("../markets");
    expect(Object.prototype.hasOwnProperty.call(mod, "mapConditionToMarket")).toBe(false);
  });
});

/**
 * Phase 2 + Phase 7 of the P7 staging-fix plan, tightened after the P18 local
 * smoke: `fetchMarketDetail` renders from the engine catalogue first and uses
 * mintd only as fallback/enrichment. Stale mint rows must never override the
 * engine's public title, lifecycle (`state`), or thumbnail (`imageUrl`).
 */
describe("fetchMarketDetail (engine merge — ADR-009 Amendment 2026-05-04)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let originalFetch: typeof globalThis.fetch;

  const defaultKeysets: Record<string, string> = {
    Yes: "00".repeat(32),
    No: "11".repeat(32),
  };

  const categoricalCompositeKeysets: Record<string, string> = {
    A: "00".repeat(32),
    "B|C": "01".repeat(32),
    B: "02".repeat(32),
    "A|C": "03".repeat(32),
    C: "04".repeat(32),
    "A|B": "05".repeat(32),
  };

  const categoricalComplementFirstKeysets: Record<string, string> = {
    "B|C": "01".repeat(32),
    A: "00".repeat(32),
    B: "02".repeat(32),
    "A|C": "03".repeat(32),
    C: "04".repeat(32),
    "A|B": "05".repeat(32),
  };

  function mintdConditionsResponse(keysets: Record<string, string> = defaultKeysets): Response {
    return new Response(
      JSON.stringify({
        conditions: [
          {
            condition_id: "abc123",
            tags: [
              ["title", "Will BTC hit 100K?"],
              ["description", "Resolve YES only if BTC trades above $100,000 before close."],
              ["t", "crypto"],
            ],
            threshold: 1,
            announcements: ["ann1"],
            keysets,
            attestation: {
              status: "pending",
              winning_outcome: null,
              attested_at: null,
            },
          },
        ],
      }),
      { status: 200 },
    );
  }

  function engineQueryResponse(
    state: unknown,
    thumbnailUrl: string | null,
    creatorPubkey: string | null = null,
    outcomes: string[] = ["Yes", "No"],
  ): Response {
    return new Response(
      JSON.stringify({
        markets: [
          {
            conditionId: "abc123",
            outcomes,
            title: "Will BTC hit 100K?",
            description: "Creator supplied detailed resolution rules.",
            thumbnailUrl,
            creatorPubkey,
            deadline: null,
            closedAt: null,
            finalOutcome: null,
            state,
            createdAt: "2026-01-01T00:00:00Z",
            volume24hSubunits: 5000,
            volume30dSubunits: 50000,
            liquiditySubunits: 75000,
            ammBotBudgetSubunits: 75000,
            fundingRevision: null,
            volumeLifetimeSubunits: 250000,
            baseAsset: "sat",
            divisibility: 1_000,
            latestConfirmedTrades: [],
            categoryTags: ["crypto"],
            lastSuccessfulRefreshAt: "2026-05-04T00:00:00Z",
          },
        ],
        nextCursor: null,
        lastSuccessfulRefreshAt: "2026-05-04T00:00:00Z",
      }),
      { status: 200 },
    );
  }

  function emptyMetadataResponse(): Response {
    return new Response("not found", { status: 404 });
  }

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    fetchMock = vi.fn(async (url: string) => {
      if (url.includes("/v1/conditions")) return mintdConditionsResponse();
      if (url.includes("/api/v1/markets/query"))
        return engineQueryResponse("open", "/api/v1/abc123/thumbnail");
      if (url.includes("/metadata")) return emptyMetadataResponse();
      throw new Error(`unexpected URL: ${url}`);
    });
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it.each(["open", "closed"] as const)(
    "accepts exact engine state %s at detail ingress",
    async (state) => {
      fetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/api/v1/markets/query")) return engineQueryResponse(state, null);
        return emptyMetadataResponse();
      });

      const detail = await fetchMarketDetail("abc123");

      expect(detail.state).toBe(state);
    },
  );

  it("maps the funding total with its exact source revision to market detail", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/api/v1/markets/query")) {
        const body = await engineQueryResponse("open", null).json();
        body.markets[0].ammBotBudgetSubunits = 98_765;
        body.markets[0].fundingRevision = "funding-revision-2";
        return new Response(JSON.stringify(body), { status: 200 });
      }
      return emptyMetadataResponse();
    });

    const detail = await fetchMarketDetail("abc123");

    expect(detail).toMatchObject({
      ammBotBudgetSubunits: 98_765,
      fundingRevision: "funding-revision-2",
    });
  });

  it("preserves exact REST primitive IDs for order-book routes and live trade deltas", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/api/v1/markets/query")) {
        return engineQueryResponse("open", null, null, ["YES", "NO"]);
      }
      return emptyMetadataResponse();
    });

    const detail = await fetchMarketDetail("abc123");
    const allowed = detail.registeredPrimitiveOutcomeIds ?? [];
    const yesTrade = {
      primitiveOutcomeId: "YES",
      fillId: "00000000-0000-0000-0000-000000000010",
      executedAt: "2026-05-02T09:58:00Z",
      eventOrder: "0001",
      priceTick: 620,
      divisibility: 1_000 as const,
      faceAmountSubunits: 1000,
    };

    expect(allowed).toEqual(["YES", "NO"]);
    expect(detail.outcomes?.map((outcome) => outcome.id)).toEqual(["YES", "NO"]);
    expect(detail.outcomes?.map((outcome) => outcome.label)).toEqual(["YES", "NO"]);
    expect(outcomeSetIdsForMarketBooks(detail)).toEqual(["YES", "NO"]);
    expect(resolveOutcomeSets(detail, { side: "no" })).toMatchObject({
      publicOutcomeSetId: "YES",
      selectedOutcomeSetId: "NO",
      complementOutcomeSetId: "YES",
    });
    const applied = applyConfirmedTradeDelta("abc123", allowed, [], {
      conditionId: "abc123",
      latestConfirmedTrade: yesTrade,
    });
    expect(applied).toEqual([yesTrade]);

    const wrongCase = applyConfirmedTradeDelta("abc123", allowed, applied, {
      conditionId: "abc123",
      latestConfirmedTrade: {
        ...yesTrade,
        primitiveOutcomeId: "Yes",
        fillId: "00000000-0000-0000-0000-000000000011",
        eventOrder: "0002",
      },
    });
    expect(wrongCase).toEqual(applied);
  });

  it("keeps the production live overlay monotonic across duplicate, older, and newer fills", () => {
    const allowed = ["YES", "NO"];
    const current = {
      primitiveOutcomeId: "YES",
      fillId: "00000000-0000-0000-0000-000000000020",
      executedAt: "2026-05-02T09:58:00Z",
      eventOrder: "0002",
      priceTick: 620,
      divisibility: 1_000 as const,
      faceAmountSubunits: 1000,
    };
    const duplicate = applyConfirmedTradeDelta("abc123", allowed, [current], {
      conditionId: "abc123",
      latestConfirmedTrade: { ...current, eventOrder: "0003", priceTick: 700 },
    });
    expect(duplicate).toEqual([current]);

    const older = applyConfirmedTradeDelta("abc123", allowed, duplicate, {
      conditionId: "abc123",
      latestConfirmedTrade: {
        ...current,
        fillId: "00000000-0000-0000-0000-000000000021",
        eventOrder: "0001",
        priceTick: 400,
      },
    });
    expect(older).toEqual([current]);

    const newerTrade = {
      ...current,
      fillId: "00000000-0000-0000-0000-000000000022",
      eventOrder: "0004",
      priceTick: 710,
    };
    const newer = applyConfirmedTradeDelta("abc123", allowed, older, {
      conditionId: "abc123",
      latestConfirmedTrade: newerTrade,
    });
    expect(newer).toEqual([newerTrade]);
  });

  it("merges engine thumbnailUrl into imageUrl (Phase 7 thumbnail data path)", async () => {
    const detail = await fetchMarketDetail("abc123");
    expect(detail.imageUrl).toBe("/api/v1/abc123/thumbnail");
  });

  it("keeps the announcement signer apart from the market creator", async () => {
    const signer = "ab".repeat(32);
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/api/v1/markets/query")) {
        const response = await engineQueryResponse("open", null, creatorPubkey).json();
        response.markets[0].oraclePubkey = signer;
        return new Response(JSON.stringify(response), { status: 200 });
      }
      return emptyMetadataResponse();
    });

    const detail = await fetchMarketDetail("abc123");

    expect(detail.oraclePubkey).toBe(signer);
    expect(detail.creator.id).toBe(creatorPubkey);
  });

  it("leaves the announcement signer absent when the engine has none", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/api/v1/markets/query"))
        return engineQueryResponse("open", null, creatorPubkey);
      return emptyMetadataResponse();
    });

    const detail = await fetchMarketDetail("abc123");

    expect(detail.oraclePubkey).toBeUndefined();
  });

  it("does not block engine detail rendering on mintd display metadata", async () => {
    const detail = await fetchMarketDetail("abc123");
    expect(detail.mint).toEqual({ collateral: "sat", keysetCount: 0 });
    expect(fetchMock).not.toHaveBeenCalledWith("/v1/conditions");
  });

  it("uses engine registration outcomes for categorical display labels", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/v1/conditions"))
        return mintdConditionsResponse(categoricalComplementFirstKeysets);
      if (url.includes("/api/v1/markets/query")) {
        const response = await engineQueryResponse("open", null, null, ["A", "B", "C"]).json();
        response.markets[0].outcomeDetails = [
          { name: "C", color: "#ABCDEF" },
          { name: "A", color: "#123456" },
        ];
        return new Response(JSON.stringify(response), { status: 200 });
      }
      return emptyMetadataResponse();
    });

    const detail = await fetchMarketDetail("abc123");

    expect(detail.type).toBe("categorical");
    const labels = detail.outcomes?.map((outcome) => outcome.label) ?? [];
    expect(labels).toEqual(["A", "B", "C"]);
    expect(labels).not.toContain("B|C");
    expect(
      Object.fromEntries(detail.outcomes?.map(({ label, color }) => [label, color]) ?? []),
    ).toEqual({
      A: "#123456",
      B: undefined,
      C: "#ABCDEF",
    });
  });

  it("issues exactly one engine request and fails fast when the market is not yet indexed", async () => {
    // fetchMarketDetail is a single-shot: no retry loop, no delay. A newly
    // registered market that the engine has not indexed yet surfaces as "not
    // found" so the page renders without any timer blocking. The page's
    // post-paint missing-entry recovery handles the catch-up.
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/api/v1/markets/query")) {
        return new Response(
          JSON.stringify({
            markets: [],
            nextCursor: null,
            lastSuccessfulRefreshAt: "2026-05-04T00:00:00Z",
          }),
          { status: 200 },
        );
      }
      return emptyMetadataResponse();
    });

    await expect(fetchMarketDetail("abc123")).rejects.toThrow("Market not found: abc123");
    // Only one engine query — no retry loop.
    const engineCalls = fetchMock.mock.calls.filter((call) =>
      String(call[0]).includes("/api/v1/markets/query"),
    );
    expect(engineCalls).toHaveLength(1);
    expect(fetchMock).not.toHaveBeenCalledWith("/v1/conditions");
  });

  it("regression: fetchMarketDetail blocking path issues exactly one backend request", async () => {
    // Perf contract: first paint blocks on AT MOST ONE backend request.
    // Any retry / fan-out must happen in the post-paint enrichment path.
    const detail = await fetchMarketDetail("abc123");
    const engineCalls = fetchMock.mock.calls.filter((call) =>
      String(call[0]).includes("/api/v1/markets/query"),
    );
    expect(engineCalls).toHaveLength(1);
    expect(detail.id).toBe("abc123");
  });

  it("fails closed when the engine entry lacks creator outcome metadata", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/v1/conditions"))
        return mintdConditionsResponse(categoricalCompositeKeysets);
      if (url.includes("/api/v1/markets/query")) return engineQueryResponse("open", null, null, []);
      return emptyMetadataResponse();
    });

    await expect(fetchMarketDetail("abc123")).rejects.toThrow(
      "Market abc123 is missing outcome metadata",
    );
    expect(fetchMock).not.toHaveBeenCalledWith("/v1/conditions");
  });

  it("does not let metadata overwrite catalogue-derived market metrics", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/v1/conditions")) return mintdConditionsResponse();
      if (url.includes("/api/v1/markets/query"))
        return engineQueryResponse("open", "/api/v1/abc123/thumbnail");
      if (url.includes("/metadata")) {
        return new Response(
          JSON.stringify({
            marketId: "abc123",
            totalVolumeSubunits: 0,
            totalTrades: 0,
            totalLiquiditySubunits: 0,
          }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected URL: ${url}`);
    });

    const detail = await fetchMarketDetail("abc123");

    expect(detail.volumeLifetimeSubunits).toBe(250_000);
    expect(detail.volume).toBe(250_000);
    expect(detail.liquiditySubunits).toBe(75_000);
    expect(detail.liquidity).toBe(75_000);
  });

  it("renders engine detail when mintd has a stale row for the same condition id", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/v1/conditions")) {
        return new Response(
          JSON.stringify({
            conditions: [
              {
                condition_id: "abc123",
                tags: [["description", "Stale mint title"]],
                threshold: 1,
                announcements: ["ann1"],
                keysets: defaultKeysets,
                attestation: {
                  status: "attested",
                  winning_outcome: "No",
                  attested_at: 1,
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/api/v1/markets/query"))
        return engineQueryResponse("open", "/api/v1/abc123/thumbnail");
      return emptyMetadataResponse();
    });

    const detail = await fetchMarketDetail("abc123");

    expect(detail.title).toBe("Will BTC hit 100K?");
    expect(detail.state).toBe("open");
    expect(marketResolutionState(detail.state, detail.resolution.finalOutcome)).toBe("open");
    expect(detail.resolution.finalOutcome).toBeUndefined();
  });

  it("maps engine creatorPubkey into the detail creator card identity", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/v1/conditions")) return mintdConditionsResponse();
      if (url.includes("/api/v1/markets/query")) {
        return engineQueryResponse("open", "/api/v1/abc123/thumbnail", creatorPubkey);
      }
      return emptyMetadataResponse();
    });

    const detail = await fetchMarketDetail("abc123");
    expect(detail.creator.id).toBe(creatorPubkey);
    expect(detail.creator.name).toBe(`${creatorPubkey.slice(0, 8)}...${creatorPubkey.slice(-4)}`);
  });

  it("preserves oracle identity while explicitly degrading missing mint metadata", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/v1/conditions")) return mintdConditionsResponse({});
      if (url.includes("/api/v1/markets/query")) {
        return engineQueryResponse("open", "/api/v1/abc123/thumbnail", creatorPubkey);
      }
      return emptyMetadataResponse();
    });

    const detail = await fetchMarketDetail("abc123");
    expect(detail.creator.id).toBe(creatorPubkey);
    expect(detail.mint).toEqual({ collateral: "sat", keysetCount: 0 });
  });

  it('regression: engine state="closed" overrides mintd attestation="pending"', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/v1/conditions")) return mintdConditionsResponse();
      if (url.includes("/api/v1/markets/query")) return engineQueryResponse("closed", null);
      return emptyMetadataResponse();
    });
    const detail = await fetchMarketDetail("abc123");
    expect(detail.state).toBe("closed");
    // A closed market without an engine outcome awaits resolution. It is not resolved.
    expect(detail.resolution.finalOutcome).toBeUndefined();
    expect(marketResolutionState(detail.state, detail.resolution.finalOutcome)).toBe(
      "awaitingResolution",
    );
  });

  it("fails closed when the engine query fails instead of reconstructing from mintd keysets", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/v1/conditions")) return mintdConditionsResponse();
      if (url.includes("/api/v1/markets/query")) return new Response("boom", { status: 500 });
      return emptyMetadataResponse();
    });
    await expect(fetchMarketDetail("abc123")).rejects.toThrow("Market not found: abc123");
    expect(fetchMock).not.toHaveBeenCalledWith("/v1/conditions");
  });

  it("preserves temporary detail unavailability instead of reporting a missing market", async () => {
    fetchMock.mockResolvedValue(new Response("untrusted service response", { status: 503 }));
    await expect(fetchMarketDetail("abc123")).rejects.toMatchObject({
      name: "MarketDetailUnavailableError",
      message: "Market details are temporarily unavailable.",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps a successful empty query distinct from temporary unavailability", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ markets: [] }), { status: 200 }));
    await expect(fetchMarketDetail("abc123")).rejects.toThrow("Market not found: abc123");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not reconstruct categorical display labels from mintd keysets", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/v1/conditions"))
        return mintdConditionsResponse(categoricalCompositeKeysets);
      if (url.includes("/api/v1/markets/query")) return new Response("boom", { status: 500 });
      return emptyMetadataResponse();
    });

    await expect(fetchMarketDetail("abc123")).rejects.toThrow("Market not found: abc123");
    expect(fetchMock).not.toHaveBeenCalledWith("/v1/conditions");
  });

  it("does not use mintd description tags as market detail fallback", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/v1/conditions")) {
        return new Response(
          JSON.stringify({
            conditions: [
              {
                condition_id: "abc123",
                tags: [
                  ["title", "Will BTC hit 100K?"],
                  [
                    "description",
                    "Resolve YES only if the oracle attests BTC traded above $100,000 before close.",
                  ],
                  ["t", "crypto"],
                ],
                threshold: 1,
                announcements: ["ann1"],
                keysets: defaultKeysets,
                attestation: {
                  status: "pending",
                  winning_outcome: null,
                  attested_at: null,
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/api/v1/markets/query")) return new Response("boom", { status: 500 });
      return emptyMetadataResponse();
    });

    await expect(fetchMarketDetail("abc123")).rejects.toThrow("Market not found: abc123");
    expect(fetchMock).not.toHaveBeenCalledWith("/v1/conditions");
  });

  it("queries the engine catalogue with state=All so closed markets surface", async () => {
    await fetchMarketDetail("abc123");
    const calls = fetchMock.mock.calls.map((c) => c[0] as string);
    const queryCall = calls.find((u) => u.includes("/api/v1/markets/query"));
    expect(queryCall).toBeDefined();
    expect(queryCall!).toContain("state=All");
    expect(queryCall!).toContain("ids=abc123");
  });

  it.each([
    ["PascalCase", "Open"],
    ["uppercase", "CLOSED"],
    ["leading whitespace", " open"],
    ["trailing whitespace", "closed "],
    ["unknown value", "settling"],
    ["null", null],
    ["missing", undefined],
  ] as const)("rejects %s engine state at detail ingress", async (_label, state) => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/api/v1/markets/query")) return engineQueryResponse(state, null);
      return emptyMetadataResponse();
    });

    await expect(fetchMarketDetail("abc123")).rejects.toThrow("Unsupported engine market state");
  });

  it('promotes engine.deadline into closingDate so MarketHeader stops rendering "Closed" against the mintd-only "now" placeholder', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/v1/conditions")) return mintdConditionsResponse();
      if (url.includes("/api/v1/markets/query")) {
        const body = await engineQueryResponse("open", null).json();
        body.markets[0].deadline = "2030-12-31T23:59:59Z";
        return new Response(JSON.stringify(body), { status: 200 });
      }
      return emptyMetadataResponse();
    });
    const detail = await fetchMarketDetail("abc123");
    expect(detail.closingDate).toBe("2030-12-31T23:59:59Z");
    expect(detail.resolution.resolutionDate).toBe("2030-12-31T23:59:59Z");
  });

  it("keeps absent engine dates null instead of using the market creation date", async () => {
    // Default engineQueryResponse already has deadline: null
    const detail = await fetchMarketDetail("abc123");
    expect(detail.closingDate).toBeNull();
    expect(detail.resolution.resolutionDate).toBeNull();
  });

  it("uses engine.closedAt as the closed-market resolution date", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/v1/conditions")) return mintdConditionsResponse();
      if (url.includes("/api/v1/markets/query")) {
        const body = await engineQueryResponse("closed", null).json();
        body.markets[0].deadline = "2030-12-31T23:59:59Z";
        body.markets[0].closedAt = "2031-01-01T00:05:00Z";
        return new Response(JSON.stringify(body), { status: 200 });
      }
      return emptyMetadataResponse();
    });

    const detail = await fetchMarketDetail("abc123");

    expect(detail.state).toBe("closed");
    expect(detail.resolution.resolutionDate).toBe("2031-01-01T00:05:00Z");
  });

  it("uses engine registration description as resolution criteria", async () => {
    const detail = await fetchMarketDetail("abc123");
    expect(detail.resolution.criteria).toBe("Creator supplied detailed resolution rules.");
  });

  it("surfaces engine finalOutcome for oracle-closed markets", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/v1/conditions")) return mintdConditionsResponse();
      if (url.includes("/api/v1/markets/query")) {
        const body = await engineQueryResponse("closed", null).json();
        body.markets[0].closedAt = "2031-01-01T00:05:00Z";
        body.markets[0].finalOutcome = "Yes";
        return new Response(JSON.stringify(body), { status: 200 });
      }
      return emptyMetadataResponse();
    });

    const detail = await fetchMarketDetail("abc123");

    expect(marketResolutionState(detail.state, detail.resolution.finalOutcome)).toBe("resolved");
    expect(detail.resolution.finalOutcome).toBe("Yes");
  });
});

describe("windowPriceHistory (P22 Link D timeframe windowing)", () => {
  const makePoint = (timestamp: string, price: number) => ({
    eventOrder: timestamp,
    timestamp,
    price,
  });

  it("retains all server samples without a browser cap", () => {
    const history = {
      timeframe: "all" as const,
      data: Array.from({ length: 1002 }, (_, index) =>
        makePoint(new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(), index),
      ),
    };
    const result = windowPriceHistory(history);
    expect(result.data).toHaveLength(1002);
    expect(result.data[0].price).toBe(0);
    expect(result.data.at(-1)?.price).toBe(1001);
  });

  it("uses server evaluation time without pre-window carry-in", () => {
    const history = {
      timeframe: "24h" as const,
      asOf: "2026-05-25T12:00:00Z",
      data: [
        makePoint("2026-05-10T10:00:00Z", 5),
        makePoint("2026-05-20T10:00:00Z", 10),
        makePoint("2026-05-24T20:00:00Z", 15),
        makePoint("2026-05-25T06:00:00Z", 18),
        makePoint("2026-05-25T10:00:00Z", 20),
      ],
    };
    const result = windowPriceHistory(history);
    expect(result.data.map((p) => p.price)).toEqual([15, 18, 20]);
  });

  it("returns the series untouched when an empty timeframe is given", () => {
    const history = { timeframe: "7d" as const, data: [] };
    expect(windowPriceHistory(history).data).toHaveLength(0);
  });
});

describe("market comment mapping", () => {
  const createdAt = "2026-05-25T11:00:00Z";
  const executedAt = "2026-05-25T10:00:00Z";

  function marketForComments(): MarketDetail {
    const market = mapCatalogueEntryToMarket(yesNoEntry);
    if (market.type !== "yesno") throw new Error("Expected a binary market fixture");
    return {
      ...market,
      baseUnit: "sats",
      categoryTags: market.categoryTags.map((id) => ({
        id,
        label: id,
        description: "",
        marketCount: 0,
      })),
      creator: { id: "creator", name: "Creator", totalMarketsCreated: 0, feePercent: 0 },
      resolution: {
        criteria: "criteria",
        source: "oracle",
        resolutionDate: null,
      },
      priceHistory: { timeframe: "7d", data: [] },
      orderBook: { bids: [], asks: [], spread: 0 },
      recentTrades: [],
      comments: [],
      relatedMarkets: [],
    };
  }

  it.each(["NO", "Alice"])(
    "retains the confirmed %s trade coordinate without replacing comment time",
    (outcomeId) => {
      const trade = {
        fillId: "56ab09f2-4ce0-4f37-80ad-8d5846476042",
        outcomeId,
        executedAt,
        price: 420,
        priceDenominator: 1_000,
      };
      const response: MarketCommentsResponse = {
        snapshotEventOrder: "opaque-cut",
        conditionId: "condition-1",
        comments: [
          {
            commentId: "8f7a9a9e-8f8f-43d7-9d25-7d79c09bd6a2",
            authorPubkey: "a".repeat(64),
            content: "A confirmed comment",
            createdAt,
            trade,
          },
        ],
      };
      const market = marketForComments();

      const mapped = applyMarketComments(market, response).comments[0];

      expect(mapped.timestamp).toBe(createdAt);
      expect(mapped.userId).toBe("a".repeat(64));
      expect(mapped.userDisplayName).toBe("npub14242424...4qamrcaj");
      expect(mapped.trade).toEqual(trade);
      expect(mapped.trade?.outcomeId).toBe(outcomeId);
    },
  );

  it("retains an explicit null trade coordinate", () => {
    const response: MarketCommentsResponse = {
      snapshotEventOrder: "opaque-cut",
      conditionId: "condition-1",
      comments: [
        {
          commentId: "8f7a9a9e-8f8f-43d7-9d25-7d79c09bd6a2",
          authorPubkey: "a".repeat(64),
          content: "A comment without an exact fill",
          createdAt,
          trade: null,
        },
      ],
    };
    const market = marketForComments();

    const mapped = applyMarketComments(market, response).comments[0];

    expect(mapped.timestamp).toBe(createdAt);
    expect(mapped.trade).toBeNull();
  });
});

describe("price history normalization", () => {
  it("normalizes raw price numerators to percentages", () => {
    expect(priceNumeratorToPercent(500, 1_000)).toBe(50);
    expect(priceNumeratorToPercent(500_000, 1_000_000)).toBe(50);
    expect(priceNumeratorToPercent(2_000, 1_000)).toBe(100);
  });

  it("applies market divisibility when mapping fetched history", () => {
    const market = {
      ...mapCatalogueEntryToMarket({ ...yesNoEntry, divisibility: 1_000 }),
      priceHistory: { timeframe: "7d" as const, data: [] },
      orderBook: { bids: [], asks: [], spread: 0 },
      recentTrades: [],
      comments: [],
      relatedMarkets: [],
      baseUnit: "sats",
      creator: {
        id: "creator",
        name: "creator",
        totalMarketsCreated: 0,
        feePercent: 0,
      },
      resolution: {
        criteria: "criteria",
        source: "oracle" as const,
        resolutionDate: "2026-01-01T00:00:00Z",
      },
    };

    const updated = applyMarketPriceHistory(market as unknown as MarketDetail, {
      snapshotEventOrder: "opaque-cut",
      asOf: "2026-05-25T10:00:00Z",
      conditionId: "abc123",
      timeframe: "7d",
      outcomes: [
        {
          outcomeId: "Yes",
          data: [
            {
              timestamp: "2026-05-25T10:00:00Z",
              price: 500,
              eventOrder: "001",
              volumeSubunits: 10,
              source: "fill",
            },
          ],
        },
      ],
    });

    expect(updated.priceHistory.data[0].price).toBe(50);
  });

  it("uses the case-insensitive semantic Yes identity for a No-first binary history", () => {
    const market = {
      ...mapCatalogueEntryToMarket({ ...yesNoEntry, outcomes: ["YeS", "nO"] }),
      outcomes: [
        { id: "YeS", label: "YeS", odds: null },
        { id: "nO", label: "nO", odds: null },
      ],
      priceHistory: { timeframe: "7d" as const, data: [] },
      orderBook: { bids: [], asks: [], spread: 0 },
      recentTrades: [],
      comments: [],
      relatedMarkets: [],
      baseUnit: "sats",
      creator: {
        id: "creator",
        name: "creator",
        totalMarketsCreated: 0,
        feePercent: 0,
      },
      resolution: {
        criteria: "criteria",
        source: "oracle" as const,
        resolutionDate: "2026-01-01T00:00:00Z",
      },
    } as unknown as MarketDetail;

    const updated = applyMarketPriceHistory(market, {
      snapshotEventOrder: "opaque-cut",
      asOf: "2026-05-25T10:00:00Z",
      conditionId: "abc123",
      timeframe: "7d",
      outcomes: [
        {
          outcomeId: "nO",
          data: [
            {
              timestamp: "2026-05-25T10:00:00Z",
              price: 250,
              eventOrder: "001",
              volumeSubunits: 10,
              source: "fill",
            },
          ],
        },
        {
          outcomeId: "YeS",
          data: [
            {
              timestamp: "2026-05-25T10:00:00Z",
              price: 750,
              eventOrder: "002",
              volumeSubunits: 20,
              source: "fill",
            },
          ],
        },
      ],
    });

    expect(updated.outcomes?.map((outcome) => outcome.id)).toEqual(["YeS", "nO"]);
    expect(updated.outcomes?.map((outcome) => outcome.label)).toEqual(["YeS", "nO"]);
    expect(updated.priceHistory.data[0].price).toBe(75);
  });

  it("maps newer No-only history to the semantic Yes price", () => {
    const priorYesHistory = {
      timeframe: "7d" as const,
      data: [
        {
          timestamp: "2026-05-25T09:00:00Z",
          price: 40,
          eventOrder: "001",
          volume: 15,
          source: "fill" as const,
        },
      ],
    };
    const market = {
      ...mapCatalogueEntryToMarket({ ...yesNoEntry, outcomes: ["YeS", "nO"] }),
      outcomes: [
        { id: "YeS", label: "YeS", odds: null },
        { id: "nO", label: "nO", odds: null },
      ],
      priceHistory: priorYesHistory,
    } as unknown as MarketDetail;

    const updated = applyMarketPriceHistory(market, {
      snapshotEventOrder: "opaque-cut",
      asOf: "2026-05-25T10:00:00Z",
      conditionId: "abc123",
      timeframe: "7d",
      outcomes: [
        {
          outcomeId: "nO",
          data: [
            {
              timestamp: "2026-05-25T10:00:00Z",
              price: 450,
              eventOrder: "002",
              volumeSubunits: 10,
              source: "fill",
            },
          ],
        },
      ],
    });

    expect(updated.outcomes?.map((outcome) => outcome.id)).toEqual(["YeS", "nO"]);
    expect(updated.outcomes?.map((outcome) => outcome.label)).toEqual(["YeS", "nO"]);
    expect(updated.priceHistory.data).toEqual([
      {
        timestamp: "2026-05-25T10:00:00Z",
        eventOrder: "002",
        price: expect.closeTo(55, 10),
        volume: 10,
        source: "fill",
      },
    ]);
  });
});

describe("trade comment signing", () => {
  const request = {
    side: "Buy",
    tokenSide: "Outcome",
    outcomeId: "YES",
    timeInForce: "FOK",
    price: 500,
    amountSubunits: 5000,
    maxQuotePaymentSubunits: 2200,
    minQuotePaymentSubunits: null,
  } as const;
  const relays = ["ws://localhost:1234"];
  const secret = generateSecretKey();
  const pubkey = getPublicKey(secret);
  const fetchMock = vi.fn();
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      fetchMock
        .mockReset()
        .mockImplementation(async () => Response.json({ enabled: true, relays })),
    );
    useSettingsStore.setState({ signerPublicKey: pubkey });
    mocks.globalSigner.sign
      .mockReset()
      .mockImplementation(async (event) => finalizeEvent(event, secret).sig);
    mocks.eventSign.mockClear();
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    useSettingsStore.setState({ signerPublicKey: null });
    useSettingsStore.getState().setTradeNotesEnabled(true);
    await i18n.changeLanguage("en");
  });

  it("sends both signatures unchanged on a conflict and stops on order-invalid-note", async () => {
    await i18n.changeLanguage("ja");
    fetchMock.mockResolvedValueOnce(
      Response.json({ markets: [{ ...yesNoEntry, title: " BTC? " }] }),
    );
    const market = await fetchMarketDetail("abc123");
    const fields = await signTradeComment(market, "理由", request);
    const url = `${window.location.origin}/markets/abc123`;
    expect(fetchMock.mock.calls[1][0]).toBe(`${window.location.origin}/api/v1/trade-notes/policy`);
    expect(fields).toMatchObject({
      comment: null,
      nostrNote: {
        kind: 1,
        pubkey,
        content: `「 BTC? 」のYESに2 sats賭けました\n\n理由\n\n${url}\n#bitCaster`,
        tags: [
          ["r", url],
          ["t", "bitcaster"],
        ],
      },
      nostrNoteDeletion: {
        kind: 5,
        pubkey,
        content: "",
        tags: [
          ["e", fields.nostrNote?.id],
          ["k", "1"],
        ],
      },
    });
    const bodies: string[] = [];
    const client = new BitcasterEngineClient({
      baseUrl: window.location.origin,
      fetchImpl: async (_, init) => {
        bodies.push(String(init?.body));
        const [status, code] =
          bodies.length === 1
            ? ([409, "order-book-conflict"] as const)
            : ([400, "order-invalid-note"] as const);
        return Response.json(
          { status, code, title: code, detail: code },
          { status, headers: { "content-type": "application/problem+json" } },
        );
      },
    });
    const marketId = "abc123-YES";
    await expect(
      client.submitOrder(
        marketId,
        {
          ...fields,
          settlementCapabilityAdmission: {
            marketId,
            clientOrderId: "client",
            stageIdempotencyKey: "stage",
            artifact: "YWJj",
            orderIntent: {
              ...request,
              minimumFillAmountSubunits: 5000,
              baseAsset: "sat",
              collateralUnit: "msat",
              expiresAt: null,
            },
          },
        },
        {
          quoteRefreshRetry: {
            authorizationExpiresAtUnixSeconds: Math.floor(Date.now() / 1000) + 60,
          },
        },
      ),
    ).rejects.toMatchObject({ code: "order-invalid-note" });
    expect(bodies).toEqual([bodies[0], bodies[0]]);
    expect(JSON.parse(bodies[0])).toMatchObject(fields);
    expect(mocks.globalSigner.sign).toHaveBeenCalledTimes(2);
    expect(mocks.eventSign).not.toHaveBeenCalled();
  });

  it.each(["opt-out", "missing title", "disabled", "no relays", "offline", "link", "sub-sat"])(
    "sends a plain comment for %s",
    async (reason) => {
      const title = reason === "missing title" ? null : yesNoEntry.title;
      fetchMock.mockResolvedValueOnce(Response.json({ markets: [{ ...yesNoEntry, title }] }));
      const market = await fetchMarketDetail("abc123");
      if (reason === "opt-out") useSettingsStore.getState().setTradeNotesEnabled(false);
      if (reason === "disabled")
        fetchMock.mockResolvedValueOnce(Response.json({ enabled: false, relays: [] }));
      if (reason === "no relays")
        fetchMock.mockResolvedValueOnce(Response.json({ enabled: true, relays: [] }));
      if (reason === "offline") fetchMock.mockRejectedValueOnce(new Error("offline"));
      const content = reason === "link" ? "WWW.example.org" : "Reason";
      const fields = await signTradeComment(
        market,
        content,
        reason === "sub-sat" ? { ...request, maxQuotePaymentSubunits: 999 } : request,
      );
      expect(fields).toEqual({ comment: expect.objectContaining({ kind: 1, content }) });
      if (reason === "opt-out") expect(fetchMock).toHaveBeenCalledOnce();
      expect(mocks.globalSigner.sign).not.toHaveBeenCalled();
    },
  );

  it("stops if the signer refuses the deletion request", async () => {
    mocks.globalSigner.sign
      .mockImplementationOnce(async (event) => finalizeEvent(event, secret).sig)
      .mockRejectedValueOnce(new Error("denied"));
    await expect(
      signTradeComment(
        { id: "abc123", registeredTitle: "Title", registeredPrimitiveOutcomeIds: ["YES", "NO"] },
        "Reason",
        request,
      ),
    ).rejects.toMatchObject({ messageKey: "trade.noteSigningFailed" });
    expect(mocks.eventSign).not.toHaveBeenCalled();
  });

  it("signs the current frontend market URL and maps the signed timestamp", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_790_000_000_000);
    try {
      const { comment } = await signTradeComment({ id: "condition A" }, "My trade reason", request);
      expect(comment).toEqual({
        id: "mock",
        pubkey: "mock",
        sig: "mock",
        kind: 1,
        createdAt: 1_790_000_000,
        tags: [["r", `${window.location.origin}/markets/condition%20A`]],
        content: "My trade reason",
      });
      expect(mocks.eventSign).toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });

  it("signs the public market link origin of the build, not the origin of this host", async () => {
    // A comment is public. Its link names the public market host, not the host that serves the app.
    vi.stubEnv("VITE_MARKET_LINK_ORIGIN", "https://market.example");
    try {
      const { comment } = await signTradeComment({ id: "condition A" }, "My trade reason", request);
      expect(comment?.tags).toEqual([["r", "https://market.example/markets/condition%20A"]]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("NIP-98 signer binding", () => {
  it("keeps an explicit signer while payload hashing observes a global signer replacement", async () => {
    const explicitSigner = { sign: vi.fn() };
    const replacementSigner = { sign: vi.fn() };
    const digest = vi.spyOn(globalThis.crypto.subtle, "digest").mockImplementation(async () => {
      mocks.globalSigner = replacementSigner;
      return new Uint8Array(32).buffer;
    });
    mocks.eventSign.mockClear();
    try {
      const client = createAuthenticatedBrowserEngineClient(explicitSigner as never);
      const authorization = (
        client as unknown as {
          authorization: (request: {
            url: string;
            method: string;
            bodyText: string;
          }) => Promise<string>;
        }
      ).authorization;

      await authorization({
        url: "https://engine.example/api/v1/asset-monitoring/reports",
        method: "POST",
        bodyText: "{}",
      });

      expect(mocks.eventSign).toHaveBeenCalledWith(explicitSigner);
    } finally {
      digest.mockRestore();
    }
  });

  it("passes an explicit signer directly to NDK event signing", async () => {
    const explicitSigner = { sign: vi.fn() };
    mocks.eventSign.mockClear();

    await generateNip98Header(
      "https://engine.example/api",
      "GET",
      undefined,
      explicitSigner as never,
    );

    expect(mocks.eventSign).toHaveBeenCalledWith(explicitSigner);
  });
});

describe("durable Cashu delivery transport", () => {
  it("uses the bounded SDK status path for a stalled response body", async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener(
            "abort",
            () => controller.error(new DOMException("aborted", "AbortError")),
            { once: true },
          );
        },
      });
      return new Response(body, { status: 200 });
    });
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
    vi.useFakeTimers();
    mocks.eventSign.mockClear();
    try {
      const pending = getDurableCashuDeliveryStatus("88888888-8888-4888-8888-888888888888");
      let settled = false;
      const rejection = expect(
        pending.finally(() => {
          settled = true;
        }),
      ).rejects.toThrow(/durable recipient delivery request failed/);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledOnce();
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toContain("/api/v1/cashu-deliveries/88888888-8888-4888-8888-888888888888");
      expect((init.headers as Record<string, string>).Authorization).toMatch(/^Nostr /);
      expect(mocks.eventSign).toHaveBeenCalledOnce();

      // The SDK waits 30 seconds for a hosted delivery response.
      await vi.advanceTimersByTimeAsync(29_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await rejection;
    } finally {
      vi.useRealTimers();
      globalThis.fetch = originalFetch;
    }
  });
});

describe("SDK snapshot output to browser mapping", () => {
  afterEach(() => vi.unstubAllGlobals());
  it.each(["1h", "24h", "7d", "30d", "all"] as const)(
    "%s live refresh and reload keep identical server samples at the same cut",
    async (timeframe) => {
      const timestamp = "2026-05-25T10:00:00Z";
      const response = {
        conditionId: "condition/one",
        timeframe,
        snapshotEventOrder: "opaque z/a",
        asOf: timestamp,
        outcomes: [
          {
            outcomeId: "Yes",
            data: [
              { timestamp, eventOrder: "opaque-z", price: 500, volumeSubunits: 20, source: "fill" },
              {
                timestamp: "2026-05-25T10:00:00.100Z",
                eventOrder: "opaque-a",
                price: 510,
                volumeSubunits: 30,
                source: "fill",
              },
            ],
          },
        ],
      };
      const fetchMock = vi.fn().mockImplementation(async () => Response.json(response));
      vi.stubGlobal("fetch", fetchMock);
      const signal = new AbortController().signal;
      const options = { signal };
      const live = await fetchMarketPriceHistory("condition/one", timeframe, options);
      const reload = await fetchMarketPriceHistory("condition/one", timeframe, options);
      const market = mapCatalogueEntryToMarket(yesNoEntry) as unknown as MarketDetail;
      const mapped = applyMarketPriceHistory(market, live).priceHistory;
      expect(mapped.data).toEqual(applyMarketPriceHistory(market, reload).priceHistory.data);
      expect(mapped.data.map((point) => point.price)).toEqual([50, 51]);
      expect(mapped.asOf).toBe(timestamp);
      expect(mapped.snapshotEventOrder).toBe("opaque z/a");
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(
        `${window.location.origin}/api/v1/markets/condition%2Fone/price-history?timeframe=${timeframe}`,
      );
      expect(init.signal).toBe(signal);
    },
  );
  it("forwards late comment read options, fill size, and unavailable errors through the SDK", async () => {
    const trade = {
      fillId: "fill",
      outcomeId: "Yes",
      executedAt: "2026-05-25T10:00:00Z",
      price: 500,
      priceDenominator: 1000,
      faceAmountSubunits: 3000,
    };
    const response = {
      conditionId: "condition/one",
      snapshotEventOrder: "opaque",
      comments: [
        {
          commentId: "comment",
          authorPubkey: "a".repeat(64),
          createdAt: trade.executedAt,
          content: "late comment",
          trade,
        },
      ],
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json(response))
      .mockResolvedValueOnce(Response.json({}, { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    const signal = new AbortController().signal;
    const comments = await fetchMarketComments("condition/one", {
      minimumEventOrder: "opaque",
      refresh: true,
      signal,
    });
    expect(comments.snapshotEventOrder).toBe("opaque");
    expect(
      applyMarketComments(
        mapCatalogueEntryToMarket(yesNoEntry) as unknown as MarketDetail,
        comments,
      ).comments[0].trade,
    ).toEqual(trade);
    expect(fetchMock.mock.calls[0][0]).toBe(
      `${window.location.origin}/api/v1/markets/condition%2Fone/comments?minimumEventOrder=opaque&refresh=true`,
    );
    await expect(fetchMarketComments("condition/one")).rejects.toBeInstanceOf(EngineClientError);
  });
});

it("passes display repair cancellation to the actual market catalogue request", async () => {
  const controller = new AbortController();
  let signal: AbortSignal | null | undefined;
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementationOnce((_url, options) => {
    signal = options?.signal;
    return new Promise((_resolve, reject) =>
      signal?.addEventListener("abort", () => reject(signal?.reason), { once: true }),
    );
  });
  const read = fetchMarketDetail("a".repeat(64), controller.signal);
  expect(signal).toBe(controller.signal);
  controller.abort();
  await expect(read).rejects.toMatchObject({ name: "AbortError" });
  fetchMock.mockRestore();
});
