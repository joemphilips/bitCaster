import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AssetMonitoringAssetsResponse,
  AssetMonitoringHistoryResponse,
  AssetMonitoringPortfolioResponse,
} from "@bitcaster/client-sdk/assetMonitoring";
import { computeAssetMonitoringOutcomeUniverseDigest } from "@bitcaster/client-sdk/assetMonitoring";
import { EngineClientError, PortfolioReadBudget } from "@bitcaster/client-sdk/engineClient";
import {
  portfolioInvalidatedEvent,
  publishPortfolioInvalidation,
} from "@/lib/portfolioInvalidation";
import type { ActivityItem, Fund, Position } from "@/types/portfolio";

const mocks = vi.hoisted(() => ({
  getPortfolio: vi.fn(),
  getAssetMonitoringAssets: vi.fn(),
  // A range history read that no test controls stays pending.
  getAssetMonitoringHistory: vi.fn(
    (): Promise<AssetMonitoringHistoryResponse> => new Promise(() => {}),
  ),
  portfolioObservers: [] as Array<{
    onRefresh: () => void;
    onResync?: (token: string) => void;
    conditionSets: string[][];
    disposeCalls: number;
  }>,
  readCustody: vi.fn(),
  activeScopeId: "custody:wallet:" + "a".repeat(64),
  activations: new Map<string, { scopeId: string; epoch: number }>(),
  localQueries: [] as (() => Promise<unknown>)[],
  localQueryDependencies: [] as unknown[][],
  positionSnapshot: null as null | {
    positions: Position[];
    marketCatalogue: Map<string, unknown>;
    catalogueConditionIds: ReadonlySet<string>;
  },
  activityItems: [] as ActivityItem[],
  liveQueryCalls: 0,
  localFundsState: "available" as "available" | "null" | "undefined",
  walletMnemonic: "test mnemonic",
  signerRevision: 0,
  // The portfolio read is signed, so most cases run with a connected signer.
  connectionStatus: "connected" as "connected" | "connecting" | "disconnected",
  profile: null as import("@/types/settings").NostrProfile | null,
}));

const monitoredConditionId = "b".repeat(64);
const rootParentConditionId = "0".repeat(64);
const activeWalletId = "a".repeat(64);

const localPosition: Position = {
  id: "local-position",
  marketId: "condition-local-YES",
  marketTitle: "Local condition",
  marketImageUrl: "",
  side: "yes",
  baseAsset: "sat",
  divisibility: 1_000,
  shares: 1,
  currentValueMsat: 4_000,
  status: "active",
  isWinner: false,
  isLoser: false,
  isPending: false,
  acquiredDate: "",
  mintUrl: "https://mint.example",
};

const localFund: Fund = {
  id: "local-fund",
  unit: "sats",
  amount: 2_000,
  mintUrl: "https://mint.example",
};

// Where each mocked local read began. The recovery status is not under test here.
const localReadStart = {
  scopeId: "custody:wallet:" + "a".repeat(64),
  tag: { activation: { scopeId: "custody:wallet:" + "a".repeat(64), epoch: 1 }, mintSetTag: "[]" },
  afterPassSeq: 0,
};

vi.mock("dexie-react-hooks", () => ({
  useLiveQuery: vi.fn((query: () => Promise<unknown>, dependencies: unknown[] = []) => {
    if (query.name === "readDerivedActivity") return null;
    mocks.localQueries.push(query);
    mocks.localQueryDependencies.push(dependencies);
    mocks.liveQueryCalls += 1;
    return mocks.liveQueryCalls % 2 === 1
      ? {
          ...localReadStart,
          ...(mocks.positionSnapshot ?? {
            positions: [localPosition],
            marketCatalogue: new Map(),
            catalogueConditionIds: new Set(),
          }),
        }
      : mocks.localFundsState === "null"
        ? { ...localReadStart, funds: null }
        : mocks.localFundsState === "undefined"
          ? undefined
          : { ...localReadStart, funds: [localFund] };
  }),
}));

vi.mock("@/stores/proof-db", () => ({ getProofs: vi.fn(), isCtfProof: vi.fn() }));
vi.mock("@/stores/portfolio-custody", () => ({
  readCanonicalPortfolioCustody: mocks.readCustody,
}));
vi.mock("@/stores/wallet", () => ({
  useWalletStore: (selector: (state: object) => unknown) =>
    selector({ setupComplete: true, mnemonic: mocks.walletMnemonic, mints: [] }),
}));
vi.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (state: object) => unknown) =>
    selector({ nostrProfile: mocks.profile, signerConnectionStatus: mocks.connectionStatus }),
}));
vi.mock("@/stores/activity-log", () => ({
  useActivityLogStore: (selector: (state: object) => unknown) =>
    selector({ items: mocks.activityItems }),
}));
vi.mock("@/lib/browserWalletProfile", () => ({
  browserWalletIdFromMnemonic: () =>
    mocks.walletMnemonic === "test mnemonic" ? activeWalletId : "c".repeat(64),
  browserWalletScopeIdFromMnemonic: (mnemonic: string) =>
    "custody:wallet:" + (mnemonic === "test mnemonic" ? "a" : "c").repeat(64),
  activeBrowserWalletScopeId: () => mocks.activeScopeId,
  // One stable activation of each scope. The tag of a holdings read needs it.
  activeBrowserWalletActivation: () => {
    const activation = mocks.activations.get(mocks.activeScopeId) ?? {
      scopeId: mocks.activeScopeId,
      epoch: mocks.activations.size + 1,
    };
    mocks.activations.set(mocks.activeScopeId, activation);
    return activation;
  },
  subscribeBrowserWalletActivation: () => () => {},
}));
vi.mock("@/lib/nostr", () => ({
  getNostrSignerRevision: () => mocks.signerRevision,
  subscribeToNostrSignerRevision: () => () => {},
}));
vi.mock("@/lib/markets", () => ({
  createAuthenticatedBrowserEngineClient: () => ({
    getPortfolio: mocks.getPortfolio,
    getAssetMonitoringAssets: mocks.getAssetMonitoringAssets,
    getAssetMonitoringHistory: mocks.getAssetMonitoringHistory,
  }),
}));
vi.mock("@/lib/marketHub", () => ({
  observePortfolioValuations: (onRefresh: () => void, onResync?: (token: string) => void) => {
    const observer = {
      onRefresh,
      onResync,
      conditionSets: [] as string[][],
      disposeCalls: 0,
    };
    mocks.portfolioObservers.push(observer);
    return {
      replaceConditionIds: async (conditionIds: readonly string[]) => {
        observer.conditionSets.push([...conditionIds]);
      },
      dispose: () => {
        observer.disposeCalls += 1;
      },
    };
  },
}));

import {
  appendMonitoringAssets,
  canonicalMonitoringAssetIdentity,
  enrichPositionWithCatalogue,
  mapMonitoringPortfolio,
  mergeMonitoringPositions,
  portfolioReadBudget,
  usePortfolioState,
} from "../usePortfolioState";
import type { MarketCatalogueEntry } from "@/lib/markets";

function portfolioResponse(
  timeframe: "1D" | "1W" | "1M" | "ALL" = "ALL",
): AssetMonitoringPortfolioResponse {
  return {
    summary: {
      collateralUnit: "msat",
      availableValueMsat: 7_000,
      pendingOutgoingValueMsat: 0,
      estimatedTotalValueMsat: 12_000,
      unvaluedAssetCount: 1,
      unvaluedAvailableSubunits: 4_000,
      unvaluedPendingOutgoingSubunits: 0,
      valuationRevision: "revision-1",
      stale: true,
      incomplete: false,
      building: true,
    },
    assets: {
      assets: [
        {
          asset: {
            kind: "collateral",
            canonicalMintUrl: "https://mint.example",
            cashuUnit: "msat",
            displayBaseAsset: "sat",
          },
          availableSubunits: 7_000,
          pendingOutgoingSubunits: 0,
          availableValueMsat: 7_000,
          pendingOutgoingValueMsat: 0,
          estimatedValueMsat: 7_000,
          valuationStatus: "valued",
          recoveryHint: null,
        },
        {
          asset: {
            kind: "conditional",
            canonicalMintUrl: "https://mint.example",
            cashuUnit: "msat",
            displayBaseAsset: "sat",
            conditionId: monitoredConditionId,
            parentConditionId: rootParentConditionId,
            outcomeUniverseDigest: "a".repeat(64),
            internalOutcomeSetId: "YES",
          },
          availableSubunits: 5_000,
          pendingOutgoingSubunits: 0,
          estimatedValueMsat: 5_000,
          valuationStatus: "valued",
          recoveryHint: null,
        },
      ],
      valuationRevision: "revision-1",
      stale: false,
      incomplete: true,
      building: false,
    },
    history: {
      timeframe,
      points: [{ asOf: "2026-08-09T00:00:00.000Z", estimatedTotalValueMsat: 12_000 }],
      valuationRevision: "revision-1",
      stale: false,
      incomplete: false,
      building: false,
    },
  };
}

function completePortfolioResponse(
  timeframe: "1D" | "1W" | "1M" | "ALL" = "ALL",
  estimatedTotalValueMsat = 15_000,
): AssetMonitoringPortfolioResponse {
  const response = portfolioResponse(timeframe);
  Object.assign(response.summary, {
    estimatedTotalValueMsat,
    unvaluedAssetCount: 0,
    unvaluedAvailableSubunits: 0,
    stale: false,
    incomplete: false,
    building: false,
  });
  Object.assign(response.assets, {
    stale: false,
    incomplete: false,
    building: false,
  });
  Object.assign(response.history, {
    stale: false,
    incomplete: false,
    building: false,
    points: [{ asOf: "2026-08-09T00:00:00.000Z", estimatedTotalValueMsat }],
  });
  return response;
}

function buildingUnvaluedPortfolioResponse(): AssetMonitoringPortfolioResponse {
  const response = completePortfolioResponse();
  Object.assign(response.summary, {
    estimatedTotalValueMsat: null,
    unvaluedAssetCount: 1,
    unvaluedAvailableSubunits: 5_000,
    stale: true,
    building: true,
  });
  response.assets.assets[1] = {
    ...response.assets.assets[1]!,
    estimatedValueMsat: null,
    valuationStatus: "unvalued",
  };
  return response;
}

function deferred<T>() {
  let resolve: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve: resolve! };
}

function firstPage(cursor = "cursor-1"): AssetMonitoringPortfolioResponse {
  const response = portfolioResponse();
  return { ...response, assets: { ...response.assets, nextCursor: cursor } };
}

function nextPage(
  asset: AssetMonitoringAssetsResponse["assets"][number],
  nextCursor: string | null = null,
): AssetMonitoringAssetsResponse {
  return {
    assets: [asset],
    nextCursor,
    valuationRevision: "revision-1",
    stale: false,
    incomplete: false,
    building: false,
  };
}

function conditionalAsset(outcome: string): AssetMonitoringAssetsResponse["assets"][number] {
  return {
    asset: {
      kind: "conditional",
      canonicalMintUrl: "https://mint.example",
      cashuUnit: "msat",
      displayBaseAsset: "sat",
      conditionId: `${outcome[0] ?? "x"}`.repeat(64),
      parentConditionId: rootParentConditionId,
      outcomeUniverseDigest: "a".repeat(64),
      internalOutcomeSetId: outcome,
    },
    availableSubunits: 2_000,
    pendingOutgoingSubunits: 0,
    estimatedValueMsat: 2_000,
    valuationStatus: "valued",
    recoveryHint: null,
  };
}

function conditionalAssetForCondition(
  conditionId: string,
): AssetMonitoringAssetsResponse["assets"][number] {
  const asset = conditionalAsset("YES");
  if (asset.asset.kind !== "conditional") throw new Error("fixture must be conditional");
  return {
    ...asset,
    asset: { ...asset.asset, conditionId },
  };
}

function portfolioWithConditionalConditions(
  conditionIds: readonly string[],
  nextCursor: string | null,
): AssetMonitoringPortfolioResponse {
  const response = completePortfolioResponse();
  response.assets.assets = conditionIds.map(conditionalAssetForCondition);
  response.assets.nextCursor = nextCursor;
  response.summary.unvaluedAssetCount = 0;
  response.summary.estimatedTotalValueMsat = conditionIds.length * 2_000;
  response.assets.incomplete = nextCursor !== null;
  return response;
}

function conditionIdFor(index: number): string {
  return BigInt(index + 1)
    .toString(16)
    .padStart(64, "0");
}

function canonicalConditionalCustody(
  conditionId: string,
  outcomeCollection = "YES",
  selectability: "selectable" | "verified-losing" | "retained-unverified" = "selectable",
) {
  return {
    normalizedMint: "https://mint.example",
    assetKind: "conditional",
    conditionId,
    outcomeCollection,
    baseAsset: "sat",
    unit: "msat",
    amount: 1_000,
    receivedAtMs: 10,
    selectability,
    claimRecoveryPending: false,
  };
}

function stubCatalogue({
  failedBatchStart,
  closedConditionId,
  outcomes = ["NO", "YES"],
}: {
  failedBatchStart?: string;
  closedConditionId: string;
  outcomes?: string[];
}) {
  const requests: Array<{
    conditionIds: string[];
    state: string | null;
    pageSize: string | null;
  }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const search = new URL(String(input), "http://localhost").searchParams;
      const requestedIds = search.get("ids")?.split(",") ?? [];
      requests.push({
        conditionIds: requestedIds,
        state: search.get("state"),
        pageSize: search.get("page_size"),
      });
      if (requestedIds[0] === failedBatchStart) return new Response(null, { status: 503 });
      return new Response(
        JSON.stringify({
          markets: requestedIds.map((conditionId) => ({
            conditionId,
            outcomes,
            divisibility: 1_000,
            state: conditionId === closedConditionId ? "closed" : "open",
            finalOutcome: conditionId === closedConditionId ? "YES" : null,
          })),
        }),
        { status: 200 },
      );
    }),
  );
  return requests;
}

interface PortfolioPositionSnapshot {
  positions: Position[];
  marketCatalogue: Map<string, MarketCatalogueEntry>;
  catalogueConditionIds: ReadonlySet<string>;
}

async function localPositionSnapshotAfterMonitoringFailure(): Promise<PortfolioPositionSnapshot> {
  mocks.getPortfolio.mockRejectedValue(new Error("signer unavailable"));
  const { result } = renderHook(() => usePortfolioState());
  await waitFor(() => expect(result.current.monitoring.error).toBe("unavailable"));
  return (await mocks.localQueries.at(-2)!()) as PortfolioPositionSnapshot;
}

async function localPositionsAfterMonitoringFailure(): Promise<Position[]> {
  return (await localPositionSnapshotAfterMonitoringFailure()).positions;
}

function conditionalMonitoringAsset(
  conditionId: string,
): AssetMonitoringAssetsResponse["assets"][number] {
  const asset = conditionalAsset("YES");
  if (asset.asset.kind !== "conditional") throw new Error("fixture must be conditional");
  return {
    ...asset,
    estimatedValueMsat: 700,
    asset: {
      ...asset.asset,
      conditionId,
      outcomeUniverseDigest: computeAssetMonitoringOutcomeUniverseDigest(["NO", "YES"]),
    },
  };
}

function rateLimitedPortfolioRead(retryAfterSeconds: number | undefined): EngineClientError {
  return new EngineClientError(
    429,
    '{"limitCode":"asset-monitoring-history-rate-window"}',
    undefined,
    "Retry after the current rate-limit window.",
    retryAfterSeconds,
  );
}

/** Advances fake time in small steps, so that each started read sees its own time. */
async function advanceInSteps(totalMs: number, stepMs = 100): Promise<void> {
  for (let elapsedMs = 0; elapsedMs < totalMs; elapsedMs += stepMs) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(stepMs);
    });
  }
}

/** The engine admits 12 Portfolio reads per caller in each one-minute window. */
const engineReadsPerMinute = 12;

function maximumReadsInAnyMinute(readAtMs: readonly number[]): number {
  return Math.max(
    0,
    ...readAtMs.map((start) => readAtMs.filter((at) => at >= start && at < start + 60_000).length),
  );
}

type RealisticWalletEvent =
  | { atMs: number; kind: "report"; totalMsat: number }
  | { atMs: number; kind: "settlement" }
  | { atMs: number; kind: "price" };

/**
 * One minute on the Portfolio page: open it, a deposit completes, a buy
 * settles and a sell settles. Each wallet change sends an accepted report, a
 * trade also sends a settlement notice and a price notice. The fake
 * projection answers after 200 ms and builds for 2 s after each report.
 */
const realisticWalletMinute: readonly RealisticWalletEvent[] = [
  { atMs: 400, kind: "report", totalMsat: 15_000 },
  { atMs: 10_000, kind: "report", totalMsat: 20_000 },
  { atMs: 25_000, kind: "report", totalMsat: 20_000 },
  { atMs: 27_000, kind: "settlement" },
  { atMs: 27_400, kind: "report", totalMsat: 23_000 },
  { atMs: 27_500, kind: "price" },
  { atMs: 40_000, kind: "report", totalMsat: 23_000 },
  { atMs: 42_000, kind: "settlement" },
  { atMs: 42_400, kind: "report", totalMsat: 21_000 },
  { atMs: 42_500, kind: "price" },
];

async function driveRealisticWalletMinute(
  untilMs: number,
): Promise<{ readAtMs: number[]; result: { current: ReturnType<typeof usePortfolioState> } }> {
  const startedAt = Date.now();
  const readAtMs: number[] = [];
  let reportAtMs = Number.NEGATIVE_INFINITY;
  let projectedTotalMsat = 15_000;
  mocks.getPortfolio.mockImplementation(async () => {
    const atMs = Date.now() - startedAt;
    readAtMs.push(atMs);
    const building = atMs - reportAtMs < 2_000;
    const totalMsat = projectedTotalMsat;
    await new Promise((resolve) => setTimeout(resolve, 200));
    return building
      ? buildingUnvaluedPortfolioResponse()
      : completePortfolioResponse("ALL", totalMsat);
  });
  const { result } = renderHook(() => usePortfolioState());
  const pending = [...realisticWalletMinute];
  for (let nowMs = 0; nowMs < untilMs; nowMs += 100) {
    while (pending[0] !== undefined && pending[0].atMs <= nowMs) {
      const event = pending.shift()!;
      act(() => {
        switch (event.kind) {
          case "report":
            reportAtMs = event.atMs;
            projectedTotalMsat = event.totalMsat;
            publishPortfolioInvalidation({ walletId: activeWalletId });
            return;
          case "settlement":
            publishPortfolioInvalidation({ walletId: activeWalletId });
            return;
          case "price":
            mocks.portfolioObservers[0]?.onRefresh();
            return;
          default:
            throw new Error(`Unhandled wallet event: ${String(event satisfies never)}`);
        }
      });
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
  }
  return { readAtMs, result };
}

describe("usePortfolioState monitoring facade", () => {
  it("drops a cashed-out row immediately through stale monitoring and keeps a new holding", async () => {
    const response = completePortfolioResponse();
    mocks.getPortfolio.mockResolvedValue(response);
    const winner: Position = {
      ...localPosition,
      marketId: `${monitoredConditionId}-YES`,
      monitoringAssetIdentity: canonicalMonitoringAssetIdentity(response.assets.assets[1]!.asset),
      status: "closed",
      isWinner: true,
      canClaimPayout: true,
    };
    const snapshot = {
      positions: [winner],
      marketCatalogue: new Map(),
      catalogueConditionIds: new Set<string>(),
    };
    mocks.positionSnapshot = snapshot;
    const { result, rerender } = renderHook(() => usePortfolioState());
    await waitFor(() => expect(result.current.stats.totalValueKnown).toBe(true));
    expect(result.current.positions.map((p) => p.status)).toEqual(["closed"]);
    const finish = result.current.recordCashOut;
    mocks.positionSnapshot = {
      ...snapshot,
      positions: [{ ...winner, claimRecoveryPending: true }],
    };
    rerender();
    act(() => finish(winner.id));
    expect(result.current.positions).toEqual([]);
    expect(result.current.stats.predictionsCount).toBe(0);
    mocks.positionSnapshot = { ...snapshot, positions: [] };
    rerender();
    expect(result.current.positions).toEqual([]);
    mocks.positionSnapshot = { ...snapshot, positions: [{ ...winner, shares: 2 }] };
    rerender();
    expect(result.current.positions.map((p) => p.shares)).toEqual([2]);
    expect(result.current.stats.predictionsCount).toBe(1);
  });

  it("shows profile metadata only for a runtime-authorized signer and keeps the description", async () => {
    mocks.getPortfolio.mockResolvedValue(completePortfolioResponse());
    mocks.profile = {
      pubkey: "a".repeat(64),
      displayName: "Researcher",
      avatar: "https://example.test/avatar.png",
      bio: "Independent research",
      nip05: "",
      nip05verified: false,
    };
    mocks.connectionStatus = "disconnected";
    const view = renderHook(() => usePortfolioState());
    expect(view.result.current.profile.displayName).toBe("");
    mocks.connectionStatus = "connecting";
    view.rerender();
    expect(view.result.current.profile.displayName).toBe("");
    mocks.connectionStatus = "connected";
    view.rerender();
    expect(view.result.current.profile).toEqual({
      displayName: "Researcher",
      avatarUrl: "https://example.test/avatar.png",
      bio: "Independent research",
    });
    mocks.connectionStatus = "disconnected";
    view.rerender();
    expect(view.result.current.profile.displayName).toBe("");
  });

  afterEach(() => {
    Object.assign(portfolioReadBudget, new PortfolioReadBudget());
    mocks.connectionStatus = "connected";
    mocks.profile = null;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    mocks.getPortfolio.mockReset();
    mocks.getAssetMonitoringAssets.mockReset();
    mocks.getAssetMonitoringHistory.mockReset();
    mocks.readCustody.mockReset();
    mocks.activeScopeId = "custody:wallet:" + "a".repeat(64);
    mocks.portfolioObservers.length = 0;
    mocks.localQueries.length = 0;
    mocks.localQueryDependencies.length = 0;
    mocks.positionSnapshot = null;
    mocks.activityItems.length = 0;
    mocks.liveQueryCalls = 0;
    mocks.localFundsState = "available";
    mocks.walletMnemonic = "test mnemonic";
    mocks.signerRevision = 0;
  });

  it("repairs explicit portfolio loss after a failed read without another notification", async () => {
    vi.useFakeTimers();
    try {
      mocks.getPortfolio.mockResolvedValue(completePortfolioResponse());
      const view = renderHook(() => usePortfolioState());
      await act(async () => {});
      expect(mocks.getPortfolio).toHaveBeenCalledTimes(1);
      expect(mocks.portfolioObservers[0].conditionSets.length).toBeGreaterThan(0);
      mocks.getPortfolio
        .mockRejectedValueOnce(new Error("unavailable"))
        .mockResolvedValueOnce(completePortfolioResponse("ALL", 12_000));
      act(() => mocks.portfolioObservers[0].onResync!("a".repeat(32)));
      await advanceInSteps(1_000);
      expect(mocks.getPortfolio).toHaveBeenCalledTimes(2);

      // The repair retry is the third read, so it waits for a read permit.
      await advanceInSteps(15_000);
      expect(mocks.getPortfolio).toHaveBeenCalledTimes(3);
      expect(mocks.getPortfolio.mock.calls.at(-1)?.[0].walletId).toBe(activeWalletId);
      expect(view.result.current.stats.totalValueMsat).toBe(12_000);
      view.unmount();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("does not clear explicit repair after a building response", async () => {
    vi.useFakeTimers();
    try {
      mocks.getPortfolio.mockResolvedValue(completePortfolioResponse());
      const view = renderHook(() => usePortfolioState());
      await act(async () => {});
      expect(mocks.getPortfolio).toHaveBeenCalledTimes(1);
      mocks.getPortfolio
        .mockResolvedValueOnce(buildingUnvaluedPortfolioResponse())
        .mockResolvedValueOnce(completePortfolioResponse("ALL", 12_000));
      act(() => mocks.portfolioObservers[0].onResync!("b".repeat(32)));
      await advanceInSteps(16_000);

      expect(mocks.getPortfolio).toHaveBeenCalledTimes(3);
      expect(view.result.current.stats.totalValueMsat).toBe(12_000);
      view.unmount();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("shows the latest building response and waits for a notice after it", async () => {
    vi.useFakeTimers();
    const pending = deferred<AssetMonitoringPortfolioResponse>();
    mocks.getPortfolio
      .mockResolvedValueOnce(completePortfolioResponse())
      .mockReturnValueOnce(pending.promise)
      .mockRejectedValueOnce(new Error("unavailable"));
    const { result } = renderHook(() => usePortfolioState());
    await act(async () => {});

    act(() => publishPortfolioInvalidation({ walletId: activeWalletId }));
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(result.current.stats.totalValueMsat).toBe(15_000);
    expect(result.current.stats.totalValueKnown).toBe(true);
    await act(async () => pending.resolve(buildingUnvaluedPortfolioResponse()));
    expect(result.current.stats.totalValueKnown).toBe(false);
    expect(result.current.plChartData.ALL).toEqual([]);
    expect(result.current.stats.totalValueLoading).toBe(false);
    expect(result.current.monitoring).toMatchObject({ stale: true, building: true });
    expect(
      result.current.positions.filter((position) => position.id.startsWith("monitoring:")),
    ).toHaveLength(1);
    expect(result.current.positions.every((position) => position.canClaimPayout !== true)).toBe(
      true,
    );
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(mocks.getPortfolio).toHaveBeenCalledTimes(2);
    await act(async () => mocks.portfolioObservers[0].onRefresh());
    expect(result.current.monitoring.error).toBe("unavailable");
    expect(result.current.stats.totalValueKnown).toBe(false);
  });

  it("does not retain an unavailable initial estimate", async () => {
    mocks.localFundsState = "undefined";
    mocks.getPortfolio.mockRejectedValue(new Error("unavailable"));
    const { result } = renderHook(() => usePortfolioState());
    await waitFor(() => expect(result.current.monitoring.error).toBe("unavailable"));
    expect(result.current.monitoring.retainingDisplay).toBe(false);
    expect(result.current.stats.totalValueKnown).toBe(false);
    expect(result.current.plChartData.ALL).toHaveLength(0);
  });

  it("shows the latest estimate during claim recovery without retaining custody actions", async () => {
    mocks.getPortfolio.mockResolvedValue(completePortfolioResponse());
    const { result, rerender } = renderHook(() => usePortfolioState());
    await waitFor(() => expect(result.current.stats.totalValueKnown).toBe(true));
    mocks.positionSnapshot = {
      positions: [{ ...localPosition, claimRecoveryPending: true, canClaimPayout: true }],
      marketCatalogue: new Map(),
      catalogueConditionIds: new Set(),
    };
    mocks.localFundsState = "undefined";
    rerender();
    expect(result.current.stats.totalValueMsat).toBe(15_000);
    expect(result.current.stats.totalValueLoading).toBe(false);
    expect(result.current.stats.positionsValueLoading).toBe(false);
    expect(result.current.monitoring.retainingDisplay).toBe(false);
    expect(result.current.monitoring.stale).toBe(false);
    mocks.positionSnapshot = {
      positions: [],
      marketCatalogue: new Map(),
      catalogueConditionIds: new Set(),
    };
    rerender();
    expect(result.current.positions.every((position) => position.canClaimPayout !== true)).toBe(
      true,
    );
  });

  it.each(["wallet", "account"] as const)(
    "clears retained values on %s scope change and rejects the previous response",
    async (scope) => {
      vi.useFakeTimers();
      const old = deferred<AssetMonitoringPortfolioResponse>();
      const next = deferred<AssetMonitoringPortfolioResponse>();
      mocks.getPortfolio
        .mockResolvedValueOnce(completePortfolioResponse())
        .mockReturnValueOnce(old.promise)
        .mockReturnValueOnce(next.promise);
      const { result, rerender } = renderHook(() => usePortfolioState());
      await act(async () => {});
      act(() => publishPortfolioInvalidation({ walletId: activeWalletId }));
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      if (scope === "wallet") {
        mocks.walletMnemonic = "another mnemonic";
        mocks.activeScopeId = "custody:wallet:" + "c".repeat(64);
      } else mocks.signerRevision += 1;
      rerender();
      expect(result.current.stats.totalValueMsat).not.toBe(15_000);
      expect(result.current.plChartData.ALL).toHaveLength(0);
      if (scope === "wallet") {
        expect(result.current.positions).toHaveLength(0);
        expect(result.current.funds).toHaveLength(0);
        expect(result.current.stats.totalValueKnown).toBe(false);
      }
      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      await act(async () => old.resolve(completePortfolioResponse("ALL", 99_000)));
      expect(result.current.stats.totalValueMsat).not.toBe(99_000);
      expect(mocks.getPortfolio).toHaveBeenCalledTimes(3);
      await act(async () => next.resolve(completePortfolioResponse("ALL", 23_000)));
      expect(result.current.stats.totalValueMsat).toBe(23_000);
    },
  );

  it.each(
    ["winner", "loser"].flatMap((outcome) => [
      { outcome, catalogueOutcomes: ["Alpha", "Beta"] },
      { outcome, catalogueOutcomes: ["Beta", "Alpha"] },
    ]),
  )(
    "merges canonical $outcome custody with catalogue order $catalogueOutcomes",
    async ({ outcome, catalogueOutcomes }) => {
      mocks.getPortfolio.mockRejectedValue(new Error("signer unavailable"));
      mocks.readCustody.mockResolvedValue([
        {
          normalizedMint: "https://mint.example",
          assetKind: "conditional",
          conditionId: monitoredConditionId,
          outcomeCollection: "Alpha",
          baseAsset: "sat",
          unit: "msat",
          amount: 1000,
          receivedAtMs: 10,
          selectability: outcome === "winner" ? "selectable" : "verified-losing",
          claimRecoveryPending: false,
        },
      ]);
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({
              markets: [
                {
                  conditionId: monitoredConditionId,
                  outcomes: catalogueOutcomes,
                  divisibility: 1000,
                  state: "closed",
                  finalOutcome: outcome === "winner" ? "Alpha" : "Beta",
                },
              ],
            }),
            { status: 200 },
          ),
        ),
      );
      const { result } = renderHook(() => usePortfolioState());
      await waitFor(() => expect(result.current.monitoring.error).toBe("unavailable"));
      const positions = ((await mocks.localQueries.at(-2)!()) as PortfolioPositionSnapshot)
        .positions;
      const monitoringIdentity = canonicalMonitoringAssetIdentity({
        kind: "conditional",
        canonicalMintUrl: "https://mint.example",
        cashuUnit: "msat",
        displayBaseAsset: "sat",
        conditionId: monitoredConditionId,
        parentConditionId: rootParentConditionId,
        outcomeUniverseDigest: computeAssetMonitoringOutcomeUniverseDigest(["Alpha", "Beta"]),
        internalOutcomeSetId: "Alpha",
      });
      const remote = {
        ...localPosition,
        monitoringAssetIdentity: monitoringIdentity,
        currentValueMsat: 700,
      };
      expect(fetch).toHaveBeenCalled();
      expect(positions[0]?.monitoringAssetIdentity).toBe(monitoringIdentity);
      const merged = mergeMonitoringPositions([remote], positions);
      expect(merged).toHaveLength(1);
      expect(merged[0]).toMatchObject({
        status: "closed",
        canClaimPayout: outcome === "winner",
        canDiscard: outcome === "loser",
        currentValueMsat: 700,
      });
      expect(
        mergeMonitoringPositions(
          [{ ...remote, monitoringAssetIdentity: "another-universe" }],
          positions,
        ),
      ).toHaveLength(2);
    },
  );

  it.each(["verified-losing", "pending-removal"])(
    "keeps %s holdings separate by mint and shows their removal state",
    async (selectability) => {
      mocks.getPortfolio.mockReturnValue(new Promise(() => {}));
      const proof = {
        assetKind: "conditional",
        conditionId: monitoredConditionId,
        outcomeCollection: "Alpha",
        baseAsset: "sat",
        unit: "msat",
        amount: 1_000,
        receivedAtMs: 10,
        selectability,
        claimRecoveryPending: false,
      };
      mocks.readCustody.mockResolvedValue([
        { ...proof, normalizedMint: "https://mint-a.example" },
        { ...proof, normalizedMint: "https://mint-b.example", amount: 2_000 },
      ]);
      renderHook(() => usePortfolioState());

      const positions = ((await mocks.localQueries[0]!()) as PortfolioPositionSnapshot).positions;

      expect(mocks.readCustody).toHaveBeenCalledWith("custody:wallet:" + "a".repeat(64));
      expect(positions.map(({ mintUrl, outcomeLabel }) => ({ mintUrl, outcomeLabel }))).toEqual([
        { mintUrl: "https://mint-a.example", outcomeLabel: "Alpha" },
        { mintUrl: "https://mint-b.example", outcomeLabel: "Alpha" },
      ]);
      expect(new Set(positions.map(({ id }) => id)).size).toBe(2);
      expect(positions.map(({ removalPending }) => removalPending)).toEqual([
        selectability === "pending-removal",
        selectability === "pending-removal",
      ]);
      expect(
        positions.every(
          ({ status, isLoser, canClaimPayout }) =>
            status === "closed" && isLoser && canClaimPayout === false,
        ),
      ).toBe(true);
    },
  );

  it.each([false, true])(
    "keeps retained history non-actionable with engine available=%s",
    async (available) => {
      const conditionId = conditionIdFor(0);
      mocks.readCustody.mockResolvedValue([
        canonicalConditionalCustody(conditionId, "YES", "retained-unverified"),
      ]);
      if (available) stubCatalogue({ closedConditionId: conditionId });
      else vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
      const positions = await localPositionsAfterMonitoringFailure();
      expect(positions).toHaveLength(1);
      expect(positions[0]).toMatchObject({
        retainedUnverifiedAmountSubunits: 1000,
        canClaimPayout: false,
        canDiscard: false,
        canSell: false,
        isWinner: false,
        isLoser: false,
        valueKnown: false,
        currentValueMsat: 0,
      });
    },
  );

  it("keeps retained history non-actionable after successful monitoring valuation", async () => {
    const conditionId = conditionIdFor(0);
    mocks.readCustody.mockResolvedValue([
      canonicalConditionalCustody(conditionId, "YES", "retained-unverified"),
    ]);
    stubCatalogue({ closedConditionId: conditionId });
    const response = completePortfolioResponse();
    response.assets.assets = [conditionalMonitoringAsset(conditionId)];
    mocks.getPortfolio.mockResolvedValue(response);
    const { result, rerender } = renderHook(() => usePortfolioState());
    await waitFor(() => expect(result.current.positions[0]?.currentValueMsat).toBe(700));
    mocks.positionSnapshot = (await mocks.localQueries.at(-2)!()) as PortfolioPositionSnapshot;
    rerender();

    await waitFor(() => {
      expect(result.current.positions).toHaveLength(1);
      expect(result.current.positions[0]).toMatchObject({
        retainedUnverifiedAmountSubunits: 1000,
        canClaimPayout: false,
        canDiscard: false,
        canSell: false,
        isWinner: false,
        isLoser: false,
        valueKnown: true,
        currentValueMsat: 700,
      });
    });
    expect(result.current.monitoring.error).toBeNull();
  });

  it("keeps retained amounts separate from a claimable sibling position", async () => {
    const conditionId = conditionIdFor(0);
    mocks.readCustody.mockResolvedValue([
      canonicalConditionalCustody(conditionId, "YES", "retained-unverified"),
      canonicalConditionalCustody(conditionId),
    ]);
    stubCatalogue({ closedConditionId: conditionId });
    const positions = await localPositionsAfterMonitoringFailure();
    expect(positions).toHaveLength(1);
    expect(positions[0]).toMatchObject({
      retainedUnverifiedAmountSubunits: 1000,
      canClaimPayout: true,
      currentValueMsat: 1000,
    });
  });

  it("keeps unavailable canonical positions distinct from an empty wallet", async () => {
    mocks.getPortfolio.mockReturnValue(new Promise(() => {}));
    mocks.readCustody.mockResolvedValue(null);
    renderHook(() => usePortfolioState());

    // A null custody read is a failed read, not an empty position list.
    await expect(mocks.localQueries[0]!()).resolves.toMatchObject({ positions: null });
  });

  it.each([51, 101])(
    "loads all %i canonical conditions in distinct catalogue batches and keeps a later winner claimable",
    async (conditionCount) => {
      const conditionIds = Array.from({ length: conditionCount }, (_, index) =>
        conditionIdFor(index),
      );
      mocks.readCustody.mockResolvedValue([
        ...conditionIds.map((conditionId) => canonicalConditionalCustody(conditionId)),
        canonicalConditionalCustody(conditionIds[0]!, "NO"),
      ]);
      const requests = stubCatalogue({
        closedConditionId: conditionIds.at(-1)!,
      });

      const positions = await localPositionsAfterMonitoringFailure();

      expect(requests.map(({ conditionIds: ids }) => ids.length)).toEqual(
        conditionCount === 51 ? [50, 1] : [50, 50, 1],
      );
      expect(requests.flatMap(({ conditionIds: ids }) => ids)).toEqual(conditionIds);
      expect(
        requests.every(
          ({ conditionIds: ids, state, pageSize }) =>
            state === "All" && pageSize === `${ids.length}`,
        ),
      ).toBe(true);
      expect(positions).toHaveLength(conditionCount + 1);
      expect(
        positions.find((position) => position.marketId === `${conditionIds.at(-1)}-YES`),
      ).toMatchObject({
        status: "closed",
        isWinner: true,
        canClaimPayout: true,
      });
    },
  );

  it("finds the value of a collection that the mint lists in the order of the market", async () => {
    const conditionId = conditionIdFor(0);
    mocks.readCustody.mockResolvedValue([canonicalConditionalCustody(conditionId, "C|A")]);
    stubCatalogue({ closedConditionId: "", outcomes: ["C", "A", "B"] });

    const [position] = await localPositionsAfterMonitoringFailure();

    expect(position!.monitoringAssetIdentity).toBe(
      canonicalMonitoringAssetIdentity({
        kind: "conditional",
        canonicalMintUrl: "https://mint.example",
        cashuUnit: "msat",
        displayBaseAsset: "sat",
        conditionId,
        parentConditionId: rootParentConditionId,
        outcomeUniverseDigest: computeAssetMonitoringOutcomeUniverseDigest(["A", "B", "C"]),
        internalOutcomeSetId: "A|C",
      }),
    );
  });

  it("keeps canonical holdings and successful sibling enrichment when a middle catalogue batch fails", async () => {
    const conditionIds = Array.from({ length: 101 }, (_, index) => conditionIdFor(index));
    mocks.readCustody.mockResolvedValue(
      conditionIds.map((conditionId, index) =>
        canonicalConditionalCustody(
          conditionId,
          "YES",
          index === 50 ? "verified-losing" : "selectable",
        ),
      ),
    );
    const requests = stubCatalogue({
      failedBatchStart: conditionIds[50],
      closedConditionId: conditionIds.at(-1)!,
    });

    const positions = await localPositionsAfterMonitoringFailure();
    const positionFor = (index: number) =>
      positions.find((position) => position.marketId === `${conditionIds[index]}-YES`)!;
    const verifiedLoser = positionFor(50);
    const missingMetadata = positionFor(51);
    const earlySibling = positionFor(0);
    const laterWinner = positionFor(100);

    expect(requests.map(({ conditionIds: ids }) => ids.length)).toEqual([50, 50, 1]);
    expect(requests.map(({ conditionIds: ids }) => ids[0])).toEqual([
      conditionIds[0],
      conditionIds[50],
      conditionIds[100],
    ]);
    expect(positions).toHaveLength(101);
    expect(verifiedLoser).toMatchObject({
      status: "closed",
      isLoser: true,
      canDiscard: true,
      canClaimPayout: false,
    });
    expect(verifiedLoser.monitoringAssetIdentity).toBeUndefined();
    expect(missingMetadata).toMatchObject({
      status: "active",
      side: "Outcome",
      isWinner: false,
      isLoser: false,
      isPending: false,
      canDiscard: false,
      canClaimPayout: false,
    });
    expect(missingMetadata.monitoringAssetIdentity).toBeUndefined();
    expect(missingMetadata.outcomeColor).toBeUndefined();
    expect(earlySibling).toMatchObject({ divisibility: 1_000, shares: 1 });
    expect(earlySibling.monitoringAssetIdentity).toBeDefined();
    expect(laterWinner).toMatchObject({
      status: "closed",
      isWinner: true,
      canClaimPayout: true,
    });
    expect(laterWinner.monitoringAssetIdentity).toBeDefined();

    const expectedIdentity = canonicalMonitoringAssetIdentity({
      kind: "conditional",
      canonicalMintUrl: "https://mint.example",
      cashuUnit: "msat",
      displayBaseAsset: "sat",
      conditionId: conditionIds[100]!,
      parentConditionId: rootParentConditionId,
      outcomeUniverseDigest: computeAssetMonitoringOutcomeUniverseDigest(["NO", "YES"]),
      internalOutcomeSetId: "YES",
    });
    expect(laterWinner.monitoringAssetIdentity).toBe(expectedIdentity);
    const monitorResponse = portfolioResponse();
    const monitored = mapMonitoringPortfolio({
      ...monitorResponse,
      assets: {
        ...monitorResponse.assets,
        assets: [conditionalMonitoringAsset(conditionIds[100]!)],
      },
    }).positions;
    const merged = mergeMonitoringPositions(monitored, positions);

    expect(monitored[0]?.monitoringAssetIdentity).toBe(laterWinner.monitoringAssetIdentity);
    expect(merged.find((position) => position.id === laterWinner.id)).toMatchObject({
      canClaimPayout: true,
      currentValueMsat: 700,
    });
  });

  it("uses one portfolio request on first paint and no catalogue request", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");
    mocks.getPortfolio.mockResolvedValue(portfolioResponse());

    renderHook(() => usePortfolioState());

    await waitFor(() => expect(mocks.getPortfolio).toHaveBeenCalledTimes(1));
    expect(mocks.getPortfolio).toHaveBeenCalledWith(
      {
        walletId: activeWalletId,
        timeframe: "ALL",
        pageSize: 200,
      },
      expect.any(AbortSignal),
    );
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockRestore();
  });

  it("subscribes to only first-page conditions and marks appended rows outside that coverage", async () => {
    vi.useFakeTimers();
    try {
      const firstConditionIds = Array.from({ length: 200 }, (_, index) => conditionIdFor(index));
      const laterConditionIds = Array.from({ length: 10 }, (_, index) =>
        conditionIdFor(index + firstConditionIds.length),
      );
      mocks.getPortfolio.mockResolvedValue(
        portfolioWithConditionalConditions(firstConditionIds, "cursor-1"),
      );
      mocks.getAssetMonitoringAssets.mockResolvedValue({
        assets: laterConditionIds.map(conditionalAssetForCondition),
        nextCursor: null,
        valuationRevision: "revision-1",
        stale: false,
        incomplete: false,
        building: false,
      });
      const { result } = renderHook(() => usePortfolioState());
      const observer = mocks.portfolioObservers[0];

      await act(async () => {});
      expect(result.current.monitoring.incomplete).toBe(true);
      expect(result.current.monitoring.hasMoreAssets).toBe(true);
      expect(result.current.stats.totalValueMsat).toBe(400_000);
      expect(observer?.conditionSets).toEqual([[...firstConditionIds].sort()]);
      expect(observer?.conditionSets[0]).toHaveLength(200);

      act(() => result.current.loadMoreAssets());
      await act(async () => {});

      expect(result.current.monitoring.hasMoreAssets).toBe(false);
      expect(result.current.monitoring.liveUpdateCoverageLimited).toBe(true);
      expect(result.current.positions).toHaveLength(211);
      expect(observer?.conditionSets).toHaveLength(1);

      act(() => observer?.onRefresh());
      expect(mocks.getPortfolio).toHaveBeenCalledTimes(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(14_999);
      });
      expect(mocks.getPortfolio).toHaveBeenCalledTimes(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });

      expect(mocks.getPortfolio).toHaveBeenCalledTimes(2);
      expect(observer?.conditionSets).toHaveLength(1);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("batches local and paginated monitoring metadata by exact outcome identity", async () => {
    const localCondition = conditionIdFor(800);
    const firstMonitorCondition = conditionIdFor(801);
    const laterMonitorCondition = conditionIdFor(802);
    mocks.readCustody.mockResolvedValue([
      canonicalConditionalCustody(localCondition, "YES"),
      canonicalConditionalCustody(localCondition, "ALPHA|GAMMA"),
    ]);
    mocks.getPortfolio.mockResolvedValue(
      portfolioWithConditionalConditions([firstMonitorCondition], "cursor-1"),
    );
    mocks.getAssetMonitoringAssets.mockResolvedValue({
      assets: [conditionalAssetForCondition(laterMonitorCondition)],
      nextCursor: null,
      valuationRevision: "revision-1",
      stale: false,
      incomplete: false,
      building: false,
    });
    const catalogueRequests: string[][] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const ids =
          new URL(String(input), "http://localhost").searchParams.get("ids")?.split(",") ?? [];
        catalogueRequests.push(ids);
        return new Response(
          JSON.stringify({
            markets: ids.map((conditionId) => ({
              conditionId,
              outcomes:
                conditionId === localCondition
                  ? ["YES", "ALPHA", "GAMMA"]
                  : conditionId === laterMonitorCondition
                    ? ["NO", "YES", "ALPHA"]
                    : ["NO", "YES"],
              outcomeDetails:
                conditionId === localCondition
                  ? [
                      { name: "GAMMA", color: "#CCCCCC" },
                      { name: "YES", color: "#123ABC" },
                      { name: "ALPHA", color: "#AABBCC" },
                    ]
                  : [{ name: "YES", color: "#FF00FF" }],
              title: "Market " + conditionId.slice(0, 4),
              divisibility: 1_000,
              state: "open",
            })),
          }),
          { status: 200 },
        );
      }),
    );

    const { result, rerender } = renderHook(() => usePortfolioState());
    await waitFor(() => expect(result.current.monitoring.hasMoreAssets).toBe(true));
    act(() => result.current.loadMoreAssets());
    await waitFor(() => expect(result.current.monitoring.hasMoreAssets).toBe(false));

    const expectedConditionKey = [firstMonitorCondition, laterMonitorCondition].sort().join(",");
    expect(mocks.localQueryDependencies.at(-2)).toContain(expectedConditionKey);
    const snapshot = (await mocks.localQueries.at(-2)!()) as PortfolioPositionSnapshot;
    expect(catalogueRequests).toHaveLength(1);
    expect(new Set(catalogueRequests[0])).toEqual(
      new Set([localCondition, firstMonitorCondition, laterMonitorCondition]),
    );

    const primitive = snapshot.positions.find((position) => position.outcomeId === "YES")!;
    const composite = snapshot.positions.find((position) => position.outcomeId === "ALPHA|GAMMA")!;
    expect(primitive).toMatchObject({ side: "Outcome", outcomeColor: "#123ABC" });
    expect(composite).toMatchObject({ side: "Outcome", outcomeColor: undefined });

    mocks.positionSnapshot = snapshot;
    rerender();
    const hookEnrichedMonitor = result.current.positions.find(
      (position) => position.marketId === laterMonitorCondition,
    )!;
    expect(hookEnrichedMonitor).toMatchObject({
      side: "Outcome",
      outcomeColor: "#FF00FF",
      marketTitle: "Market " + laterMonitorCondition.slice(0, 4),
      canSell: false,
      canClaimPayout: false,
      canDiscard: false,
    });

    const hookBinaryMonitor = result.current.positions.find(
      (position) => position.marketId === firstMonitorCondition,
    )!;
    expect(hookBinaryMonitor).toMatchObject({
      side: "yes",
      outcomeColor: undefined,
      canSell: false,
      canClaimPayout: false,
      canDiscard: false,
    });

    const monitorOnly = result.current.positions.find(
      (position) => position.marketId === laterMonitorCondition,
    )!;
    const enrichedMonitorOnly = enrichPositionWithCatalogue(
      monitorOnly,
      snapshot.marketCatalogue.get(laterMonitorCondition),
    );
    expect(enrichedMonitorOnly).toMatchObject({
      side: "Outcome",
      outcomeColor: "#FF00FF",
      canSell: false,
      canClaimPayout: false,
      canDiscard: false,
      marketTitle: "Market " + laterMonitorCondition.slice(0, 4),
    });

    const matchingMonitor = {
      ...monitorOnly,
      monitoringAssetIdentity: primitive.monitoringAssetIdentity,
      currentValueMsat: 700,
    };
    const merged = mergeMonitoringPositions([matchingMonitor], [primitive]);
    expect(merged[0]).toMatchObject({
      outcomeColor: "#123ABC",
      currentValueMsat: 700,
      canClaimPayout: false,
      canDiscard: false,
    });
  });

  it("marks a local row as loading until the catalogue read starts", async () => {
    const conditionId = conditionIdFor(805);
    mocks.readCustody.mockResolvedValue([canonicalConditionalCustody(conditionId)]);
    mocks.getPortfolio.mockReturnValue(new Promise(() => {}));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    renderHook(() => usePortfolioState());

    const snapshot = (await mocks.localQueries[0]!()) as PortfolioPositionSnapshot;

    expect(fetchMock).not.toHaveBeenCalled();
    expect(snapshot.positions[0]).toMatchObject({
      marketId: `${conditionId}-YES`,
      marketLoading: true,
    });
    expect(snapshot.catalogueConditionIds.size).toBe(0);
  });

  it("sends no signed portfolio read without a signer and reads the catalogue at once", async () => {
    const conditionId = conditionIdFor(809);
    mocks.connectionStatus = "disconnected";
    mocks.readCustody.mockResolvedValue([canonicalConditionalCustody(conditionId)]);
    mocks.getPortfolio.mockResolvedValue(completePortfolioResponse());
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 503 })),
    );
    const view = renderHook(() => usePortfolioState());

    const snapshot = (await mocks.localQueries.at(-2)!()) as PortfolioPositionSnapshot;

    expect(snapshot.positions[0]).toMatchObject({ marketLoading: false });
    expect([...snapshot.catalogueConditionIds]).toEqual([conditionId]);
    expect(mocks.getPortfolio).not.toHaveBeenCalled();
    expect(view.result.current.monitoring.error).toBeNull();
    expect(view.result.current.stats.totalValueLoading).toBe(false);

    // The signer connects. The page then sends its first signed read.
    mocks.connectionStatus = "connected";
    view.rerender();
    await waitFor(() => expect(mocks.getPortfolio).toHaveBeenCalledOnce());
  });

  it("keeps the catalogue of a read without a signer when the signer connects", async () => {
    const conditionId = conditionIdFor(810);
    mocks.connectionStatus = "connecting";
    mocks.readCustody.mockResolvedValue([canonicalConditionalCustody(conditionId)]);
    // The first signed read stays open, so only the connection changes.
    mocks.getPortfolio.mockReturnValue(new Promise(() => {}));
    const fetchMock = vi.fn(async () => new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    const view = renderHook(() => usePortfolioState());
    const before = mocks.localQueryDependencies.at(-2)!;
    const first = (await mocks.localQueries.at(-2)!()) as PortfolioPositionSnapshot;
    expect(first.positions[0]).toMatchObject({ marketLoading: false });
    expect(fetchMock).toHaveBeenCalledOnce();

    mocks.connectionStatus = "connected";
    view.rerender();
    await waitFor(() => expect(mocks.getPortfolio).toHaveBeenCalledOnce());

    // Dexie runs the holdings query again only when one of its dependencies changes.
    const after = mocks.localQueryDependencies.at(-2)!;
    const changed =
      after.length !== before.length ||
      after.some((value, index) => !Object.is(value, before[index]));
    const rerun = changed
      ? ((await mocks.localQueries.at(-2)!()) as PortfolioPositionSnapshot)
      : first;
    expect(rerun.positions[0]).toMatchObject({ marketLoading: false });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("ends the loading state after the catalogue read, also when the market is missing", async () => {
    const conditionId = conditionIdFor(806);
    mocks.readCustody.mockResolvedValue([canonicalConditionalCustody(conditionId)]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 503 })),
    );

    const snapshot = await localPositionSnapshotAfterMonitoringFailure();

    expect(snapshot.positions[0]).toMatchObject({
      marketTitle: `Condition ${conditionId.slice(0, 12)}`,
      marketLoading: false,
    });
    expect([...snapshot.catalogueConditionIds]).toEqual([conditionId]);
  });

  it("marks a monitored row as loading until the catalogue read covers its condition", async () => {
    const conditionId = conditionIdFor(807);
    mocks.readCustody.mockResolvedValue([]);
    stubCatalogue({ closedConditionId: conditionIdFor(808) });
    mocks.getPortfolio.mockResolvedValue(portfolioWithConditionalConditions([conditionId], null));
    const { result, rerender } = renderHook(() => usePortfolioState());
    const monitored = () =>
      result.current.positions.find((position) => position.marketId === conditionId);

    await waitFor(() => expect(monitored()).toMatchObject({ marketLoading: true }));
    mocks.positionSnapshot = (await mocks.localQueries.at(-2)!()) as PortfolioPositionSnapshot;
    rerender();

    expect(monitored()).toMatchObject({ marketLoading: false });
  });

  it("ends the loading state of a retained monitored row after a later read fails", async () => {
    const conditionId = conditionIdFor(809);
    mocks.readCustody.mockResolvedValue([]);
    stubCatalogue({ closedConditionId: conditionIdFor(810) });
    mocks.getPortfolio
      .mockResolvedValueOnce(portfolioWithConditionalConditions([conditionId], null))
      .mockRejectedValue(new Error("engine unavailable"));
    const { result, rerender } = renderHook(() => usePortfolioState());
    await waitFor(() => expect(result.current.stats.totalValueKnown).toBe(true));

    // The refresh read fails, so the last complete display stays.
    act(() => publishPortfolioInvalidation({ walletId: activeWalletId }));
    await waitFor(() => expect(result.current.monitoring.error).toBe("unavailable"));
    expect(result.current.monitoring.retainingDisplay).toBe(true);
    mocks.positionSnapshot = (await mocks.localQueries.at(-2)!()) as PortfolioPositionSnapshot;
    rerender();

    expect(
      result.current.positions.find((position) => position.marketId === conditionId),
    ).toMatchObject({ marketLoading: false });
  });

  it("keeps monitored rows visible while display catalogue enrichment is delayed or fails", async () => {
    const conditionId = conditionIdFor(803);
    mocks.readCustody.mockResolvedValue([canonicalConditionalCustody(conditionId)]);
    mocks.getPortfolio.mockResolvedValue(portfolioWithConditionalConditions([conditionId], null));
    const { result } = renderHook(() => usePortfolioState());
    await waitFor(() =>
      expect(result.current.positions.some((position) => position.marketId === conditionId)).toBe(
        true,
      ),
    );
    const remotePosition = result.current.positions.find(
      (position) => position.marketId === conditionId,
    )!;
    const originalStats = result.current.stats;
    expect(remotePosition).toMatchObject({
      side: "Outcome",
      canSell: false,
      canClaimPayout: false,
      canDiscard: false,
    });

    let resolveCatalogue!: (response: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveCatalogue = resolve;
          }),
      ),
    );
    const pendingRead = mocks.localQueries.at(-2)!();
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(result.current.positions.some((position) => position.id === remotePosition.id)).toBe(
      true,
    );
    expect(result.current.stats).toEqual(originalStats);
    resolveCatalogue(new Response(null, { status: 503 }));
    const snapshot = (await pendingRead) as PortfolioPositionSnapshot;
    expect(snapshot.positions).toHaveLength(1);
    expect(snapshot.positions[0]).toMatchObject({ side: "Outcome", outcomeColor: undefined });
    expect(result.current.positions.some((position) => position.id === remotePosition.id)).toBe(
      true,
    );
    expect(result.current.stats).toEqual(originalStats);
  });

  it("discards a catalogue result after the active wallet scope changes", async () => {
    const conditionId = conditionIdFor(804);
    mocks.readCustody.mockResolvedValue([canonicalConditionalCustody(conditionId)]);
    mocks.getPortfolio.mockRejectedValue(new Error("signer unavailable"));
    let resolveCatalogue!: (response: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveCatalogue = resolve;
          }),
      ),
    );
    const { result } = renderHook(() => usePortfolioState());
    await waitFor(() => expect(result.current.monitoring.error).toBe("unavailable"));
    const pendingRead = mocks.localQueries.at(-2)!();
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));

    mocks.activeScopeId = "new-wallet-scope";
    resolveCatalogue(
      new Response(
        JSON.stringify({
          markets: [
            {
              conditionId,
              outcomes: ["NO", "YES"],
              divisibility: 1_000,
              state: "open",
            },
          ],
        }),
        { status: 200 },
      ),
    );

    await expect(pendingRead).resolves.toBeUndefined();
  });

  it("reads the projection at once after a wallet invalidation", async () => {
    vi.useFakeTimers();
    try {
      mocks.getPortfolio.mockResolvedValue(completePortfolioResponse());
      renderHook(() => usePortfolioState());
      await act(async () => {});
      expect(mocks.getPortfolio).toHaveBeenCalledTimes(1);

      act(() => publishPortfolioInvalidation({ walletId: activeWalletId }));
      await act(async () => {});

      expect(mocks.getPortfolio).toHaveBeenCalledTimes(2);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("shows funds from the live local wallet while the projection supplies valuations", async () => {
    mocks.getPortfolio.mockResolvedValue(completePortfolioResponse());
    const { result } = renderHook(() => usePortfolioState());

    await waitFor(() => expect(result.current.stats.totalValueMsat).toBe(15_000));

    // The projection reports 7 000 msat of collateral. The local wallet has 2 000.
    expect(result.current.funds).toEqual([localFund]);
  });

  it("shares the send budget across six opens in one minute, including aborted reads", async () => {
    vi.useFakeTimers();
    const sent: number[] = [];
    mocks.getPortfolio.mockImplementation(async (_query, signal: AbortSignal) => {
      sent.push(performance.now());
      if (maximumReadsInAnyMinute(sent) > engineReadsPerMinute) throw rateLimitedPortfolioRead(60);
      if (sent.length <= 2)
        await new Promise((resolve) => signal.addEventListener("abort", resolve));
      return completePortfolioResponse();
    });
    for (let i = 0; i < 5; i++) {
      const view = renderHook(() => usePortfolioState());
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      view.unmount();
    }
    const view = renderHook(() => usePortfolioState());
    await act(async () => {});
    expect(sent).toEqual([0, 1_000, 2_000, 3_000, 4_000, 5_000]);
    act(() => mocks.portfolioObservers.at(-1)!.onRefresh());
    act(() => view.result.current.setSelectedTimeRange("1W"));
    expect(mocks.getAssetMonitoringHistory).toHaveBeenCalledTimes(1);
    await advanceInSteps(55_000, 1_000);
    expect(sent).toEqual([0, 1_000, 2_000, 3_000, 4_000, 5_000, 20_000]);
    expect(view.result.current.stats.totalValueMsat).toBe(15_000);
  });

  it("refreshes a closed position's building history on empty subscription and resync", async () => {
    vi.useFakeTimers();
    try {
      const startedAt = Date.now();
      const readAtMs: number[] = [];
      const value = completePortfolioResponse("ALL", 7_000);
      value.assets.assets.splice(1);
      mocks.getPortfolio.mockImplementation(async () => {
        readAtMs.push(Date.now() - startedAt);
        return { ...value, history: { ...value.history, building: true, stale: true } };
      });
      const { result } = renderHook(() => usePortfolioState());
      await advanceInSteps(90_000);

      expect(mocks.portfolioObservers[0].conditionSets).toEqual([[]]);
      expect(readAtMs).toHaveLength(2);
      expect(result.current.stats.totalValueLoading).toBe(true);
      expect(result.current.monitoring.building).toBe(true);
      expect(result.current.stats.totalValueKnown).toBe(true);
      mocks.getPortfolio.mockResolvedValue(value);
      act(() => mocks.portfolioObservers[0].onResync!("c".repeat(32)));
      await advanceInSteps(1_000);
      expect(result.current.stats.totalValueLoading).toBe(false);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("reads on a valuation notice and budgets the following wallet change", async () => {
    vi.useFakeTimers();
    try {
      const startedAt = Date.now();
      const readAtMs: number[] = [];
      let projectedTotalMsat = 229_990;
      mocks.getPortfolio.mockImplementation(async () => {
        readAtMs.push(Date.now() - startedAt);
        return completePortfolioResponse("ALL", projectedTotalMsat);
      });
      const { result } = renderHook(() => usePortfolioState());
      await act(async () => {});
      // The subscription to the first-page conditions ends with a notice.
      act(() => mocks.portfolioObservers[0]?.onRefresh());
      await advanceInSteps(1_000);
      expect(readAtMs).toEqual([0, 0]);
      act(() => publishPortfolioInvalidation({ walletId: activeWalletId }));
      await advanceInSteps(7_000);
      // The wallet change waits for the third permit.
      projectedTotalMsat = 224_890;
      await advanceInSteps(30_000);

      expect(readAtMs).toEqual([0, 0, 15_000]);
      expect(result.current.stats.totalValueMsat).toBe(224_890);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("reads immediately on both a price notice and settlement when permits are available", async () => {
    vi.useFakeTimers();
    try {
      const startedAt = Date.now();
      const readAtMs: number[] = [];
      let projectedTotalMsat = 249_992;
      mocks.getPortfolio.mockImplementation(async () => {
        readAtMs.push(Date.now() - startedAt);
        return completePortfolioResponse("ALL", projectedTotalMsat);
      });
      const { result } = renderHook(() => usePortfolioState());
      await advanceInSteps(30_000);
      expect(readAtMs).toEqual([0]);

      // A resolution notice arrives, then the settlement of the same market.
      act(() => mocks.portfolioObservers[0]?.onRefresh());
      await advanceInSteps(500);
      projectedTotalMsat = 254_892;
      act(() => publishPortfolioInvalidation({ walletId: activeWalletId }));
      await advanceInSteps(6_000);
      expect(result.current.stats.totalValueMsat).toBe(254_892);
      await advanceInSteps(20_000);

      expect(readAtMs).toEqual([0, 30_000, 30_500]);
      expect(result.current.stats.totalValueMsat).toBe(254_892);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("reads each price notice as soon as a permit is available", async () => {
    vi.useFakeTimers();
    try {
      const startedAt = Date.now();
      const readAtMs: number[] = [];
      let projectedTotalMsat = 15_000;
      mocks.getPortfolio.mockImplementation(async () => {
        readAtMs.push(Date.now() - startedAt);
        return completePortfolioResponse("ALL", projectedTotalMsat);
      });
      const { result } = renderHook(() => usePortfolioState());
      await act(async () => {});
      const observer = mocks.portfolioObservers[0];
      expect(observer?.conditionSets).toHaveLength(1);

      // Notice A uses the second permit.
      act(() => observer?.onRefresh());
      await advanceInSteps(9_000);
      act(() => observer?.onRefresh());
      projectedTotalMsat = 19_000;
      await advanceInSteps(69_000);

      expect(readAtMs).toEqual([0, 0, 15_000]);
      expect(result.current.stats.totalValueMsat).toBe(19_000);
      expect(observer?.conditionSets).toHaveLength(1);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("keeps one read in flight and drains a dirty trailing valuation wake", async () => {
    vi.useFakeTimers();
    try {
      const inFlight = deferred<AssetMonitoringPortfolioResponse>();
      const trailing = deferred<AssetMonitoringPortfolioResponse>();
      mocks.getPortfolio
        .mockResolvedValueOnce(completePortfolioResponse())
        .mockReturnValueOnce(inFlight.promise)
        .mockReturnValueOnce(trailing.promise);
      const { result } = renderHook(() => usePortfolioState());

      expect(result.current.stats.totalValueLoading).toBe(true);
      expect(result.current.stats.positionsValueLoading).toBe(true);
      await act(async () => {});
      const previousTotal = result.current.stats.totalValueMsat;
      expect(result.current.stats.totalValueLoading).toBe(false);
      const observer = mocks.portfolioObservers[0];
      act(() => observer?.onRefresh());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(mocks.getPortfolio).toHaveBeenCalledTimes(2);
      expect(result.current.stats.totalValueLoading).toBe(false);
      expect(result.current.stats.positionsValueLoading).toBe(false);
      expect(result.current.stats.totalValueKnown).toBe(true);
      expect(result.current.stats.totalValueMsat).toBe(previousTotal);

      act(() => observer?.onRefresh());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(mocks.getPortfolio).toHaveBeenCalledTimes(2);

      await act(async () => inFlight.resolve(completePortfolioResponse("ALL", 19_000)));
      expect(mocks.getPortfolio).toHaveBeenCalledTimes(3);
      await act(async () => trailing.resolve(completePortfolioResponse("ALL", 23_000)));

      expect(result.current.stats.totalValueMsat).toBe(23_000);
      expect(result.current.stats.totalValueLoading).toBe(false);
      expect(result.current.stats.positionsValueLoading).toBe(false);
      expect(mocks.getPortfolio).toHaveBeenCalledTimes(3);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("a price notice refreshes a building unvalued portfolio and publishes the resolved total", async () => {
    vi.useFakeTimers();
    try {
      mocks.getPortfolio
        .mockResolvedValueOnce(buildingUnvaluedPortfolioResponse())
        .mockResolvedValueOnce(completePortfolioResponse("ALL", 19_000));
      const { result } = renderHook(() => usePortfolioState());

      await act(async () => {});
      expect(mocks.getPortfolio).toHaveBeenCalledTimes(1);
      expect(result.current.stats.totalValueKnown).toBe(false);
      act(() => mocks.portfolioObservers[0].onRefresh());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });

      expect(mocks.getPortfolio).toHaveBeenCalledTimes(2);
      expect(result.current.stats.totalValueKnown).toBe(true);
      expect(result.current.stats.totalValueMsat).toBe(19_000);
      expect(result.current.monitoring.building).toBe(false);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it.each(["summary", "assets", "history"] as const)(
    "does not poll when only %s reports building",
    async (section) => {
      vi.useFakeTimers();
      try {
        const building = completePortfolioResponse();
        building[section].building = true;
        mocks.getPortfolio
          .mockResolvedValueOnce(building)
          .mockResolvedValueOnce(completePortfolioResponse());
        renderHook(() => usePortfolioState());

        await act(async () => {});
        await act(async () => {
          await vi.advanceTimersByTimeAsync(10_000);
        });

        expect(mocks.getPortfolio).toHaveBeenCalledTimes(1);
      } finally {
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    },
  );

  it.each(["stale", "incomplete", "unvalued"] as const)(
    "does not refresh a non-building %s portfolio",
    async (state) => {
      vi.useFakeTimers();
      try {
        const response = completePortfolioResponse();
        if (state === "stale") response.summary.stale = true;
        if (state === "incomplete") response.summary.incomplete = true;
        if (state === "unvalued") {
          response.summary.estimatedTotalValueMsat = null;
          response.summary.unvaluedAssetCount = 1;
          response.assets.assets[1] = {
            ...response.assets.assets[1]!,
            estimatedValueMsat: null,
            valuationStatus: "unvalued",
          };
        }
        mocks.getPortfolio.mockResolvedValue(response);
        renderHook(() => usePortfolioState());

        await act(async () => {});
        await act(async () => {
          await vi.advanceTimersByTimeAsync(40_000);
        });

        expect(mocks.getPortfolio).toHaveBeenCalledTimes(1);
      } finally {
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    },
  );

  it("does not poll after a failed price refresh", async () => {
    vi.useFakeTimers();
    try {
      mocks.getPortfolio
        .mockResolvedValueOnce(buildingUnvaluedPortfolioResponse())
        .mockRejectedValueOnce(new Error("rate limited"));
      const { result } = renderHook(() => usePortfolioState());

      await act(async () => {});
      act(() => mocks.portfolioObservers[0].onRefresh());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(40_000);
      });

      expect(mocks.getPortfolio).toHaveBeenCalledTimes(2);
      expect(result.current.monitoring.error).toBe("unavailable");
      expect(result.current.stats.totalValueLoading).toBe(false);
      expect(result.current.stats.positionsValueLoading).toBe(false);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("reads the selected timeframe on a price notice after a timeframe change", async () => {
    vi.useFakeTimers();
    try {
      mocks.getPortfolio
        .mockResolvedValueOnce(buildingUnvaluedPortfolioResponse())
        .mockResolvedValueOnce(completePortfolioResponse("1D"));
      const { result } = renderHook(() => usePortfolioState());

      await act(async () => {});
      act(() => result.current.setSelectedTimeRange("1D"));
      await act(async () => {});
      act(() => mocks.portfolioObservers[0].onRefresh());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(mocks.getPortfolio).toHaveBeenCalledTimes(2);
      expect(mocks.getPortfolio).toHaveBeenLastCalledWith(
        {
          walletId: activeWalletId,
          timeframe: "1D",
          pageSize: 200,
        },
        expect.any(AbortSignal),
      );
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("does not read after a building response and unmount", async () => {
    vi.useFakeTimers();
    try {
      mocks.getPortfolio.mockResolvedValue(buildingUnvaluedPortfolioResponse());
      const { unmount } = renderHook(() => usePortfolioState());

      await act(async () => {});
      unmount();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });

      expect(mocks.getPortfolio).toHaveBeenCalledTimes(1);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("keeps a realistic minute of wallet changes well inside the engine read limit", async () => {
    vi.useFakeTimers();
    try {
      const { readAtMs, result } = await driveRealisticWalletMinute(90_000);

      // Half the engine window leaves room for a reload or a second tab.
      expect(
        maximumReadsInAnyMinute(readAtMs),
        `reads at ${readAtMs.join(", ")} ms`,
      ).toBeLessThanOrEqual(engineReadsPerMinute / 2);
      // The coalesced reads still show the value after the last wallet change.
      expect(result.current.stats.totalValueMsat).toBe(21_000);
      expect(result.current.monitoring).toMatchObject({ building: false, error: null });
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("waits for Retry-After after a 429 and then shows the priced state", async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    try {
      mocks.getPortfolio
        .mockRejectedValueOnce(rateLimitedPortfolioRead(3))
        .mockResolvedValueOnce(completePortfolioResponse("ALL", 19_000));
      const { result } = renderHook(() => usePortfolioState());
      await act(async () => {});
      expect(mocks.getPortfolio).toHaveBeenCalledTimes(1);

      // A transient refusal is not an unavailable monitor. Local data stays.
      expect(result.current.monitoring.error).toBeNull();
      expect(result.current.stats.totalValueLoading).toBe(true);
      expect(result.current.funds).toEqual([localFund]);
      expect(result.current.positions.map((position) => position.id)).toContain("local-position");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_999);
      });
      expect(mocks.getPortfolio).toHaveBeenCalledTimes(1);
      expect(result.current.monitoring.error).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });

      expect(mocks.getPortfolio).toHaveBeenCalledTimes(2);
      expect(result.current.stats).toMatchObject({
        totalValueMsat: 19_000,
        totalValueKnown: true,
        totalValueLoading: false,
      });
      expect(result.current.monitoring).toMatchObject({ error: null, building: false });
    } finally {
      random.mockRestore();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it.each([
    [0, 3_000],
    [0.999_999, 3_750],
  ])(
    "never retries before Retry-After and adds up to 25 percent (random %s)",
    async (unitRandom, retryAtMs) => {
      vi.useFakeTimers();
      const random = vi.spyOn(Math, "random").mockReturnValue(unitRandom);
      try {
        mocks.getPortfolio
          .mockRejectedValueOnce(rateLimitedPortfolioRead(3))
          .mockResolvedValueOnce(completePortfolioResponse("ALL", 19_000));
        renderHook(() => usePortfolioState());
        await act(async () => {});
        await act(async () => {
          await vi.advanceTimersByTimeAsync(retryAtMs - 1);
        });
        expect(mocks.getPortfolio).toHaveBeenCalledTimes(1);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1);
        });
        expect(mocks.getPortfolio).toHaveBeenCalledTimes(2);
      } finally {
        random.mockRestore();
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    },
  );

  it.each([
    [0, 3_750],
    [0.5, 5_000],
    [0.999_999, 6_250],
  ])(
    "spreads the first 429 backoff by 25 percent either side (random %s)",
    async (unitRandom, retryAtMs) => {
      vi.useFakeTimers();
      const random = vi.spyOn(Math, "random").mockReturnValue(unitRandom);
      try {
        mocks.getPortfolio
          .mockRejectedValueOnce(rateLimitedPortfolioRead(undefined))
          .mockResolvedValueOnce(completePortfolioResponse("ALL", 19_000));
        renderHook(() => usePortfolioState());
        await act(async () => {});
        await act(async () => {
          await vi.advanceTimersByTimeAsync(retryAtMs - 1);
        });
        expect(mocks.getPortfolio).toHaveBeenCalledTimes(1);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1);
        });
        expect(mocks.getPortfolio).toHaveBeenCalledTimes(2);
      } finally {
        random.mockRestore();
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    },
  );

  it("retries a 429 without Retry-After after 5 and then 10 s", async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
    try {
      const startedAt = Date.now();
      const readAtMs: number[] = [];
      const responses = [
        rateLimitedPortfolioRead(undefined),
        rateLimitedPortfolioRead(undefined),
        completePortfolioResponse("ALL", 19_000),
      ];
      mocks.getPortfolio.mockImplementation(async () => {
        readAtMs.push(Date.now() - startedAt);
        const response = responses.shift();
        if (response instanceof Error) throw response;
        return response;
      });
      const { result } = renderHook(() => usePortfolioState());
      for (let second = 0; second < 20; second += 1) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1_000);
        });
      }

      expect(readAtMs).toEqual([0, 5_000, 15_000]);
      expect(result.current.stats.totalValueMsat).toBe(19_000);
      expect(result.current.monitoring.error).toBeNull();
    } finally {
      random.mockRestore();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("shows the unavailable state after four 429 retries and then stops", async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    try {
      mocks.getPortfolio.mockRejectedValue(rateLimitedPortfolioRead(1));
      const { result } = renderHook(() => usePortfolioState());
      for (let second = 0; second < 120; second += 1) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1_000);
        });
      }

      expect(mocks.getPortfolio).toHaveBeenCalledTimes(5);
      expect(result.current.monitoring.error).toBe("unavailable");
      expect(result.current.stats.totalValueLoading).toBe(false);
      expect(result.current.funds).toEqual([localFund]);
    } finally {
      random.mockRestore();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("ends a 429 wait when the retry returns a 200 with unusable assets", async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    try {
      const unusable = completePortfolioResponse();
      unusable.assets.assets = [unusable.assets.assets[0]!, unusable.assets.assets[0]!];
      mocks.getPortfolio
        .mockRejectedValueOnce(rateLimitedPortfolioRead(1))
        .mockResolvedValueOnce(unusable);
      const { result } = renderHook(() => usePortfolioState());
      await act(async () => {});
      expect(result.current.stats.totalValueLoading).toBe(true);
      await advanceInSteps(1_000);

      expect(mocks.getPortfolio).toHaveBeenCalledTimes(2);
      expect(result.current.monitoring.error).toBe("unavailable");
      expect(result.current.stats.totalValueLoading).toBe(false);
    } finally {
      random.mockRestore();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("keeps the read budget on the monotonic clock when the wall clock jumps", async () => {
    vi.useFakeTimers();
    try {
      mocks.getPortfolio.mockResolvedValue(completePortfolioResponse());
      renderHook(() => usePortfolioState());
      await act(async () => {});
      act(() => publishPortfolioInvalidation({ walletId: activeWalletId }));
      await act(async () => {});
      expect(mocks.getPortfolio).toHaveBeenCalledTimes(2);

      // Both permits are spent. A wall clock that jumps does not refill them.
      vi.setSystemTime(Date.now() + 3_600_000);
      act(() => publishPortfolioInvalidation({ walletId: activeWalletId }));
      await act(async () => {});
      expect(mocks.getPortfolio).toHaveBeenCalledTimes(2);
      await advanceInSteps(15_000);
      expect(mocks.getPortfolio).toHaveBeenCalledTimes(3);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("coalesces wallet invalidations into one immediate read without polling", async () => {
    vi.useFakeTimers();
    try {
      const startedAt = Date.now();
      const readAtMs: number[] = [];
      mocks.getPortfolio.mockImplementation(async () => {
        readAtMs.push(Date.now() - startedAt);
        return buildingUnvaluedPortfolioResponse();
      });
      renderHook(() => usePortfolioState());
      await act(async () => {});
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      act(() => {
        publishPortfolioInvalidation({ walletId: activeWalletId });
        publishPortfolioInvalidation({ walletId: activeWalletId });
      });
      await act(async () => {});
      expect(readAtMs).toEqual([0, 500]);

      await advanceInSteps(90_000);

      expect(readAtMs).toEqual([0, 500]);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("retries an aborted initial read during React Strict Mode effect replay", async () => {
    const firstRead = deferred<AssetMonitoringPortfolioResponse>();
    mocks.getPortfolio
      .mockReturnValueOnce(firstRead.promise)
      .mockResolvedValueOnce(portfolioResponse());
    const { result } = renderHook(() => usePortfolioState(), { reactStrictMode: true });

    await waitFor(() => expect(mocks.getPortfolio).toHaveBeenCalledTimes(2));
    expect(mocks.getPortfolio.mock.calls[0]?.[1]?.aborted).toBe(true);
    expect(mocks.getPortfolio.mock.calls[1]?.[1]?.aborted).toBe(false);
    await waitFor(() => expect(result.current.stats.totalValueMsat).toBe(12_000));
    await act(async () =>
      firstRead.resolve({
        ...portfolioResponse(),
        summary: { ...portfolioResponse().summary, estimatedTotalValueMsat: 1 },
      }),
    );
    expect(result.current.stats.totalValueMsat).toBe(12_000);
    expect(mocks.getPortfolio).toHaveBeenCalledTimes(2);
  });

  it("ignores invalid and inactive-wallet portfolio invalidations", async () => {
    vi.useFakeTimers();
    mocks.getPortfolio.mockResolvedValue(completePortfolioResponse());
    try {
      renderHook(() => usePortfolioState());

      await act(async () => {});
      expect(mocks.getPortfolio).toHaveBeenCalledTimes(1);
      act(() => {
        window.dispatchEvent(
          new CustomEvent(portfolioInvalidatedEvent, { detail: { walletId: "b".repeat(64) } }),
        );
        window.dispatchEvent(
          new CustomEvent(portfolioInvalidatedEvent, { detail: { walletId: "A".repeat(64) } }),
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });

      expect(mocks.getPortfolio).toHaveBeenCalledTimes(1);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("coalesces wallet invalidations without aborting an in-flight read", async () => {
    vi.useFakeTimers();
    try {
      const initial = deferred<AssetMonitoringPortfolioResponse>();
      const refresh = deferred<AssetMonitoringPortfolioResponse>();
      mocks.getPortfolio.mockReturnValueOnce(initial.promise).mockReturnValueOnce(refresh.promise);
      const { result } = renderHook(() => usePortfolioState());

      await act(async () => {});
      expect(mocks.getPortfolio).toHaveBeenCalledTimes(1);
      act(() => {
        publishPortfolioInvalidation({ walletId: activeWalletId });
        publishPortfolioInvalidation({ walletId: activeWalletId });
      });
      await act(async () =>
        initial.resolve({
          ...portfolioResponse(),
          summary: { ...portfolioResponse().summary, estimatedTotalValueMsat: 13_000 },
        }),
      );
      expect(result.current.stats.totalValueMsat).toBe(13_000);
      expect(mocks.getPortfolio.mock.calls[0]?.[1]?.aborted).toBe(false);
      // One trailing read follows the read that was in flight.
      expect(mocks.getPortfolio).toHaveBeenCalledTimes(2);
      expect(mocks.getPortfolio.mock.calls[1]?.[1]?.aborted).toBe(false);
      await act(async () => refresh.resolve(portfolioResponse()));

      expect(result.current.stats.totalValueMsat).toBe(12_000);
      expect(mocks.getPortfolio).toHaveBeenCalledTimes(2);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("resets appended pagination for a portfolio invalidation", async () => {
    // The read budget clock is the fake performance.now() from the first read on.
    vi.useFakeTimers();
    try {
      const portfolioWithMoreAssets = completePortfolioResponse();
      portfolioWithMoreAssets.assets.nextCursor = "cursor-1";
      portfolioWithMoreAssets.assets.incomplete = true;
      mocks.getPortfolio
        .mockResolvedValueOnce(portfolioWithMoreAssets)
        .mockResolvedValueOnce(completePortfolioResponse());
      mocks.getAssetMonitoringAssets.mockResolvedValue(nextPage(conditionalAsset("NO")));
      const { result } = renderHook(() => usePortfolioState());

      await act(async () => {});
      expect(result.current.monitoring.hasMoreAssets).toBe(true);
      act(() => result.current.loadMoreAssets());
      await act(async () => {});
      expect(result.current.positions.some((item) => item.outcomeId === "NO")).toBe(true);
      act(() => {
        publishPortfolioInvalidation({ walletId: activeWalletId });
      });

      expect(mocks.getPortfolio).toHaveBeenCalledTimes(2);
      expect(result.current.positions.some((item) => item.outcomeId === "NO")).toBe(true);
      await act(async () => {});

      expect(mocks.getPortfolio).toHaveBeenCalledTimes(2);
      expect(result.current.monitoring.hasMoreAssets).toBe(false);
      expect(result.current.positions.some((item) => item.outcomeId === "NO")).toBe(false);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("does not retry a failed portfolio invalidation refresh", async () => {
    vi.useFakeTimers();
    try {
      mocks.getPortfolio
        .mockResolvedValueOnce(portfolioResponse())
        .mockRejectedValueOnce(new Error("down"));
      const { result } = renderHook(() => usePortfolioState());

      await act(async () => {});
      expect(result.current.stats.totalValueMsat).toBe(12_000);
      act(() => {
        publishPortfolioInvalidation({ walletId: activeWalletId });
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(result.current.monitoring.error).toBe("unavailable");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(40_000);
      });
      expect(mocks.getPortfolio).toHaveBeenCalledTimes(2);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("uses server summary, history, and first asset page as display-only rows", () => {
    const mapped = mapMonitoringPortfolio(portfolioResponse());

    expect(mapped.stats.totalValueMsat).toBe(12_000);
    expect(mapped.stats.positionsValueMsat).toBe(5_000);
    expect(mapped.funds).toHaveLength(1);
    expect(mapped.positions[0]).toMatchObject({
      marketTitle: "Condition bbbbbbbbbbbb",
      canSell: false,
      canClaimPayout: false,
      canDiscard: false,
      isWinner: false,
      isLoser: false,
    });
    expect(mapped.positions[0]?.shares).toBeUndefined();
    expect(mapped.positions[0]?.divisibility).toBeUndefined();
    expect(mapped.monitoring).toMatchObject({
      stale: true,
      incomplete: true,
      building: true,
      unvaluedAssetCount: 1,
      hasPendingOutgoing: false,
      pendingOutgoingValueMsat: 0,
    });
  });

  it("preserves the server aggregate with available and pending values", () => {
    const response = completePortfolioResponse("ALL", 12_000);
    response.summary.availableValueMsat = 4_000;
    response.summary.pendingOutgoingValueMsat = 8_000;
    Object.assign(response.assets.assets[0]!, {
      availableSubunits: 1_000,
      pendingOutgoingSubunits: 2_000,
      availableValueMsat: 1_000,
      pendingOutgoingValueMsat: 2_000,
      estimatedValueMsat: 3_000,
    });
    Object.assign(response.assets.assets[1]!, {
      availableSubunits: 3_000,
      pendingOutgoingSubunits: 6_000,
      availableValueMsat: 3_000,
      pendingOutgoingValueMsat: 6_000,
      estimatedValueMsat: 9_000,
    });

    const mapped = mapMonitoringPortfolio(response);

    expect(mapped.stats.totalValueMsat).toBe(12_000);
    expect(mapped.stats.positionsValueMsat).toBe(9_000);
    expect(mapped.funds[0]?.amount).toBe(1_000);
    expect(mapped.monitoring).toMatchObject({
      hasPendingOutgoing: true,
      pendingOutgoingValueMsat: 8_000,
    });
  });

  it("retains local lifecycle and action authority for a page-loaded position", () => {
    const localWinner: Position = {
      ...localPosition,
      marketId: `${monitoredConditionId}-YES`,
      outcomeId: "YES",
      status: "closed",
      isWinner: true,
      canClaimPayout: true,
      currentValueMsat: 1,
    };
    const response = portfolioResponse();
    const loadedAsset = response.assets.assets[1]!;
    const firstAssets = [response.assets.assets[0]!];
    const appended = appendMonitoringAssets(firstAssets, [loadedAsset]);
    localWinner.monitoringAssetIdentity = canonicalMonitoringAssetIdentity(loadedAsset.asset);
    const monitored = mapMonitoringPortfolio({
      ...response,
      assets: { ...response.assets, assets: appended.assets, nextCursor: null },
    }).positions;

    expect(mergeMonitoringPositions(monitored, [localWinner])[0]).toMatchObject({
      id: "local-position",
      status: "closed",
      isWinner: true,
      canClaimPayout: true,
      currentValueMsat: 5_000,
      valueKnown: true,
    });
  });

  it.each([
    ["priced", 720, 720],
    ["missing current price", null, null],
    ["missing historical price", 720, null],
  ] as const)(
    "preserves the server estimate for a No B-only portfolio: %s",
    (_case, currentValue, historicalValue) => {
      const response = portfolioResponse();
      const holding = conditionalAsset("A|C");
      if (holding.asset.kind !== "conditional") throw new Error("fixture must be conditional");
      holding.asset.conditionId = monitoredConditionId;
      holding.asset.outcomeUniverseDigest = computeAssetMonitoringOutcomeUniverseDigest([
        "A",
        "B",
        "C",
      ]);
      holding.availableSubunits = 1_000;
      holding.estimatedValueMsat = currentValue;
      holding.valuationStatus = currentValue === null ? "unvalued" : "valued";
      Object.assign(response.summary, {
        availableValueMsat: currentValue ?? 0,
        estimatedTotalValueMsat: currentValue ?? 0,
        unvaluedAssetCount: currentValue === null ? 1 : 0,
        unvaluedAvailableSubunits: currentValue === null ? 1_000 : 0,
        stale: false,
        incomplete: false,
        building: false,
      });
      response.assets.assets = [holding];
      response.assets.incomplete = false;
      response.history.points[0].estimatedTotalValueMsat = historicalValue;

      const mapped = mapMonitoringPortfolio(response);

      expect(mapped.positions).toHaveLength(1);
      expect(mapped.positions[0].valueKnown).toBe(currentValue !== null);
      expect(mapped.stats.totalValueKnown).toBe(currentValue !== null);
      expect(mapped.stats.positionsValueKnown).toBe(currentValue !== null);
      if (currentValue !== null) expect(mapped.stats.totalValueMsat).toBe(720);
      expect(mapped.monitoring).toMatchObject({ stale: false, incomplete: false, building: false });
    },
  );

  it("keeps null valuations unknown instead of rendering them as zero", () => {
    const response = portfolioResponse();
    response.summary.estimatedTotalValueMsat = null;
    response.assets.assets[1] = {
      ...response.assets.assets[1],
      estimatedValueMsat: null,
      valuationStatus: "unvalued",
    };
    response.history.points[0] = {
      ...response.history.points[0],
      estimatedTotalValueMsat: null,
    };

    const mapped = mapMonitoringPortfolio(response);

    expect(mapped.stats.totalValueKnown).toBe(false);
    expect(mapped.stats.positionsValueKnown).toBe(false);
    expect(mapped.positions[0]?.valueKnown).toBe(false);
  });

  it("keeps a non-null partial total unknown while any asset is unvalued", () => {
    const response = portfolioResponse();
    response.summary.estimatedTotalValueMsat = 12_000;
    response.summary.unvaluedAssetCount = 1;

    const mapped = mapMonitoringPortfolio(response);

    expect(mapped.stats.totalValueKnown).toBe(false);
    expect(mapped.stats.totalValueByUnit).toBeUndefined();
  });

  it.each(["incomplete", "building"] as const)(
    "keeps a non-null total unknown while the summary is %s",
    (flag) => {
      const response = portfolioResponse();
      response.summary.unvaluedAssetCount = 0;
      response.summary.incomplete = false;
      response.summary.building = false;
      response.summary[flag] = true;
      response.assets.incomplete = false;
      response.assets.building = false;
      response.assets.nextCursor = null;

      const mapped = mapMonitoringPortfolio(response);

      expect(mapped.stats.totalValueKnown).toBe(false);
      expect(mapped.stats.totalValueByUnit).toBeUndefined();
    },
  );

  it.each(["incomplete", "building"] as const)(
    "keeps positions unknown while the asset page is %s",
    (flag) => {
      const response = portfolioResponse();
      response.summary.unvaluedAssetCount = 0;
      response.summary.incomplete = false;
      response.summary.building = false;
      response.assets.incomplete = false;
      response.assets.building = false;
      response.assets[flag] = true;

      const mapped = mapMonitoringPortfolio(response);

      expect(mapped.stats.positionsValueKnown).toBe(false);
      expect(mapped.stats.totalValueKnown).toBe(true);
      expect(mapped.stats.totalValueByUnit).toEqual([{ unit: "sat", amount: 12_000 }]);
    },
  );

  it("keeps positions unknown until all asset pages are loaded", () => {
    const response = portfolioResponse();
    response.summary.unvaluedAssetCount = 0;
    response.summary.incomplete = false;
    response.summary.building = false;
    response.assets.incomplete = false;
    response.assets.building = false;
    response.assets.nextCursor = "cursor-next";

    const mapped = mapMonitoringPortfolio(response);

    expect(mapped.stats.positionsValueKnown).toBe(false);
    expect(mapped.monitoring.incomplete).toBe(true);
  });

  // The chart shows a complete history only, never a partial one.
  it.each([
    [
      "incomplete",
      (history: AssetMonitoringHistoryResponse): void => {
        history.incomplete = true;
      },
    ],
    [
      "building",
      (history: AssetMonitoringHistoryResponse): void => {
        history.building = true;
      },
    ],
    [
      "missing a point value",
      (history: AssetMonitoringHistoryResponse): void => {
        history.points = [
          { asOf: "2026-08-09T00:00:00.000Z", estimatedTotalValueMsat: 12_000 },
          { asOf: "2026-08-10T00:00:00.000Z", estimatedTotalValueMsat: null },
          { asOf: "2026-08-11T00:00:00.000Z", estimatedTotalValueMsat: 13_000 },
        ];
      },
    ],
  ] as const)("does not draw a chart while the history is %s", async (_state, change) => {
    const response = completePortfolioResponse("ALL", 15_000);
    change(response.history);
    mocks.getPortfolio.mockResolvedValueOnce(response);
    const { result } = renderHook(() => usePortfolioState());

    await waitFor(() => expect(mocks.getPortfolio).toHaveBeenCalledTimes(1));
    await act(async () => {});

    expect(result.current.stats.totalValueMsat).toBe(15_000);
    expect(result.current.plChartData.ALL).toEqual([]);
  });

  it("keeps local rows and activity but no chart history when monitoring fails", async () => {
    mocks.activityItems.push(
      {
        id: "deposit-1",
        walletId: activeWalletId,
        type: "deposit",
        amountSubunits: 5_000,
        baseAsset: "sat",
        date: "2026-09-23T00:00:00.000Z",
        status: "completed",
        txId: null,
        lightningInvoice: null,
      },
      {
        id: "payout-1",
        walletId: activeWalletId,
        type: "payout_claimed",
        amountSubunits: 2_000,
        baseAsset: "sat",
        date: "2026-09-24T00:00:00.000Z",
        status: "completed",
        txId: null,
        lightningInvoice: null,
      },
      {
        id: "previous-wallet-deposit",
        walletId: "b".repeat(64),
        type: "deposit",
        amountSubunits: 7_000,
        baseAsset: "sat",
        date: "2026-09-25T00:00:00.000Z",
        status: "completed",
        txId: null,
        lightningInvoice: null,
      },
      {
        id: "legacy-deposit",
        type: "deposit",
        amountSubunits: 8_000,
        baseAsset: "sat",
        date: "2026-09-26T00:00:00.000Z",
        status: "completed",
        txId: null,
        lightningInvoice: null,
      },
    );
    mocks.getPortfolio.mockRejectedValue(new Error("signer unavailable"));
    const { result } = renderHook(() => usePortfolioState());

    await waitFor(() => expect(result.current.monitoring.error).toBe("unavailable"));
    expect(result.current.positions).toEqual([localPosition]);
    expect(result.current.funds).toEqual([localFund]);
    expect(result.current.activity).toHaveLength(2);
    expect(result.current.stats.totalValueMsat).toBe(6_000);
    expect(result.current.plChartData).toEqual({ "1D": [], "1W": [], "1M": [], ALL: [] });
  });

  it.each(["null", "undefined"] as const)(
    "marks totals unknown when canonical local custody is %s",
    async (localFundsState) => {
      mocks.localFundsState = localFundsState;
      mocks.getPortfolio.mockRejectedValue(new Error("signer unavailable"));
      const { result } = renderHook(() => usePortfolioState());

      await waitFor(() => expect(result.current.monitoring.error).toBe("unavailable"));
      expect(result.current.stats.totalValueKnown).toBe(false);
      expect(result.current.stats.totalValueByUnit).toBeUndefined();
    },
  );

  it.each([
    ["byte-identical", (response: AssetMonitoringPortfolioResponse) => response.assets.assets[0]!],
    [
      "conflicting",
      (response: AssetMonitoringPortfolioResponse) => ({
        ...response.assets.assets[0]!,
        availableSubunits: response.assets.assets[0]!.availableSubunits + 1,
      }),
    ],
  ])("rejects an initial %s duplicate page and keeps local rows", async (_kind, duplicate) => {
    const response = portfolioResponse();
    response.assets.assets = [response.assets.assets[0]!, duplicate(response)];
    mocks.getPortfolio.mockResolvedValue(response);
    const { result } = renderHook(() => usePortfolioState());

    await waitFor(() => expect(result.current.monitoring.error).toBe("unavailable"));

    expect(result.current.positions).toEqual([localPosition]);
    expect(result.current.funds).toEqual([localFund]);
  });

  it("keeps distinct canonical rows and prevents cross-asset local authority", () => {
    const response = portfolioResponse();
    const firstConditional = response.assets.assets[1]!;
    const secondConditional = {
      ...firstConditional,
      asset: { ...firstConditional.asset, canonicalMintUrl: "https://other-mint.example" },
    };
    const secondCollateral = {
      ...response.assets.assets[0]!,
      asset: {
        ...response.assets.assets[0]!.asset,
        canonicalMintUrl: "https://other-mint.example",
      },
    };
    response.assets.assets = [
      response.assets.assets[0]!,
      secondCollateral,
      firstConditional,
      secondConditional,
    ];
    const mapped = mapMonitoringPortfolio(response);
    const localWinner: Position = {
      ...localPosition,
      monitoringAssetIdentity: canonicalMonitoringAssetIdentity(firstConditional.asset),
      status: "closed",
      isWinner: true,
      canClaimPayout: true,
    };
    const merged = mergeMonitoringPositions(mapped.positions, [localWinner]);

    expect(new Set(mapped.positions.map((position) => position.id)).size).toBe(2);
    expect(new Set(mapped.funds.map((fund) => fund.id)).size).toBe(2);
    expect(merged[0]).toMatchObject({ id: "local-position", canClaimPayout: true });
    expect(merged[1]).toMatchObject({ canClaimPayout: false, isWinner: false });
  });

  it("reads a range selected during the first read after that read ends", async () => {
    const all = deferred<AssetMonitoringPortfolioResponse>();
    mocks.getPortfolio.mockReturnValueOnce(all.promise);
    mocks.getAssetMonitoringHistory.mockResolvedValueOnce(
      completePortfolioResponse("1D", 16_000).history,
    );
    const { result } = renderHook(() => usePortfolioState());

    await waitFor(() => expect(mocks.getPortfolio).toHaveBeenCalledTimes(1));
    act(() => result.current.setSelectedTimeRange("1D"));
    expect(mocks.getPortfolio.mock.calls[0]?.[1]?.aborted).toBe(false);
    expect(mocks.getAssetMonitoringHistory).not.toHaveBeenCalled();
    await act(async () => all.resolve(completePortfolioResponse("ALL", 15_000)));

    await waitFor(() => expect(result.current.plChartData["1D"]).toHaveLength(1));
    expect(mocks.getPortfolio).toHaveBeenCalledTimes(1);
    expect(mocks.getAssetMonitoringHistory).toHaveBeenCalledExactlyOnceWith({
      walletId: activeWalletId,
      timeframe: "1D",
    });
    expect(result.current.stats.totalValueMsat).toBe(15_000);
  });

  it("requests one exact page per click and appends its rows in page order", async () => {
    mocks.getPortfolio.mockResolvedValue(firstPage());
    mocks.getAssetMonitoringAssets.mockResolvedValue(nextPage(conditionalAsset("NO")));
    const { result } = renderHook(() => usePortfolioState());

    await waitFor(() => expect(result.current.monitoring.hasMoreAssets).toBe(true));
    act(() => {
      result.current.loadMoreAssets();
      result.current.loadMoreAssets();
    });
    await waitFor(() => expect(mocks.getAssetMonitoringAssets).toHaveBeenCalledTimes(1));
    expect(mocks.getAssetMonitoringAssets).toHaveBeenCalledWith({
      walletId: activeWalletId,
      cursor: "cursor-1",
      pageSize: 200,
    });
    await waitFor(() => expect(result.current.monitoring.hasMoreAssets).toBe(false));
    expect(result.current.positions.map((position) => position.outcomeId)).toEqual([
      "YES",
      "NO",
      undefined,
    ]);
  });

  it("rejects duplicate and conflicting asset pages without double-counting", () => {
    const first = portfolioResponse().assets.assets[1]!;
    const duplicate = appendMonitoringAssets([first], [first]);
    const conflict = appendMonitoringAssets(
      [first],
      [{ ...first, availableSubunits: first.availableSubunits + 1 }],
    );

    expect(duplicate.kind).toBe("duplicate");
    expect(conflict.kind).toBe("conflict");
    expect(duplicate.assets).toEqual([first]);
    expect(conflict.assets).toEqual([first]);
  });

  it("keeps rows and permits an explicit retry after a page failure", async () => {
    mocks.getPortfolio.mockResolvedValue(firstPage());
    mocks.getAssetMonitoringAssets
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValueOnce(nextPage(conditionalAsset("NO")));
    const { result } = renderHook(() => usePortfolioState());

    await waitFor(() => expect(result.current.monitoring.hasMoreAssets).toBe(true));
    act(() => result.current.loadMoreAssets());
    await waitFor(() => expect(result.current.monitoring.assetPageError).toBe("unavailable"));
    expect(result.current.positions).toHaveLength(2);
    act(() => result.current.loadMoreAssets());
    await waitFor(() => expect(mocks.getAssetMonitoringAssets).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.monitoring.assetPageError).toBeNull());
    expect(result.current.positions).toHaveLength(3);
  });

  it("ignores a stale page after a generation change", async () => {
    const oldPage = deferred<AssetMonitoringAssetsResponse>();
    mocks.getPortfolio
      .mockResolvedValueOnce(firstPage("cursor-a"))
      .mockResolvedValueOnce(firstPage("cursor-a-again"));
    mocks.getAssetMonitoringAssets.mockReturnValueOnce(oldPage.promise);
    const { result } = renderHook(() => usePortfolioState());

    await waitFor(() => expect(result.current.monitoring.hasMoreAssets).toBe(true));
    act(() => result.current.loadMoreAssets());
    await waitFor(() => expect(mocks.getAssetMonitoringAssets).toHaveBeenCalledTimes(1));
    act(() => publishPortfolioInvalidation({ walletId: activeWalletId }));
    await waitFor(() => expect(mocks.getPortfolio).toHaveBeenCalledTimes(2));
    await act(async () => oldPage.resolve(nextPage(conditionalAsset("STALE"))));

    expect(result.current.positions.some((position) => position.outcomeId === "STALE")).toBe(false);
  });

  describe("range switch", () => {
    // A range switch changes the chart only. It never reads the summary or the
    // assets again, and it reads a history only when no valid one is cached.
    function history(timeframe: "1D" | "1W" | "1M" | "ALL", value: number) {
      return { ...completePortfolioResponse(timeframe, value).history };
    }

    it("reads only the new history and keeps values and the status steady", async () => {
      const day = deferred<ReturnType<typeof history>>();
      mocks.getPortfolio.mockResolvedValueOnce(completePortfolioResponse("ALL", 15_000));
      mocks.getAssetMonitoringHistory.mockReturnValueOnce(day.promise);
      const { result } = renderHook(() => usePortfolioState());
      await waitFor(() => expect(result.current.stats.totalValueKnown).toBe(true));
      await act(async () => {});
      const positionsBefore = result.current.positions;

      act(() => result.current.setSelectedTimeRange("1D"));

      expect(mocks.getPortfolio).toHaveBeenCalledTimes(1);
      expect(mocks.getAssetMonitoringHistory).toHaveBeenCalledExactlyOnceWith({
        walletId: activeWalletId,
        timeframe: "1D",
      });
      expect(result.current.selectedTimeRange).toBe("1D");
      expect(result.current.monitoring).toMatchObject({ retainingDisplay: false, stale: false });
      expect(result.current.stats).toMatchObject({
        totalValueMsat: 15_000,
        totalValueLoading: false,
        positionsValueLoading: false,
      });
      expect(result.current.positions).toEqual(positionsBefore);
      // The ALL line is not drawn as 1D data.
      expect(result.current.plChartData["1D"]).toEqual([]);
      expect(result.current.plChartLoading).toBe(true);

      await act(async () => day.resolve(history("1D", 16_000)));
      expect(result.current.plChartLoading).toBe(false);
      expect(result.current.plChartData["1D"]).toEqual([
        { timestamp: "2026-08-09T00:00:00.000Z", cumulativePL: 16_000 },
      ]);
      expect(result.current.stats.totalValueMsat).toBe(15_000);
      expect(mocks.getPortfolio).toHaveBeenCalledTimes(1);
    });

    it("shows a cached range at once without a read", async () => {
      mocks.getPortfolio.mockResolvedValueOnce(completePortfolioResponse("ALL", 15_000));
      mocks.getAssetMonitoringHistory.mockResolvedValueOnce(history("1D", 16_000));
      const { result } = renderHook(() => usePortfolioState());
      await waitFor(() => expect(result.current.stats.totalValueKnown).toBe(true));
      act(() => result.current.setSelectedTimeRange("1D"));
      await waitFor(() => expect(result.current.plChartData["1D"]).toHaveLength(1));

      act(() => result.current.setSelectedTimeRange("ALL"));
      expect(result.current.plChartLoading).toBe(false);
      expect(result.current.plChartData.ALL).toEqual([
        { timestamp: "2026-08-09T00:00:00.000Z", cumulativePL: 15_000 },
      ]);
      act(() => result.current.setSelectedTimeRange("1D"));
      await act(async () => {});

      expect(result.current.plChartData["1D"]).toHaveLength(1);
      expect(mocks.getPortfolio).toHaveBeenCalledTimes(1);
      expect(mocks.getAssetMonitoringHistory).toHaveBeenCalledTimes(1);
    });

    it("reads a cached range again after a refresh event", async () => {
      vi.useFakeTimers();
      mocks.getPortfolio
        .mockResolvedValueOnce(completePortfolioResponse("ALL", 15_000))
        .mockResolvedValueOnce(completePortfolioResponse("ALL", 17_000));
      mocks.getAssetMonitoringHistory
        .mockResolvedValueOnce(history("1D", 16_000))
        .mockRejectedValueOnce(rateLimitedPortfolioRead(1))
        .mockResolvedValueOnce(history("1D", 18_000));
      const { result } = renderHook(() => usePortfolioState());
      await act(async () => {});
      act(() => result.current.setSelectedTimeRange("1D"));
      await act(async () => {});
      act(() => result.current.setSelectedTimeRange("ALL"));

      // A wallet change refreshes the visible range only.
      act(() => publishPortfolioInvalidation({ walletId: activeWalletId }));
      await act(async () => vi.advanceTimersByTimeAsync(20_000));
      expect(mocks.getPortfolio).toHaveBeenCalledTimes(2);
      expect(mocks.getPortfolio.mock.calls[1]?.[0].timeframe).toBe("ALL");
      expect(mocks.getAssetMonitoringHistory).toHaveBeenCalledTimes(1);

      act(() => result.current.setSelectedTimeRange("1D"));
      await act(async () => {});
      expect(mocks.getAssetMonitoringHistory).toHaveBeenCalledTimes(2);
      await advanceInSteps(10_000);
      expect(mocks.getAssetMonitoringHistory).toHaveBeenCalledTimes(2);
      await advanceInSteps(15_000);
      expect(mocks.getAssetMonitoringHistory).toHaveBeenCalledTimes(3);
      expect(result.current.plChartData["1D"]).toEqual([
        { timestamp: "2026-08-09T00:00:00.000Z", cumulativePL: 18_000 },
      ]);
    });

    it("keeps a refreshed range when an older history read ends later", async () => {
      vi.useFakeTimers();
      const day = deferred<ReturnType<typeof history>>();
      mocks.getPortfolio
        .mockResolvedValueOnce(completePortfolioResponse("ALL", 15_000))
        .mockResolvedValueOnce(completePortfolioResponse("1D", 18_000));
      mocks.getAssetMonitoringHistory.mockReturnValueOnce(day.promise);
      const { result } = renderHook(() => usePortfolioState());
      await act(async () => {});
      act(() => result.current.setSelectedTimeRange("1D"));
      act(() => publishPortfolioInvalidation({ walletId: activeWalletId }));
      await advanceInSteps(15_000);
      expect(result.current.stats.totalValueMsat).toBe(18_000);

      await act(async () => day.resolve(history("1D", 16_000)));

      expect(result.current.plChartData["1D"]).toEqual([
        { timestamp: "2026-08-09T00:00:00.000Z", cumulativePL: 18_000 },
      ]);
    });

    it("reports a failed history read with the monitoring error", async () => {
      mocks.getPortfolio.mockResolvedValueOnce(completePortfolioResponse("ALL", 15_000));
      mocks.getAssetMonitoringHistory.mockRejectedValueOnce(new Error("unavailable"));
      const { result } = renderHook(() => usePortfolioState());
      await waitFor(() => expect(result.current.stats.totalValueKnown).toBe(true));

      act(() => result.current.setSelectedTimeRange("1D"));

      await waitFor(() => expect(result.current.monitoring.error).toBe("unavailable"));
      expect(result.current.plChartLoading).toBe(false);
      expect(result.current.stats.totalValueMsat).toBe(15_000);
    });

    it("keeps the retained display while the monitor is unavailable", async () => {
      mocks.getPortfolio
        .mockResolvedValueOnce(completePortfolioResponse("ALL", 15_000))
        .mockRejectedValueOnce(new Error("unavailable"));
      const { result } = renderHook(() => usePortfolioState());
      await waitFor(() => expect(result.current.stats.totalValueKnown).toBe(true));
      act(() => publishPortfolioInvalidation({ walletId: activeWalletId }));
      await waitFor(() => expect(result.current.monitoring.retainingDisplay).toBe(true));

      act(() => result.current.setSelectedTimeRange("1D"));

      expect(mocks.getAssetMonitoringHistory).not.toHaveBeenCalled();
      expect(result.current.monitoring).toMatchObject({
        retainingDisplay: true,
        stale: true,
        error: "unavailable",
      });
      expect(result.current.stats.totalValueMsat).toBe(15_000);
      expect(result.current.plChartData["1D"]).toEqual([]);
      expect(result.current.plChartLoading).toBe(false);
    });

    it("shows the latest response while the shown data is building", async () => {
      mocks.getPortfolio
        .mockResolvedValueOnce(completePortfolioResponse("ALL", 15_000))
        .mockResolvedValueOnce(buildingUnvaluedPortfolioResponse())
        .mockReturnValue(new Promise(() => {}));
      mocks.getAssetMonitoringHistory.mockReturnValue(new Promise(() => {}));
      const { result, unmount } = renderHook(() => usePortfolioState());
      await waitFor(() => expect(result.current.stats.totalValueKnown).toBe(true));
      act(() => publishPortfolioInvalidation({ walletId: activeWalletId }));
      await waitFor(() => expect(result.current.monitoring.building).toBe(true));

      act(() => result.current.setSelectedTimeRange("1M"));

      expect(result.current.stats.totalValueKnown).toBe(false);
      expect(result.current.monitoring.stale).toBe(true);
      expect(result.current.plChartLoading).toBe(false);
      unmount();
    });

    it("keeps the latest display while a claim is in progress", async () => {
      mocks.getPortfolio.mockResolvedValueOnce(completePortfolioResponse("ALL", 15_000));
      mocks.getAssetMonitoringHistory.mockReturnValue(new Promise(() => {}));
      const { result } = renderHook(() => usePortfolioState());
      await waitFor(() => expect(result.current.stats.totalValueKnown).toBe(true));
      mocks.positionSnapshot = {
        positions: [{ ...localPosition, claimRecoveryPending: true, canClaimPayout: true }],
        marketCatalogue: new Map(),
        catalogueConditionIds: new Set(),
      };

      act(() => result.current.setSelectedTimeRange("1D"));

      expect(result.current.monitoring.stale).toBe(false);
      expect(result.current.stats.totalValueLoading).toBe(false);
      expect(result.current.plChartData["1D"]).toEqual([]);
    });
  });
});
