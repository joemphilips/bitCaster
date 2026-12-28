import { createDisplayResyncRepair } from "@bitcaster/client-sdk/displayResync";
import { PortfolioReadBudget } from "@bitcaster/client-sdk/engineClient";
import { useState, useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { useTranslation } from "react-i18next";
import {
  db,
  getCanonicalCurrentProofs,
  isCtfProof,
  type BitcasterDB,
  type StoredProof,
} from "@/stores/proof-db";
import { readCanonicalPortfolioCustody } from "@/stores/portfolio-custody";
import { useWalletStore } from "@/stores/wallet";
import { useSettingsStore } from "@/stores/settings";
import { useActivityLogStore } from "@/stores/activity-log";
import { readOnchainDeposits } from "@/lib/browserOnchainDeposit";
import { readFunderSharePayouts } from "@/lib/browserFunderShare";
import { readOnchainWithdrawals } from "@/lib/browserDurableWalletMelt";
import { safeHostname } from "@/lib/url";
import { canonicalizeOutcomeSet } from "@bitcaster/client-sdk/outcomeSets";
import { ctfNumericPayout } from "@bitcaster/client-sdk/ctfNumericPayout";
import { futuresTitle, hasNextMarket } from "@/lib/numericMarket";
import { normalizeUrl } from "@/lib/url";
import { createAuthenticatedBrowserEngineClient, type MarketCatalogueEntry } from "@/lib/markets";
import {
  activeBrowserWalletScopeId,
  browserWalletIdFromMnemonic,
  browserWalletScopeIdFromMnemonic,
} from "@/lib/browserWalletProfile";
import {
  cashuAmountToMarketSubunits,
  parseCashuProofUnit,
  parseMarketDivisibility,
  type MarketBaseAsset,
} from "@bitcaster/client-sdk/marketUnits";
import { groupAmountsByUnit } from "@/lib/formatAmount";
import type {
  WalletState,
  BaseCurrency,
  PLTimeSelector,
  PLChartData,
  PLChartDataPoint,
  PortfolioStats,
  UserProfile,
  Position,
  Fund,
  ActivityDisplayItem,
  CreatedMarket,
  PortfolioMonitoringState,
  PortfolioHoldingsReads,
} from "@/types/portfolio";
import { amountToNumber } from "@bitcaster/client-sdk/proofSelection";
import type { ActivityStatus } from "@bitcaster/client-sdk/activityLog";
import { assertNever } from "@/lib/enumDiscipline";
import { deriveDurableCustodyScopeId } from "@bitcaster/client-sdk/durableCustody";
import {
  classifyHeldPosition,
  summarizeHeldPositions,
} from "@bitcaster/client-sdk/heldPositionStatus";
import type {
  AssetMonitoringAssetReference,
  AssetMonitoringAssetResponse,
  AssetMonitoringConditionalAssetReference,
  AssetMonitoringHistoryResponse,
  AssetMonitoringPortfolioResponse,
} from "@bitcaster/client-sdk/assetMonitoring";
import {
  computeAssetMonitoringOutcomeUniverseDigest,
  decodeAssetMonitoringWalletId,
} from "@bitcaster/client-sdk/assetMonitoring";
import {
  listenForPortfolioInvalidation,
  type PortfolioInvalidation,
} from "@/lib/portfolioInvalidation";
import { observePortfolioValuations } from "@/lib/marketHub";
import { getNostrSignerRevision, subscribeToNostrSignerRevision } from "@/lib/nostr";
import { useActivityCatalogue } from "@/hooks/useActivityCatalogue";
import { loadMarketCatalogue } from "@/lib/marketCatalogueBatches";
import { useWalletRecoveryReadPosition } from "@/hooks/useWalletRecoveryReadPosition";
import type {
  WalletRecoveryHoldingsRead,
  WalletRecoveryTag,
} from "@bitcaster/client-sdk/walletRecoveryStatus";

function isPendingActivity(status: ActivityStatus): boolean {
  switch (status) {
    case "pending":
      return true;
    case "completed":
    case "Failed":
      return false;
    default:
      return assertNever(status);
  }
}

// All mounts in this tab share the same Portfolio and range history permits.
export const portfolioReadBudget = new PortfolioReadBudget();

/** Where a local holdings read began (issue #161). */
type LocalHoldingsReadStart = {
  scopeId: string;
  tag: WalletRecoveryTag;
  /** The latest completed recovery pass when the read began. */
  afterPassSeq: number;
};

type PortfolioPositionSnapshot = LocalHoldingsReadStart & {
  /** Null when the canonical custody read was unavailable or failed. */
  positions: Position[] | null;
  marketCatalogue: Map<string, MarketCatalogueEntry>;
  /** Conditions whose catalogue read completed. A missing market is still read. */
  catalogueConditionIds: ReadonlySet<string>;
};
type PortfolioFundsSnapshot = LocalHoldingsReadStart & {
  /** Null when the canonical custody read was unavailable or failed. */
  funds: (Fund & { mintName: string })[] | null;
};
const EMPTY_MARKET_CATALOGUE = new Map<string, MarketCatalogueEntry>();

/**
 * The typed read of one local holdings snapshot. A missing snapshot is not
 * read yet. A null value is a failed read, never an empty list.
 */
function localHoldingsRead<T>(
  snapshot: LocalHoldingsReadStart | undefined,
  value: readonly T[] | null | undefined,
): WalletRecoveryHoldingsRead<T> {
  if (snapshot === undefined) return { kind: "unhydrated" };
  if (value == null) return { kind: "failed" };
  return { kind: "ok", tag: snapshot.tag, afterPassSeq: snapshot.afterPassSeq, value };
}

interface PortfolioState {
  walletState: WalletState;
  baseCurrency: BaseCurrency;
  selectedTimeRange: PLTimeSelector;
  profile: UserProfile;
  plChartData: PLChartData;
  /** Only the chart waits: the history of the selected range is loading. */
  plChartLoading: boolean;
  stats: PortfolioStats;
  positions: Position[];
  funds: Fund[];
  activity: ActivityDisplayItem[];
  createdMarkets: CreatedMarket[];
  positionsTab: "active" | "closed";
  monitoring: PortfolioMonitoringState;
  holdings: PortfolioHoldingsReads;
}

const EMPTY_PL_CHART_DATA: PLChartData = { "1D": [], "1W": [], "1M": [], ALL: [] };

const DEFAULT_PROFILE: UserProfile = { displayName: "", avatarUrl: null, bio: "" };

export function computeStats(positions: Position[], funds: Fund[]): PortfolioStats {
  const activePositions = positions.filter((p) => p.status === "active");
  const valuedActivePositions = activePositions.filter((p) => p.valueKnown !== false);
  const positionsValueByUnit = groupAmountsByUnit(
    valuedActivePositions,
    (p) => p.baseAsset,
    (p) => p.currentValueMsat,
  );
  const fundValueByUnit = groupAmountsByUnit(
    funds,
    (f) => (f.unit === "sats" ? "sat" : f.unit),
    (f) => f.amount,
  );
  const totalValueByUnit = groupAmountsByUnit(
    [...positionsValueByUnit, ...fundValueByUnit],
    (entry) => entry.unit,
    (entry) => entry.amount,
  );
  const positionsValueMsat =
    positionsValueByUnit.find((entry) => entry.unit === "sat")?.amount ?? 0;
  const totalValueMsat = totalValueByUnit.find((entry) => entry.unit === "sat")?.amount ?? 0;
  const positionsValueKnown = positions.every((position) => position.valueKnown !== false);
  return {
    positionsValueMsat,
    totalValueMsat,
    positionsValueKnown,
    totalValueKnown: positionsValueKnown,
    positionsValueByUnit,
    totalValueByUnit,
    predictionsCount: positions.length,
  };
}

function isBinaryYesNoUniverse(outcomes: readonly string[]): boolean {
  if (outcomes.length !== 2) return false;
  const normalized = new Set(outcomes.map((outcome) => outcome.toUpperCase()));
  return normalized.has("YES") && normalized.has("NO");
}

function positionSide(
  outcomeCollection: string,
  market: MarketCatalogueEntry | undefined,
): Position["side"] {
  if (!market || !isBinaryYesNoUniverse(market.outcomes)) return "Outcome";
  if (!market.outcomes.includes(outcomeCollection)) return "Outcome";
  const normalized = outcomeCollection.toUpperCase();
  if (normalized === "YES") return "yes";
  if (normalized === "NO") return "no";
  return "Outcome";
}

function outcomeDisplayColor(
  outcomeCollection: string,
  market: MarketCatalogueEntry | undefined,
): string | undefined {
  if (
    !market ||
    isBinaryYesNoUniverse(market.outcomes) ||
    outcomeCollection.includes("|") ||
    !market.outcomes.includes(outcomeCollection)
  )
    return undefined;
  const color = market.outcomeDetails?.find((detail) => detail.name === outcomeCollection)?.color;
  return typeof color === "string" ? color : undefined;
}

function numericEnd(status: MarketCatalogueEntry["numericStatus"]) {
  if (!status?.end && status?.resultValue == null) return null;
  return status.end?.reason === "knock-out" ? ("early" as const) : ("on-time" as const);
}

export function enrichPositionWithCatalogue(
  position: Position,
  market: MarketCatalogueEntry | undefined,
): Position {
  const outcomeCollection = position.outcomeId ?? position.outcomeLabel ?? "";
  const { numeric, numericStatus } = market ?? {};
  return {
    ...position,
    marketTitle: market?.title ?? position.marketTitle,
    marketImageUrl: market?.thumbnailUrl ?? position.marketImageUrl,
    side: positionSide(outcomeCollection, market),
    outcomeColor: outcomeDisplayColor(outcomeCollection, market),
    ...(market &&
      numeric && {
        futures: {
          facts: numeric,
          ended: numericEnd(numericStatus),
          next:
            !!numericStatus &&
            hasNextMarket(market.conditionId, numeric, {
              ...numericStatus,
              result: numericStatus.resultValue,
            }),
        },
      }),
  };
}

function conditionLabel(conditionId: string): string {
  return `Condition ${conditionId.slice(0, 12)}`;
}

function monitoringAssetValue(asset: AssetMonitoringAssetResponse): number {
  return asset.estimatedValueMsat ?? 0;
}

export function canonicalMonitoringAssetIdentity(asset: AssetMonitoringAssetReference): string {
  const common = [asset.kind, asset.canonicalMintUrl, asset.cashuUnit, asset.displayBaseAsset];
  switch (asset.kind) {
    case "collateral":
      return JSON.stringify(common);
    case "conditional":
      return JSON.stringify([
        ...common,
        asset.conditionId,
        asset.parentConditionId,
        asset.outcomeUniverseDigest,
        asset.internalOutcomeSetId,
      ]);
  }
}

function sameMonitoringAsset(
  left: AssetMonitoringAssetResponse,
  right: AssetMonitoringAssetResponse,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export type MonitoringAssetAppendResult =
  | { kind: "appended"; assets: AssetMonitoringAssetResponse[] }
  | { kind: "duplicate" | "conflict"; assets: AssetMonitoringAssetResponse[] };

export function appendMonitoringAssets(
  existing: AssetMonitoringAssetResponse[],
  incoming: AssetMonitoringAssetResponse[],
): MonitoringAssetAppendResult {
  const known = new Map(
    existing.map((asset) => [canonicalMonitoringAssetIdentity(asset.asset), asset]),
  );
  for (const asset of incoming) {
    const identity = canonicalMonitoringAssetIdentity(asset.asset);
    const current = known.get(identity);
    if (!current) {
      known.set(identity, asset);
      continue;
    }
    return {
      kind: sameMonitoringAsset(current, asset) ? "duplicate" : "conflict",
      assets: existing,
    };
  }
  return { kind: "appended", assets: [...existing, ...incoming] };
}

function localMonitoringAssetIdentity(
  position: {
    mintUrl: string;
    conditionId: string;
    outcomeCollection: string;
    baseAsset: MarketBaseAsset;
    unit: string;
  },
  market: MarketCatalogueEntry | undefined,
): string | null {
  if (!market || position.baseAsset !== "sat" || position.unit !== "msat") return null;
  const selected = position.outcomeCollection.split("|");
  try {
    if (
      selected.length >= market.outcomes.length ||
      canonicalizeOutcomeSet(selected) !== position.outcomeCollection ||
      !selected.every((outcome) => market.outcomes.includes(outcome))
    )
      return null;
    const asset: AssetMonitoringConditionalAssetReference = {
      canonicalMintUrl: position.mintUrl,
      kind: "conditional",
      cashuUnit: "msat",
      displayBaseAsset: position.baseAsset,
      conditionId: position.conditionId,
      parentConditionId: "0".repeat(64),
      outcomeUniverseDigest: computeAssetMonitoringOutcomeUniverseDigest(
        [...market.outcomes].sort(),
      ),
      internalOutcomeSetId: position.outcomeCollection,
    };
    return canonicalMonitoringAssetIdentity(asset);
  } catch {
    // Missing or invalid display metadata must not hide local custody or its actions.
    return null;
  }
}

function monitoringPosition(asset: AssetMonitoringAssetResponse): Position | null {
  if (asset.asset.kind !== "conditional") return null;
  const value = monitoringAssetValue(asset);
  const conditionId = asset.asset.conditionId;
  const identity = canonicalMonitoringAssetIdentity(asset.asset);
  const divisibility = parseMarketDivisibility(
    (asset as AssetMonitoringAssetResponse & { divisibility?: unknown }).divisibility,
  );
  return {
    id: `monitoring:${identity}`,
    marketId: conditionId,
    marketTitle: conditionLabel(conditionId),
    marketImageUrl: "",
    side: "Outcome",
    outcomeId: asset.asset.internalOutcomeSetId,
    outcomeLabel: asset.asset.internalOutcomeSetId,
    canSell: false,
    canClaimPayout: false,
    canDiscard: false,
    monitoringAssetIdentity: identity,
    baseAsset: "sat",
    divisibility: divisibility ?? undefined,
    currentValueMsat: value,
    valueKnown: asset.valuationStatus === "valued" && asset.estimatedValueMsat != null,
    status: "active",
    isWinner: false,
    isLoser: false,
    isPending: false,
    acquiredDate: "",
    mintUrl: asset.asset.canonicalMintUrl,
  };
}

type LocalFundMint = { readonly url: string; readonly info?: Record<string, unknown> };

/** Groups canonical, spendable product proofs for the read-only Funds view. */
export function buildLocalFunds(
  proofs: readonly StoredProof[],
  mints: readonly LocalFundMint[],
): (Fund & { mintName: string })[] {
  const balanceByMintAndAsset = new Map<
    string,
    { mintUrl: string; baseAsset: MarketBaseAsset; unit: "msat"; amount: number }
  >();
  for (const proof of proofs) {
    const unit = parseCashuProofUnit(proof.unit);
    if (!unit) {
      throw new Error(`Stored proof has unsupported unit '${String(proof.unit)}'`);
    }
    if (
      isCtfProof(proof) ||
      proof.reservedBy !== undefined ||
      proof.terminalOperationId !== undefined ||
      unit !== "msat"
    )
      continue;
    // Canonical custody rows carry the normalized mint and product asset
    // metadata before this helper runs. Product regular assets are msat
    // displayed as sats.
    if (proof.baseAsset !== "sat") continue;
    const key = `${proof.mintUrl}:msat:sat`;
    const current = balanceByMintAndAsset.get(key);
    balanceByMintAndAsset.set(key, {
      mintUrl: proof.mintUrl,
      baseAsset: "sat",
      unit: "msat",
      amount:
        (current?.amount ?? 0) + cashuAmountToMarketSubunits(amountToNumber(proof.amount), "msat"),
    });
  }
  return [...balanceByMintAndAsset.values()].map(({ mintUrl, baseAsset, unit, amount }) => {
    const mintInfo = mints.find((mint) => mint.url === mintUrl);
    const name = mintInfo?.info?.name;
    return {
      id: `${mintUrl}:${unit}:${baseAsset}`,
      unit: "sats" as const,
      amount,
      mintUrl,
      mintName: typeof name === "string" ? name : safeHostname(mintUrl),
    };
  });
}

/** Reads the canonical spendable source used by the local Funds fallback. */
export async function readCanonicalLocalFunds(
  scopeId: string,
  mints: readonly LocalFundMint[],
  database: BitcasterDB = db,
): Promise<(Fund & { mintName: string })[] | null> {
  const proofs = await getCanonicalCurrentProofs(scopeId, database);
  return proofs === null ? null : buildLocalFunds(proofs, mints);
}

export function mergeMonitoringPositions(
  monitoringPositions: Position[],
  localPositions: Position[],
): Position[] {
  const unmatchedLocal = new Set(localPositions);
  const localByAsset = new Map(
    localPositions
      .filter((position) => position.monitoringAssetIdentity !== undefined)
      .map((position) => [position.monitoringAssetIdentity!, position] as const),
  );
  const merged = monitoringPositions.map((monitoringPosition) => {
    const key = monitoringPosition.monitoringAssetIdentity;
    if (!key) return monitoringPosition;
    const local = localByAsset.get(key);
    if (!local) return monitoringPosition;
    localByAsset.delete(key);
    unmatchedLocal.delete(local);
    return {
      ...local,
      currentValueMsat: monitoringPosition.currentValueMsat,
      valueKnown: monitoringPosition.valueKnown,
    };
  });
  return [...merged, ...unmatchedLocal];
}

export function mapMonitoringPortfolio(response: AssetMonitoringPortfolioResponse): {
  stats: PortfolioStats;
  positions: Position[];
  funds: Fund[];
  monitoring: Omit<
    PortfolioMonitoringState,
    "error" | "assetPageError" | "hasMoreAssets" | "loadingMoreAssets" | "retainingDisplay"
  >;
} {
  const positions = response.assets.assets
    .map(monitoringPosition)
    .filter((position): position is Position => position !== null);
  const funds = response.assets.assets
    .filter((asset) => asset.asset.kind === "collateral")
    .map(
      (asset): Fund => ({
        id: `monitoring:${canonicalMonitoringAssetIdentity(asset.asset)}`,
        unit: "sats",
        amount:
          asset.availableValueMsat ??
          cashuAmountToMarketSubunits(asset.availableSubunits, asset.asset.cashuUnit),
        mintUrl: asset.asset.canonicalMintUrl,
        monitoringAssetIdentity: canonicalMonitoringAssetIdentity(asset.asset),
      }),
    );
  const positionsValueKnown =
    response.assets.nextCursor == null &&
    response.summary.unvaluedAssetCount === 0 &&
    !response.assets.incomplete &&
    !response.assets.building &&
    positions.every((position) => position.valueKnown !== false);
  const positionsValueMsat = positions
    .filter((position) => position.valueKnown !== false)
    .reduce((total, position) => total + position.currentValueMsat, 0);
  const totalValueKnown =
    response.summary.estimatedTotalValueMsat !== null &&
    response.summary.unvaluedAssetCount === 0 &&
    !response.summary.incomplete &&
    !response.summary.building;
  return {
    stats: {
      positionsValueMsat,
      totalValueMsat: response.summary.estimatedTotalValueMsat ?? 0,
      positionsValueKnown,
      totalValueKnown,
      positionsValueByUnit: positionsValueKnown
        ? [{ unit: "sat", amount: positionsValueMsat }]
        : undefined,
      totalValueByUnit: totalValueKnown
        ? [{ unit: "sat", amount: response.summary.estimatedTotalValueMsat! }]
        : undefined,
      predictionsCount: positions.length,
    },
    positions,
    funds,
    monitoring: {
      stale: response.summary.stale || response.assets.stale || response.history.stale,
      incomplete:
        response.summary.incomplete ||
        response.assets.incomplete ||
        response.assets.nextCursor != null ||
        response.history.incomplete,
      building: response.summary.building || response.assets.building || response.history.building,
      unvaluedAssetCount: response.summary.unvaluedAssetCount,
      hasPendingOutgoing: response.assets.assets.some((asset) => asset.pendingOutgoingSubunits > 0),
      pendingOutgoingValueMsat: response.summary.pendingOutgoingValueMsat,
      liveUpdateCoverageLimited: false,
    },
  };
}

function historyComplete(history: AssetMonitoringHistoryResponse): boolean {
  return (
    !history.incomplete &&
    !history.building &&
    history.points.every((point) => point.estimatedTotalValueMsat !== null)
  );
}

function historyChart(history: AssetMonitoringHistoryResponse | undefined): PLChartDataPoint[] {
  if (history === undefined || !historyComplete(history)) return [];
  return history.points.map((point) => ({
    timestamp: point.asOf,
    cumulativePL: point.estimatedTotalValueMsat!,
  }));
}

type RangeHistories = {
  scopeKey: string;
  entries: Partial<
    Record<PLTimeSelector, { history: AssetMonitoringHistoryResponse; generation: number }>
  >;
} | null;

/** Adds a history read. A read that started before the shown one never replaces it. */
function withRangeHistory(
  current: RangeHistories,
  scopeKey: string,
  timeframe: PLTimeSelector,
  history: AssetMonitoringHistoryResponse,
  generation: number,
): RangeHistories {
  const entries = current?.scopeKey === scopeKey ? current.entries : {};
  if ((entries[timeframe]?.generation ?? -1) > generation) return current;
  return { scopeKey, entries: { ...entries, [timeframe]: { history, generation } } };
}

export function usePortfolioState(): PortfolioState & {
  setSelectedTimeRange: (range: PLTimeSelector) => void;
  setPositionsTab: (tab: "active" | "closed") => void;
  recordCashOut: (positionId: string) => void;
  dismissMonitoringError: () => void;
  loadMoreAssets: () => void;
  dismissAssetPageError: () => void;
} {
  const { t } = useTranslation();
  const [baseCurrency] = useState<BaseCurrency>("BTC");
  const [selectedTimeRange, setSelectedTimeRange] = useState<PLTimeSelector>("ALL");
  // A portfolio read takes the range selected when it starts. A range change
  // alone reads only the history of that range.
  const selectedTimeRangeRef = useRef<PLTimeSelector>("ALL");
  const [rangeSelection, setRangeSelection] = useState(0);
  const handledRangeSelection = useRef(0);
  // The history of each range of one scope. Every event that refreshes the
  // page starts a new generation. A history from an older generation stays
  // on screen until a read replaces it, but a range change reads it again.
  const [rangeHistories, setRangeHistories] = useState<RangeHistories>(null);
  const historyGenerationRef = useRef(0);
  const invalidateRangeHistories = useCallback(() => {
    historyGenerationRef.current += 1;
  }, []);
  const [monitoringResponse, setMonitoringResponse] = useState<{
    key: string;
    value: AssetMonitoringPortfolioResponse;
  } | null>(null);
  const [monitoringError, setMonitoringError] = useState<"unavailable" | null>(null);
  const signerRevision = useSyncExternalStore(
    subscribeToNostrSignerRevision,
    getNostrSignerRevision,
    getNostrSignerRevision,
  );
  const [builtMonitoringKey, setBuiltMonitoringKey] = useState<string | null>(null);
  const [loadingMonitoringKey, setLoadingMonitoringKey] = useState<string | null>(null);
  // A 429 is a wait, not an unavailable monitor: the scope shows loading
  // values and local data until its retry ends.
  const [rateLimitedMonitoringKey, setRateLimitedMonitoringKey] = useState<string | null>(null);
  const [monitoringAssets, setMonitoringAssets] = useState<{
    key: string;
    generation: number;
    assets: AssetMonitoringAssetResponse[];
    nextCursor: string | null;
  } | null>(null);
  const [assetPageError, setAssetPageError] = useState<{
    key: string;
    generation: number;
  } | null>(null);
  const [loadingMoreAssets, setLoadingMoreAssets] = useState(false);
  const [monitoringUnavailable, setMonitoringUnavailable] = useState(false);
  const [portfolioRefreshEpoch, setPortfolioRefreshEpoch] = useState(0);
  const requestedMonitoringKey = useRef<string | null>(null);
  const activeMonitoringKey = useRef<string | null>(null);
  const activeMonitoringRequest = useRef(0);
  const activeAssetPageRequest = useRef(0);
  const assetPageInFlight = useRef(false);
  const activePortfolioRead = useRef<{
    monitoringKey: string;
    requestKey: string;
    requestId: number;
    controller: AbortController;
  } | null>(null);
  const automaticRefreshScheduled = useRef(false);
  const portfolioObserver = useRef<ReturnType<typeof observePortfolioValuations> | null>(null);
  const portfolioRepair = useRef<ReturnType<typeof createDisplayResyncRepair> | null>(null);
  const portfolioRepairWaiter = useRef<{
    key: string;
    minimumRequest: number;
    signal: AbortSignal;
    controller?: AbortController;
    resolve: () => void;
    reject: (error: Error) => void;
  } | null>(null);
  const portfolioObserverRefresh = useRef<() => void>(() => {});
  const subscribedConditionIds = useRef<string[] | null>(null);
  const [positionsTab, setPositionsTab] = useState<"active" | "closed">("active");

  const nostrProfile = useSettingsStore((s) => s.nostrProfile);
  const connectionStatus = useSettingsStore((s) => s.signerConnectionStatus);
  const profile: UserProfile = useMemo(() => {
    if (connectionStatus !== "connected" || !nostrProfile) return DEFAULT_PROFILE;
    return {
      displayName: nostrProfile.displayName,
      avatarUrl: nostrProfile.avatar || null,
      bio: nostrProfile.bio,
    };
  }, [connectionStatus, nostrProfile]);

  const activityItems = useActivityLogStore((s) => s.items);
  const [createdMarkets] = useState<CreatedMarket[]>([]);
  // Positions and funds are both wallet-local. CTF proofs are market
  // positions; base proofs are spendable ecash funds.
  const storeMints = useWalletStore((s) => s.mints);
  const walletMnemonic = useWalletStore((s) => s.mnemonic);
  const walletAccount = useWalletStore((s) => s.pairedPubkey);
  const activeMint = useWalletStore((s) => normalizeUrl(s.activeMintUrl ?? ""));
  const walletState: WalletState = walletMnemonic ? "ready" : "none";
  const walletId = useMemo(() => browserWalletIdFromMnemonic(walletMnemonic), [walletMnemonic]);
  const walletScopeId = useMemo(
    () =>
      walletId === null ? null : deriveDurableCustodyScopeId({ scopeKind: "wallet", walletId }),
    [walletId],
  );
  const storeMintUrls = useMemo(() => storeMints.map(({ url }) => url), [storeMints]);
  // Each holdings read records this position, and a new one starts a new read.
  const recoveryRead = useWalletRecoveryReadPosition(walletScopeId, storeMintUrls);
  const displayScopeKey =
    walletState === "ready" && walletId !== null
      ? `${walletId}:${signerRevision}:${nostrProfile?.pubkey ?? ""}`
      : null;
  // Derive local rows on every journal change, including recovery. Never sync them to relays.
  const derivedActivity = useLiveQuery(
    async function readDerivedActivity() {
      const scopeId = recoveryRead.tag?.activation.scopeId;
      if (!walletId || !scopeId || activeBrowserWalletScopeId() !== scopeId) return null;
      const items = await Promise.all([
        readOnchainDeposits(db, walletId).catch(() => []),
        readOnchainWithdrawals(db, scopeId).catch(() => []),
        readFunderSharePayouts(walletId).catch(() => []),
      ]);
      return { account: walletAccount, items: items.flat() };
    },
    [walletId, walletAccount, recoveryRead.tag],
  );
  const activity = useMemo(() => {
    if (!walletId) return [];
    // The query keeps its last result until the read of another account ends.
    const derived =
      derivedActivity && derivedActivity.account === walletAccount ? derivedActivity.items : [];
    const items = [...activityItems, ...derived].filter((item) => item.walletId === walletId);
    // Undated withdrawals stay visible at the top while pending.
    const pending = (item: ActivityDisplayItem) =>
      Number(!item.date && isPendingActivity(item.status));
    return items.sort((a, b) => pending(b) - pending(a) || b.date.localeCompare(a.date));
  }, [activityItems, derivedActivity, walletAccount, walletId]);
  // The portfolio read is a signed engine read. Without a connected signer,
  // the page sends no read and shows only the wallet data in this browser.
  const signerConnected = connectionStatus === "connected";
  const monitoringKey = signerConnected ? displayScopeKey : null;
  // Without a signer, the catalogue read does not wait for the monitor. A
  // wallet scope that was read so keeps that catalogue after a login, so its
  // rows do not go back to loading. An extension login can wait for a long
  // time, so "connecting" also reads without the monitor.
  const [unsignedCatalogueScope, setUnsignedCatalogueScope] = useState<string | null>(null);
  if (!signerConnected && walletScopeId !== null && unsignedCatalogueScope !== walletScopeId) {
    setUnsignedCatalogueScope(walletScopeId);
  }
  const catalogueWithoutMonitor =
    !signerConnected || (walletScopeId !== null && unsignedCatalogueScope === walletScopeId);
  const monitoringReady = monitoringResponse?.key === monitoringKey;
  const monitoringRateLimited =
    monitoringKey !== null && rateLimitedMonitoringKey === monitoringKey;
  useEffect(() => {
    setBuiltMonitoringKey(null);
    setRangeHistories(null);
    setMonitoringError(null);
    setMonitoringUnavailable(false);
    setRateLimitedMonitoringKey(null);
    setLoadingMoreAssets(false);
  }, [displayScopeKey]);

  const abortActivePortfolioRead = useCallback(() => {
    const read = activePortfolioRead.current;
    if (!read) return;
    activePortfolioRead.current = null;
    setLoadingMonitoringKey(null);
    if (requestedMonitoringKey.current === read.requestKey) {
      requestedMonitoringKey.current = null;
    }
    activeMonitoringRequest.current += 1;
    read.controller.abort();
  }, []);

  // A notice during a read needs one follow-up. A pending send covers earlier notices.
  const requestAutomaticPortfolioRead = useCallback(
    function request(): void {
      if (monitoringKey === null || walletId === null) return;
      invalidateRangeHistories();
      if (activePortfolioRead.current?.monitoringKey === monitoringKey) {
        automaticRefreshScheduled.current = true;
        return;
      }
      setPortfolioRefreshEpoch((current) => current + 1);
    },
    [invalidateRangeHistories, monitoringKey, walletId],
  );

  portfolioObserverRefresh.current = requestAutomaticPortfolioRead;

  useEffect(() => {
    const observer = observePortfolioValuations(
      () => portfolioObserverRefresh.current(),
      (token) => portfolioRepair.current?.request(token),
    );
    portfolioObserver.current = observer;
    subscribedConditionIds.current = null;
    return () => {
      if (portfolioObserver.current === observer) portfolioObserver.current = null;
      subscribedConditionIds.current = null;
      observer.dispose();
    };
  }, []);

  const portfolioMembershipScope = useRef(displayScopeKey);
  useEffect(() => {
    if (portfolioMembershipScope.current === displayScopeKey) return;
    portfolioMembershipScope.current = displayScopeKey;
    subscribedConditionIds.current = null;
    void portfolioObserver.current?.replaceConditionIds([]).catch(() => {});
  }, [displayScopeKey]);

  useEffect(() => {
    activeMonitoringKey.current = monitoringKey;
    automaticRefreshScheduled.current = false;
    const activeRead = activePortfolioRead.current;
    if (activeRead && activeRead.monitoringKey !== monitoringKey) abortActivePortfolioRead();
    return () => {
      automaticRefreshScheduled.current = false;
      if (activePortfolioRead.current?.monitoringKey === monitoringKey) {
        abortActivePortfolioRead();
      }
      if (activeMonitoringKey.current === monitoringKey) activeMonitoringKey.current = null;
    };
  }, [abortActivePortfolioRead, monitoringKey]);

  useEffect(() => {
    if (monitoringKey === null || walletId === null) return;
    const repair = createDisplayResyncRepair({
      initialJitterMs: 250,
      repair: async (signal) => {
        signal.throwIfAborted();
        await new Promise<void>((resolve, reject) => {
          const waiter: NonNullable<typeof portfolioRepairWaiter.current> = {
            key: monitoringKey,
            signal,
            minimumRequest: activeMonitoringRequest.current + 1,
            resolve: () => finish(),
            reject: (error: Error) => finish(error),
          };
          const abort = () => {
            if (waiter.controller) waiter.controller.abort();
            else finish(new Error("Portfolio repair scope changed."));
          };
          const finish = (error?: Error) => {
            signal.removeEventListener("abort", abort);
            if (portfolioRepairWaiter.current === waiter) portfolioRepairWaiter.current = null;
            if (error) reject(error);
            else resolve();
          };
          portfolioRepairWaiter.current = waiter;
          signal.addEventListener("abort", abort, { once: true });
          requestAutomaticPortfolioRead();
        });
        signal.throwIfAborted();
      },
    });
    portfolioRepair.current = repair;
    return () => {
      if (portfolioRepair.current === repair) portfolioRepair.current = null;
      void repair.dispose();
    };
  }, [monitoringKey, walletId, requestAutomaticPortfolioRead]);

  const invalidatePortfolio = useCallback(
    (invalidation: PortfolioInvalidation) => {
      if (monitoringKey === null || walletId === null) return;
      try {
        if (decodeAssetMonitoringWalletId(invalidation.walletId) !== walletId) return;
      } catch {
        return;
      }
      // A change of this wallet's holdings is read as soon as the budget permits.
      requestAutomaticPortfolioRead();
    },
    [monitoringKey, requestAutomaticPortfolioRead, walletId],
  );

  useEffect(() => {
    return listenForPortfolioInvalidation(invalidatePortfolio);
  }, [invalidatePortfolio]);

  useEffect(() => {
    activeMonitoringKey.current = monitoringKey;
    if (monitoringKey === null || walletId === null) {
      requestedMonitoringKey.current = null;
      return;
    }
    const requestKey = `${monitoringKey}:${portfolioRefreshEpoch}`;
    if (requestedMonitoringKey.current === requestKey) return;
    requestedMonitoringKey.current = requestKey;
    const requestId = ++activeMonitoringRequest.current;
    const controller = new AbortController();
    const read = { monitoringKey, requestKey, requestId, controller };
    let timeframe: PLTimeSelector;
    let generation: number;
    const pendingRepair = portfolioRepairWaiter.current;
    const repairForRead =
      pendingRepair?.key === monitoringKey && requestId >= pendingRepair.minimumRequest
        ? pendingRepair
        : null;
    if (repairForRead) repairForRead.controller = controller;
    activePortfolioRead.current = read;
    setLoadingMonitoringKey(monitoringKey);
    activeAssetPageRequest.current += 1;
    assetPageInFlight.current = false;
    setMonitoringUnavailable(false);
    void portfolioReadBudget
      .read(
        () => {
          timeframe = selectedTimeRangeRef.current;
          generation = historyGenerationRef.current;
          if (!portfolioRepairWaiter.current) automaticRefreshScheduled.current = false;
          return createAuthenticatedBrowserEngineClient().getPortfolio(
            { walletId, timeframe, pageSize: 200 },
            controller.signal,
          );
        },
        controller.signal,
        () => setRateLimitedMonitoringKey(monitoringKey),
        portfolioRefreshEpoch === 0,
      )
      .then((value) => {
        if (
          activeMonitoringKey.current !== monitoringKey ||
          getNostrSignerRevision() !== signerRevision ||
          activeBrowserWalletScopeId() !== walletScopeId ||
          activeMonitoringRequest.current !== requestId ||
          activePortfolioRead.current !== read ||
          controller.signal.aborted
        )
          return;
        // Any 200 ends a 429 wait, also a 200 whose assets are unusable.
        setRateLimitedMonitoringKey(null);
        const initialAssets = appendMonitoringAssets([], value.assets.assets);
        if (initialAssets.kind !== "appended") {
          setMonitoringUnavailable(true);
          setMonitoringError("unavailable");
          const waiter = portfolioRepairWaiter.current;
          if (waiter?.key === monitoringKey && requestId >= waiter.minimumRequest)
            waiter.reject(new Error("Portfolio assets are unavailable."));
          return;
        }
        if (!value.summary.building && !value.assets.building && !value.history.building)
          setBuiltMonitoringKey(monitoringKey);
        setMonitoringResponse({ key: monitoringKey, value });
        setRangeHistories((current) =>
          withRangeHistory(current, monitoringKey, timeframe, value.history, generation),
        );
        setMonitoringAssets({
          key: monitoringKey,
          generation: requestId,
          assets: initialAssets.assets,
          nextCursor: value.assets.nextCursor ?? null,
        });
        setLoadingMoreAssets(false);
        setMonitoringError(null);
        const waiter = portfolioRepairWaiter.current;
        if (waiter?.key === monitoringKey && requestId >= waiter.minimumRequest) {
          if (
            value.summary.building ||
            value.assets.building ||
            value.history.building ||
            value.summary.incomplete ||
            value.assets.incomplete ||
            value.history.incomplete
          )
            waiter.reject(new Error("Portfolio repair is not complete."));
          else waiter.resolve();
        }
      })
      .catch(() => {
        if (
          activeMonitoringKey.current !== monitoringKey ||
          getNostrSignerRevision() !== signerRevision ||
          activeBrowserWalletScopeId() !== walletScopeId ||
          activeMonitoringRequest.current !== requestId ||
          activePortfolioRead.current !== read ||
          controller.signal.aborted
        )
          return;
        setRateLimitedMonitoringKey(null);
        setMonitoringUnavailable(true);
        setMonitoringError("unavailable");
        const waiter = portfolioRepairWaiter.current;
        if (waiter?.key === monitoringKey && requestId >= waiter.minimumRequest)
          waiter.reject(new Error("Portfolio repair is unavailable."));
      })
      .finally(() => {
        if (repairForRead?.signal.aborted)
          repairForRead.reject(new Error("Portfolio repair scope changed."));
        if (activePortfolioRead.current !== read) return;
        activePortfolioRead.current = null;
        setLoadingMonitoringKey(null);
        if (automaticRefreshScheduled.current) {
          automaticRefreshScheduled.current = false;
          requestAutomaticPortfolioRead();
        }
      });
    return () => {
      if (activePortfolioRead.current !== read) return;
      abortActivePortfolioRead();
    };
  }, [
    abortActivePortfolioRead,
    monitoringKey,
    portfolioRefreshEpoch,
    requestAutomaticPortfolioRead,
    walletId,
    displayScopeKey,
    signerRevision,
    walletScopeId,
  ]);

  // A range selection reads the history of that range only, and only when the
  // current generation has no complete history of it. A queued refresh must not block it.
  useEffect(() => {
    if (
      handledRangeSelection.current === rangeSelection ||
      monitoringKey === null ||
      walletId === null ||
      monitoringResponse?.key !== monitoringKey ||
      monitoringUnavailable
    )
      return;
    handledRangeSelection.current = rangeSelection;
    const timeframe = selectedTimeRange;
    const generation = historyGenerationRef.current;
    const entry =
      rangeHistories?.scopeKey === monitoringKey ? rangeHistories.entries[timeframe] : undefined;
    if (entry?.generation === generation && historyComplete(entry.history)) return;
    const controller = new AbortController();
    const isCurrent = () =>
      !controller.signal.aborted &&
      activeMonitoringKey.current === monitoringKey &&
      getNostrSignerRevision() === signerRevision &&
      activeBrowserWalletScopeId() === walletScopeId;
    const query = { walletId, timeframe };
    void portfolioReadBudget
      .read(
        () => createAuthenticatedBrowserEngineClient().getAssetMonitoringHistory(query),
        controller.signal,
        undefined,
        true,
      )
      .then((history) => {
        if (!isCurrent()) return;
        setRangeHistories((current) =>
          withRangeHistory(current, monitoringKey, timeframe, history, generation),
        );
      })
      .catch(() => {
        if (isCurrent()) setMonitoringError("unavailable");
      });
    return () => controller.abort();
  }, [
    rangeSelection,
    selectedTimeRange,
    monitoringKey,
    walletId,
    monitoringResponse,
    monitoringUnavailable,
    rangeHistories,
    signerRevision,
    walletScopeId,
  ]);

  const firstPageConditionIds = useMemo(() => {
    if (monitoringResponse?.key !== monitoringKey) return null;
    return [
      ...new Set(
        monitoringResponse.value.assets.assets.flatMap((asset) =>
          asset.asset.kind === "conditional" ? [asset.asset.conditionId] : [],
        ),
      ),
    ].sort();
  }, [monitoringKey, monitoringResponse]);
  const firstPageConditionIdSet = useMemo(
    () => new Set(firstPageConditionIds ?? []),
    [firstPageConditionIds],
  );

  useEffect(() => {
    const observer = portfolioObserver.current;
    if (!observer || firstPageConditionIds === null) return;
    const previous = subscribedConditionIds.current;
    if (
      previous !== null &&
      previous.length === firstPageConditionIds.length &&
      previous.every((conditionId, index) => conditionId === firstPageConditionIds[index])
    )
      return;

    const nextConditionIds = firstPageConditionIds;
    subscribedConditionIds.current = nextConditionIds;
    const resetFailedReplacement = () => {
      if (
        portfolioObserver.current === observer &&
        subscribedConditionIds.current === nextConditionIds
      ) {
        subscribedConditionIds.current = null;
      }
    };
    try {
      const joined = observer.replaceConditionIds(nextConditionIds);
      const needsRead = !nextConditionIds.length && builtMonitoringKey !== monitoringKey;
      void joined.then(() => {
        if (needsRead && subscribedConditionIds.current === nextConditionIds)
          portfolioObserverRefresh.current();
      }, resetFailedReplacement);
    } catch {
      resetFailedReplacement();
    }
  }, [firstPageConditionIds, builtMonitoringKey, monitoringKey]);

  const visibleAssets = monitoringAssets?.key === monitoringKey ? monitoringAssets : null;
  const displayMonitoringConditionIdsKey = useMemo(() => {
    const ids = (visibleAssets?.assets ?? []).flatMap((asset) =>
      asset.asset.kind === "conditional" ? [asset.asset.conditionId] : [],
    );
    return [...new Set(ids)].sort().join(",");
  }, [visibleAssets]);
  const visibleAssetPageError =
    assetPageError?.key === monitoringKey &&
    assetPageError.generation === activeMonitoringRequest.current;
  const liveUpdateCoverageLimited =
    visibleAssets !== null &&
    firstPageConditionIds !== null &&
    visibleAssets.assets.some(
      (asset) =>
        asset.asset.kind === "conditional" && !firstPageConditionIdSet.has(asset.asset.conditionId),
    );

  const loadMoreAssets = useCallback(() => {
    if (
      !visibleAssets ||
      visibleAssets.generation !== activeMonitoringRequest.current ||
      walletId === null ||
      loadingMoreAssets ||
      assetPageInFlight.current
    )
      return;
    const cursor = visibleAssets.nextCursor;
    if (cursor === null) return;
    const requestId = ++activeAssetPageRequest.current;
    const { generation, key } = visibleAssets;
    assetPageInFlight.current = true;
    setLoadingMoreAssets(true);
    void createAuthenticatedBrowserEngineClient()
      .getAssetMonitoringAssets({ walletId, cursor, pageSize: 200 })
      .then((page) => {
        if (
          activeMonitoringKey.current !== key ||
          getNostrSignerRevision() !== signerRevision ||
          activeBrowserWalletScopeId() !== walletScopeId ||
          activeMonitoringRequest.current !== generation ||
          activeAssetPageRequest.current !== requestId
        )
          return;
        const appended = appendMonitoringAssets(visibleAssets.assets, page.assets);
        if (appended.kind !== "appended") {
          setAssetPageError({ key, generation });
          return;
        }
        setMonitoringAssets({
          key,
          generation,
          assets: appended.assets,
          nextCursor: page.nextCursor ?? null,
        });
        setAssetPageError(null);
      })
      .catch(() => {
        if (
          activeMonitoringKey.current !== key ||
          getNostrSignerRevision() !== signerRevision ||
          activeBrowserWalletScopeId() !== walletScopeId ||
          activeMonitoringRequest.current !== generation ||
          activeAssetPageRequest.current !== requestId
        )
          return;
        setAssetPageError({ key, generation });
      })
      .finally(() => {
        if (
          activeMonitoringKey.current !== key ||
          getNostrSignerRevision() !== signerRevision ||
          activeBrowserWalletScopeId() !== walletScopeId ||
          activeMonitoringRequest.current !== generation ||
          activeAssetPageRequest.current !== requestId
        )
          return;
        assetPageInFlight.current = false;
        setLoadingMoreAssets(false);
      });
  }, [loadingMoreAssets, visibleAssets, walletId, signerRevision, walletScopeId]);

  // A lifecycle refresh can keep the same assets and readiness flags. Re-read
  // catalogue state after each accepted response, including that unchanged set.
  const catalogueRefreshResponse =
    monitoringResponse?.key === monitoringKey ? monitoringResponse : null;
  const positionsFromDb = useLiveQuery(
    async (): Promise<PortfolioPositionSnapshot | undefined> => {
      const scopeId = browserWalletScopeIdFromMnemonic(walletMnemonic);
      const { tag, passSeq: afterPassSeq } = recoveryRead;
      if (scopeId === null || tag === null || activeBrowserWalletScopeId() !== scopeId)
        return undefined;
      const start = { scopeId, tag, afterPassSeq };
      const failed = {
        ...start,
        positions: null,
        marketCatalogue: EMPTY_MARKET_CATALOGUE,
        catalogueConditionIds: new Set<string>(),
      };
      // A failed read is a state of the read. It never reaches an error boundary.
      try {
        const proofs = await readCanonicalPortfolioCustody(scopeId);
        if (activeBrowserWalletScopeId() !== scopeId) return undefined;
        if (proofs === null) return failed;
        const entries = summarizeHeldPositions(proofs);
        const displayMonitoringConditionIds = displayMonitoringConditionIdsKey
          ? displayMonitoringConditionIdsKey.split(",")
          : [];
        // The catalogue read waits for the monitor so that one read covers its rows.
        const catalogueRead =
          catalogueWithoutMonitor ||
          monitoringUnavailable ||
          monitoringReady ||
          monitoringRateLimited;
        const catalogueConditionIds = new Set(
          catalogueRead
            ? [...entries.map((entry) => entry.conditionId), ...displayMonitoringConditionIds]
            : [],
        );
        const catalogue = catalogueRead
          ? await loadMarketCatalogue([...catalogueConditionIds], { includeNumeric: true })
          : new Map<string, MarketCatalogueEntry>();
        if (activeBrowserWalletScopeId() !== scopeId) return undefined;
        const positions = entries.map((entry): Position => {
          const market = catalogue.get(entry.conditionId);
          const divisibility = parseMarketDivisibility(market?.divisibility);
          // Closure alone does not prove a loss. Only mint classification or an
          // attested outcome can classify this display row.
          const numeric = market?.numeric;
          const numericStatus = market?.numericStatus;
          const resultAt = (attestedValue: number | null | undefined) =>
            numeric && attestedValue != null
              ? { attestedValue, loBound: numeric.lower, hiBound: numeric.upper }
              : null;
          const classification = classifyHeldPosition(
            entry,
            numeric
              ? { state: market.state, finalOutcome: resultAt(numericStatus?.resultValue) }
              : market,
          );
          const historyOnly = classification.result === "history";
          const isClosed = classification.closed;
          const isWinner = classification.result === "winner";
          const isLoser = classification.result === "loser";
          const isPending = classification.result === "pending";
          const status = isClosed ? "closed" : "active";
          // Before its result, a numeric token has the value of the index.
          const index =
            isWinner || isLoser
              ? null
              : resultAt(numericStatus?.end?.print?.index ?? numericStatus?.index?.value);
          const currentValueMsat = index
            ? Number(ctfNumericPayout(entry.outcomeCollection, BigInt(entry.amount), index))
            : isClosed && isWinner
              ? classification.claimableAmount
              : 0;
          const position: Position = {
            id: JSON.stringify([
              entry.mintUrl,
              entry.conditionId,
              entry.outcomeCollection,
              entry.baseAsset,
            ]),
            marketId: `${entry.conditionId}-${entry.outcomeCollection}`,
            marketTitle: market?.title ?? conditionLabel(entry.conditionId),
            marketLoading: !catalogueRead,
            marketImageUrl: market?.thumbnailUrl ?? "",
            side: "Outcome",
            outcomeId: entry.outcomeCollection,
            outcomeLabel: entry.outcomeCollection,
            canClaimPayout: !historyOnly && (isWinner || entry.claimRecoveryPending),
            canSell: !historyOnly,
            retainedUnverifiedAmountSubunits: entry.retainedUnverifiedAmount,
            claimRecoveryPending: entry.claimRecoveryPending,
            removalPending: entry.removalPending,
            canDiscard: !numeric && !historyOnly && isLoser,
            monitoringAssetIdentity: localMonitoringAssetIdentity(entry, market) ?? undefined,
            baseAsset: entry.baseAsset,
            divisibility: divisibility ?? undefined,
            shares: divisibility === null ? undefined : entry.amount / divisibility,
            currentValueMsat,
            // Local proof rows have no current market valuation until an
            // authoritative attestation or the exact display-only asset monitor
            // supplies one. Face amount is not a current value and must not enter
            // portfolio totals.
            valueKnown:
              !historyOnly && divisibility !== null && (index !== null || (isClosed && !isPending)),
            status,
            isWinner,
            isLoser,
            isPending,
            finalOutcome: market?.finalOutcome ?? null,
            closedDate: isClosed ? (market?.closedAt ?? undefined) : undefined,
            acquiredDate: new Date(entry.firstReceivedAt).toISOString(),
            mintUrl: entry.mintUrl,
          };
          return enrichPositionWithCatalogue(position, market);
        });
        return { ...start, positions, marketCatalogue: catalogue, catalogueConditionIds };
      } catch {
        return activeBrowserWalletScopeId() === scopeId ? failed : undefined;
      }
    },
    [
      catalogueRefreshResponse,
      catalogueWithoutMonitor,
      monitoringReady,
      monitoringUnavailable,
      monitoringRateLimited,
      displayMonitoringConditionIdsKey,
      walletMnemonic,
      recoveryRead,
    ],
    undefined as PortfolioPositionSnapshot | undefined,
  );
  const currentLocalPositions =
    positionsFromDb?.scopeId === walletScopeId ? positionsFromDb : undefined;
  const displayedActivity = useActivityCatalogue(
    activity,
    walletId,
    currentLocalPositions?.marketCatalogue ?? EMPTY_MARKET_CATALOGUE,
  );
  const positionsRead = localHoldingsRead(currentLocalPositions, currentLocalPositions?.positions);
  // A successful cash out retires this read and its stale monitoring row.
  // A later local read can still show a residual holding of the same asset.
  const [cashedOut, setCashedOut] = useState(new Map<string, Position>());
  const latestPositions = useRef(currentLocalPositions);
  latestPositions.current = currentLocalPositions;
  useEffect(() => setCashedOut(new Map()), [walletScopeId]);
  const recordCashOut = useCallback(
    (positionId: string) => {
      const row = currentLocalPositions?.positions?.find((p) => p.id === positionId);
      if (!row) return;
      const latest = latestPositions.current?.positions?.find((p) => p.id === positionId);
      const spent =
        latest &&
        (latest.claimRecoveryPending ||
          (latest.acquiredDate === row.acquiredDate && latest.shares === row.shares))
          ? latest
          : row;
      setCashedOut((previous) => new Map(previous).set(positionId, spent));
    },
    [currentLocalPositions],
  );
  const positions = (currentLocalPositions?.positions ?? []).filter(
    (p) => cashedOut.get(p.id) !== p,
  );
  const retiredAssets = new Set(
    [...cashedOut.values()].map((p) => `monitoring:${p.monitoringAssetIdentity}`),
  );

  const localPositionsUnavailable = positionsRead.kind !== "ok";
  const fundsFromDb = useLiveQuery(
    async (): Promise<PortfolioFundsSnapshot | undefined> => {
      const scopeId = browserWalletScopeIdFromMnemonic(walletMnemonic);
      const { tag, passSeq: afterPassSeq } = recoveryRead;
      if (scopeId === null || tag === null || activeBrowserWalletScopeId() !== scopeId)
        return undefined;
      let funds: PortfolioFundsSnapshot["funds"];
      // A failed read is a state of the read. It never reaches an error boundary.
      try {
        funds = await readCanonicalLocalFunds(scopeId, storeMints);
      } catch {
        funds = null;
      }
      return activeBrowserWalletScopeId() === scopeId
        ? { scopeId, tag, afterPassSeq, funds }
        : undefined;
    },
    [storeMints, walletMnemonic, recoveryRead],
    undefined as PortfolioFundsSnapshot | undefined,
  );
  const currentLocalFunds = fundsFromDb?.scopeId === walletScopeId ? fundsFromDb : undefined;
  const fundsRead = localHoldingsRead(currentLocalFunds, currentLocalFunds?.funds);
  const localFunds: Fund[] = currentLocalFunds?.funds ?? [];
  const localFundsUnavailable = fundsRead.kind !== "ok";
  const localStats = useMemo(() => computeStats(positions, localFunds), [positions, localFunds]);
  const visibleMonitoring =
    monitoringResponse?.key === monitoringKey && visibleAssets
      ? mapMonitoringPortfolio({
          ...monitoringResponse.value,
          assets: {
            ...monitoringResponse.value.assets,
            assets: visibleAssets.assets,
            nextCursor: visibleAssets.nextCursor,
          },
        })
      : null;
  const valuesLoading =
    monitoringKey !== null &&
    builtMonitoringKey !== monitoringKey &&
    !monitoringUnavailable &&
    (loadingMonitoringKey === monitoringKey || visibleMonitoring?.monitoring.building === true);
  const retainingDisplay = monitoringUnavailable && visibleMonitoring !== null;
  const displayMonitoring = visibleMonitoring;
  // Funds are wallet-local custody. The projection is a fallback only while
  // the local custody read is loading or unavailable. The typed read tells
  // the list that the projection rows are not final.
  const funds = currentLocalFunds?.funds ?? displayMonitoring?.funds ?? [];
  const currentStats = displayMonitoring?.stats
    ? displayMonitoring.stats
    : localFundsUnavailable || localPositionsUnavailable
      ? {
          ...localStats,
          totalValueKnown: false,
          totalValueByUnit: undefined,
          positionsValueKnown: !localPositionsUnavailable && localStats.positionsValueKnown,
        }
      : localStats;
  const stats = {
    ...currentStats,
    totalValueLoading: valuesLoading,
    positionsValueLoading: valuesLoading,
  };
  const visiblePositions = displayMonitoring
    ? mergeMonitoringPositions(
        displayMonitoring.positions.map((position) => ({
          ...enrichPositionWithCatalogue(
            position,
            (currentLocalPositions?.marketCatalogue ?? EMPTY_MARKET_CATALOGUE).get(
              position.marketId,
            ),
          ),
          marketLoading: !currentLocalPositions?.catalogueConditionIds.has(position.marketId),
        })),
        positions,
      ).filter((p) => !retiredAssets.has(p.id))
    : positions;
  const rangeHistory =
    rangeHistories?.scopeKey === displayScopeKey
      ? rangeHistories.entries[selectedTimeRange]?.history
      : undefined;
  const chartHistory = rangeHistory;
  const chartShown = displayMonitoring !== null && stats.totalValueKnown !== false;
  const plChartData = useMemo(
    () =>
      chartShown
        ? { ...EMPTY_PL_CHART_DATA, [selectedTimeRange]: historyChart(chartHistory) }
        : EMPTY_PL_CHART_DATA,
    [selectedTimeRange, chartShown, chartHistory],
  );
  const monitoring: PortfolioMonitoringState = {
    stale: retainingDisplay || (visibleMonitoring?.monitoring.stale ?? false),
    retainingDisplay,
    incomplete: visibleMonitoring?.monitoring.incomplete ?? false,
    building: visibleMonitoring?.monitoring.building ?? false,
    unvaluedAssetCount: visibleMonitoring?.monitoring.unvaluedAssetCount ?? 0,
    hasPendingOutgoing: visibleMonitoring?.monitoring.hasPendingOutgoing ?? false,
    pendingOutgoingValueMsat: visibleMonitoring?.monitoring.pendingOutgoingValueMsat ?? null,
    liveUpdateCoverageLimited,
    // The shared wallet recovery status reports a failed local read.
    error: monitoringError,
    assetPageError: visibleAssetPageError ? "unavailable" : null,
    hasMoreAssets:
      visibleAssets?.nextCursor != null &&
      visibleAssets.generation === activeMonitoringRequest.current,
    loadingMoreAssets: visibleAssets !== null && loadingMoreAssets,
  };
  const selectTimeRange = useCallback((range: PLTimeSelector) => {
    selectedTimeRangeRef.current = range;
    setSelectedTimeRange(range);
    setRangeSelection((current) => current + 1);
  }, []);

  return {
    walletState,
    baseCurrency,
    selectedTimeRange,
    profile,
    plChartData,
    plChartLoading:
      chartShown && !retainingDisplay && rangeHistory === undefined && monitoringError === null,
    stats: { ...stats, predictionsCount: visiblePositions.length },
    recordCashOut,
    positions: visiblePositions.map((position) =>
      position.futures
        ? {
            ...position,
            marketTitle: futuresTitle(position.futures.facts, t) ?? position.marketTitle,
            futures: {
              ...position.futures,
              // A move uses the mint that is active now.
              next: position.futures.next && normalizeUrl(position.mintUrl ?? "") === activeMint,
            },
          }
        : position,
    ),
    funds,
    activity: displayedActivity,
    createdMarkets,
    positionsTab,
    monitoring,
    holdings: { funds: fundsRead, positions: positionsRead },
    setSelectedTimeRange: selectTimeRange,
    setPositionsTab,
    dismissMonitoringError: () => setMonitoringError(null),
    loadMoreAssets,
    dismissAssetPageError: () => setAssetPageError(null),
  };
}
