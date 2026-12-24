import { installCreatorDocumentLocks, seedCreatorMarkets } from "@/test/creatorDocumentLocks";
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useCreatorMarketsStore } from "@/stores/creatorMarkets";
import { useSettingsStore } from "@/stores/settings";
import { useWalletStore } from "@/stores/wallet";

const { mockFetchCreatorMarkets, mockLoadMarketCatalogue, mockResolveCreatorPubkey } = vi.hoisted(
  () => ({
    mockFetchCreatorMarkets: vi.fn(),
    mockLoadMarketCatalogue: vi.fn(),
    mockResolveCreatorPubkey: vi.fn(),
  }),
);

vi.mock("@/lib/markets", async () => {
  const actual = await vi.importActual<typeof import("@/lib/markets")>("@/lib/markets");
  return {
    ...actual,
    fetchCreatorMarkets: (...args: unknown[]) => mockFetchCreatorMarkets(...args),
  };
});

vi.mock("@/lib/marketCatalogueBatches", () => ({
  loadMarketCatalogue: (...args: unknown[]) => mockLoadMarketCatalogue(...args),
}));

vi.mock("@/lib/identityOps", () => ({
  resolveCreatorPubkey: (...args: unknown[]) => mockResolveCreatorPubkey(...args),
}));

import { creatorOracleMetadata } from "@/test/creatorOracleFixture";
import { useCreatorDashboardState } from "../useCreatorDashboardState";

const FAKE_PUBKEY = "a".repeat(64);
const CONDITION_A = "c".repeat(64);
const CONDITION_B = "d".repeat(64);

function verifiedOutcome(conditionId: string) {
  return new Map([[conditionId, { conditionId, state: "closed", finalOutcome: "Yes" }]]);
}

async function setupClosedCreatorMarket() {
  useSettingsStore.setState({ nostrSignerMode: "nsec", nsecSecret: "11".repeat(32) });
  await seedCreatorMarkets({
    markets: [
      {
        conditionId: CONDITION_A,
        title: "Closed market",
        thumbnailUrl: null,
        createdAt: "2026-04-10T00:00:00.000Z",
        creatorFeePercent: 0,
        baseAsset: "sat",
        divisibility: 1_000,
      },
    ],
  });
  mockFetchCreatorMarkets.mockResolvedValue({
    pubkey: FAKE_PUBKEY,
    markets: [
      {
        conditionId: CONDITION_A,
        totalVolumeSubunits: 75_000,
        createdAt: "2026-04-10T00:00:00.000Z",
        state: "closed",
      },
    ],
  });
}

beforeEach(async () => {
  installCreatorDocumentLocks();
  mockFetchCreatorMarkets.mockReset();
  mockLoadMarketCatalogue.mockReset();
  mockLoadMarketCatalogue.mockResolvedValue(new Map());
  mockResolveCreatorPubkey.mockReset();
  await seedCreatorMarkets({ markets: [] });
  useSettingsStore.setState({
    nostrSignerMode: "none",
    nsecSecret: null,
    nostrProfile: null,
  });
  mockResolveCreatorPubkey.mockImplementation((input: { nostrSignerMode: string }) =>
    input.nostrSignerMode === "none" ? null : FAKE_PUBKEY,
  );
});

describe("useCreatorDashboardState", () => {
  it("shows first-response lifecycle and volume while outcome enrichment is pending", async () => {
    await setupClosedCreatorMarket();
    let finish!: (value: ReturnType<typeof verifiedOutcome>) => void;
    mockLoadMarketCatalogue.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { result } = renderHook(() => useCreatorDashboardState());
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.markets[0]).toMatchObject({
      status: "awaitingResolution",
      volume: 75_000,
      engineDataStatus: "current",
    });
    expect(result.current.stats.resolvedMarketsCount).toBe(0);
    await act(async () => finish(verifiedOutcome(CONDITION_A)));
    expect(result.current.markets[0].status).toBe("resolved");
    expect(result.current.stats.resolvedMarketsCount).toBe(1);
  });

  it("aborts superseded enrichment and ignores its late outcome after refresh", async () => {
    await setupClosedCreatorMarket();
    let finish!: (value: ReturnType<typeof verifiedOutcome>) => void;
    mockLoadMarketCatalogue.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { result, unmount } = renderHook(() => useCreatorDashboardState());
    await waitFor(() => expect(mockLoadMarketCatalogue).toHaveBeenCalledTimes(1));
    const firstSignal = mockLoadMarketCatalogue.mock.calls[0][1].signal as AbortSignal;
    act(() => result.current.refresh());
    await waitFor(() => expect(mockLoadMarketCatalogue).toHaveBeenCalledTimes(2));
    expect(firstSignal.aborted).toBe(true);
    await act(async () => finish(verifiedOutcome(CONDITION_A)));
    expect(result.current.markets[0].status).toBe("awaitingResolution");
    const latestSignal = mockLoadMarketCatalogue.mock.calls[1][1].signal as AbortSignal;
    unmount();
    expect(latestSignal.aborted).toBe(true);
  });

  it("does not let a late enrichment overwrite a new creator identity", async () => {
    await setupClosedCreatorMarket();
    let finish!: (value: ReturnType<typeof verifiedOutcome>) => void;
    mockLoadMarketCatalogue.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { result } = renderHook(() => useCreatorDashboardState());
    await waitFor(() => expect(mockLoadMarketCatalogue).toHaveBeenCalledTimes(1));
    const signal = mockLoadMarketCatalogue.mock.calls[0][1].signal as AbortSignal;
    const nextPubkey = "b".repeat(64);
    mockResolveCreatorPubkey.mockReturnValue(nextPubkey);
    mockFetchCreatorMarkets.mockResolvedValue({ pubkey: nextPubkey, markets: [] });
    act(() => useSettingsStore.setState({ nsecSecret: "22".repeat(32) }));
    await waitFor(() => expect(result.current.pubkey).toBe(nextPubkey));
    expect(signal.aborted).toBe(true);
    await act(async () => finish(verifiedOutcome(CONDITION_A)));
    expect(result.current.markets[0].status).toBe("unknown");
    expect(result.current.stats.resolvedMarketsCount).toBe(0);
  });

  it("bounds outcome enrichment to ten seconds without invalidating creator facts", async () => {
    await setupClosedCreatorMarket();
    let finish!: (value: ReturnType<typeof verifiedOutcome>) => void;
    mockLoadMarketCatalogue.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    vi.useFakeTimers();
    try {
      const { result, unmount } = renderHook(() => useCreatorDashboardState());
      await act(async () => {
        await Promise.resolve();
      });
      expect(result.current.isLoading).toBe(false);
      const signal = mockLoadMarketCatalogue.mock.calls[0][1].signal as AbortSignal;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(signal.aborted).toBe(true);
      await act(async () => finish(verifiedOutcome(CONDITION_A)));
      expect(result.current.markets[0]).toMatchObject({
        status: "awaitingResolution",
        volume: 75_000,
      });
      expect(result.current.error).toBeNull();
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps valid first-response facts when outcome enrichment fails", async () => {
    await setupClosedCreatorMarket();
    mockLoadMarketCatalogue.mockRejectedValueOnce(new Error("catalogue unavailable"));
    const { result } = renderHook(() => useCreatorDashboardState());
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.markets[0]).toMatchObject({
      status: "awaitingResolution",
      volume: 75_000,
      engineDataStatus: "current",
    });
    expect(result.current.error).toBeNull();
  });

  it("returns an empty state when no Nostr identity is configured", () => {
    mockFetchCreatorMarkets.mockResolvedValue({ pubkey: FAKE_PUBKEY, markets: [] });

    const { result } = renderHook(() => useCreatorDashboardState());

    expect(result.current.pubkey).toBeNull();
    expect(result.current.isLoading).toBe(false);
    expect(result.current.markets).toEqual([]);
    expect(result.current.stats.activeMarketsCount).toBe(0);
    expect(mockFetchCreatorMarkets).not.toHaveBeenCalled();
  });

  it("merges backend volume data with local store markets", async () => {
    useSettingsStore.setState({
      nostrSignerMode: "nsec",
      nsecSecret: "11".repeat(32),
      nostrProfile: null,
    });
    await seedCreatorMarkets({
      markets: [
        {
          conditionId: CONDITION_A,
          title: "Market A",
          thumbnailUrl: null,
          createdAt: "2026-04-10T00:00:00.000Z",
          creatorFeePercent: 0.02,
          baseAsset: "sat",
          divisibility: 1_000,
        },
        {
          conditionId: CONDITION_B,
          title: "Market B",
          thumbnailUrl: "/api/v1/foo/thumbnail",
          createdAt: "2026-04-09T00:00:00.000Z",
          creatorFeePercent: 0.03,
          baseAsset: "sat",
          divisibility: 1_000,
        },
      ],
    });

    mockFetchCreatorMarkets.mockResolvedValue({
      pubkey: FAKE_PUBKEY,
      // Only market A has backend volume — market B should default to 0.
      markets: [
        {
          conditionId: CONDITION_A,
          totalVolumeSubunits: 50_000,
          createdAt: "2026-04-10T00:00:00.000Z",
          state: "open",
        },
      ],
    });

    const { result } = renderHook(() => useCreatorDashboardState());

    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(result.current.pubkey).toBe(FAKE_PUBKEY);
    expect(result.current.markets).toHaveLength(2);
    const [a, b] = result.current.markets;
    expect(a.id).toBe(CONDITION_A);
    expect(a.volume).toBe(50_000);
    expect(a.status).toBe("active");
    expect(a.creatorFeePercent).toBe(0.02);
    expect(b.id).toBe(CONDITION_B);
    expect(b.volume).toBe(0);

    expect(b.status).toBe("unknown");
    expect(b.engineDataStatus).toBe("unavailable");
    expect(result.current.stats.activeMarketsCount).toBe(1);
    expect(result.current.stats.totalVolumeSubunits).toBe(50_000);
  });

  it.each([
    ["without a verified outcome", null, "awaitingResolution", 0],
    ["with a verified outcome", "Yes", "resolved", 1],
  ] as const)(
    "maps a past-deadline closed market %s from the engine catalogue",
    async (_case, finalOutcome, status, resolvedCount) => {
      useSettingsStore.setState({ nostrSignerMode: "nsec", nsecSecret: "11".repeat(32) });
      await seedCreatorMarkets({
        markets: [
          {
            conditionId: CONDITION_A,
            title: "Deadline market",
            thumbnailUrl: null,
            createdAt: "2026-04-10T00:00:00.000Z",
            creatorFeePercent: 0,
            baseAsset: "sat",
            divisibility: 1_000,
            oracle: { type: "self", eventId: "event-1", outcomes: ["Yes", "No"] },
          },
          {
            conditionId: CONDITION_B,
            title: "Open market",
            thumbnailUrl: null,
            createdAt: "2026-04-10T00:00:00.000Z",
            creatorFeePercent: 0,
            baseAsset: "sat",
            divisibility: 1_000,
          },
        ],
      });
      mockFetchCreatorMarkets.mockResolvedValue({
        pubkey: FAKE_PUBKEY,
        markets: [
          {
            conditionId: CONDITION_A,
            totalVolumeSubunits: 0,
            createdAt: "2026-04-10T00:00:00.000Z",
            state: "closed",
          },
          {
            conditionId: CONDITION_B,
            totalVolumeSubunits: 0,
            createdAt: "2026-04-10T00:00:00.000Z",
            state: "open",
          },
        ],
      });
      mockLoadMarketCatalogue.mockResolvedValue(
        new Map([[CONDITION_A, { conditionId: CONDITION_A, state: "closed", finalOutcome }]]),
      );

      const { result } = renderHook(() => useCreatorDashboardState());

      await waitFor(() => expect(result.current.isLoading).toBe(false));
      // Only the closed market needs the catalogue read for its outcome.
      expect(mockLoadMarketCatalogue).toHaveBeenCalledWith([CONDITION_A], {
        signal: expect.any(AbortSignal),
      });
      expect(result.current.markets[0].status).toBe(status);
      expect(result.current.markets[1].status).toBe("active");
      expect(result.current.stats).toMatchObject({
        activeMarketsCount: 1,
        resolvedMarketsCount: resolvedCount,
      });
    },
  );

  it("does not read the catalogue when no creator market is closed", async () => {
    useSettingsStore.setState({ nostrSignerMode: "nsec", nsecSecret: "11".repeat(32) });
    mockFetchCreatorMarkets.mockResolvedValue({
      pubkey: FAKE_PUBKEY,
      markets: [
        {
          conditionId: CONDITION_A,
          totalVolumeSubunits: 0,
          createdAt: "2026-04-10T00:00:00.000Z",
          state: "open",
        },
      ],
    });
    const { result } = renderHook(() => useCreatorDashboardState());
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(mockLoadMarketCatalogue).not.toHaveBeenCalled();
  });

  it("keeps a verified outcome when a later catalogue read omits the market", async () => {
    useSettingsStore.setState({ nostrSignerMode: "nsec", nsecSecret: "11".repeat(32) });
    await seedCreatorMarkets({
      markets: [
        {
          conditionId: CONDITION_A,
          title: "Resolved market",
          thumbnailUrl: null,
          createdAt: "2026-04-10T00:00:00.000Z",
          creatorFeePercent: 0,
          baseAsset: "sat",
          divisibility: 1_000,
        },
      ],
    });
    mockFetchCreatorMarkets.mockResolvedValue({
      pubkey: FAKE_PUBKEY,
      markets: [
        {
          conditionId: CONDITION_A,
          totalVolumeSubunits: 0,
          createdAt: "2026-04-10T00:00:00.000Z",
          state: "closed",
        },
      ],
    });
    mockLoadMarketCatalogue.mockResolvedValueOnce(
      new Map([[CONDITION_A, { conditionId: CONDITION_A, state: "closed", finalOutcome: "No" }]]),
    );
    const { result } = renderHook(() => useCreatorDashboardState());
    await waitFor(() => expect(result.current.markets[0].status).toBe("resolved"));

    act(() => result.current.refresh());
    await waitFor(() => expect(mockLoadMarketCatalogue).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.markets[0].status).toBe("resolved");
    expect(result.current.stats.resolvedMarketsCount).toBe(1);
  });

  it("does not treat a local attestation as the verified outcome of a closed market", async () => {
    useSettingsStore.setState({
      nostrSignerMode: "nsec",
      nsecSecret: "11".repeat(32),
      nostrProfile: null,
    });
    await seedCreatorMarkets({
      markets: [
        {
          conditionId: CONDITION_A,
          title: "Market A",
          thumbnailUrl: null,
          createdAt: "2026-04-10T00:00:00.000Z",
          creatorFeePercent: 0,
          baseAsset: "sat",
          divisibility: 1_000,
          oracle: {
            type: "self",
            eventId: "event-1",
            outcomes: ["Yes", "No"],
            attestedOutcome: "Yes",
            attestationHex: "abc123",
            attestedAt: "2026-05-09T00:00:00.000Z",
          },
        },
      ],
    });

    mockFetchCreatorMarkets.mockResolvedValue({
      pubkey: FAKE_PUBKEY,
      markets: [
        {
          conditionId: CONDITION_A,
          totalVolumeSubunits: 75_000,
          createdAt: "2026-04-10T00:00:00.000Z",
          state: "closed",
        },
      ],
    });

    const { result } = renderHook(() => useCreatorDashboardState());

    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(result.current.markets[0].status).toBe("awaitingResolution");
    expect(result.current.stats.activeMarketsCount).toBe(0);
    expect(result.current.stats.resolvedMarketsCount).toBe(0);
  });

  it("falls back to zero volume on backend error and surfaces the error", async () => {
    useSettingsStore.setState({
      nostrSignerMode: "nsec",
      nsecSecret: "11".repeat(32),
      nostrProfile: null,
    });
    await seedCreatorMarkets({
      markets: [
        {
          conditionId: CONDITION_A,
          title: "Market A",
          thumbnailUrl: null,
          createdAt: "2026-04-10T00:00:00.000Z",
          creatorFeePercent: 0.02,
          baseAsset: "sat",
          divisibility: 1_000,
        },
      ],
    });

    mockFetchCreatorMarkets.mockRejectedValue(new Error("engine unreachable"));

    const { result } = renderHook(() => useCreatorDashboardState());

    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(result.current.error).toBe("engine unreachable");
    expect(result.current.markets).toHaveLength(1);
    expect(result.current.markets[0].volume).toBe(0);
    expect(result.current.markets[0].status).toBe("unknown");
    expect(result.current.markets[0].engineDataStatus).toBe("unavailable");
    expect(result.current.engineDataStatus).toBe("unavailable");
    expect(result.current.stats.totalVolumeSubunits).toBe(0);
  });

  it("fetches creator markets under the resolved signer pubkey", async () => {
    const signerPubkey = "e".repeat(64);
    useSettingsStore.setState({
      nostrSignerMode: "nsec",
      nsecSecret: "11".repeat(32),
    });
    mockResolveCreatorPubkey.mockReturnValue(signerPubkey);
    mockFetchCreatorMarkets.mockResolvedValue({ pubkey: signerPubkey, markets: [] });

    const { result } = renderHook(() => useCreatorDashboardState());

    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(mockResolveCreatorPubkey).toHaveBeenCalledWith(useSettingsStore.getState());
    expect(mockFetchCreatorMarkets).toHaveBeenCalledWith(signerPubkey);
    expect(result.current.pubkey).toBe(signerPubkey);
  });

  it("shows the paired creator's markets while NIP-07 is disconnected", async () => {
    useSettingsStore.setState({ nostrSignerMode: "nip07", signerConnectionStatus: "disconnected" });
    useWalletStore.setState({ pairedPubkey: FAKE_PUBKEY });
    mockResolveCreatorPubkey.mockReturnValue(null);
    mockFetchCreatorMarkets.mockResolvedValue({ pubkey: FAKE_PUBKEY, markets: [] });

    const { result } = renderHook(() => useCreatorDashboardState());

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(mockFetchCreatorMarkets).toHaveBeenCalledWith(FAKE_PUBKEY);
    expect(result.current.pubkey).toBe(FAKE_PUBKEY);
  });

  it.each(["failure", "omitted", "stale-open"] as const)(
    "keeps the same creator's known closure and volume through a %s refresh and relay restore",
    async (refreshResult) => {
      useSettingsStore.setState({ nostrSignerMode: "nsec", nsecSecret: "11".repeat(32) });
      const local = {
        conditionId: CONDITION_A,
        title: "Closed market",
        thumbnailUrl: null,
        createdAt: "2026-04-10T00:00:00.000Z",
        creatorFeePercent: 0,
        baseAsset: "sat" as const,
        divisibility: 1_000 as const,
      };
      await seedCreatorMarkets({ markets: [local] });
      const closed = {
        conditionId: CONDITION_A,
        totalVolumeSubunits: 75_000,
        createdAt: local.createdAt,
        state: "closed" as const,
      };
      mockFetchCreatorMarkets.mockResolvedValueOnce({ pubkey: FAKE_PUBKEY, markets: [closed] });
      mockLoadMarketCatalogue.mockResolvedValue(verifiedOutcome(CONDITION_A));
      const { result } = renderHook(() => useCreatorDashboardState());
      await waitFor(() => expect(result.current.markets[0].status).toBe("resolved"));
      expect(result.current.markets[0].engineDataStatus).toBe("current");
      if (refreshResult === "failure")
        mockFetchCreatorMarkets.mockRejectedValueOnce(new Error("offline"));
      else
        mockFetchCreatorMarkets.mockResolvedValueOnce({
          pubkey: FAKE_PUBKEY,
          markets:
            refreshResult === "omitted"
              ? []
              : [{ ...closed, state: "open", totalVolumeSubunits: 1_000 }],
        });
      await act(async () => {
        await useCreatorMarketsStore
          .getState()
          .replace([{ ...local, title: "Relay-restored closed market" }]);
        result.current.refresh();
      });
      await waitFor(() => expect(mockFetchCreatorMarkets).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(result.current.isLoading).toBe(false));
      expect(result.current.markets[0]).toMatchObject({
        status: "resolved",
        volume: 75_000,
        engineDataStatus: "stale",
        title: "Relay-restored closed market",
      });
      expect(result.current.stats).toMatchObject({
        activeMarketsCount: 0,
        resolvedMarketsCount: 1,
        totalVolumeSubunits: 75_000,
      });
      expect(result.current.engineDataStatus).toBe("stale");
      expect(result.current.error).toBe(refreshResult === "failure" ? "offline" : null);
    },
  );

  it.each(["failure", "omitted"] as const)(
    "keeps the aggregate unavailable when a %s refresh mixes known and never-enriched rows",
    async (refreshResult) => {
      useSettingsStore.setState({ nostrSignerMode: "nsec", nsecSecret: "11".repeat(32) });
      const local = {
        conditionId: CONDITION_A,
        title: "Closed market",
        thumbnailUrl: null,
        createdAt: "2026-04-10T00:00:00.000Z",
        creatorFeePercent: 0,
        baseAsset: "sat" as const,
        divisibility: 1_000 as const,
      };
      await seedCreatorMarkets({ markets: [local, { ...local, conditionId: CONDITION_B }] });
      const closed = {
        conditionId: CONDITION_A,
        totalVolumeSubunits: 75_000,
        createdAt: local.createdAt,
        state: "closed" as const,
      };
      mockFetchCreatorMarkets.mockResolvedValueOnce({ pubkey: FAKE_PUBKEY, markets: [closed] });
      mockLoadMarketCatalogue.mockResolvedValue(verifiedOutcome(CONDITION_A));
      const { result } = renderHook(() => useCreatorDashboardState());
      await waitFor(() => expect(result.current.isLoading).toBe(false));
      expect(result.current.engineDataStatus).toBe("unavailable");
      if (refreshResult === "failure")
        mockFetchCreatorMarkets.mockRejectedValueOnce(new Error("offline"));
      else mockFetchCreatorMarkets.mockResolvedValueOnce({ pubkey: FAKE_PUBKEY, markets: [] });
      act(() => result.current.refresh());
      await waitFor(() => expect(mockFetchCreatorMarkets).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(result.current.isLoading).toBe(false));
      expect(result.current.markets[0]).toMatchObject({
        status: "resolved",
        volume: 75_000,
        engineDataStatus: "stale",
      });
      expect(result.current.markets[1]).toMatchObject({
        status: "unknown",
        volume: 0,
        engineDataStatus: "unavailable",
      });
      expect(result.current.stats.totalVolumeSubunits).toBe(75_000);
      expect(result.current.engineDataStatus).toBe("unavailable");

      mockFetchCreatorMarkets.mockResolvedValueOnce({
        pubkey: FAKE_PUBKEY,
        markets: [
          closed,
          { ...closed, conditionId: CONDITION_B, state: "open", totalVolumeSubunits: 5_000 },
        ],
      });
      act(() => result.current.refresh());
      await waitFor(() => expect(mockFetchCreatorMarkets).toHaveBeenCalledTimes(3));
      await waitFor(() => expect(result.current.isLoading).toBe(false));
      expect(result.current.engineDataStatus).toBe("current");
      expect(result.current.stats.totalVolumeSubunits).toBe(80_000);
    },
  );

  it("clears old-creator closure and ignores a late old-creator response", async () => {
    useSettingsStore.setState({ nostrSignerMode: "nsec", nsecSecret: "11".repeat(32) });
    await seedCreatorMarkets({
      markets: [
        {
          conditionId: CONDITION_A,
          title: "Scoped market",
          thumbnailUrl: null,
          createdAt: "2026-04-10T00:00:00.000Z",
          creatorFeePercent: 0,
          baseAsset: "sat",
          divisibility: 1_000,
        },
      ],
    });
    const closed = {
      conditionId: CONDITION_A,
      totalVolumeSubunits: 75_000,
      createdAt: "2026-04-10T00:00:00.000Z",
      state: "closed",
    };
    mockFetchCreatorMarkets.mockResolvedValueOnce({ pubkey: FAKE_PUBKEY, markets: [closed] });
    mockLoadMarketCatalogue.mockResolvedValue(verifiedOutcome(CONDITION_A));
    const { result } = renderHook(() => useCreatorDashboardState());
    await waitFor(() => expect(result.current.markets[0].status).toBe("resolved"));
    let finishOld!: (response: unknown) => void;
    mockFetchCreatorMarkets.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishOld = resolve;
        }),
    );
    act(() => result.current.refresh());
    await waitFor(() => expect(mockFetchCreatorMarkets).toHaveBeenCalledTimes(2));
    const nextPubkey = "b".repeat(64);
    mockResolveCreatorPubkey.mockReturnValue(nextPubkey);
    mockFetchCreatorMarkets.mockResolvedValueOnce({ pubkey: nextPubkey, markets: [] });
    act(() => useSettingsStore.setState({ nsecSecret: "22".repeat(32) }));
    await waitFor(() => expect(mockFetchCreatorMarkets).toHaveBeenCalledWith(nextPubkey));
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    await act(async () => finishOld({ pubkey: FAKE_PUBKEY, markets: [closed] }));
    expect(result.current.markets[0]).toMatchObject({
      status: "unknown",
      volume: 0,
      engineDataStatus: "unavailable",
    });
    expect(result.current.stats.resolvedMarketsCount).toBe(0);
    mockResolveCreatorPubkey.mockReturnValue(null);
    act(() => useSettingsStore.setState({ nostrSignerMode: "none" }));
    expect(result.current.pubkey).toBeNull();
    expect(result.current.error).toBeNull();
  });

  it("does not treat a local attestation as engine lifecycle or volume", async () => {
    useSettingsStore.setState({ nostrSignerMode: "nsec", nsecSecret: "11".repeat(32) });
    await seedCreatorMarkets({
      markets: [
        {
          conditionId: CONDITION_A,
          title: "Relay market",
          thumbnailUrl: null,
          createdAt: "2026-04-10T00:00:00.000Z",
          creatorFeePercent: 0,
          baseAsset: "sat",
          divisibility: 1_000,
          oracle: {
            type: "self",
            eventId: "oracle",
            outcomes: ["Yes", "No"],
            attestedOutcome: "Yes",
            attestationHex: "signed",
          },
        },
      ],
    });
    mockFetchCreatorMarkets.mockResolvedValue({ pubkey: FAKE_PUBKEY, markets: [] });
    const { result } = renderHook(() => useCreatorDashboardState());
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.markets[0]).toMatchObject({
      status: "unknown",
      engineDataStatus: "unavailable",
    });
    expect(result.current.stats).toMatchObject({
      activeMarketsCount: 0,
      resolvedMarketsCount: 0,
      totalVolumeSubunits: 0,
    });
  });
});

it("shows restored authority with absent economic facts without fabricating paid creation", async () => {
  await useCreatorMarketsStore.getState().retainImportedOracleMetadata(creatorOracleMetadata);
  await useCreatorMarketsStore
    .getState()
    .markOracleImportComplete(creatorOracleMetadata.binding.conditionId);
  const { result } = renderHook(() => useCreatorDashboardState());
  expect(result.current.markets).toHaveLength(1);
  expect(result.current.markets[0]).toMatchObject({
    id: creatorOracleMetadata.binding.conditionId,
    oracleOwnerKind: "imported",
    status: "unknown",
    engineDataStatus: "unavailable",
    volume: null,
    createdDate: null,
    creatorFeesEarned: null,
    creatorFeePercent: null,
  });
  expect(useCreatorMarketsStore.getState().markets).toHaveLength(0);
  expect(result.current.stats.activeMarketsCount).toBe(0);
  expect(result.current.engineDataStatus).toBe("unavailable");
});

it.each(["current", "stale", "unavailable"] as const)(
  "keeps imported unknown facts separate from %s paid aggregate freshness",
  async (freshness) => {
    useSettingsStore.setState({ nostrSignerMode: "nsec", nsecSecret: "11".repeat(32) });
    const local = {
      conditionId: CONDITION_A,
      title: "Paid market",
      thumbnailUrl: null,
      createdAt: "2026-04-10T00:00:00.000Z",
      creatorFeePercent: 0,
      baseAsset: "sat" as const,
      divisibility: 1_000 as const,
    };
    await seedCreatorMarkets({ markets: [local] });
    await useCreatorMarketsStore.getState().retainImportedOracleMetadata(creatorOracleMetadata);
    await useCreatorMarketsStore
      .getState()
      .markOracleImportComplete(creatorOracleMetadata.binding.conditionId);
    mockFetchCreatorMarkets.mockResolvedValueOnce({
      pubkey: FAKE_PUBKEY,
      markets:
        freshness === "unavailable"
          ? []
          : [
              {
                conditionId: CONDITION_A,
                totalVolumeSubunits: 10_000,
                createdAt: local.createdAt,
                state: "open",
              },
            ],
    });
    const { result } = renderHook(() => useCreatorDashboardState());
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    if (freshness === "stale") {
      mockFetchCreatorMarkets.mockRejectedValueOnce(new Error("offline"));
      act(() => result.current.refresh());
      await waitFor(() => expect(mockFetchCreatorMarkets).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(result.current.isLoading).toBe(false));
    }
    expect(result.current.engineDataStatus).toBe(freshness);
    expect(result.current.stats.totalVolumeSubunits).toBe(freshness === "unavailable" ? 0 : 10_000);
    expect(
      result.current.markets.find((market) => market.id === CONDITION_A)?.engineDataStatus,
    ).toBe(freshness);
    expect(
      result.current.markets.find((market) => market.oracleOwnerKind === "imported"),
    ).toMatchObject({
      status: "unknown",
      engineDataStatus: "unavailable",
      volume: null,
      creatorFeesEarned: null,
      creatorFeePercent: null,
      createdDate: null,
    });
    expect(useCreatorMarketsStore.getState().markets).toHaveLength(1);
  },
);
