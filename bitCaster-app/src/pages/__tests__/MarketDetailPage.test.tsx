import { ParticipationScoreConsentChangedError } from "@bitcaster/client-sdk/participationScore";
import { accountKey, incompleteAccounts, storeBrowserAccount } from "@/test/secretWriterTabs";
import { useLoginDialogStore } from "@/stores/loginDialog";
import "fake-indexeddb/auto";
import * as marketDetailComponents from "@/components/market-detail";
import type { ComponentProps } from "react";
import i18n from "@/i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Amount } from "@cashu/cashu-ts";
import { createDurableCustodyProofMaterialRecord } from "@bitcaster/client-sdk/durableCustodyProofMaterial";
import type { CtfRangeMintMetadata } from "@bitcaster/client-sdk/ctfRangeMintMetadata";
import type { PriceHistory } from "@/types/market-detail";
import {
  booksByOutcomeSetFromDetail,
  buildPendingTopUpOrderIntent,
  composeMarketDetail,
  createMarketDetailDataState,
  fetchMarketDetailWithBooks,
  marketDetailDataReducer,
  pendingTopUpOrderIntentMatches,
  resolveTradeOrderBooks,
} from "@/pages/MarketDetailPage";
import { MarketDetailPage } from "@/pages/MarketDetailPage";
import {
  activeBrowserWalletScopeId,
  browserWalletIdFromMnemonic,
  browserWalletScopeIdFromMnemonic,
} from "@/lib/browserWalletProfile";
import {
  fetchMarketDetail,
  fetchMarketPriceHistory,
  fetchMarketComments,
  fetchOrderBook,
  MarketDetailUnavailableError,
  signTradeComment,
  type MarketCatalogueEntry,
  type MarketPriceHistoryResponse,
} from "@/lib/markets";
import {
  previewBrowserCtfRangeOrderFees,
  submitBrowserCtfRangeOrder,
} from "@/lib/browserCtfRangeOrderSubmission";
import { BrowserCtfRangeOrderError } from "@/lib/browserCtfRangeOrderCoordinator";
import { decodeBrowserCustodyProofRow } from "@/stores/durable-custody-types";
import { db } from "@/stores/proof-db";
import { usePendingTradesStore } from "@/stores/pendingTrades";
import { useOrderSettlementObservations } from "@/stores/orderSettlementObservations";
import { requestTradeRetry, useTradeRetryRequest } from "@/stores/tradeRetryRequest";
import { useOrderUnitStore } from "@/stores/orderUnit";
import en from "@/i18n/locales/en.json";
import {
  joinMarket,
  onConfirmedTradeRecorded,
  onMarketFundingUpdated,
  refreshMarketSnapshot,
  type LatestConfirmedTrade,
  type MarketFundingUpdatedMessage,
  type MarketStatusChanged,
  type OrderBookSnapshot,
} from "@/lib/marketHub";
import type {
  CategoricalMarketDetail,
  Comment,
  MarketDetail,
  OrderBook,
} from "@/types/market-detail";
import type {
  PreviewFokOrderResponse,
  PreviewFokOrderCapacityRequest,
} from "@bitcaster/client-sdk/fokOrderPreview";

const mocks = vi.hoisted(() => ({
  retryRangeRecovery: vi.fn(),
  tradeRecovery: {
    stages: [] as Array<
      "order-pending" | "settlement-pending" | "wallet-recovery" | "result-saved" | "unavailable"
    >,
    suppressFundingHint: false,
    invalidationKey: "initial",
  },
  tradeRecoveryInputs: [] as Array<{ submittedOrder?: unknown }>,
  readCanonicalSellHoldings: vi.fn(),
  sellHoldingsByOutcomeSet: new Map([
    ["Yes", { selectableSubunits: 10_000, reservedSubunits: 0 }],
    ["No", { selectableSubunits: 10_000, reservedSubunits: 0 }],
    ["Alice", { selectableSubunits: 10_000, reservedSubunits: 0 }],
    ["Bob|Carol", { selectableSubunits: 10_000, reservedSubunits: 0 }],
  ]),
  getExactUnitBalance: vi.fn(),
  navigate: vi.fn(),
  previewFokOrder: vi.fn(),
  previewFokOrderCapacity: vi.fn(),
  previewBrowserCtfRangeOrderFees: vi.fn(),
  estimateBrowserCtfRangeOrderFees: vi.fn(),
  previewBrowserCtfRangeOrderScore: vi.fn(),
  getParticipationScore: vi.fn(),
  getSettlementCapabilityAdmissionPolicy: vi.fn(),
  loadRangeMintMetadata: vi.fn(),
  readRangeProofs: vi.fn(),
  routeLocation: {
    state: null as null | {
      createdMarket?: { conditionId: string; acknowledgedAt: number };
      tradeSelection?: { side: "yes" | "no"; outcomeId?: string };
    },
  },
  routeParams: { id: "condition-yesno" } as { id?: string },
  walletScopeId: "wallet-profile-a",
  signerRevision: 0,
  walletState: {
    pairedPubkey: null as string | null,
    mnemonic:
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
    setupComplete: false,
    walletBackupState: "confirmed",
    activeMintUrl: null as string | null,
    mints: [] as Array<{ url: string; nickname?: string }>,
  },
  commentHandlers: [] as Array<(message: { conditionId: string; eventOrder: string }) => void>,
  rejoinHandlers: [] as Array<() => void>,
  reconnectHandlers: new Set<() => void>(),
  confirmedTradeHandlers: [] as Array<
    (message: { conditionId: string; latestConfirmedTrade: LatestConfirmedTrade }) => void
  >,
  signalr: (() => {
    const registeredHandlers = new Map<string, (payload: unknown) => void>();
    const connection = {
      state: "Disconnected" as "Disconnected" | "Connected" | "Reconnecting",
      start: vi.fn(async () => {
        connection.state = "Connected";
      }),
      stop: vi.fn(async () => {
        connection.state = "Disconnected";
      }),
      invoke: vi.fn(async (_method: string, ..._args: unknown[]) => undefined),
      on: vi.fn((eventName: string, handler: (payload: unknown) => void) => {
        registeredHandlers.set(eventName, handler);
      }),
      onreconnected: vi.fn((_handler: () => void) => undefined),
    };
    return { connection, registeredHandlers };
  })(),
  fundingHandlers: [] as Array<{
    conditionId: string;
    handler: (message: MarketFundingUpdatedMessage) => void;
  }>,
  executeMarketFundingDelivery: vi.fn(),
  readMarketFundingHeadId: vi.fn(),
  settingsState: {
    signerPublicKey: "",
    signerConnectionStatus: "connected",
    nostrSignerMode: "none",
    nostrProfile: null as { pubkey: string } | null,
    signerBackupState: "confirmed",
  },
  topUpOverlayProps: null as {
    deficit: number;
    baseAsset: "sat";
    proofUnit?: "sat" | "msat" | null;
  } | null,
  liveStatusHandlers: [] as Array<(status: MarketStatusChanged) => void>,
  orderBookHandlers: new Map<string, (snapshot: OrderBookSnapshot) => void>(),
  windowPriceHistory: vi.fn<(history: PriceHistory) => PriceHistory>(),
}));

vi.mock("@/hooks/useMarketTradeRecovery", () => ({
  useMarketTradeRecovery: (input: { submittedOrder?: unknown }) => {
    mocks.tradeRecoveryInputs.push(input);
    return mocks.tradeRecovery;
  },
}));

vi.mock("@microsoft/signalr", () => ({
  HubConnectionBuilder: class {
    withUrl() {
      return this;
    }
    withAutomaticReconnect() {
      return this;
    }
    build() {
      return mocks.signalr.connection;
    }
  },
  HubConnectionState: {
    Connected: "Connected",
    Disconnected: "Disconnected",
    Reconnecting: "Reconnecting",
  },
}));

vi.mock("react-router", () => ({
  useNavigate: () => mocks.navigate,
  useLocation: () => mocks.routeLocation,
  useParams: () => mocks.routeParams,
  // The page renders no router. A comment author with a valid key renders a profile link.
  Link: ({ to, ...props }: { to: string } & ComponentProps<"a">) => <a href={to} {...props} />,
}));

vi.mock("@/components/market-detail/PriceChart", () => ({
  PriceChart: ({
    priceHistory,
    currentDisplay,
    comments,
    outcomePriceHistories,
    onTimeframeChange,
  }: {
    onTimeframeChange?: (timeframe: PriceHistory["timeframe"]) => void;
    comments?: Comment[];
    outcomePriceHistories?: Record<string, PriceHistory>;
    priceHistory: PriceHistory;
    currentDisplay?: string;
  }) => {
    const latestPrice = priceHistory.data.at(-1)?.price.toFixed(2);
    return (
      <div data-testid="price-chart">
        <span data-testid="chart-latest-price">{latestPrice ?? "empty"}%</span>
        {latestPrice !== undefined && <span data-testid="latest-price-pill">{latestPrice}%</span>}
        <span data-testid="chart-headline">{currentDisplay}</span>
        <span data-testid="chart-snapshot">
          {JSON.stringify(outcomePriceHistories ?? priceHistory)}
        </span>
        <span data-testid="chart-comments">
          {comments?.map((comment) => comment.content).join(",")}
        </span>
        {(["1h", "24h", "7d", "30d", "all"] as const).map((timeframe) => (
          <button
            key={timeframe}
            onClick={() => onTimeframeChange?.(timeframe)}
          >{`snapshot-${timeframe}`}</button>
        ))}
      </div>
    );
  },
}));

vi.mock("@/components/market-detail/TopUpOverlay", () => ({
  TopUpOverlay: ({
    deficit,
    baseAsset,
    proofUnit,
    minimumErrorDescription,
    minimumErrorHelp,
    onSuccess,
    onCancel,
  }: {
    deficit: number;
    baseAsset: "sat";
    proofUnit?: "sat" | "msat" | null;
    minimumErrorDescription?: string;
    minimumErrorHelp?: import("react").ReactNode;
    onSuccess: () => void;
    onCancel: () => void;
  }) => {
    mocks.topUpOverlayProps = { deficit, baseAsset, proofUnit };
    return (
      <div role="dialog" aria-label="Top Up Wallet">
        <h2>Top Up Wallet</h2>
        {minimumErrorDescription && <p>{minimumErrorDescription}</p>}
        {minimumErrorHelp}
        <input data-testid="top-up-amount-input" />
        <button data-testid="top-up-success" onClick={onSuccess}>
          Simulate top-up success
        </button>
        <button data-testid="top-up-cancel" onClick={onCancel}>
          Cancel
        </button>
      </div>
    );
  },
}));

// Chat and Top comments have their own tests. Here they must not add reads or hub calls.
vi.mock("@/components/market-detail/MarketChatPanel", () => ({
  MarketChatPanel: () => <section data-testid="market-chat-panel" />,
}));
vi.mock("@/hooks/useMarketDetailSnapshots", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useMarketDetailSnapshots")>()),
  useMarketTopComments: () => ({ comments: [], unavailable: false }),
}));

vi.mock("@/hooks/useMarketStatusLive", () => ({
  useMarketStatusLive: (
    _conditionId: string | null | undefined,
    handler: (status: MarketStatusChanged) => void,
  ) => {
    mocks.liveStatusHandlers.push(handler);
  },
}));

vi.mock("@/lib/marketHub", async () => ({
  applyConfirmedTradeDelta: (
    await vi.importActual<typeof import("@/lib/marketHub")>("@/lib/marketHub")
  ).applyConfirmedTradeDelta,
  onConfirmedTradeRecorded: vi.fn(
    (
      _conditionId: string,
      handler: (message: {
        conditionId: string;
        latestConfirmedTrade: LatestConfirmedTrade;
      }) => void,
    ) => {
      mocks.confirmedTradeHandlers.push(handler);
      return () => {
        const index = mocks.confirmedTradeHandlers.indexOf(handler);
        if (index >= 0) mocks.confirmedTradeHandlers.splice(index, 1);
      };
    },
  ),
  joinMarket: vi.fn().mockResolvedValue(undefined),
  leaveMarket: vi.fn().mockResolvedValue(undefined),
  onMarketFundingUpdated: vi.fn(
    (conditionId: string, handler: (message: MarketFundingUpdatedMessage) => void) => {
      const registration = { conditionId, handler };
      mocks.fundingHandlers.push(registration);
      return () => {
        const index = mocks.fundingHandlers.indexOf(registration);
        if (index >= 0) mocks.fundingHandlers.splice(index, 1);
      };
    },
  ),
  refreshMarketSnapshot: vi.fn().mockResolvedValue(undefined),
  onMarketCommentsChanged: vi.fn((_conditionId, handler) => {
    mocks.commentHandlers.push(handler);
    return () => {
      mocks.commentHandlers.splice(mocks.commentHandlers.indexOf(handler), 1);
    };
  }),
  onMarketResyncRequired: vi.fn(() => vi.fn()),
  onMarketHubReconnected: (handler: () => void) => {
    mocks.reconnectHandlers.add(handler);
    return () => mocks.reconnectHandlers.delete(handler);
  },
  onMarketRejoined: vi.fn((_marketId, handler) => {
    mocks.rejoinHandlers.push(handler);
    return () => {
      mocks.rejoinHandlers.splice(mocks.rejoinHandlers.indexOf(handler), 1);
    };
  }),
  onOrderBookUpdated: vi.fn((marketId: string, handler: (snapshot: OrderBookSnapshot) => void) => {
    mocks.orderBookHandlers.set(marketId, handler);
    return () => mocks.orderBookHandlers.delete(marketId);
  }),
  onOrderCancelled: vi.fn(() => () => {}),
}));

vi.mock("@/lib/markets", async () => {
  const actual = await vi.importActual<typeof import("@/lib/markets")>("@/lib/markets");
  mocks.windowPriceHistory.mockImplementation(actual.windowPriceHistory);
  return {
    ...actual,
    validateLatestConfirmedTrades: actual.validateLatestConfirmedTrades,
    deriveYesNoOdds: actual.deriveYesNoOdds,
    deriveCategoricalOdds: actual.deriveCategoricalOdds,
    fetchMarketDetail: vi.fn(),
    fetchMarketComments: vi.fn().mockResolvedValue({
      conditionId: "condition-yesno",
      snapshotEventOrder: null,
      comments: [],
    }),
    fetchMarketPriceHistory: vi.fn().mockResolvedValue({
      conditionId: "condition-yesno",
      snapshotEventOrder: null,
      asOf: "2026-09-27T17:00:00Z",
      outcomes: [],
      timeframe: "7d",
    }),
    fetchOrderBook: vi.fn(),
    // Network reads are mocked. The Score row tests set a balance.
    getParticipationScore: mocks.getParticipationScore,
    generateNip98Header: vi.fn(),
    mapSnapshotToOrderBook: (snapshot: OrderBookSnapshot) => ({
      bids: snapshot.bids.map((level) => ({
        price: level.price,
        amount: level.amount,
        total: level.amount,
      })),
      asks: snapshot.asks.map((level) => ({
        price: level.price,
        amount: level.amount,
        total: level.amount,
      })),
      spread: snapshot.spread ?? 0,
      depthLimit: snapshot.depthLimit,
    }),
    priceNumeratorToPercent: actual.priceNumeratorToPercent,
    signTradeComment: vi.fn(),
    windowPriceHistory: mocks.windowPriceHistory,
  };
});

vi.mock("@/lib/browserCtfRangeRecoveryRetry", () => ({
  retryBrowserCtfRangeOrderRecovery: mocks.retryRangeRecovery,
}));

vi.mock("@/lib/browserCtfRangeOrderSubmission", () => ({
  BrowserCtfRangeScoreTopUpCancelledError: class extends Error {},
  BrowserCtfRangeScoreTopUpRequiredError: class extends Error {},
  previewBrowserCtfRangeOrderFees: mocks.previewBrowserCtfRangeOrderFees,
  estimateBrowserCtfRangeOrderFees: mocks.estimateBrowserCtfRangeOrderFees,
  previewBrowserCtfRangeOrderScore: mocks.previewBrowserCtfRangeOrderScore,
  submitBrowserCtfRangeOrder: vi.fn(),
}));

vi.mock("@bitcaster/client-sdk/ctfRangeMintMetadata", async () => {
  const actual = await vi.importActual<typeof import("@bitcaster/client-sdk/ctfRangeMintMetadata")>(
    "@bitcaster/client-sdk/ctfRangeMintMetadata",
  );
  return { ...actual, loadCtfRangeMintMetadata: mocks.loadRangeMintMetadata };
});

vi.mock("@/stores/proof-db", async () => {
  const actual = await vi.importActual<typeof import("@/stores/proof-db")>("@/stores/proof-db");
  return {
    ...actual,
    getBoundedCanonicalRangeProofsForKeyset: mocks.readRangeProofs,
  };
});

vi.mock("@/lib/browserMarketFundingDelivery", () => ({
  BrowserMarketFundingInsufficientBalanceError: class extends Error {},
  executeBrowserMarketFundingDelivery: mocks.executeMarketFundingDelivery,
  readBrowserMarketFundingHeadId: mocks.readMarketFundingHeadId,
  readBrowserFundingRefusal: vi.fn().mockResolvedValue(null),
}));

vi.mock("@bitcaster/client-sdk/engineClient", async () => {
  const actual = await vi.importActual<typeof import("@bitcaster/client-sdk/engineClient")>(
    "@bitcaster/client-sdk/engineClient",
  );
  return {
    ...actual,
    BitcasterEngineClient: class extends actual.BitcasterEngineClient {
      listMyOrders = vi.fn().mockResolvedValue([]);
      getSettlementCapabilityAdmissionPolicy = mocks.getSettlementCapabilityAdmissionPolicy;
      previewFokOrder = mocks.previewFokOrder;
      previewFokOrderCapacity = mocks.previewFokOrderCapacity;
    },
  };
});
vi.mock("@/lib/canonicalSellHoldings", async () => {
  const actual = await vi.importActual<typeof import("@/lib/canonicalSellHoldings")>(
    "@/lib/canonicalSellHoldings",
  );
  return {
    ...actual,
    readCanonicalMarketSellHoldings: mocks.readCanonicalSellHoldings,
  };
});

vi.mock("@/lib/identityOps", () => ({
  resolveCreatorPubkey: () => "funding-test-subject",
}));

vi.mock("@/stores/wallet", () => {
  const useWalletStore = (selector: (state: typeof mocks.walletState) => unknown) =>
    selector(mocks.walletState);
  useWalletStore.getState = () => mocks.walletState;
  return {
    // Each test selects the mint of the markets.
    get DEFAULT_MINT_URL() {
      return mocks.walletState.activeMintUrl;
    },
    getExactUnitBalance: mocks.getExactUnitBalance,
    useBalance: () => 1_000_000,
    useActiveMintInputFeePpk: () => 0,
    useWalletStore,
  };
});

vi.mock("@/stores/settings", () => ({
  useSettingsStore: Object.assign(
    (selector: (state: typeof mocks.settingsState) => unknown) => selector(mocks.settingsState),
    { getState: () => mocks.settingsState, subscribe: () => () => {} },
  ),
}));

vi.mock("@/lib/browserWalletProfile", async () => ({
  ...(await vi.importActual<typeof import("@/lib/browserWalletProfile")>(
    "@/lib/browserWalletProfile",
  )),
  activeBrowserWalletScopeId: () => mocks.walletScopeId,
}));

vi.mock("@/lib/nostr", async () => ({
  ...(await vi.importActual<typeof import("@/lib/nostr")>("@/lib/nostr")),
  hasInstalledNostrSigner: () => mocks.settingsState.nostrSignerMode !== "none",
  getNostrSignerRevision: () => mocks.signerRevision,
  subscribeToNostrSignerRevision: () => () => {},
}));

const emptyBook: OrderBook = { bids: [], asks: [], spread: 0 };

function rangeFeeFacts(consolidationFeeSubunits = "0") {
  return {
    settlementInputFeeSubunits: "1",
    sourcePreparationFeeSubunits: "0",
    consolidationFeeSubunits,
    settlementAsset: { kind: "regular", unit: "msat" } as const,
    sourcePreparationAsset: { kind: "regular", unit: "msat" } as const,
    consolidationAsset: { kind: "regular", unit: "msat" } as const,
    sourceMode: "wallet-send" as const,
  };
}

function reviewedRangeMintFacts(
  mintUrl: string,
  conditionId: string,
  observedAt: number,
  maxOutputs = 256,
): CtfRangeMintMetadata {
  const keys = Object.fromEntries(
    [1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024, 2048].map((amount) => [
      String(amount),
      "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
    ]),
  );
  const keysets = [
    { id: `01${"22".repeat(32)}`, outcomeCollection: "Yes", outcomeCollectionId: "44".repeat(32) },
    { id: `01${"33".repeat(32)}`, outcomeCollection: "No", outcomeCollectionId: "55".repeat(32) },
  ].map((keyset) => ({
    canonicalMintUrl: mintUrl,
    ...keyset,
    conditionId,
    unit: "msat" as const,
    active: true as const,
    keys,
    inputFeePpk: 1,
    finalExpiry: null,
    registeredAt: 1,
  }));
  const conditionKeysetIds = keysets.map(({ id }) => id).sort();

  return {
    // This mock supplies already-reviewed metadata; announcement verification
    // is covered by the SDK registration tests, not bypassed in production.
    registration: {
      normalizedMint: mintUrl,
      conditionId: conditionId,
      canonicalParentCollectionId: null,
      unit: "msat" as const,
      outcomes: ["Yes", "No"],
    },
    regular: [
      {
        canonicalMintUrl: mintUrl,
        id: `01${"11".repeat(32)}`,
        unit: "msat",
        active: true,
        keys,
        inputFeePpk: 1,
        finalExpiry: null,
      },
    ],
    conditional: keysets,
    conditionKeysetIds,
    maxInputs: 64,
    maxOutputs,
    maxRequestBytes: 65_536,
    maxPoolEntries: 128,
    maxExpirySeconds: 3_600,
    observation: {
      canonicalMintUrl: mintUrl,
      freshness: "fresh",
      observedAt,
      maxExpirySeconds: 3_600,
      conditionKeysetIds,
      conditionalKeysets: keysets.map(
        ({
          id,
          conditionId: keysetConditionId,
          unit,
          inputFeePpk,
          outcomeCollectionId,
          outcomeCollection,
          registeredAt,
          keys: keysetKeys,
        }) => ({
          keysetId: id,
          conditionId: keysetConditionId,
          unit,
          inputFeePpk,
          outcomeCollectionId,
          outcomeCollection,
          registeredAt,
          keys: keysetKeys,
        }),
      ),
    },
  };
}

async function configureRealRangeFeePreview(input: {
  conditionId: string;
  mintUrl: string;
  failMetadataOnce?: boolean;
  proofAmounts?: number[];
  bookPrice?: number;
  maxOutputs?: number;
}) {
  mocks.walletState.setupComplete = true;
  mocks.walletState.activeMintUrl = input.mintUrl;
  mocks.settingsState.nostrSignerMode = "nsec";
  mocks.routeParams.id = input.conditionId;
  // Snapshot mocks must represent this route. A foreign condition is a real
  // read failure and correctly retains retry demand in the page.
  vi.mocked(fetchMarketPriceHistory).mockImplementation(async (_, timeframe) => ({
    conditionId: input.conditionId,
    snapshotEventOrder: null,
    asOf: "2026-09-27T17:00:00Z",
    outcomes: [],
    timeframe: timeframe ?? "7d",
  }));
  vi.mocked(fetchMarketComments).mockResolvedValue({
    conditionId: input.conditionId,
    snapshotEventOrder: null,
    comments: [],
  });
  mocks.getSettlementCapabilityAdmissionPolicy.mockReset().mockResolvedValue({
    coordinatorPubkey: "f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9",
  });
  mocks.loadRangeMintMetadata
    .mockReset()
    .mockImplementation(
      async (metadataInput: { mintUrl: string; conditionId: string; observedAt: number }) =>
        reviewedRangeMintFacts(
          metadataInput.mintUrl,
          metadataInput.conditionId,
          metadataInput.observedAt,
          input.maxOutputs,
        ),
    );
  if (input.failMetadataOnce) {
    mocks.loadRangeMintMetadata.mockRejectedValueOnce(new Error("private mint detail"));
  }
  mocks.readRangeProofs.mockReset().mockResolvedValue(
    (input.proofAmounts ?? [1_024]).map((amount) => ({
      id: `01${"11".repeat(32)}`,
      amount,
      secret: `range-source-${amount}`,
      C: "02",
    })),
  );
  const actualSubmission = await vi.importActual<
    typeof import("@/lib/browserCtfRangeOrderSubmission")
  >("@/lib/browserCtfRangeOrderSubmission");
  vi.mocked(previewBrowserCtfRangeOrderFees).mockImplementation(
    actualSubmission.previewBrowserCtfRangeOrderFees,
  );
  vi.mocked(fetchMarketDetail).mockResolvedValue(
    fundedSatYesNoMarket({
      id: input.conditionId,
      state: "open",
      outcomeOrderBooks: {
        Yes: askBook(input.bookPrice ?? 400),
        No: emptyBook,
      },
    }),
  );
  vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
    marketId === `${input.conditionId}-Yes` ? askBook(input.bookPrice ?? 400) : emptyBook,
  );
}

function rangeProofs(keysetId: string, amounts: readonly number[]) {
  return amounts.map((amount, index) => ({
    id: keysetId,
    amount,
    secret: `${keysetId}-proof-${index}`,
    C: "02",
  }));
}

/** Records each fee result that the real fee helper returns to the page. */
function observeRealRangeFeePreview() {
  const observed: Array<Awaited<ReturnType<typeof previewBrowserCtfRangeOrderFees>>> = [];
  const realPreview = vi.mocked(previewBrowserCtfRangeOrderFees).getMockImplementation();
  if (realPreview === undefined) throw new Error("Configure the real fee preview first.");
  vi.mocked(previewBrowserCtfRangeOrderFees).mockImplementation(async (input) => {
    const facts = await realPreview(input);
    observed.push(facts);
    return facts;
  });
  return observed;
}

function insufficientExactFundsError() {
  return new BrowserCtfRangeOrderError(
    "insufficient-funds",
    en.walletRecovery.errors["insufficient-funds"],
    "offered",
  );
}

function fillablePreview() {
  return {
    fullFillAvailable: true,
    reason: "fillable" as const,
    previewRevision: "test-revision",
    quotePaymentSubunits: 1_000,
    averagePrice: 500,
    worstPrice: 500,
    currentLatestTradePrice: 500,
    projectedFinalPrice: 500,
    priceDenominator: 1_000,
    subsidyMayHelp: false,
  };
}

function capacityPreview(
  request: PreviewFokOrderCapacityRequest,
  referencePrice = request.side === "Buy" ? 400 : 600,
  maxFaceAmountSubunits = 10_000,
) {
  const denominator = 1_000;
  const automaticLimit = Math.max(
    1,
    Math.min(denominator - 1, referencePrice + (request.side === "Buy" ? 200 : -200)),
  );
  const effectiveLimit = request.price ?? automaticLimit;
  const hasCapacity =
    request.side === "Buy" ? effectiveLimit >= referencePrice : effectiveLimit <= referencePrice;
  const maxFace = hasCapacity ? maxFaceAmountSubunits : 0;
  return {
    status: "ready" as const,
    referencePrice,
    effectiveLimitPrice: effectiveLimit,
    maxFaceAmountSubunits: maxFace,
    quotePaymentSubunits: maxFace === 0 ? 0 : 5_000,
    worstPrice: maxFace === 0 ? null : referencePrice,
    priceDenominator: denominator,
    previewRevision: "capacity-test-revision",
  };
}

function nonfillablePreview() {
  return {
    fullFillAvailable: false,
    reason: "price_limit" as const,
    previewRevision: "test-revision-2",
    quotePaymentSubunits: null,
    averagePrice: null,
    worstPrice: null,
    currentLatestTradePrice: 500,
    projectedFinalPrice: null,
    priceDenominator: 1_000,
    subsidyMayHelp: false,
  };
}

const loadedComment: Comment = {
  id: "comment-1",
  userId: "commenter",
  userDisplayName: "Verified trader",
  content: "Keep this comment",
  timestamp: "2026-01-02T00:00:00Z",
  trade: null,
  likeCount: 0,
  isLiked: false,
};

function book(price: number): OrderBook {
  return {
    bids: [{ price, amount: 100, total: 100 }],
    asks: [],
    spread: 0,
  };
}

function askBook(price: number): OrderBook {
  return {
    bids: [],
    asks: [{ price, amount: 100, total: 100 }],
    spread: 0,
  };
}

function yesNoMarket(overrides: Partial<MarketDetail> = {}): MarketDetail {
  return {
    id: "condition-yesno",
    title: "Will it happen?",
    type: "yesno",
    imageUrl: "",
    categoryTags: [],
    volume: 0,
    liquidity: 0,
    liquiditySubunits: 0,
    ammBotBudgetSubunits: 0,
    volumeLifetimeSubunits: 0,
    closingDate: "2026-12-31T00:00:00Z",
    createdDate: "2026-01-01T00:00:00Z",
    activeSince: "2026-01-01T00:00:00Z",
    baseUnit: "sats",
    baseAsset: "sat",
    divisibility: 1_000,
    registeredPrimitiveOutcomeIds: ["YES", "NO"],
    creator: {
      id: "creator",
      name: "creator",
      totalMarketsCreated: 0,
      feePercent: 0,
    },
    outcomes: [
      { id: "Yes", label: "Yes", odds: 50 },
      { id: "No", label: "No", odds: 50 },
    ],
    resolution: {
      criteria: "Will it happen?",
      source: "oracle",
      resolutionDate: "2026-12-31T00:00:00Z",
    },
    priceHistory: { data: [], timeframe: "7d" },
    orderBook: emptyBook,
    recentTrades: [],
    comments: [],
    relatedMarkets: [],
    currentOdds: { yes: 50, no: 50 },
    outcomeOrderBooks: {
      Yes: emptyBook,
      No: emptyBook,
    },
    ...overrides,
  } as MarketDetail;
}

function fundedSatYesNoMarket(overrides: Partial<MarketDetail> = {}): MarketDetail {
  return yesNoMarket({
    baseUnit: "sats",
    baseAsset: "sat",
    divisibility: 1_000,
    outcomeOrderBooks: {
      Yes: askBook(400),
      No: emptyBook,
    },
    ...overrides,
  });
}

function mockAcceptedOrder() {
  vi.mocked(submitBrowserCtfRangeOrder).mockResolvedValue({
    orderId: "order-auto-1",
    status: "filled",
    remainingAmountSubunits: 0,
    fills: [],
    baseAsset: "sat",
    divisibility: 1_000,
    activeSettlementGroup: null,
  });
}

function categoricalMarket(): MarketDetail {
  return {
    id: "condition-1",
    title: "Winner",
    type: "categorical",
    imageUrl: "",
    categoryTags: [],
    volume: 0,
    liquidity: 0,
    liquiditySubunits: 0,
    ammBotBudgetSubunits: 0,
    volumeLifetimeSubunits: 0,
    closingDate: "2026-12-31T00:00:00Z",
    createdDate: "2026-01-01T00:00:00Z",
    activeSince: "2026-01-01T00:00:00Z",
    baseUnit: "sats",
    baseAsset: "sat",
    divisibility: 1_000,
    creator: {
      id: "creator",
      name: "creator",
      totalMarketsCreated: 0,
      feePercent: 0,
    },
    outcomes: [
      { id: "outcome-0", label: "Alice", odds: 33.33 },
      { id: "outcome-1", label: "Bob", odds: 33.33 },
      { id: "outcome-2", label: "Carol", odds: 33.33 },
    ],
    resolution: {
      criteria: "Winner",
      source: "oracle",
      resolutionDate: "2026-12-31T00:00:00Z",
    },
    priceHistory: { data: [], timeframe: "7d" },
    orderBook: emptyBook,
    recentTrades: [],
    comments: [],
    relatedMarkets: [],
    outcomePriceHistories: {},
    outcomeOrderBooks: {},
  };
}

function getFeeBreakdownRow(testId: string): HTMLElement {
  const row = screen.getByTestId(testId);
  const disclosure = row.closest("details");
  if (disclosure && !disclosure.open) fireEvent.click(disclosure.querySelector("summary")!);
  return row;
}

// These tests state an order in shares. The order form has its own tests of a purchase in sats.
beforeEach(() => useOrderUnitStore.setState({ unit: "shares" }));

describe("fetchMarketDetailWithBooks", () => {
  beforeEach(() => {
    vi.mocked(fetchMarketDetail).mockReset();
    vi.mocked(fetchOrderBook).mockReset();
    vi.mocked(submitBrowserCtfRangeOrder).mockReset();
    vi.mocked(previewBrowserCtfRangeOrderFees).mockReset();
    vi.mocked(previewBrowserCtfRangeOrderFees).mockResolvedValue(rangeFeeFacts());
    vi.mocked(onMarketFundingUpdated).mockClear();
    vi.mocked(joinMarket).mockClear();
    vi.mocked(refreshMarketSnapshot).mockReset().mockResolvedValue(undefined);
    mocks.fundingHandlers.length = 0;
    mocks.executeMarketFundingDelivery.mockReset().mockResolvedValue({
      progress: "received",
      transfer: { transferId: "payment-1", requestedAmount: "1000" },
    });
    mocks.readMarketFundingHeadId.mockReset().mockResolvedValue(null);
    mocks.windowPriceHistory.mockClear();
    mocks.liveStatusHandlers.length = 0;
    mocks.confirmedTradeHandlers.length = 0;
    mocks.commentHandlers.length = 0;
    mocks.rejoinHandlers.length = 0;
    mocks.routeLocation.state = null;
    mocks.routeParams.id = "condition-yesno";
    mocks.walletScopeId = browserWalletScopeIdFromMnemonic(mocks.walletState.mnemonic)!;
    usePendingTradesStore.setState({ byOrderId: {} });
    mocks.signerRevision = 0;
    mocks.tradeRecovery = { stages: [], suppressFundingHint: false, invalidationKey: "initial" };
  });

  it("fetches singleton outcome-set books for categorical markets", async () => {
    vi.mocked(fetchMarketDetail).mockResolvedValue(categoricalMarket());
    vi.mocked(fetchOrderBook).mockImplementation(async (marketId) => book(marketId.length));

    const detail = await fetchMarketDetailWithBooks("condition-1");

    expect(fetchOrderBook).toHaveBeenCalledTimes(3);
    expect(vi.mocked(fetchOrderBook).mock.calls.map(([marketId]) => marketId)).toEqual([
      "condition-1-Alice",
      "condition-1-Bob",
      "condition-1-Carol",
    ]);
    expect(detail.outcomeOrderBooks).toHaveProperty("Alice");
    expect(detail.outcomeOrderBooks).not.toHaveProperty("Bob|Carol");
  });
});

/**
 * The test window matches no query, so the page shows the layout of a phone: the
 * order form is a sheet. This one is as wide as a desktop, with the form in the page.
 */
function wideWindow() {
  return vi.spyOn(window, "matchMedia").mockImplementation(
    (query) =>
      ({
        matches: query === "(min-width: 1024px)",
        media: query,
        addEventListener() {},
        removeEventListener() {},
      }) as unknown as MediaQueryList,
  );
}

describe("MarketDetailPage live market status", () => {
  // These tests read the order form in the page, which is the layout of a wide window.
  // "MarketDetailPage on a phone" below covers the order sheet.
  let windowWidth: ReturnType<typeof wideWindow>;
  afterEach(() => {
    windowWidth.mockRestore();
  });
  beforeEach(() => {
    windowWidth = wideWindow();
    mocks.getParticipationScore.mockReset().mockResolvedValue({ enabled: false, balance: 0 });
    mocks.previewBrowserCtfRangeOrderScore.mockReset().mockResolvedValue({ requiredScore: 2 });
    vi.mocked(signTradeComment).mockClear();
    vi.mocked(fetchMarketPriceHistory).mockReset().mockResolvedValue({
      conditionId: "condition-yesno",
      snapshotEventOrder: null,
      asOf: "2026-09-27T17:00:00Z",
      outcomes: [],
      timeframe: "7d",
    });
    vi.mocked(fetchMarketComments).mockReset().mockResolvedValue({
      conditionId: "condition-yesno",
      snapshotEventOrder: null,
      comments: [],
    });
    vi.mocked(fetchMarketDetail).mockReset();
    vi.mocked(fetchOrderBook).mockReset();
    vi.mocked(submitBrowserCtfRangeOrder).mockReset();
    vi.mocked(previewBrowserCtfRangeOrderFees).mockReset();
    vi.mocked(previewBrowserCtfRangeOrderFees).mockResolvedValue(rangeFeeFacts());
    vi.mocked(onMarketFundingUpdated).mockClear();
    vi.mocked(joinMarket).mockClear();
    vi.mocked(refreshMarketSnapshot).mockReset().mockResolvedValue(undefined);
    mocks.fundingHandlers.length = 0;
    mocks.executeMarketFundingDelivery.mockReset().mockResolvedValue({
      progress: "received",
      transfer: { transferId: "payment-1", requestedAmount: "1000" },
    });
    mocks.readMarketFundingHeadId.mockReset().mockResolvedValue(null);
    mocks.previewFokOrder.mockReset();
    mocks.previewFokOrder.mockResolvedValue(fillablePreview());
    mocks.previewFokOrderCapacity.mockReset();
    mocks.previewFokOrderCapacity.mockImplementation((request: PreviewFokOrderCapacityRequest) =>
      Promise.resolve(capacityPreview(request)),
    );
    mocks.sellHoldingsByOutcomeSet.clear();
    for (const [outcomeSetId, holding] of [
      ["Yes", { selectableSubunits: 10_000, reservedSubunits: 0 }],
      ["No", { selectableSubunits: 10_000, reservedSubunits: 0 }],
      ["Alice", { selectableSubunits: 10_000, reservedSubunits: 0 }],
      ["Bob|Carol", { selectableSubunits: 10_000, reservedSubunits: 0 }],
    ] as const) {
      mocks.sellHoldingsByOutcomeSet.set(outcomeSetId, holding);
    }
    mocks.readCanonicalSellHoldings.mockReset();
    mocks.readCanonicalSellHoldings.mockImplementation(
      async (identity: {
        routeId: string;
        conditionId: string;
        scopeId: string;
        mintUrl: string;
      }) => ({
        identityKey: JSON.stringify([
          identity.routeId,
          identity.conditionId,
          identity.scopeId,
          identity.mintUrl,
        ]),
        status: "ready" as const,
        byOutcomeSetId: new Map(mocks.sellHoldingsByOutcomeSet),
      }),
    );
    mocks.getExactUnitBalance.mockReset().mockResolvedValue(1_000_000);
    mocks.estimateBrowserCtfRangeOrderFees
      .mockReset()
      .mockRejectedValue(new Error("mint facts unavailable"));
    mocks.liveStatusHandlers.length = 0;
    mocks.confirmedTradeHandlers.length = 0;
    mocks.orderBookHandlers.clear();
    mocks.routeLocation.state = null;
    mocks.routeParams.id = "condition-yesno";
    mocks.walletScopeId = browserWalletScopeIdFromMnemonic(mocks.walletState.mnemonic)!;
    usePendingTradesStore.setState({ byOrderId: {} });
    mocks.signerRevision = 0;
    mocks.tradeRecovery = { stages: [], suppressFundingHint: false, invalidationKey: "initial" };
    mocks.navigate.mockReset();
    mocks.walletState.setupComplete = false;
    mocks.walletState.pairedPubkey = accountKey;
    mocks.walletState.walletBackupState = "confirmed";
    mocks.walletState.activeMintUrl = null;
    mocks.walletState.mints = [];
    mocks.settingsState.nostrSignerMode = "none";
    mocks.settingsState.signerConnectionStatus = "connected";
    mocks.settingsState.nostrProfile = null;
    mocks.settingsState.signerBackupState = "confirmed";
    mocks.settingsState.signerPublicKey = accountKey;
    storeBrowserAccount({});
    useLoginDialogStore.getState().closeLogin();
    mocks.topUpOverlayProps = null;
    useTradeRetryRequest.setState({ request: null });
  });

  it("preserves the trade draft across locale changes but clears it on genuine navigation", async () => {
    const originalLanguage = i18n.language;
    mocks.walletState.setupComplete = true;
    mocks.walletState.activeMintUrl = "https://mint.example";
    mocks.settingsState.nostrSignerMode = "nsec";
    vi.mocked(fetchMarketDetail).mockImplementation(async (id) =>
      fundedSatYesNoMarket({
        id,
        title: id === "condition-other" ? "Other market" : "Will it happen?",
        state: "open",
      }),
    );
    vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
      marketId.endsWith("-Yes") ? askBook(400) : emptyBook,
    );
    const view = render(<MarketDetailPage />);
    try {
      await screen.findByRole("heading", { name: "Will it happen?" });
      fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
      fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], { target: { value: "3" } });
      const comment = view.container.querySelector("textarea")!;
      fireEvent.change(comment, { target: { value: "Keep this draft across languages" } });
      await screen.findByTestId("fok-preview-ready");
      const detailCalls = vi.mocked(fetchMarketDetail).mock.calls.length;
      for (const language of ["ja", "en"]) {
        await act(async () => {
          await i18n.changeLanguage(language);
        });
        expect(screen.getAllByTestId("trade-amount-input")[0]).toHaveValue(3);
        expect(view.container.querySelector("textarea")).toHaveValue(
          "Keep this draft across languages",
        );
        expect(fetchMarketDetail).toHaveBeenCalledTimes(detailCalls);
        expect(screen.getByTestId("fok-preview-ready")).toBeVisible();
      }
      mocks.routeParams.id = "condition-other";
      view.rerender(<MarketDetailPage />);
      await screen.findByRole("heading", { name: "Other market" });
      expect(screen.queryByTestId("trade-amount-input")).not.toBeInTheDocument();
      fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
      expect(screen.getAllByTestId("trade-amount-input")[0]).toHaveValue(null);
      expect(view.container.querySelector("textarea")).toHaveValue("");
    } finally {
      view.unmount();
      await act(async () => {
        await i18n.changeLanguage(originalLanguage);
      });
    }
  });

  it("retranslates an already visible unavailable error without restarting its read", async () => {
    const originalLanguage = i18n.language;
    await act(async () => {
      await i18n.changeLanguage("en");
    });
    vi.mocked(fetchMarketDetail).mockRejectedValue(new MarketDetailUnavailableError());
    const view = render(<MarketDetailPage />);
    try {
      await screen.findByText(i18n.t("market.detailsUnavailable"));
      const reads = vi.mocked(fetchMarketDetail).mock.calls.length;
      await act(async () => {
        await i18n.changeLanguage("ja");
      });
      expect(screen.getByText(i18n.t("market.detailsUnavailable"))).toBeVisible();
      expect(fetchMarketDetail).toHaveBeenCalledTimes(reads);
    } finally {
      view.unmount();
      await act(async () => {
        await i18n.changeLanguage(originalLanguage);
      });
    }
  });

  it("uses the latest language when a pending market read fails without restarting the read", async () => {
    const originalLanguage = i18n.language;
    let rejectRead!: (reason: unknown) => void;
    vi.mocked(fetchMarketDetail).mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectRead = reject;
        }),
    );
    const view = render(<MarketDetailPage />);
    try {
      await waitFor(() => expect(fetchMarketDetail).toHaveBeenCalledTimes(1));
      await act(async () => {
        await i18n.changeLanguage("ja");
      });
      expect(fetchMarketDetail).toHaveBeenCalledTimes(1);
      await act(async () => {
        rejectRead(new MarketDetailUnavailableError());
      });
      expect(screen.getByText(i18n.t("market.detailsUnavailable"))).toBeVisible();
    } finally {
      view.unmount();
      await act(async () => {
        await i18n.changeLanguage(originalLanguage);
      });
    }
  });

  it("refreshes a suppressed empty snapshot through the existing market owner", async () => {
    mocks.tradeRecovery = {
      stages: ["wallet-recovery"],
      suppressFundingHint: true,
      invalidationKey: "pending",
    };
    vi.mocked(fetchMarketDetail).mockResolvedValue(yesNoMarket({ state: "open" }));
    vi.mocked(fetchOrderBook).mockResolvedValue(emptyBook);
    render(<MarketDetailPage />);
    await screen.findAllByTestId("empty-book-refresh");
    expect(screen.getAllByTestId("trade-recovery-status")[0]).toBeInTheDocument();
    expect(screen.queryByTestId("open-liquidity-tab")).not.toBeInTheDocument();
    const before = vi.mocked(fetchMarketDetail).mock.calls.length;
    fireEvent.click(screen.getAllByTestId("empty-book-refresh")[0]);
    await waitFor(() =>
      expect(vi.mocked(fetchMarketDetail).mock.calls.length).toBeGreaterThan(before),
    );
    expect(submitBrowserCtfRangeOrder).not.toHaveBeenCalled();
    expect(mocks.executeMarketFundingDelivery).not.toHaveBeenCalled();
  });
  it.each(["market", "preview", "comment"] as const)(
    "invalidates captured recovery consent during deferred %s preflight",
    async (boundary) => {
      mocks.walletState.setupComplete = true;
      mocks.walletState.activeMintUrl = "https://mint.example";
      mocks.settingsState.nostrSignerMode = "nsec";
      const market = fundedSatYesNoMarket({ state: "open" });
      vi.mocked(fetchMarketDetail).mockResolvedValue(market);
      vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
        marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
      );
      mockAcceptedOrder();
      const { rerender } = render(<MarketDetailPage />);
      await screen.findByRole("heading", { name: "Will it happen?" });
      fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
      fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], { target: { value: "1" } });
      if (boundary === "comment")
        fireEvent.change(screen.getAllByPlaceholderText("Share your reasoning...")[0], {
          target: { value: "Current reasoning" },
        });
      await waitFor(() => expect(screen.getAllByTestId("trade-confirm")[0]).toBeEnabled());
      let resume!: () => void;
      const entered = vi.fn();
      if (boundary === "market")
        vi.mocked(fetchMarketDetail).mockImplementationOnce(() => {
          entered();
          return new Promise((resolve) => {
            resume = () => resolve(market);
          });
        });
      if (boundary === "preview")
        mocks.previewFokOrder.mockImplementationOnce(() => {
          entered();
          return new Promise((resolve) => {
            resume = () => resolve(fillablePreview());
          });
        });
      if (boundary === "comment")
        vi.mocked(signTradeComment).mockImplementationOnce(() => {
          entered();
          return new Promise((resolve) => {
            resume = () => resolve({} as Awaited<ReturnType<typeof signTradeComment>>);
          });
        });
      fireEvent.click(screen.getAllByTestId("trade-confirm")[0]);
      await waitFor(() => expect(entered).toHaveBeenCalledTimes(1));
      const feesBefore = vi.mocked(previewBrowserCtfRangeOrderFees).mock.calls.length;
      mocks.tradeRecovery = {
        stages: ["result-saved"],
        suppressFundingHint: true,
        invalidationKey: "new-recovery",
      };
      rerender(<MarketDetailPage />);
      await act(async () => resume());
      expect(submitBrowserCtfRangeOrder).not.toHaveBeenCalled();
      await waitFor(() => expect(screen.getAllByTestId("trade-confirm")[0]).toBeEnabled());
      expect(vi.mocked(previewBrowserCtfRangeOrderFees).mock.calls.length).toBeGreaterThan(
        feesBefore,
      );
      expect(screen.getAllByTestId("trade-amount-input")[0]).toHaveValue(1);
      expect(screen.getAllByTestId("trade-submit-status")[0]).toHaveTextContent(
        "Review current funds and fees",
      );
      fireEvent.click(screen.getAllByTestId("trade-confirm")[0]);
      await waitFor(() => expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1));
    },
  );
  it.each(["wallet-recovery", "result-saved"] as const)(
    "submits an independently funded current trade during earlier %s",
    async (stage) => {
      mocks.walletState.setupComplete = true;
      mocks.walletState.activeMintUrl = "https://mint.example";
      mocks.settingsState.nostrSignerMode = "nsec";
      mocks.tradeRecovery = { stages: [stage], suppressFundingHint: true, invalidationKey: stage };
      vi.mocked(fetchMarketDetail).mockResolvedValue(fundedSatYesNoMarket({ state: "open" }));
      vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
        marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
      );
      mockAcceptedOrder();
      render(<MarketDetailPage />);
      await screen.findByRole("heading", { name: "Will it happen?" });
      fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
      fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], { target: { value: "1" } });
      await waitFor(() => expect(screen.getAllByTestId("trade-confirm")[0]).toBeEnabled());
      expect(screen.getAllByTestId("trade-recovery-status")[0]).toBeInTheDocument();
      fireEvent.click(screen.getAllByTestId("trade-confirm")[0]);
      await waitFor(() => expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1));
      expect(previewBrowserCtfRangeOrderFees).toHaveBeenCalled();
      expect(mocks.executeMarketFundingDelivery).not.toHaveBeenCalled();
      expect(screen.queryByTestId("fok-preview-subsidy")).not.toBeInTheDocument();
    },
  );
  it("invalidates current estimates on local recovery completion and ignores an older response", async () => {
    mocks.walletState.setupComplete = true;
    mocks.walletState.activeMintUrl = "https://mint.example";
    mocks.settingsState.nostrSignerMode = "nsec";
    vi.mocked(fetchMarketDetail).mockResolvedValue(fundedSatYesNoMarket({ state: "open" }));
    vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
      marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
    );
    mocks.tradeRecovery = {
      stages: ["wallet-recovery"],
      suppressFundingHint: true,
      invalidationKey: "pending",
    };
    let stale!: (value: PreviewFokOrderResponse) => void;
    mocks.previewFokOrder.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          stale = resolve;
        }),
    );
    const { rerender } = render(<MarketDetailPage />);
    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], { target: { value: "1" } });
    await waitFor(() => expect(mocks.previewFokOrder).toHaveBeenCalledTimes(1));
    const capacities = mocks.previewFokOrderCapacity.mock.calls.length;
    mocks.tradeRecovery = { stages: [], suppressFundingHint: false, invalidationKey: "completed" };
    rerender(<MarketDetailPage />);
    await waitFor(() => expect(mocks.previewFokOrder).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(mocks.previewFokOrderCapacity.mock.calls.length).toBeGreaterThan(capacities),
    );
    await waitFor(() => expect(screen.getAllByTestId("trade-confirm")[0]).toBeEnabled());
    await act(async () =>
      stale({
        ...fillablePreview(),
        fullFillAvailable: false,
        reason: "insufficient_liquidity",
        subsidyMayHelp: true,
      }),
    );
    expect(screen.queryByTestId("fok-preview-subsidy")).not.toBeInTheDocument();
    expect(screen.getAllByTestId("trade-confirm")[0]).toBeEnabled();
    expect(previewBrowserCtfRangeOrderFees).toHaveBeenCalled();
    expect(submitBrowserCtfRangeOrder).not.toHaveBeenCalled();
  });
  it("keeps the live NO headline while waiting for the authoritative YES-basis history", async () => {
    const actualHub = await vi.importActual<typeof import("@/lib/marketHub")>("@/lib/marketHub");
    await actualHub.disconnect();
    mocks.signalr.connection.state = "Disconnected";
    mocks.signalr.connection.start.mockClear();
    mocks.signalr.connection.stop.mockClear();
    mocks.signalr.connection.invoke.mockClear();
    mocks.signalr.connection.on.mockClear();
    mocks.signalr.registeredHandlers.clear();
    vi.mocked(joinMarket).mockImplementation(actualHub.joinMarket);
    vi.mocked(onConfirmedTradeRecorded).mockImplementation((conditionId, handler) =>
      actualHub.onConfirmedTradeRecorded(conditionId, handler),
    );

    const buyTrade: LatestConfirmedTrade = {
      primitiveOutcomeId: "Yes",
      fillId: "00000000-0000-0000-0000-000000000001",
      executedAt: "2026-09-27T16:38:42.318Z",
      eventOrder: "0001",
      priceTick: 510,
      divisibility: 1_000,
      faceAmountSubunits: 1_000,
    };
    const market = yesNoMarket({
      registeredPrimitiveOutcomeIds: ["Yes", "No"],
      outcomes: [
        { id: "Yes", label: "Yes", odds: 510 },
        { id: "No", label: "No", odds: 490 },
      ],
      latestConfirmedTradesValid: true,
      latestConfirmedTrades: [buyTrade],
      priceHistory: {
        timeframe: "7d",
        data: [
          {
            timestamp: "2026-09-27T16:38:42.318Z",
            eventOrder: buyTrade.eventOrder,
            price: 51,
            volume: buyTrade.faceAmountSubunits,
            source: "fill",
          },
        ],
      },
    });
    mocks.routeParams.id = market.id;
    vi.mocked(fetchMarketDetail).mockResolvedValue(market);
    vi.mocked(fetchOrderBook).mockResolvedValue(emptyBook);
    vi.mocked(fetchMarketPriceHistory).mockResolvedValue({
      conditionId: market.id,
      timeframe: "7d",
      snapshotEventOrder: buyTrade.eventOrder,
      asOf: "2026-09-27T16:40:00Z",
      outcomes: [
        {
          outcomeId: "Yes",
          data: [
            {
              timestamp: buyTrade.executedAt,
              eventOrder: buyTrade.eventOrder,
              price: buyTrade.priceTick,
              volumeSubunits: buyTrade.faceAmountSubunits,
              source: "fill",
            },
          ],
        },
      ],
    });
    const view = render(<MarketDetailPage />);

    try {
      await screen.findByRole("heading", { name: "Will it happen?" });
      await waitFor(() =>
        expect(mocks.signalr.connection.invoke).toHaveBeenCalledWith(
          "JoinMarket",
          `${market.id}-Yes`,
        ),
      );
      expect(mocks.signalr.connection.invoke).toHaveBeenCalledWith("JoinMarket", `${market.id}-No`);
      expect(screen.getByTestId("chart-latest-price")).toHaveTextContent("51.00%");
      expect(screen.getByTestId("latest-price-pill")).toHaveTextContent("51.00%");
      expect(screen.getByTestId("chart-headline")).toHaveTextContent("51.0%");

      const confirmedTradeRecorded = mocks.signalr.registeredHandlers.get("ConfirmedTradeRecorded");
      expect(confirmedTradeRecorded).toBeDefined();
      const sellTrade: LatestConfirmedTrade = {
        primitiveOutcomeId: "No",
        fillId: "00000000-0000-0000-0000-000000000002",
        executedAt: "2026-09-27T16:39:16.998Z",
        eventOrder: "0002",
        priceTick: 510,
        divisibility: 1_000,
        faceAmountSubunits: 1_000,
      };
      const confirmedHistoryResponse = {
        snapshotEventOrder: "0002",
        asOf: "2026-09-27T16:40:00Z",
        conditionId: market.id,
        timeframe: "7d",
        outcomes: [
          {
            outcomeId: "No",
            data: [
              {
                timestamp: sellTrade.executedAt,
                eventOrder: sellTrade.eventOrder,
                price: sellTrade.priceTick,
                volumeSubunits: sellTrade.faceAmountSubunits,
                source: "fill",
              },
            ],
          },
        ],
      } satisfies Awaited<ReturnType<typeof fetchMarketPriceHistory>>;
      let resolveHistory!: (response: typeof confirmedHistoryResponse) => void;
      vi.mocked(fetchMarketDetail).mockResolvedValue(market);
      vi.mocked(fetchMarketPriceHistory).mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveHistory = resolve;
          }),
      );
      // This is the camel-case SignalR form of ConfirmedTradeNotificationPublisher.ToMessage.
      act(() =>
        confirmedTradeRecorded?.({
          conditionId: market.id,
          latestConfirmedTrade: sellTrade,
        }),
      );

      await waitFor(() => {
        expect(screen.getByTestId("chart-latest-price")).toHaveTextContent("51.00%");
        expect(screen.getByTestId("latest-price-pill")).toHaveTextContent("51.00%");
        expect(screen.getByTestId("chart-headline")).toHaveTextContent("49.0%");
        expect(resolveHistory).toBeDefined();
      });
      await act(async () => {
        resolveHistory(confirmedHistoryResponse);
      });
      await waitFor(() => {
        expect(screen.getByTestId("latest-price-pill")).toHaveTextContent("49.00%");
        expect(screen.getByTestId("chart-headline")).toHaveTextContent("49.0%");
      });
    } finally {
      view.unmount();
      await actualHub.disconnect();
      mocks.signalr.registeredHandlers.clear();
      vi.mocked(joinMarket).mockResolvedValue(undefined);
      vi.mocked(onConfirmedTradeRecorded).mockImplementation((_conditionId, handler) => {
        mocks.confirmedTradeHandlers.push(handler);
        return () => {
          const index = mocks.confirmedTradeHandlers.indexOf(handler);
          if (index >= 0) mocks.confirmedTradeHandlers.splice(index, 1);
        };
      });
    }
  });

  it.each([
    { buyPrice: 510, sellPrice: 510, expectedYesPrice: "49.00%", expectedHeadline: "49.0%" },
    { buyPrice: 490, sellPrice: 490, expectedYesPrice: "51.00%", expectedHeadline: "51.0%" },
  ])(
    "cold-mounts a full canonical binary snapshot and 7d history on the YES basis (%#)",
    async ({ buyPrice, sellPrice, expectedYesPrice, expectedHeadline }) => {
      const actualMarkets = await vi.importActual<typeof import("@/lib/markets")>("@/lib/markets");
      const conditionId = `cold-binary-${sellPrice}`;
      const buyExecutedAt = "2026-09-27T20:03:00.000Z";
      const sellExecutedAt = "2026-09-27T20:04:41.774Z";
      const buyTrade: LatestConfirmedTrade = {
        primitiveOutcomeId: "Yes",
        fillId: "00000000-0000-0000-0000-000000000101",
        executedAt: buyExecutedAt,
        eventOrder: "0001",
        priceTick: buyPrice,
        divisibility: 1_000,
        faceAmountSubunits: 1_000,
      };
      const sellTrade: LatestConfirmedTrade = {
        primitiveOutcomeId: "No",
        fillId: "00000000-0000-0000-0000-000000000102",
        executedAt: sellExecutedAt,
        eventOrder: "0002",
        priceTick: sellPrice,
        divisibility: 1_000,
        faceAmountSubunits: 1_000,
      };
      const catalogueEntry: MarketCatalogueEntry = {
        conditionId,
        outcomes: ["Yes", "No"],
        title: "Will it happen?",
        state: "open",
        createdAt: "2026-09-27T20:00:00.000Z",
        volume24hSubunits: 2_000,
        volume30dSubunits: 2_000,
        liquiditySubunits: 0,
        ammBotBudgetSubunits: 0,
        fundingRevision: null,
        volumeLifetimeSubunits: 2_000,
        baseAsset: "sat",
        divisibility: 1_000,
        // The public snapshot is in canonical primitive-outcome order.
        latestConfirmedTrades: [sellTrade, buyTrade],
        categoryTags: [],
        lastSuccessfulRefreshAt: sellExecutedAt,
      };
      const historyResponse: MarketPriceHistoryResponse = {
        snapshotEventOrder: "opaque-cut",
        asOf: "2026-09-27T20:00:00Z",
        conditionId,
        timeframe: "7d",
        outcomes: [
          {
            outcomeId: "No",
            data: [
              {
                timestamp: sellExecutedAt,
                eventOrder: sellTrade.eventOrder,
                price: sellPrice,
                volumeSubunits: sellTrade.faceAmountSubunits,
                source: "fill",
              },
            ],
          },
          {
            outcomeId: "Yes",
            data: [
              {
                timestamp: buyExecutedAt,
                eventOrder: buyTrade.eventOrder,
                price: buyPrice,
                volumeSubunits: buyTrade.faceAmountSubunits,
                source: "fill",
              },
            ],
          },
        ],
      };
      const fetchStub = vi.fn((input: RequestInfo | URL) => {
        const url = new URL(input.toString(), window.location.origin);
        if (url.pathname === "/api/v1/markets/query") {
          return Promise.resolve(
            new Response(JSON.stringify({ markets: [catalogueEntry] }), {
              headers: { "Content-Type": "application/json" },
            }),
          );
        }
        if (url.pathname === `/api/v1/markets/${conditionId}/price-history`) {
          return Promise.resolve(
            new Response(JSON.stringify(historyResponse), {
              headers: { "Content-Type": "application/json" },
            }),
          );
        }
        return Promise.resolve(new Response("not found", { status: 404 }));
      });

      vi.stubGlobal("fetch", fetchStub);
      vi.mocked(fetchMarketDetail).mockImplementation(actualMarkets.fetchMarketDetail);
      vi.mocked(fetchMarketPriceHistory).mockImplementation(actualMarkets.fetchMarketPriceHistory);
      vi.mocked(fetchOrderBook).mockResolvedValue(emptyBook);
      mocks.routeParams.id = conditionId;
      const view = render(<MarketDetailPage />);

      try {
        await screen.findByRole("heading", { name: "Will it happen?" });
        await waitFor(() => {
          expect(screen.getByTestId("chart-latest-price")).toHaveTextContent(expectedYesPrice);
          expect(screen.getByTestId("latest-price-pill")).toHaveTextContent(expectedYesPrice);
          expect(screen.getByTestId("chart-headline")).toHaveTextContent(expectedHeadline);
        });
        expect(fetchStub.mock.calls.map(([input]) => String(input))).toContain(
          `${window.location.origin}/api/v1/markets/${conditionId}/price-history?timeframe=7d`,
        );
      } finally {
        view.unmount();
        vi.unstubAllGlobals();
      }
    },
  );

  it("applies a MarketStatusChanged close push to the detail page and removes trading", async () => {
    vi.mocked(fetchMarketDetail).mockResolvedValue(yesNoMarket({ state: "open" }));
    vi.mocked(fetchOrderBook).mockResolvedValue(askBook(400));

    render(<MarketDetailPage />);

    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
      target: { value: "1" },
    });

    await waitFor(() => expect(mocks.liveStatusHandlers.length).toBeGreaterThan(0));
    vi.mocked(fetchMarketDetail).mockResolvedValue(yesNoMarket({ state: "closed" }));
    act(() => {
      mocks.liveStatusHandlers.at(-1)?.({
        conditionId: "condition-yesno",
        state: "closed",
        closedAt: "2026-06-24T00:00:00Z",
      });
    });

    expect(await screen.findByText("Market Closed")).toBeInTheDocument();
    expect(screen.queryByTestId("trade-amount-input")).not.toBeInTheDocument();
    expect(screen.queryByTestId("trade-confirm")).not.toBeInTheDocument();
    // The tabs of the parts of the page stay. The tabs of the order form go.
    expect(screen.queryByRole("tablist", { name: "Trade" })).not.toBeInTheDocument();
    expect(screen.queryByTestId("trade-tab-buy")).not.toBeInTheDocument();
    expect(screen.queryByTestId("trade-tab-sell")).not.toBeInTheDocument();
    expect(screen.queryByTestId("trade-tab-liquidity")).not.toBeInTheDocument();
    expect(screen.queryByTestId("confirm-amm-funding")).not.toBeInTheDocument();
  });

  it("preserves selected inputs when all loaded route books are empty", async () => {
    mocks.walletState.setupComplete = true;
    mocks.walletState.activeMintUrl = "https://mint.example";
    mocks.settingsState.nostrSignerMode = "nsec";
    mocks.previewFokOrder.mockResolvedValue(nonfillablePreview());
    let resolveBooks!: (book: OrderBook) => void;
    const books = new Promise<OrderBook>((resolve) => {
      resolveBooks = resolve;
    });
    vi.mocked(fetchMarketDetail).mockResolvedValue(fundedSatYesNoMarket({ state: "open" }));
    vi.mocked(fetchOrderBook).mockReturnValue(books);
    mocks.previewFokOrderCapacity.mockResolvedValue({
      status: "ready",
      referencePrice: null,
      effectiveLimitPrice: null,
      maxFaceAmountSubunits: 0,
      quotePaymentSubunits: 0,
      worstPrice: null,
      priceDenominator: 1_000,
      previewRevision: "empty-book",
    });
    render(<MarketDetailPage />);
    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getByTestId("trade-outcome-yes"));
    fireEvent.change(screen.getByTestId("trade-amount-input"), { target: { value: "1" } });
    await waitFor(() => expect(mocks.previewFokOrderCapacity).toHaveBeenCalled());

    await act(async () => {
      resolveBooks(emptyBook);
    });

    expect(screen.queryByTestId("empty-trade-liquidity")).not.toBeInTheDocument();
    expect(screen.getByTestId("trade-amount-input")).toHaveValue(1);
    expect(screen.getByTestId("trade-confirm")).toBeDisabled();
    expect(screen.queryByTestId("open-liquidity-tab")).not.toBeInTheDocument();
    expect(screen.queryByTestId("fok-preview-subsidy")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("trade-tab-liquidity"));
    expect(screen.getByTestId("trade-tab-liquidity")).toHaveAttribute("aria-selected", "true");
  });

  it.each([false, true])(
    "uses one snapshot per route and repairs only missing depth (missing=%s)",
    async (missing) => {
      vi.mocked(fetchMarketDetail).mockResolvedValue(yesNoMarket());
      vi.mocked(fetchOrderBook).mockResolvedValue(emptyBook);
      const sendBook = async (marketId: string) => {
        mocks.orderBookHandlers.get(marketId)!({
          marketId,
          bids: [],
          asks: [{ price: 400, amount: 100 }],
          spread: null,
        });
      };
      vi.mocked(joinMarket)
        .mockImplementationOnce(sendBook)
        .mockImplementationOnce(missing ? async () => {} : sendBook);
      await act(async () => {
        render(<MarketDetailPage />);
      });
      expect(screen.getAllByTestId("order-book-ask-row").length).toBeGreaterThan(0);
      expect(fetchMarketDetail).toHaveBeenCalledOnce();
      expect(vi.mocked(joinMarket).mock.calls.flat()).toEqual([
        "condition-yesno-Yes",
        "condition-yesno-No",
      ]);
      expect(vi.mocked(fetchOrderBook).mock.calls.map(([id]) => id)).toEqual(
        missing ? ["condition-yesno-No"] : [],
      );
      vi.mocked(fetchOrderBook).mockClear();
      vi.useFakeTimers();
      try {
        await act(async () => {
          mocks.reconnectHandlers.forEach((handler) => handler());
          if (!missing) await sendBook("condition-yesno-Yes");
          await sendBook("condition-yesno-No");
          mocks.rejoinHandlers.forEach((handler) => handler());
          await vi.advanceTimersByTimeAsync(500);
        });
        expect(fetchMarketDetail).toHaveBeenCalledTimes(2);
        expect(vi.mocked(fetchOrderBook).mock.calls.map(([id]) => id)).toEqual(
          missing ? ["condition-yesno-Yes"] : [],
        );
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("does not reread closed books when the joins also report the closed state", async () => {
    vi.mocked(fetchMarketDetail).mockResolvedValue(yesNoMarket({ state: "closed" }));
    vi.mocked(fetchOrderBook).mockResolvedValue(emptyBook);
    const joinClosed = async (marketId: string) => {
      mocks.orderBookHandlers.get(marketId)!({ marketId, bids: [], asks: [], spread: null });
      mocks.liveStatusHandlers.at(-1)!({ conditionId: "condition-yesno", state: "closed" });
    };
    vi.mocked(joinMarket).mockImplementationOnce(joinClosed).mockImplementationOnce(joinClosed);
    await act(async () => {
      render(<MarketDetailPage />);
    });
    expect(joinMarket).toHaveBeenCalledTimes(2);
    expect(fetchOrderBook).not.toHaveBeenCalled();
  });

  it("does not call a market empty when its route book requests fail", async () => {
    vi.mocked(fetchMarketDetail).mockResolvedValue(yesNoMarket());
    vi.mocked(fetchOrderBook).mockRejectedValue(new Error("Book unavailable"));
    render(<MarketDetailPage />);
    await screen.findByRole("heading", { name: "Will it happen?" });
    await waitFor(() => expect(fetchOrderBook).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId("empty-trade-liquidity")).not.toBeInTheDocument();
    expect(screen.getByTestId("trade-outcome-yes")).toBeInTheDocument();
  });

  it("keeps the cold shell and subscriptions through depth refresh exhaustion, then repairs on reconnect", async () => {
    vi.useFakeTimers();
    const actual = await vi.importActual<typeof import("@/lib/markets")>("@/lib/markets");
    let fresh = false;
    const reads = vi.fn(async () =>
      fresh
        ? Response.json({ bids: [], asks: [{ price: 400, amount: 100 }], spread: 0 })
        : new Response(
            JSON.stringify({
              type: "/errors/order-quotes-refreshing",
              status: 503,
              code: "order-quotes-refreshing",
            }),
            { status: 503 },
          ),
    );
    vi.stubGlobal("fetch", reads);
    vi.mocked(fetchMarketDetail).mockResolvedValue(yesNoMarket({ closingDate: null }));
    vi.mocked(fetchOrderBook).mockImplementation(actual.fetchOrderBook);
    const view = render(<MarketDetailPage />);
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByRole("heading", { name: "Will it happen?" })).toBeInTheDocument();
      expect(joinMarket).toHaveBeenCalledWith("condition-yesno-Yes");
      expect(joinMarket).toHaveBeenCalledWith("condition-yesno-No");
      expect(screen.queryByTestId("empty-trade-liquidity")).not.toBeInTheDocument();
      expect(screen.queryAllByTestId("order-book-ask-row")).toHaveLength(0);
      expect(screen.queryByText(i18n.t("orderBook.noAsks"))).not.toBeInTheDocument();
      expect(screen.queryByText(i18n.t("orderBook.noBids"))).not.toBeInTheDocument();
      expect(screen.getByTestId("order-book-loading")).toBeInTheDocument();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(8_000);
      });
      expect(reads).toHaveBeenCalledTimes(10);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(reads).toHaveBeenCalledTimes(10);
      expect(screen.queryByTestId("empty-trade-liquidity")).not.toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "Will it happen?" })).toBeInTheDocument();
      expect(screen.queryByText(i18n.t("orderBook.noAsks"))).not.toBeInTheDocument();
      expect(screen.queryByText(i18n.t("orderBook.noBids"))).not.toBeInTheDocument();
      expect(screen.getByTestId("order-book-loading")).toBeInTheDocument();
      fresh = true;
      await act(async () => {
        mocks.rejoinHandlers.forEach((handler) => handler());
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(screen.getAllByTestId("order-book-ask-row").length).toBeGreaterThan(0);
    } finally {
      view.unmount();
      vi.unstubAllGlobals();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("recovers cold depth without a notification and cancels pending reads on unmount", async () => {
    vi.useFakeTimers();
    const actual = await vi.importActual<typeof import("@/lib/markets")>("@/lib/markets");
    let fresh = false;
    const reads = vi.fn(async () =>
      fresh
        ? Response.json({ bids: [], asks: [{ price: 400, amount: 100 }], spread: 0 })
        : new Response(
            JSON.stringify({
              type: "/errors/order-quotes-refreshing",
              status: 503,
              code: "order-quotes-refreshing",
            }),
            { status: 503 },
          ),
    );
    vi.stubGlobal("fetch", reads);
    vi.mocked(fetchMarketDetail).mockResolvedValue(yesNoMarket({ closingDate: null }));
    vi.mocked(fetchOrderBook).mockImplementation(actual.fetchOrderBook);
    const view = render(<MarketDetailPage />);
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(reads).toHaveBeenCalledTimes(2);
      fresh = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(reads).toHaveBeenCalledTimes(4);
      expect(screen.getAllByTestId("order-book-ask-row").length).toBeGreaterThan(0);
      fresh = false;
      await act(async () => {
        mocks.rejoinHandlers.forEach((handler) => handler());
        await vi.advanceTimersByTimeAsync(500);
      });
      const callsAtUnmount = reads.mock.calls.length;
      const signals = vi.mocked(fetchOrderBook).mock.calls.map(([, signal]) => signal);
      view.unmount();
      expect(signals.every((signal) => signal?.aborted)).toBe(true);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(reads).toHaveBeenCalledTimes(callsAtUnmount);
    } finally {
      view.unmount();
      vi.unstubAllGlobals();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("preserves warm depth during refresh and accepts a closed market's fresh zero depth", async () => {
    vi.useFakeTimers();
    const actual = await vi.importActual<typeof import("@/lib/markets")>("@/lib/markets");
    let phase: "warm" | "refreshing" | "closed" = "warm";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        phase === "refreshing"
          ? new Response(
              JSON.stringify({
                type: "/errors/order-quotes-refreshing",
                status: 503,
                code: "order-quotes-refreshing",
              }),
              { status: 503 },
            )
          : Response.json({
              bids: [],
              asks: phase === "warm" ? [{ price: 400, amount: 100 }] : [],
              spread: 0,
            }),
      ),
    );
    vi.mocked(fetchMarketDetail).mockResolvedValue(yesNoMarket({ closingDate: null }));
    vi.mocked(fetchOrderBook).mockImplementation(actual.fetchOrderBook);
    const view = render(<MarketDetailPage />);
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      const rows = screen.getAllByTestId("order-book-ask-row").map((row) => row.textContent);
      phase = "refreshing";
      await act(async () => {
        mocks.rejoinHandlers.forEach((handler) => handler());
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(screen.getAllByTestId("order-book-ask-row").map((row) => row.textContent)).toEqual(
        rows,
      );
      expect(screen.queryByTestId("empty-trade-liquidity")).not.toBeInTheDocument();
      phase = "closed";
      vi.mocked(fetchMarketDetail).mockResolvedValue(
        yesNoMarket({ state: "closed", closingDate: null }),
      );
      await act(async () => {
        mocks.liveStatusHandlers.at(-1)?.({
          conditionId: "condition-yesno",
          state: "closed",
          closedAt: "2026-06-24T00:00:00Z",
        });
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(screen.getByText("Market Closed")).toBeInTheDocument();
      expect(screen.queryAllByTestId("order-book-ask-row")).toHaveLength(0);
      expect(screen.getByText(i18n.t("orderBook.noAsks"))).toBeInTheDocument();
      expect(screen.getByText(i18n.t("orderBook.noBids"))).toBeInTheDocument();
      expect(screen.queryByTestId("order-book-loading")).not.toBeInTheDocument();
      expect(screen.queryByTestId("trade-confirm")).not.toBeInTheDocument();
    } finally {
      view.unmount();
      vi.unstubAllGlobals();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("keeps only an unavailable categorical route loading while ready siblings retain their own depth", async () => {
    const market = categoricalMarket();
    mocks.routeParams.id = market.id;
    vi.mocked(fetchMarketDetail).mockResolvedValue(market);
    vi.mocked(fetchOrderBook).mockImplementation(async (marketId) => {
      if (marketId.endsWith("-Bob")) throw new Error("Depth is refreshing");
      return marketId.endsWith("-Alice") ? emptyBook : askBook(400);
    });
    const view = render(<MarketDetailPage />);
    try {
      await screen.findByRole("heading", { name: "Winner" });
      const panels = await screen.findAllByTestId("order-book-panel");
      const panel = (outcome: string) =>
        within(panels.find((element) => element.dataset.outcomeId === outcome)!);
      await waitFor(() =>
        expect(panel("Alice").getByText(i18n.t("orderBook.noAsks"))).toBeInTheDocument(),
      );
      expect(panel("Alice").getByText(i18n.t("orderBook.noBids"))).toBeInTheDocument();
      expect(panel("Bob").getByTestId("order-book-loading")).toBeInTheDocument();
      expect(panel("Bob").queryByText(i18n.t("orderBook.noAsks"))).not.toBeInTheDocument();
      expect(panel("Bob").queryByText(i18n.t("orderBook.noBids"))).not.toBeInTheDocument();
      expect(panel("Carol").getAllByTestId("order-book-ask-row").length).toBeGreaterThan(0);
      expect(panel("Carol").queryByTestId("order-book-loading")).not.toBeInTheDocument();
      act(() =>
        mocks.orderBookHandlers.get("condition-1-Bob")?.({
          marketId: "condition-1-Bob",
          bids: [],
          asks: [],
          spread: 0,
        }),
      );
      expect(panel("Bob").queryByTestId("order-book-loading")).not.toBeInTheDocument();
      expect(panel("Bob").getByText(i18n.t("orderBook.noAsks"))).toBeInTheDocument();
      expect(panel("Bob").getByText(i18n.t("orderBook.noBids"))).toBeInTheDocument();
    } finally {
      view.unmount();
    }
  });

  it("keeps capacity requests independent from amount and Sell holdings", async () => {
    mocks.walletState.setupComplete = true;
    mocks.walletState.activeMintUrl = "https://sell-holdings-a.example";
    mocks.settingsState.nostrSignerMode = "nsec";
    vi.mocked(fetchMarketDetail).mockResolvedValue(fundedSatYesNoMarket({ state: "open" }));
    vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
      marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
    );
    const view = render(<MarketDetailPage />);

    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
      target: { value: "1" },
    });
    await waitFor(() =>
      expect(mocks.previewFokOrderCapacity.mock.calls.at(-1)?.[0].price).toBe(999),
    );
    expect(screen.queryByTestId("trade-capacity-available")).not.toBeInTheDocument();
    expect(screen.queryByTestId("trade-capacity-status")).not.toBeInTheDocument();
    const capacityCallsAfterBuy = mocks.previewFokOrderCapacity.mock.calls.length;

    fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
      target: { value: "2" },
    });
    await waitFor(() =>
      expect(mocks.previewFokOrder.mock.calls.at(-1)?.[0]).toEqual(
        expect.objectContaining({ faceAmountSubunits: 2_000 }),
      ),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(mocks.previewFokOrderCapacity).toHaveBeenCalledTimes(capacityCallsAfterBuy);

    fireEvent.click(screen.getByTestId("trade-tab-sell"));
    await waitFor(() =>
      expect(mocks.previewFokOrderCapacity.mock.calls.at(-1)?.[0]).toEqual(
        expect.objectContaining({ side: "Sell" }),
      ),
    );
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
      target: { value: "1" },
    });
    await waitFor(() => expect(mocks.previewFokOrderCapacity.mock.calls.at(-1)?.[0].price).toBe(1));
    const capacityCallsAfterSellSelection = mocks.previewFokOrderCapacity.mock.calls.length;
    expect(Object.keys(mocks.previewFokOrderCapacity.mock.calls.at(-1)![0]).sort()).toEqual([
      "marketId",
      "price",
      "side",
      "tokenSide",
    ]);

    mocks.sellHoldingsByOutcomeSet.set("Yes", { selectableSubunits: 2_000, reservedSubunits: 0 });
    mocks.walletState.activeMintUrl = "https://sell-holdings-b.example";
    view.rerender(<MarketDetailPage />);
    await waitFor(() =>
      expect(screen.getByTestId("trade-outcome-yes-availability")).toHaveTextContent(
        "You have 2 shares",
      ),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(mocks.previewFokOrderCapacity).toHaveBeenCalledTimes(capacityCallsAfterSellSelection);
  });

  it.each([
    {
      side: "Buy",
      selection: "yes",
      tokenSide: "Outcome",
      discoveryPrice: 999,
      payment: 400,
      worstPrice: 500,
    },
    {
      side: "Buy",
      selection: "no",
      tokenSide: "Complement",
      discoveryPrice: 999,
      payment: 450,
      worstPrice: 700,
    },
    {
      side: "Sell",
      selection: "yes",
      tokenSide: "Outcome",
      discoveryPrice: 1,
      payment: 400,
      worstPrice: 300,
    },
    {
      side: "Sell",
      selection: "no",
      tokenSide: "Complement",
      discoveryPrice: 1,
      payment: 450,
      worstPrice: 250,
    },
  ] as const)(
    "discovers the full range and submits accepted $side $tokenSide terms",
    async ({ side, selection, tokenSide, discoveryPrice, payment, worstPrice }) => {
      mocks.walletState.setupComplete = true;
      mocks.walletState.activeMintUrl = "https://mint.example";
      mocks.settingsState.nostrSignerMode = "nsec";
      mocks.previewFokOrder.mockResolvedValue({
        ...fillablePreview(),
        quotePaymentSubunits: payment,
        worstPrice,
        averagePrice: payment,
      });
      vi.mocked(fetchMarketDetail).mockResolvedValue(fundedSatYesNoMarket({ state: "open" }));
      vi.mocked(fetchOrderBook).mockResolvedValue(book(400));
      mockAcceptedOrder();
      render(<MarketDetailPage />);
      await screen.findByRole("heading", { name: "Will it happen?" });
      if (side === "Sell") fireEvent.click(screen.getByTestId("trade-tab-sell"));
      await waitFor(() => expect(screen.getByTestId(`trade-outcome-${selection}`)).toBeEnabled());
      fireEvent.click(screen.getByTestId(`trade-outcome-${selection}`));
      fireEvent.change(screen.getByTestId("trade-amount-input"), { target: { value: "1" } });
      await waitFor(() => expect(screen.getByTestId("trade-confirm")).toBeEnabled());
      expect(mocks.previewFokOrderCapacity.mock.calls.at(-1)?.[0]).toEqual({
        marketId: "condition-yesno-Yes",
        side,
        tokenSide,
        price: discoveryPrice,
      });
      expect(mocks.previewFokOrder.mock.calls.at(-1)?.[0]).toEqual({
        marketId: "condition-yesno-Yes",
        side,
        tokenSide,
        price: discoveryPrice,
        faceAmountSubunits: 1_000,
      });
      expect(screen.queryByTestId("trade-price-protection-toggle")).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId("trade-confirm"));
      await waitFor(() => expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1));
      expect(submitBrowserCtfRangeOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          ticket: {
            marketId: "condition-yesno-Yes",
            request: {
              outcomeId: "Yes",
              side,
              tokenSide,
              price: worstPrice,
              amountSubunits: 1_000,
              timeInForce: "FOK",
              maxQuotePaymentSubunits: side === "Buy" ? payment : null,
              minQuotePaymentSubunits: side === "Sell" ? payment : null,
            },
          },
          consentedFeeFacts: rangeFeeFacts(),
        }),
      );
    },
  );

  it("subscribes before joining and keeps a live funding observation over stale REST", async () => {
    const initial = yesNoMarket({ ammBotBudgetSubunits: 1_000, fundingRevision: "0001" });
    const staleRest = yesNoMarket({ ammBotBudgetSubunits: 5_000, fundingRevision: "0001" });
    vi.mocked(fetchMarketDetail).mockResolvedValueOnce(initial).mockResolvedValue(staleRest);
    vi.mocked(fetchOrderBook).mockResolvedValue(emptyBook);

    render(<MarketDetailPage />);
    await screen.findByRole("heading", { name: "Will it happen?" });

    await waitFor(() =>
      expect(mocks.fundingHandlers.some(({ conditionId }) => conditionId === initial.id)).toBe(
        true,
      ),
    );
    const registration = mocks.fundingHandlers.find(
      ({ conditionId }) => conditionId === initial.id,
    );
    expect(registration).toBeDefined();
    expect(onMarketFundingUpdated).toHaveBeenCalledWith(initial.id, expect.any(Function));
    expect(vi.mocked(onMarketFundingUpdated).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(joinMarket).mock.invocationCallOrder[0]!,
    );

    const budgetTexts = () =>
      screen.getAllByTestId("market-bot-budget").map((element) => element.textContent);
    expect(budgetTexts()).toEqual(expect.arrayContaining([expect.stringContaining("1 sats")]));
    act(() =>
      registration!.handler({
        conditionId: "another-condition",
        ammBotBudgetSubunits: 99_000,
        fundingRevision: "0009",
      }),
    );
    expect(budgetTexts()).toEqual(expect.arrayContaining([expect.stringContaining("1 sats")]));

    act(() =>
      registration!.handler({
        conditionId: initial.id,
        ammBotBudgetSubunits: 20_000,
        fundingRevision: "0002",
      }),
    );
    await waitFor(() =>
      expect(budgetTexts()).toEqual(expect.arrayContaining([expect.stringContaining("20 sats")])),
    );
    expect(refreshMarketSnapshot).not.toHaveBeenCalled();

    act(() => mocks.liveStatusHandlers.at(-1)?.({ conditionId: initial.id, state: "open" }));
    await waitFor(() => expect(fetchMarketDetail).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(budgetTexts()).toEqual(expect.arrayContaining([expect.stringContaining("20 sats")])),
    );
    expect(refreshMarketSnapshot).not.toHaveBeenCalled();
  });

  it("ignores a funding handler retained from the previous route", async () => {
    const initial = yesNoMarket({ ammBotBudgetSubunits: 1_000, fundingRevision: "0001" });
    const next = yesNoMarket({
      id: "condition-other",
      title: "Other market",
      ammBotBudgetSubunits: 2_000,
      fundingRevision: "0001",
    });
    vi.mocked(fetchMarketDetail).mockResolvedValueOnce(initial).mockResolvedValueOnce(next);
    vi.mocked(fetchOrderBook).mockResolvedValue(emptyBook);

    const view = render(<MarketDetailPage />);
    await screen.findByRole("heading", { name: "Will it happen?" });
    const oldHandler = await waitFor(() => {
      const registration = mocks.fundingHandlers.find(
        ({ conditionId }) => conditionId === initial.id,
      );
      expect(registration).toBeDefined();
      return registration!.handler;
    });

    mocks.routeParams.id = next.id;
    view.rerender(<MarketDetailPage />);
    await screen.findByRole("heading", { name: "Other market" });
    act(() =>
      oldHandler({
        conditionId: initial.id,
        ammBotBudgetSubunits: 90_000,
        fundingRevision: "0009",
      }),
    );

    expect(screen.getAllByTestId("market-bot-budget").map((node) => node.textContent)).toEqual(
      expect.arrayContaining([expect.stringContaining("2 sats")]),
    );
  });

  it("refreshes joined outcome snapshots after an explicit credit without a notification loop", async () => {
    const market = yesNoMarket({ ammBotBudgetSubunits: 0, fundingRevision: null });
    vi.mocked(fetchMarketDetail).mockResolvedValue(market);
    vi.mocked(fetchOrderBook).mockResolvedValue(emptyBook);
    mocks.executeMarketFundingDelivery.mockResolvedValue({
      progress: "credited",
      transfer: { transferId: "payment-2", requestedAmount: "1000" },
    });
    vi.mocked(refreshMarketSnapshot).mockImplementation(async () => {
      const observation = {
        conditionId: market.id,
        ammBotBudgetSubunits: 15_000,
        fundingRevision: "0001",
      };
      for (const registration of mocks.fundingHandlers) registration.handler(observation);
    });

    render(<MarketDetailPage />);
    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getAllByTestId("trade-tab-liquidity")[0]!);
    const amountInput = await screen.findByTestId("amm-funding-custom-budget");
    await waitFor(() => expect(amountInput).toBeEnabled());
    fireEvent.change(amountInput, { target: { value: "1" } });
    fireEvent.click(screen.getByTestId("confirm-amm-funding"));

    await waitFor(() => expect(refreshMarketSnapshot).toHaveBeenCalledTimes(2));
    expect(vi.mocked(refreshMarketSnapshot).mock.calls.map(([marketId]) => marketId)).toEqual(
      expect.arrayContaining(["condition-yesno-Yes", "condition-yesno-No"]),
    );
    expect(screen.getAllByTestId("market-bot-budget").map((node) => node.textContent)).toEqual(
      expect.arrayContaining([expect.stringContaining("15 sats")]),
    );
    expect(refreshMarketSnapshot).toHaveBeenCalledTimes(2);
  });

  it("does not repeat detail or order-book requests when the deadline is null", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(fetchMarketDetail).mockResolvedValue(
        yesNoMarket({ state: "open", closingDate: null }),
      );
      vi.mocked(fetchOrderBook).mockResolvedValue(emptyBook);

      render(<MarketDetailPage />);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByRole("heading", { name: "Will it happen?" })).toBeInTheDocument();
      expect(fetchMarketDetail).toHaveBeenCalledOnce();
      expect(fetchOrderBook).toHaveBeenCalledTimes(2);
      expect(fetchOrderBook).toHaveBeenNthCalledWith(
        1,
        "condition-yesno-Yes",
        expect.any(AbortSignal),
      );
      expect(fetchOrderBook).toHaveBeenNthCalledWith(
        2,
        "condition-yesno-No",
        expect.any(AbortSignal),
      );
      const detailCalls = vi.mocked(fetchMarketDetail).mock.calls.length;
      const orderBookCalls = vi.mocked(fetchOrderBook).mock.calls.length;

      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });

      expect(fetchMarketDetail).toHaveBeenCalledTimes(detailCalls);
      expect(fetchOrderBook).toHaveBeenCalledTimes(orderBookCalls);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("reloads chart history for a new confirmed trade but not its duplicate", async () => {
    const market = categoricalMarket() as CategoricalMarketDetail;
    market.registeredPrimitiveOutcomeIds = ["outcome-0", "outcome-1", "outcome-2"];
    market.latestConfirmedTrades = [];
    market.latestConfirmedTradesValid = true;
    mocks.routeParams.id = market.id;
    vi.mocked(fetchMarketDetail).mockResolvedValue(market);
    vi.mocked(fetchOrderBook).mockResolvedValue(emptyBook);
    render(<MarketDetailPage />);
    await screen.findByRole("heading", { name: "Winner" });
    await waitFor(() => expect(fetchMarketPriceHistory).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mocks.confirmedTradeHandlers.length).toBeGreaterThan(0));
    const message: { conditionId: string; latestConfirmedTrade: LatestConfirmedTrade } = {
      conditionId: market.id,
      latestConfirmedTrade: {
        primitiveOutcomeId: "outcome-1",
        fillId: "00000000-0000-0000-0000-000000000033",
        executedAt: "2026-08-18T00:00:02Z",
        eventOrder: "0004",
        priceTick: 500,
        divisibility: 1_000,
        faceAmountSubunits: 1_000,
      },
    };
    act(() => mocks.confirmedTradeHandlers.forEach((handler) => handler(message)));
    await waitFor(() => expect(fetchMarketPriceHistory).toHaveBeenCalledTimes(2));
    await act(async () => mocks.confirmedTradeHandlers.forEach((handler) => handler(message)));
    expect(fetchMarketPriceHistory).toHaveBeenCalledTimes(2);
  });

  it("coalesces source changes before application and refreshes a late comment and unchanged-price reconnect", async () => {
    const market = yesNoMarket();
    const initialHistory: MarketPriceHistoryResponse = {
      conditionId: market.id,
      timeframe: "7d",
      snapshotEventOrder: "opaque-old",
      asOf: "2026-09-27T17:00:00Z",
      outcomes: [
        {
          outcomeId: "Yes",
          data: [
            {
              eventOrder: "opaque-old",
              timestamp: "2026-09-27T16:00:00Z",
              price: 400,
              volumeSubunits: 1000,
              source: "fill",
            },
          ],
        },
      ],
    };
    const latestHistory = {
      ...initialHistory,
      snapshotEventOrder: "opaque-new",
      outcomes: [
        { outcomeId: "Yes", data: [{ ...initialHistory.outcomes[0].data[0], price: 620 }] },
      ],
    };
    let finishHistory!: (response: MarketPriceHistoryResponse) => void;
    let finishComments!: (response: Awaited<ReturnType<typeof fetchMarketComments>>) => void;
    vi.mocked(fetchMarketPriceHistory)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishHistory = resolve;
          }),
      )
      .mockResolvedValue(latestHistory);
    vi.mocked(fetchMarketComments)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishComments = resolve;
          }),
      )
      .mockResolvedValue({
        conditionId: market.id,
        snapshotEventOrder: "opaque-new",
        comments: [],
      });
    vi.mocked(fetchMarketDetail).mockResolvedValue(market);
    vi.mocked(fetchOrderBook).mockResolvedValue(emptyBook);
    const view = render(<MarketDetailPage />);
    await screen.findByRole("heading", { name: "Will it happen?" });
    await waitFor(() => expect(fetchMarketPriceHistory).toHaveBeenCalledTimes(1));
    const trade: LatestConfirmedTrade = {
      primitiveOutcomeId: "YES",
      fillId: "00000000-0000-0000-0000-000000000031",
      executedAt: "2026-09-27T16:00:00Z",
      eventOrder: "opaque-new",
      priceTick: 620,
      divisibility: 1000,
      faceAmountSubunits: 1000,
    };
    act(() => {
      for (let index = 0; index < 20; index += 1) {
        for (const handler of mocks.confirmedTradeHandlers)
          handler({
            conditionId: market.id,
            latestConfirmedTrade: { ...trade, eventOrder: `opaque-${index}` },
          });
      }
      for (const handler of mocks.commentHandlers)
        handler({ conditionId: market.id, eventOrder: "late-comment-source" });
    });
    expect(fetchMarketPriceHistory).toHaveBeenCalledTimes(1);
    expect(fetchMarketComments).toHaveBeenCalledTimes(1);
    await act(async () => {
      finishHistory(initialHistory);
      finishComments({ conditionId: market.id, snapshotEventOrder: "opaque-old", comments: [] });
    });
    await waitFor(() =>
      expect(screen.getByTestId("chart-latest-price")).toHaveTextContent("62.00%"),
    );
    expect(fetchMarketPriceHistory).toHaveBeenCalledTimes(2);
    expect(fetchMarketComments).toHaveBeenCalledTimes(2);
    // Price history reads the latest applied state. Comments keep their source minimum.
    expect(vi.mocked(fetchMarketPriceHistory).mock.calls[1][2]).not.toHaveProperty(
      "minimumEventOrder",
    );
    expect(vi.mocked(fetchMarketPriceHistory).mock.calls[1][2]).not.toHaveProperty("refresh");
    expect(vi.mocked(fetchMarketComments).mock.calls[1][1]).toMatchObject({
      minimumEventOrder: "late-comment-source",
      refresh: true,
    });
    vi.mocked(fetchMarketComments).mockResolvedValue({
      conditionId: market.id,
      snapshotEventOrder: "late",
      comments: [
        {
          commentId: "late",
          authorPubkey: "a".repeat(64),
          content: "late confirmed comment",
          createdAt: "2026-09-27T17:00:00Z",
          trade: null,
        },
      ],
    });
    await act(async () =>
      mocks.commentHandlers.forEach((handler) =>
        handler({
          conditionId: market.id,
          eventOrder: "late",
        }),
      ),
    );
    await waitFor(() =>
      expect(screen.getByTestId("chart-comments")).toHaveTextContent("late confirmed comment"),
    );
    expect(fetchMarketPriceHistory).toHaveBeenCalledTimes(2);
    vi.mocked(fetchMarketPriceHistory).mockRejectedValue(new Error("503"));
    vi.mocked(fetchMarketComments).mockRejectedValue(new Error("503"));
    await act(async () => mocks.rejoinHandlers.forEach((handler) => handler()));
    expect(fetchMarketPriceHistory).toHaveBeenCalledTimes(3);
    expect(fetchMarketComments).toHaveBeenCalledTimes(4);
    expect(screen.getByTestId("chart-latest-price")).toHaveTextContent("62.00%");
    expect(screen.getByTestId("chart-comments")).toHaveTextContent("late confirmed comment");
    const options = vi.mocked(fetchMarketPriceHistory).mock.calls[2][2];
    expect(options).not.toHaveProperty("minimumEventOrder");
    expect(options).not.toHaveProperty("refresh");
    view.unmount();
    expect(options?.signal?.aborted).toBe(true);
    expect(mocks.commentHandlers).toHaveLength(0);
    expect(mocks.confirmedTradeHandlers).toHaveLength(0);
    expect(mocks.rejoinHandlers).toHaveLength(0);
  });

  it("discards old timeframe and route responses and clears omitted categorical outcomes", async () => {
    const market = categoricalMarket() as CategoricalMarketDetail;
    mocks.routeParams.id = market.id;
    const response = (
      timeframe: PriceHistory["timeframe"],
      price: number,
    ): MarketPriceHistoryResponse => ({
      conditionId: market.id,
      timeframe,
      snapshotEventOrder: "opaque",
      asOf: "2026-09-27T17:00:00Z",
      outcomes: [
        {
          outcomeId: "Alice",
          data: [
            {
              eventOrder: "opaque",
              timestamp: "2026-09-27T16:00:00Z",
              price,
              volumeSubunits: 1000,
              source: "fill",
            },
          ],
        },
      ],
    });
    let finishOld!: (response: MarketPriceHistoryResponse) => void;
    vi.mocked(fetchMarketPriceHistory)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishOld = resolve;
          }),
      )
      .mockImplementation(async (_id, timeframe) => response(timeframe ?? "7d", 620));
    vi.mocked(fetchMarketDetail).mockResolvedValue(market);
    vi.mocked(fetchOrderBook).mockResolvedValue(emptyBook);
    const view = render(<MarketDetailPage />);
    await screen.findByRole("heading", { name: "Winner" });
    await waitFor(() => expect(fetchMarketPriceHistory).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "snapshot-all" }));
    await waitFor(() =>
      expect(screen.getByTestId("chart-snapshot")).toHaveTextContent('"price":62'),
    );
    await act(async () => finishOld(response("7d", 400)));
    expect(screen.getByTestId("chart-snapshot")).not.toHaveTextContent('"price":40');
    expect(screen.getByTestId("chart-snapshot")).toHaveTextContent('"Bob":{"timeframe":"all"');
    expect(screen.getByTestId("chart-snapshot")).toHaveTextContent('"data":[]');
    let finishRoute!: (response: MarketPriceHistoryResponse) => void;
    vi.mocked(fetchMarketPriceHistory).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRoute = resolve;
        }),
    );
    fireEvent.click(screen.getByRole("button", { name: "snapshot-24h" }));
    await waitFor(() => expect(fetchMarketPriceHistory).toHaveBeenCalledTimes(3));
    mocks.routeParams.id = "condition-other";
    vi.mocked(fetchMarketDetail).mockResolvedValue(
      yesNoMarket({ id: "condition-other", title: "Other route" }),
    );
    view.rerender(<MarketDetailPage />);
    await screen.findByRole("heading", { name: "Other route" });
    await act(async () => finishRoute(response("24h", 400)));
    expect(screen.getByTestId("chart-snapshot")).not.toHaveTextContent('"price":40');
    view.unmount();
  });

  it("refreshes market volume for coalesced confirmed fills on the active condition", async () => {
    vi.useFakeTimers();
    try {
      const market = categoricalMarket() as CategoricalMarketDetail;
      market.registeredPrimitiveOutcomeIds = ["outcome-0", "outcome-1", "outcome-2"];
      market.latestConfirmedTrades = [];
      market.latestConfirmedTradesValid = true;
      mocks.routeParams.id = market.id;
      const firstTrade: LatestConfirmedTrade = {
        primitiveOutcomeId: "outcome-0",
        fillId: "00000000-0000-0000-0000-000000000034",
        executedAt: "2026-08-18T00:00:03Z",
        eventOrder: "0005",
        priceTick: 510,
        divisibility: 1_000,
        faceAmountSubunits: 1_000,
      };
      const secondTrade: LatestConfirmedTrade = {
        primitiveOutcomeId: "outcome-1",
        fillId: "00000000-0000-0000-0000-000000000035",
        executedAt: "2026-08-18T00:00:04Z",
        eventOrder: "0006",
        priceTick: 520,
        divisibility: 1_000,
        faceAmountSubunits: 1_000,
      };
      vi.mocked(fetchMarketDetail)
        .mockResolvedValueOnce(market)
        .mockResolvedValue({
          ...market,
          volume: 2_000,
          volumeLifetimeSubunits: 2_000,
          latestConfirmedTrades: [firstTrade, secondTrade],
        });
      vi.mocked(fetchOrderBook).mockResolvedValue(emptyBook);

      render(<MarketDetailPage />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByRole("heading", { name: "Winner" })).toBeInTheDocument();
      expect(mocks.confirmedTradeHandlers.length).toBeGreaterThan(0);
      expect(fetchMarketDetail).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("button", { name: /^Volume:\s*0 sats$/ })).toBeInTheDocument();

      const handler = (message: {
        conditionId: string;
        latestConfirmedTrade: LatestConfirmedTrade;
      }) => mocks.confirmedTradeHandlers.forEach((callback) => callback(message));
      act(() => {
        handler?.({ conditionId: market.id, latestConfirmedTrade: firstTrade });
        handler?.({ conditionId: market.id, latestConfirmedTrade: secondTrade });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(fetchMarketDetail).toHaveBeenCalledTimes(2);
      expect(screen.getByRole("button", { name: /^Volume:\s*2 sats$/ })).toBeInTheDocument();

      act(() => handler?.({ conditionId: "another-condition", latestConfirmedTrade: firstTrade }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(fetchMarketDetail).toHaveBeenCalledTimes(2);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("invalidates preview when a non-last categorical outcome receives a newer trade", async () => {
    const aliceTrade: LatestConfirmedTrade = {
      primitiveOutcomeId: "outcome-0",
      fillId: "00000000-0000-0000-0000-000000000031",
      executedAt: "2026-08-18T00:00:00Z",
      eventOrder: "0001",
      priceTick: 400,
      divisibility: 1_000,
      faceAmountSubunits: 1_000,
    };
    const carolTrade: LatestConfirmedTrade = {
      primitiveOutcomeId: "outcome-2",
      fillId: "00000000-0000-0000-0000-000000000032",
      executedAt: "2026-08-18T00:00:01Z",
      eventOrder: "0003",
      priceTick: 600,
      divisibility: 1_000,
      faceAmountSubunits: 1_000,
    };
    const bobTrade: LatestConfirmedTrade = {
      primitiveOutcomeId: "outcome-1",
      fillId: "00000000-0000-0000-0000-000000000033",
      executedAt: "2026-08-18T00:00:02Z",
      eventOrder: "0004",
      priceTick: 500,
      divisibility: 1_000,
      faceAmountSubunits: 1_000,
    };
    const market = categoricalMarket() as CategoricalMarketDetail;
    market.registeredPrimitiveOutcomeIds = ["outcome-0", "outcome-1", "outcome-2"];
    market.latestConfirmedTrades = [aliceTrade, carolTrade];
    market.latestConfirmedTradesValid = true;
    mocks.routeParams.id = market.id;
    vi.mocked(fetchMarketDetail).mockResolvedValue(market);
    vi.mocked(fetchOrderBook).mockResolvedValue(askBook(400));

    render(<MarketDetailPage />);

    await screen.findByRole("heading", { name: "Winner" });
    fireEvent.click(screen.getByTestId("buy-yes-Alice"));
    fireEvent.change(screen.getByTestId("trade-amount-input"), {
      target: { value: "1" },
    });
    await screen.findByTestId("fok-preview-ready");
    await waitFor(() => expect(mocks.confirmedTradeHandlers.length).toBeGreaterThan(0));
    const callsBeforeTrade = mocks.previewFokOrder.mock.calls.length;

    act(() => {
      mocks.confirmedTradeHandlers[0]?.({
        conditionId: market.id,
        latestConfirmedTrade: bobTrade,
      });
    });

    await waitFor(() =>
      expect(mocks.previewFokOrder.mock.calls.length).toBeGreaterThan(callsBeforeTrade),
    );
    expect(mocks.previewFokOrder.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({ marketId: "condition-1-Alice" }),
    );
  });

  it("coalesces rapid trade-term edits into the final preview request", async () => {
    vi.mocked(fetchMarketDetail).mockResolvedValue(fundedSatYesNoMarket({ state: "open" }));
    vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
      marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
    );

    render(<MarketDetailPage />);

    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    const amountInput = screen.getAllByTestId("trade-amount-input")[0];
    fireEvent.change(amountInput, { target: { value: "1" } });
    fireEvent.change(amountInput, { target: { value: "2" } });
    fireEvent.change(amountInput, { target: { value: "3" } });

    await waitFor(() => expect(mocks.previewFokOrder).toHaveBeenCalledTimes(1), {
      timeout: 1_000,
    });
    expect(mocks.previewFokOrder.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ faceAmountSubunits: 3_000 }),
    );
  });

  it("coalesces a burst of live order-book updates into one preview", async () => {
    const market = fundedSatYesNoMarket({ state: "open" });
    vi.mocked(fetchMarketDetail).mockResolvedValue(market);
    vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
      marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
    );

    render(<MarketDetailPage />);

    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
      target: { value: "1" },
    });
    await screen.findByTestId("fok-preview-ready");
    await waitFor(() => expect(mocks.orderBookHandlers.has("condition-yesno-Yes")).toBe(true));
    const callsBeforeUpdates = mocks.previewFokOrder.mock.calls.length;
    const update = mocks.orderBookHandlers.get("condition-yesno-Yes");

    for (const price of [410, 420, 430]) {
      await act(async () => {
        update?.({
          marketId: "condition-yesno-Yes",
          bids: [],
          asks: [{ price, amount: 100 }],
          spread: null,
        });
      });
    }

    await waitFor(() =>
      expect(mocks.previewFokOrder).toHaveBeenCalledTimes(callsBeforeUpdates + 1),
    );
    expect(mocks.previewFokOrder.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({ marketId: "condition-yesno-Yes" }),
    );
  });

  it.each([
    "unchanged",
    "amount",
    "comment",
    "outcome",
    "side",
    "wallet",
    "signer",
    "rejected",
    "wallet-error",
    "signer-error",
    "route",
  ] as const)(
    "preserves selected outcome and newer input after acceptance (%s)",
    async (change) => {
      mocks.walletState.setupComplete = true;
      mocks.walletState.activeMintUrl = "https://mint.example";
      mocks.settingsState.nostrSignerMode = "nsec";
      vi.mocked(fetchMarketDetail).mockResolvedValue(fundedSatYesNoMarket({ state: "open" }));
      vi.mocked(fetchOrderBook).mockImplementation(async (id) =>
        id.endsWith("-Yes") ? askBook(400) : emptyBook,
      );
      const signed = {
        comment: {
          kind: 1 as const,
          id: "11".repeat(32),
          pubkey: "22".repeat(32),
          sig: "33".repeat(64),
          createdAt: 20,
          tags: [["r", "https://example.test/markets/condition-yesno"]],
          content: "Captured reasoning",
        },
      };
      vi.mocked(signTradeComment).mockResolvedValueOnce(signed);
      let accept!: (response: Awaited<ReturnType<typeof submitBrowserCtfRangeOrder>>) => void;
      let refuse!: (error: Error) => void;
      vi.mocked(submitBrowserCtfRangeOrder).mockReturnValue(
        new Promise((resolve, reject) => {
          accept = resolve;
          refuse = reject;
        }),
      );
      const view = render(<MarketDetailPage />);
      await screen.findByRole("heading", { name: "Will it happen?" });
      fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
      fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], { target: { value: "1" } });
      fireEvent.change(screen.getByPlaceholderText("Share your reasoning..."), {
        target: { value: "Captured reasoning" },
      });
      await waitFor(() => expect(screen.getAllByTestId("trade-confirm")[0]).toBeEnabled());
      fireEvent.click(screen.getAllByTestId("trade-confirm")[0]);
      await waitFor(() => expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1));
      expect(screen.getByPlaceholderText("Share your reasoning...")).toHaveValue(
        "Captured reasoning",
      );
      expect(vi.mocked(submitBrowserCtfRangeOrder).mock.calls[0][0].orderComment).toBe(signed);
      expect(signTradeComment).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: "condition-yesno" }),
        "Captured reasoning",
        vi.mocked(submitBrowserCtfRangeOrder).mock.calls[0][0].ticket.request,
      );

      if (change === "amount") {
        // Editing away and back is a new input generation, even at the same value.
        fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
          target: { value: "2" },
        });
        fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
          target: { value: "1" },
        });
      } else if (change === "comment") {
        fireEvent.change(screen.getByPlaceholderText("Share your reasoning..."), {
          target: { value: "Next reasoning" },
        });
      } else if (change === "outcome") {
        fireEvent.click(screen.getAllByTestId("trade-outcome-no")[0]);
      } else if (change === "side") {
        fireEvent.click(screen.getByTestId("trade-tab-sell"));
      } else if (change.startsWith("wallet") || change.startsWith("signer")) {
        if (change.startsWith("wallet")) mocks.walletScopeId = "wallet-profile-b";
        else mocks.signerRevision += 1;
        view.rerender(<MarketDetailPage />);
      } else if (change === "route") {
        mocks.routeParams.id = "condition-other";
        vi.mocked(fetchMarketDetail).mockResolvedValue(
          fundedSatYesNoMarket({
            id: "condition-other",
            title: "Other route",
            state: "open",
          }),
        );
        view.rerender(<MarketDetailPage />);
        await screen.findByRole("heading", { name: "Other route" });
        fireEvent.click((await screen.findAllByTestId("trade-outcome-yes"))[0]);
        fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
          target: { value: "1" },
        });
        fireEvent.change(screen.getByPlaceholderText("Share your reasoning..."), {
          target: { value: "Next reasoning" },
        });
      }
      await act(async () => {
        if (change === "rejected" || change.endsWith("-error")) {
          refuse(new Error("Submission refused"));
        } else {
          accept({
            orderId: "order-preserved-input",
            status: "filled",
            remainingAmountSubunits: 0,
            fills: [],
            baseAsset: "sat",
            divisibility: 1_000,
            activeSettlementGroup: null,
          });
        }
      });
      if (change.startsWith("wallet") || change.startsWith("signer") || change === "route") {
        expect(screen.queryByText("Order completed.")).not.toBeInTheDocument();
        expect(screen.queryByText(en.trade.orderFailedUnknown)).not.toBeInTheDocument();
      } else if (change === "rejected") {
        await waitFor(() =>
          expect(screen.getByTestId("trade-submit-status")).toHaveTextContent(
            en.trade.orderFailedUnknown,
          ),
        );
      } else {
        await waitFor(() =>
          expect(screen.getByTestId("trade-submit-status")).toHaveTextContent("Order completed."),
        );
      }
      expect(
        screen.getAllByTestId(change === "outcome" ? "trade-outcome-no" : "trade-outcome-yes")[0],
      ).toHaveClass(change === "outcome" ? "border-red-500" : "border-emerald-500");
      expect(screen.getAllByTestId("trade-amount-input")[0]).toHaveValue(
        change === "unchanged" ? null : 1,
      );
      expect(screen.getByPlaceholderText("Share your reasoning...")).toHaveValue(
        change === "unchanged"
          ? ""
          : change === "comment" || change === "route"
            ? "Next reasoning"
            : "Captured reasoning",
      );
      expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["cancel", "clear", "empty-book", "unmount", "route", "signer"] as const)(
    "stops quote waiting on %s without starting another order",
    async (action) => {
      mocks.walletState.setupComplete = true;
      mocks.walletState.activeMintUrl = "https://mint.example";
      mocks.settingsState.nostrSignerMode = "nsec";
      vi.mocked(fetchMarketDetail).mockResolvedValue(fundedSatYesNoMarket({ state: "open" }));
      vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
        marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
      );
      let submissionSignal: AbortSignal | undefined;
      let finish: (() => void) | undefined;
      vi.mocked(submitBrowserCtfRangeOrder).mockImplementation(async (input) => {
        submissionSignal = input.signal;
        input.onQuotesRefreshing?.({ attempt: 1, remainingMs: 50_000 });
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        throw new BrowserCtfRangeOrderError(
          "order-submission-uncertain",
          "Wallet recovery continues.",
        );
      });
      const view = render(<MarketDetailPage />);
      try {
        await screen.findByRole("heading", { name: "Will it happen?" });
        fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
        fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
          target: { value: "1" },
        });
        await screen.findByTestId("fok-preview-ready");
        await waitFor(() => expect(screen.getAllByTestId("trade-confirm")[0]).toBeEnabled());
        fireEvent.click(screen.getAllByTestId("trade-confirm")[0]);
        const waiting = await screen.findByTestId("trade-quotes-refreshing");
        expect(waiting).toHaveTextContent("Waiting for a new price");
        expect(screen.getAllByTestId("trade-confirm")[0]).toBeDisabled();
        expect(submissionSignal?.aborted).toBe(false);
        if (action === "empty-book") {
          const amount = screen.getByTestId("trade-amount-input");
          await waitFor(() => {
            expect(mocks.orderBookHandlers.has("condition-yesno-Yes")).toBe(true);
            expect(mocks.orderBookHandlers.has("condition-yesno-No")).toBe(true);
          });
          await act(async () => {
            for (const marketId of ["condition-yesno-Yes", "condition-yesno-No"]) {
              mocks.orderBookHandlers.get(marketId)?.({
                marketId,
                bids: [],
                asks: [],
                spread: null,
              });
            }
          });
          expect(screen.getByTestId("trade-amount-input")).toBe(amount);
          expect(amount).toHaveValue(1);
          expect(screen.getByTestId("trade-quotes-refreshing")).toBe(waiting);
          expect(submissionSignal?.aborted).toBe(false);
          expect(screen.queryByTestId("open-liquidity-tab")).not.toBeInTheDocument();
          fireEvent.click(within(waiting).getByRole("button", { name: "Stop waiting" }));
          expect(waiting).toHaveTextContent("Stopping the wait");
        } else if (action === "cancel") {
          fireEvent.click(within(waiting).getByRole("button", { name: "Stop waiting" }));
          expect(waiting).toHaveTextContent("Stopping the wait");
        } else if (action === "clear") {
          fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        } else if (action === "unmount") view.unmount();
        else if (action === "signer") {
          mocks.signerRevision += 1;
          view.rerender(<MarketDetailPage />);
        } else {
          mocks.routeParams.id = "condition-other";
          vi.mocked(fetchMarketDetail).mockResolvedValue(
            fundedSatYesNoMarket({ id: "condition-other", state: "open" }),
          );
          view.rerender(<MarketDetailPage />);
        }
        expect(submissionSignal?.aborted).toBe(true);
        expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1);
      } finally {
        await act(async () => {
          finish?.();
        });
      }
      if (action === "cancel" || action === "empty-book") {
        expect(screen.queryByTestId("trade-quotes-refreshing")).not.toBeInTheDocument();
        expect(screen.getByTestId("trade-submit-status")).toHaveTextContent(
          "Wallet recovery continues.",
        );
      }
    },
  );

  // The coordinator ends a stopped wait as a refused request, because no
  // attempt committed. The engine refused nothing, so the page must not say so.
  it.each([
    ["a user stop", true, false],
    ["an engine refusal", false, true],
  ] as const)(
    "shows an engine refusal in the trade status only when the engine refused: %s",
    async (_case, stop, shown) => {
      mocks.walletState.setupComplete = true;
      mocks.walletState.activeMintUrl = "https://mint.example";
      mocks.settingsState.nostrSignerMode = "nsec";
      vi.mocked(fetchMarketDetail).mockResolvedValue(fundedSatYesNoMarket({ state: "open" }));
      vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
        marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
      );
      const refusal = en.walletRecovery.errors["order-submission-rejected"];
      let finish: (() => void) | undefined;
      vi.mocked(submitBrowserCtfRangeOrder).mockImplementation(async (input) => {
        input.onQuotesRefreshing?.({ attempt: 1, remainingMs: 50_000 });
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        throw new BrowserCtfRangeOrderError("order-submission-rejected", refusal, null, {
          stopCause: stop ? "user-cancelled" : null,
        });
      });
      render(<MarketDetailPage />);
      await screen.findByRole("heading", { name: "Will it happen?" });
      fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
      fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
        target: { value: "1" },
      });
      await screen.findByTestId("fok-preview-ready");
      await waitFor(() => expect(screen.getAllByTestId("trade-confirm")[0]).toBeEnabled());
      fireEvent.click(screen.getAllByTestId("trade-confirm")[0]);
      const waiting = await screen.findByTestId("trade-quotes-refreshing");
      if (stop) fireEvent.click(within(waiting).getByRole("button", { name: "Stop waiting" }));
      await act(async () => {
        finish?.();
      });
      // The submission ended: the confirm control is available again.
      await waitFor(() => expect(screen.getAllByTestId("trade-confirm")[0]).toBeEnabled());
      expect(screen.queryByTestId("trade-quotes-refreshing")).not.toBeInTheDocument();
      if (shown) expect(screen.getByTestId("trade-submit-status")).toHaveTextContent(refusal);
      else expect(screen.queryByText(refusal)).not.toBeInTheDocument();
    },
  );

  it("does not start a second automatic preview while final submission is pending", async () => {
    mocks.walletState.setupComplete = true;
    mocks.walletState.activeMintUrl = "https://mint.example";
    mocks.settingsState.nostrSignerMode = "nsec";
    const market = fundedSatYesNoMarket({ state: "open" });
    vi.mocked(fetchMarketDetail).mockResolvedValue(market);
    vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
      marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
    );
    mockAcceptedOrder();

    render(<MarketDetailPage />);

    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
      target: { value: "1" },
    });
    await screen.findByTestId("fok-preview-ready");
    await waitFor(() => expect(screen.getAllByTestId("trade-confirm")[0]).toBeEnabled());
    const callsBeforeSubmit = mocks.previewFokOrder.mock.calls.length;
    let resolveFinalPreview!: (response: ReturnType<typeof fillablePreview>) => void;
    const finalPreview = new Promise<ReturnType<typeof fillablePreview>>((resolve) => {
      resolveFinalPreview = resolve;
    });
    mocks.previewFokOrder.mockReturnValue(finalPreview);

    fireEvent.click(screen.getAllByTestId("trade-confirm")[0]);
    await waitFor(() => expect(mocks.previewFokOrder).toHaveBeenCalledTimes(callsBeforeSubmit + 1));
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(mocks.previewFokOrder).toHaveBeenCalledTimes(callsBeforeSubmit + 1);
    expect(submitBrowserCtfRangeOrder).not.toHaveBeenCalled();

    await act(async () => {
      resolveFinalPreview(fillablePreview());
    });
    await waitFor(() => expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1));
  });

  it("keeps the current route market when an earlier detail request completes late", async () => {
    let resolveA!: (market: MarketDetail) => void;
    let resolveB!: (market: MarketDetail) => void;
    const requestA = new Promise<MarketDetail>((resolve) => {
      resolveA = resolve;
    });
    const requestB = new Promise<MarketDetail>((resolve) => {
      resolveB = resolve;
    });
    vi.mocked(fetchMarketDetail).mockImplementation((conditionId) => {
      if (conditionId === "condition-yesno") return requestA;
      return requestB;
    });
    vi.mocked(fetchOrderBook).mockResolvedValue(emptyBook);

    const view = render(<MarketDetailPage />);
    await waitFor(() =>
      expect(vi.mocked(fetchMarketDetail)).toHaveBeenCalledWith("condition-yesno"),
    );

    mocks.routeParams.id = "condition-other";
    view.rerender(<MarketDetailPage />);
    expect(screen.getByText(en.common.loading)).toBeInTheDocument();
    await waitFor(() =>
      expect(vi.mocked(fetchMarketDetail)).toHaveBeenCalledWith("condition-other"),
    );

    resolveB(yesNoMarket({ id: "condition-other", title: "Market B" }));
    expect(await screen.findByRole("heading", { name: "Market B" })).toBeInTheDocument();

    resolveA(yesNoMarket({ id: "condition-yesno", title: "Market A" }));
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Market B" })).toBeInTheDocument(),
    );
    expect(screen.queryByRole("heading", { name: "Market A" })).not.toBeInTheDocument();
  });

  it("shows temporary service unavailability instead of a missing-market or mint error", async () => {
    vi.mocked(fetchMarketDetail).mockRejectedValue(new MarketDetailUnavailableError());
    render(<MarketDetailPage />);
    expect(
      await screen.findByText(
        "Market details are temporarily unavailable. Please try again later.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("Market not found")).not.toBeInTheDocument();
    expect(
      screen.queryByText("The market could not be loaded. Check your connection and try again."),
    ).not.toBeInTheDocument();
    expect(fetchOrderBook).not.toHaveBeenCalled();
  });

  it("shows acknowledged creation as pending until catalogue readiness without reload", async () => {
    vi.useFakeTimers();
    try {
      mocks.routeLocation.state = {
        createdMarket: {
          conditionId: "condition-yesno",
          acknowledgedAt: Date.now(),
        },
      };
      vi.mocked(fetchMarketDetail)
        .mockRejectedValueOnce(new Error("not indexed"))
        .mockResolvedValueOnce(yesNoMarket({ title: "Ready market" }));
      render(<MarketDetailPage />);
      expect(screen.getByRole("status")).toHaveTextContent("Preparing your market…");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByRole("status")).toHaveTextContent("Preparing your market…");
      expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(screen.getByRole("heading", { name: "Ready market" })).toBeInTheDocument();
      expect(fetchMarketDetail).toHaveBeenCalledTimes(2);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("loads a revisited market normally when history retains an expired creation acknowledgement", async () => {
    vi.useFakeTimers();
    try {
      mocks.routeLocation.state = {
        createdMarket: {
          conditionId: "condition-yesno",
          acknowledgedAt: Date.now() - 91_000,
        },
      };
      let resolveDetail!: (market: MarketDetail) => void;
      vi.mocked(fetchMarketDetail).mockReturnValueOnce(
        new Promise((resolve) => {
          resolveDetail = resolve;
        }),
      );
      render(<MarketDetailPage />);
      expect(screen.getByRole("status")).toHaveTextContent(en.common.loading);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(screen.getByRole("status")).toHaveTextContent(en.common.loading);
      expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
      await act(async () => {
        resolveDetail(yesNoMarket({ title: "Revisited market" }));
      });
      expect(screen.getByRole("heading", { name: "Revisited market" })).toBeInTheDocument();
      expect(fetchMarketDetail).toHaveBeenCalledTimes(1);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("ends preparation at the deadline even with a hung read and ignores its late result", async () => {
    vi.useFakeTimers();
    try {
      mocks.routeLocation.state = {
        createdMarket: {
          conditionId: "condition-yesno",
          acknowledgedAt: Date.now(),
        },
      };
      let resolveLate!: (market: MarketDetail) => void;
      vi.mocked(fetchMarketDetail).mockReturnValueOnce(
        new Promise((resolve) => {
          resolveLate = resolve;
        }),
      );
      render(<MarketDetailPage />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(90_000);
      });
      expect(
        screen.getByText(
          "Your market is registered, but its details are not ready yet. Retry to check again.",
        ),
      ).toBeInTheDocument();
      await act(async () => {
        resolveLate(yesNoMarket({ title: "Late market" }));
      });
      expect(screen.queryByRole("heading", { name: "Late market" })).not.toBeInTheDocument();
      vi.mocked(fetchMarketDetail).mockResolvedValueOnce(yesNoMarket({ title: "Retried market" }));
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      });
      expect(screen.getByRole("heading", { name: "Retried market" })).toBeInTheDocument();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("does not use a different market acknowledgement for a missing route", async () => {
    mocks.routeLocation.state = {
      createdMarket: {
        conditionId: "another-condition",
        acknowledgedAt: Date.now(),
      },
    };
    vi.mocked(fetchMarketDetail).mockRejectedValue(new Error("missing"));
    render(<MarketDetailPage />);
    expect(await screen.findByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(screen.queryByText("Preparing your market…")).not.toBeInTheDocument();
  });

  it("recovers from an initial detail projection miss without manual retry", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(fetchMarketDetail)
        .mockRejectedValueOnce(new Error("detail projection is still catching up"))
        .mockResolvedValueOnce(yesNoMarket({ title: "Recovered market" }));
      vi.mocked(fetchOrderBook).mockResolvedValue(emptyBook);

      render(<MarketDetailPage />);

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(
        screen.getByText("The market could not be loaded. Check your connection and try again."),
      ).toBeInTheDocument();
      expect(fetchMarketDetail).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });

      expect(screen.getByRole("heading", { name: "Recovered market" })).toBeInTheDocument();
      expect(
        screen.queryByText("The market could not be loaded. Check your connection and try again."),
      ).not.toBeInTheDocument();
      expect(fetchMarketDetail).toHaveBeenCalledTimes(2);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("recovers after 39 temporary detail failures without overlapping requests", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      vi.mocked(fetchMarketDetail).mockImplementation(() => {
        calls += 1;
        return calls <= 39
          ? Promise.reject(new MarketDetailUnavailableError())
          : Promise.resolve(yesNoMarket({ title: "Recovered market" }));
      });
      vi.mocked(fetchOrderBook).mockResolvedValue(emptyBook);

      render(<MarketDetailPage />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(
        screen.getByText("Market details are temporarily unavailable. Please try again later."),
      ).toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(78_000);
      });

      expect(screen.getByRole("heading", { name: "Recovered market" })).toBeInTheDocument();
      expect(fetchMarketDetail).toHaveBeenCalledTimes(40);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("keeps manual Retry serial with an in-flight automatic retry", async () => {
    vi.useFakeTimers();
    try {
      let resolveRetry!: (detail: MarketDetail) => void;
      const pendingRetry = new Promise<MarketDetail>((resolve) => {
        resolveRetry = resolve;
      });
      vi.mocked(fetchMarketDetail)
        .mockRejectedValueOnce(new MarketDetailUnavailableError())
        .mockImplementationOnce(() => pendingRetry);
      vi.mocked(fetchOrderBook).mockResolvedValue(emptyBook);

      render(<MarketDetailPage />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(fetchMarketDetail).toHaveBeenCalledTimes(2);

      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      expect(fetchMarketDetail).toHaveBeenCalledTimes(2);

      await act(async () => {
        resolveRetry(yesNoMarket({ title: "Recovered market", state: "open" }));
        await Promise.resolve();
      });
      expect(screen.getByRole("heading", { name: "Recovered market" })).toBeInTheDocument();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(fetchMarketDetail).toHaveBeenCalledTimes(2);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("does not start an automatic retry after its elapsed-time deadline", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(fetchMarketDetail).mockRejectedValue(new MarketDetailUnavailableError());
      render(<MarketDetailPage />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(fetchMarketDetail).toHaveBeenCalledTimes(1);

      vi.setSystemTime(Date.now() + 95_000);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(fetchMarketDetail).toHaveBeenCalledTimes(1);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("keeps the short retry bound for a permanent detail error", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(fetchMarketDetail).mockRejectedValue(new Error("market is missing"));
      render(<MarketDetailPage />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(90_000);
      });
      expect(fetchMarketDetail).toHaveBeenCalledTimes(6);
      expect(
        screen.getByText("The market could not be loaded. Check your connection and try again."),
      ).toBeInTheDocument();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("does not retry a stale route after navigation", async () => {
    vi.useFakeTimers();
    try {
      mocks.routeLocation.state = {
        createdMarket: {
          conditionId: "condition-yesno",
          acknowledgedAt: Date.now(),
        },
      };
      vi.mocked(fetchMarketDetail).mockImplementation((conditionId) =>
        conditionId === "condition-yesno"
          ? Promise.reject(new Error("detail projection is still catching up"))
          : Promise.resolve(yesNoMarket({ id: "condition-other", title: "Other market" })),
      );
      vi.mocked(fetchOrderBook).mockResolvedValue(emptyBook);

      const view = render(<MarketDetailPage />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByRole("status")).toHaveTextContent("Preparing your market…");

      mocks.routeParams.id = "condition-other";
      view.rerender(<MarketDetailPage />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByRole("heading", { name: "Other market" })).toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      const detailCalls = vi.mocked(fetchMarketDetail).mock.calls;
      expect(detailCalls.filter(([conditionId]) => conditionId === "condition-yesno")).toEqual([
        ["condition-yesno"],
      ]);
      expect(detailCalls.slice(1).every(([conditionId]) => conditionId === "condition-other")).toBe(
        true,
      );
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("keeps the newest same-route refresh when an older refresh completes late", async () => {
    let resolveOld!: (market: MarketDetail) => void;
    let resolveNewest!: (market: MarketDetail) => void;
    const oldRequest = new Promise<MarketDetail>((resolve) => {
      resolveOld = resolve;
    });
    const newestRequest = new Promise<MarketDetail>((resolve) => {
      resolveNewest = resolve;
    });
    let detailRequestCount = 0;
    vi.mocked(fetchMarketDetail).mockImplementation(() => {
      detailRequestCount += 1;
      if (detailRequestCount === 1)
        return Promise.resolve(yesNoMarket({ title: "Initial market" }));
      if (detailRequestCount === 2) return oldRequest;
      return newestRequest;
    });
    vi.mocked(fetchOrderBook).mockResolvedValue(emptyBook);

    render(<MarketDetailPage />);
    expect(await screen.findByRole("heading", { name: "Initial market" })).toBeInTheDocument();
    await waitFor(() => expect(mocks.liveStatusHandlers.length).toBeGreaterThan(0));

    act(() => {
      mocks.liveStatusHandlers.at(-1)?.({
        conditionId: "condition-yesno",
        state: "open",
      });
    });
    await waitFor(() => expect(vi.mocked(fetchMarketDetail)).toHaveBeenCalledTimes(2));

    act(() => {
      mocks.liveStatusHandlers.at(-1)?.({
        conditionId: "condition-yesno",
        state: "open",
      });
    });
    await waitFor(() => expect(vi.mocked(fetchMarketDetail)).toHaveBeenCalledTimes(3));

    resolveNewest(yesNoMarket({ title: "Newest market" }));
    expect(await screen.findByRole("heading", { name: "Newest market" })).toBeInTheDocument();

    resolveOld(yesNoMarket({ title: "Old market" }));
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Newest market" })).toBeInTheDocument(),
    );
    expect(screen.queryByRole("heading", { name: "Old market" })).not.toBeInTheDocument();
    expect(
      screen.queryByText("The market could not be loaded. Check your connection and try again."),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(en.common.loading)).not.toBeInTheDocument();
  });

  it("preserves a loaded page when an optional background refresh fails", async () => {
    vi.mocked(fetchMarketDetail)
      .mockResolvedValueOnce(yesNoMarket({ title: "Loaded market" }))
      .mockRejectedValueOnce(new Error("temporary refresh failure"));
    vi.mocked(fetchOrderBook).mockResolvedValue(emptyBook);

    render(<MarketDetailPage />);
    expect(await screen.findByRole("heading", { name: "Loaded market" })).toBeInTheDocument();
    await waitFor(() => expect(mocks.liveStatusHandlers.length).toBeGreaterThan(0));

    act(() => {
      mocks.liveStatusHandlers.at(-1)?.({
        conditionId: "condition-yesno",
        state: "open",
      });
    });

    await waitFor(() => expect(vi.mocked(fetchMarketDetail)).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("heading", { name: "Loaded market" })).toBeInTheDocument();
    expect(
      screen.queryByText("The market could not be loaded. Check your connection and try again."),
    ).not.toBeInTheDocument();
  });

  it.each(["confirmed", "needs_backup"] as const)(
    "submits a priced Buy with no backup reminder when the key backup is %s",
    async (signerBackupState) => {
      mocks.walletState.setupComplete = true;
      mocks.walletState.walletBackupState = "needs_backup";
      mocks.walletState.activeMintUrl = "https://mint.example";
      mocks.settingsState.nostrSignerMode = "nsec";
      mocks.settingsState.signerBackupState = signerBackupState;
      mocks.previewFokOrder.mockResolvedValue({
        ...fillablePreview(),
        averagePrice: 400,
        worstPrice: 400,
        currentLatestTradePrice: 400,
        projectedFinalPrice: 400,
      });
      vi.mocked(fetchMarketDetail).mockResolvedValue(yesNoMarket({ state: "open" }));
      vi.mocked(fetchOrderBook).mockResolvedValue(askBook(400));
      mockAcceptedOrder();

      render(<MarketDetailPage />);

      await screen.findByRole("heading", { name: "Will it happen?" });
      fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
      fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
        target: { value: "1" },
      });

      await waitFor(() => expect(screen.getAllByTestId("trade-confirm")[0]).toBeEnabled());
      expect(screen.queryByText("Insufficient funds")).not.toBeInTheDocument();
      fireEvent.click(screen.getAllByTestId("trade-confirm")[0]);
      await waitFor(() => expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1));
      await waitFor(() =>
        expect(usePendingTradesStore.getState().get("order-auto-1")?.walletId).toBe(
          browserWalletIdFromMnemonic(mocks.walletState.mnemonic),
        ),
      );
      expect(await screen.findByText("Order completed.")).toBeInTheDocument();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    },
  );

  it.each([
    { result: "success", message: "Order completed.", remainsVisible: false },
    { result: "error", message: en.trade.orderFailedUnknown, remainsVisible: true },
    ...(
      [
        "score-top-up-required",
        "score-top-up-cancelled",
        "settlement-capability-score-required",
      ] as const
    ).map((result) => ({
      result,
      message: en.walletRecovery.errors[result],
      remainsVisible: true,
    })),
  ] as const)(
    "keeps only unresolved $result messages when a new trade is selected",
    async ({ result, message, remainsVisible }) => {
      mocks.walletState.setupComplete = true;
      mocks.walletState.activeMintUrl = "https://mint.example";
      mocks.settingsState.nostrSignerMode = "nsec";
      vi.mocked(fetchMarketDetail).mockResolvedValue(fundedSatYesNoMarket({ state: "open" }));
      vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
        marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
      );
      mockAcceptedOrder();
      if (result === "error") {
        vi.mocked(submitBrowserCtfRangeOrder).mockRejectedValueOnce(new Error("internal detail"));
      } else if (result !== "success") {
        vi.mocked(submitBrowserCtfRangeOrder).mockRejectedValueOnce(
          new BrowserCtfRangeOrderError(result, message),
        );
      }

      render(<MarketDetailPage />);
      await screen.findByRole("heading", { name: "Will it happen?" });
      fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
      fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
        target: { value: "1" },
      });
      await waitFor(() => expect(screen.getAllByTestId("trade-confirm")[0]).toBeEnabled());
      fireEvent.click(screen.getAllByTestId("trade-confirm")[0]);
      await waitFor(() => expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1));
      if (remainsVisible) {
        await waitFor(() =>
          expect(screen.getByTestId("trade-submit-status")).toHaveTextContent(message),
        );
      } else {
        await waitFor(() =>
          expect(screen.getAllByTestId("trade-amount-input")[0]).toHaveValue(null),
        );
        expect(screen.getAllByTestId("trade-outcome-yes")[0]).toHaveClass("border-emerald-500");
      }

      fireEvent.click(screen.getAllByTestId("trade-outcome-no")[0]);
      if (remainsVisible) {
        expect(screen.getByTestId("trade-submit-status")).toHaveTextContent(message);
        expect(screen.getByTestId("trade-attempt-fees")).toHaveTextContent(
          "Mint fees can apply even without a trade.",
        );
        expect(getFeeBreakdownRow("trade-attempt-mint-fee")).toHaveTextContent("0.001 sats");
        expect(screen.getAllByTestId("trade-confirm")[0]).toBeDisabled();
        fireEvent.click(screen.getByTestId("trade-submit-status").querySelector("button")!);
        expect(screen.queryByTestId("trade-attempt-fees")).not.toBeInTheDocument();
      } else {
        expect(screen.queryByTestId("trade-submit-status")).not.toBeInTheDocument();
      }
      expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { final: "filled", message: "Order completed." },
    // One term names a trade that ended without a fill.
    { final: "failed", message: "Trade failed." },
    { final: "cancelled", message: en.trade.fokCancelled },
    { final: "rejected_capacity", message: "Trade failed." },
  ] as const)(
    "shows a matched FOK as settling until its order status is $final",
    async ({ final, message }) => {
      // A matched FOK is reserved, not complete. The final state comes from
      // the authoritative order status after the settlement group ends.
      mocks.walletState.setupComplete = true;
      mocks.walletState.activeMintUrl = "https://mint.example";
      mocks.settingsState.nostrSignerMode = "nsec";
      useOrderSettlementObservations.setState({ byOrderId: {} });
      vi.mocked(fetchMarketDetail).mockResolvedValue(fundedSatYesNoMarket({ state: "open" }));
      vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
        marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
      );
      vi.mocked(submitBrowserCtfRangeOrder).mockResolvedValue({
        orderId: "order-matched-1",
        status: "matched",
        remainingAmountSubunits: 0,
        fills: [],
        baseAsset: "sat",
        divisibility: 1_000,
        activeSettlementGroup: null,
      });
      const walletId = browserWalletIdFromMnemonic(mocks.walletState.mnemonic)!;
      const observe = (
        status: "matched" | "filled" | "failed" | "cancelled" | "rejected_capacity",
        observedWalletId = walletId,
      ) =>
        act(() =>
          useOrderSettlementObservations.setState({
            byOrderId: {
              "order-matched-1": {
                walletId: observedWalletId,
                signerRevision: 0,
                marketId: "condition-yesno-Yes",
                orderId: "order-matched-1",
                status,
                group: null,
              },
            },
          }),
        );

      mocks.tradeRecoveryInputs.length = 0;
      render(<MarketDetailPage />);
      await screen.findByRole("heading", { name: "Will it happen?" });
      fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
      fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
        target: { value: "1" },
      });
      await waitFor(() => expect(screen.getAllByTestId("trade-confirm")[0]).toBeEnabled());
      expect(mocks.tradeRecoveryInputs.at(-1)?.submittedOrder).toBeNull();
      fireEvent.click(screen.getAllByTestId("trade-confirm")[0]);

      const status = await screen.findByTestId("trade-submit-status");
      await waitFor(() => expect(status).toHaveTextContent(en.trade.orderSettling));
      observe("matched");
      observe(final, "f".repeat(64));
      expect(screen.getByTestId("trade-submit-status")).toHaveTextContent(en.trade.orderSettling);
      observe(final);
      await waitFor(() =>
        expect(screen.getByTestId("trade-submit-status")).toHaveTextContent(message),
      );
      // The final notice replaces the settling notice. The panel still knows
      // which order this page submitted while that order's result is applied.
      expect(mocks.tradeRecoveryInputs.at(-1)?.submittedOrder).toEqual({
        orderId: "order-matched-1",
        walletId,
        marketId: "condition-yesno-Yes",
      });
      expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1);
    },
  );

  it("shows a failed FOK submission as an error", async () => {
    mocks.walletState.setupComplete = true;
    mocks.walletState.activeMintUrl = "https://mint.example";
    mocks.settingsState.nostrSignerMode = "nsec";
    vi.mocked(fetchMarketDetail).mockResolvedValue(fundedSatYesNoMarket({ state: "open" }));
    vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
      marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
    );
    vi.mocked(submitBrowserCtfRangeOrder).mockResolvedValue({
      orderId: "failed-order",
      status: "failed",
      remainingAmountSubunits: 1000,
      fills: [],
      baseAsset: "sat",
      divisibility: 1000,
      activeSettlementGroup: null,
    });
    render(<MarketDetailPage />);
    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getByTestId("trade-amount-input"), { target: { value: "1" } });
    await waitFor(() => expect(screen.getByTestId("trade-confirm")).toBeEnabled());
    fireEvent.click(screen.getByTestId("trade-confirm"));
    await waitFor(() =>
      expect(screen.getByTestId("trade-submit-status")).toHaveTextContent("Trade failed."),
    );
    expect(screen.getByTestId("trade-submit-status")).toHaveClass("border-rose-200");
  });

  it("retains reviewed preparation fees for an accepted cancelled FOK with no fills", async () => {
    mocks.walletState.setupComplete = true;
    mocks.walletState.activeMintUrl = "https://mint.example";
    mocks.settingsState.nostrSignerMode = "nsec";
    vi.mocked(fetchMarketDetail).mockResolvedValue(fundedSatYesNoMarket({ state: "open" }));
    vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
      marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
    );
    vi.mocked(previewBrowserCtfRangeOrderFees).mockResolvedValue({
      ...rangeFeeFacts("0"),
      sourcePreparationFeeSubunits: "2",
    });
    vi.mocked(submitBrowserCtfRangeOrder).mockResolvedValue({
      orderId: "cancelled-order",
      status: "cancelled",
      remainingAmountSubunits: 1000,
      fills: [],
      baseAsset: "sat",
      divisibility: 1000,
      activeSettlementGroup: null,
    });
    render(<MarketDetailPage />);
    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getByTestId("trade-amount-input"), { target: { value: "1" } });
    await waitFor(() => expect(screen.getByTestId("trade-confirm")).toBeEnabled());
    fireEvent.click(screen.getByTestId("trade-confirm"));
    // One term names this outcome, here and in the failure notice.
    await waitFor(() =>
      expect(screen.getByTestId("trade-submit-status")).toHaveTextContent(en.trade.fokCancelled),
    );
    expect(screen.getByTestId("trade-submit-status")).toHaveClass("border-amber-200");
    expect(screen.getByTestId("trade-attempt-fees")).toHaveTextContent(
      "Mint fees can apply even without a trade.",
    );
    expect(getFeeBreakdownRow("trade-attempt-mint-fee")).toHaveTextContent("0.003 sats");
    expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByTestId("trade-amount-input")).toHaveValue(null));
    expect(screen.getByTestId("trade-confirm")).toBeDisabled();
  });

  it.each([
    { side: "Buy", tokenSide: "Complement", selection: "no", tab: "buy" },
    { side: "Sell", tokenSide: "Outcome", selection: "yes", tab: "sell" },
  ] as const)(
    "opens the trade form for a retried $side order with a fresh preview, and waits for the user",
    async ({ side, tokenSide, selection, tab }) => {
      mocks.walletState.setupComplete = true;
      mocks.walletState.activeMintUrl = "https://mint.example";
      mocks.settingsState.nostrSignerMode = "nsec";
      vi.mocked(fetchMarketDetail).mockResolvedValue(fundedSatYesNoMarket({ state: "open" }));
      vi.mocked(fetchOrderBook).mockResolvedValue(book(400));
      mockAcceptedOrder();
      render(<MarketDetailPage />);
      await screen.findByRole("heading", { name: "Will it happen?" });
      const previewsBefore = mocks.previewFokOrder.mock.calls.length;

      act(() =>
        requestTradeRetry({
          conditionId: "condition-yesno",
          orderRouteId: "condition-yesno-Yes",
          tokenSide,
          side,
          amountSubunits: 3_000,
        }),
      );

      await waitFor(() => expect(screen.getByTestId("trade-amount-input")).toHaveValue(3));
      expect(screen.getByTestId(`trade-tab-${tab}`)).toHaveAttribute("aria-selected", "true");
      await waitFor(() =>
        expect(mocks.previewFokOrder.mock.calls.length).toBeGreaterThan(previewsBefore),
      );
      expect(mocks.previewFokOrder.mock.calls.at(-1)?.[0]).toMatchObject({
        marketId: "condition-yesno-Yes",
        side,
        tokenSide,
        faceAmountSubunits: 3_000,
      });
      // The user confirms as usual: the form never submits by itself.
      await waitFor(() => expect(screen.getByTestId("trade-confirm")).toBeEnabled());
      expect(screen.getByTestId("trade-confirm")).toHaveTextContent(
        new RegExp(`\\b${selection}\\b`, "i"),
      );
      expect(submitBrowserCtfRangeOrder).not.toHaveBeenCalled();
      expect(useTradeRetryRequest.getState().request).toBeNull();
    },
  );

  it("opens the sale of the held token that My page names, and waits for the amount", async () => {
    mocks.walletState.setupComplete = true;
    mocks.walletState.activeMintUrl = "https://mint.example";
    mocks.settingsState.nostrSignerMode = "nsec";
    vi.mocked(fetchMarketDetail).mockResolvedValue(fundedSatYesNoMarket({ state: "open" }));
    vi.mocked(fetchOrderBook).mockResolvedValue(book(400));
    // The request is older than the page: My page wrote it and then changed the address.
    requestTradeRetry({
      conditionId: "condition-yesno",
      heldOutcomeSetId: "No",
      side: "Sell",
      amountSubunits: 0,
    });
    render(<MarketDetailPage />);
    await screen.findByRole("heading", { name: "Will it happen?" });

    await waitFor(() =>
      expect(screen.getByTestId("trade-tab-sell")).toHaveAttribute("aria-selected", "true"),
    );
    expect(useTradeRetryRequest.getState().request).toBeNull();
    expect(screen.getByTestId("trade-amount-input")).toHaveValue(null);
    fireEvent.change(screen.getByTestId("trade-amount-input"), { target: { value: "3" } });
    // The NO token of a Yes/No market sells on the route of YES.
    await waitFor(() =>
      expect(mocks.previewFokOrder.mock.calls.at(-1)?.[0]).toMatchObject({
        marketId: "condition-yesno-Yes",
        side: "Sell",
        tokenSide: "Complement",
        faceAmountSubunits: 3_000,
      }),
    );
  });

  it("leaves the Liquidity tab for the trade form of a retried order", async () => {
    mocks.walletState.setupComplete = true;
    mocks.walletState.activeMintUrl = "https://mint.example";
    mocks.settingsState.nostrSignerMode = "nsec";
    vi.mocked(fetchMarketDetail).mockResolvedValue(fundedSatYesNoMarket({ state: "open" }));
    vi.mocked(fetchOrderBook).mockResolvedValue(book(400));
    render(<MarketDetailPage />);
    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getByTestId("trade-tab-liquidity"));
    expect(screen.getByTestId("trade-tab-liquidity")).toHaveAttribute("aria-selected", "true");

    act(() =>
      requestTradeRetry({
        conditionId: "condition-yesno",
        orderRouteId: "condition-yesno-Yes",
        tokenSide: "Outcome",
        side: "Buy",
        amountSubunits: 3_000,
      }),
    );

    await waitFor(() =>
      expect(screen.getByTestId("trade-tab-buy")).toHaveAttribute("aria-selected", "true"),
    );
    expect(screen.getByTestId("trade-amount-input")).toHaveValue(3);
  });

  // The tab request of a Retry applies once. MarketDetail remounts after a
  // route change; a replayed request would show Sell over a Buy ticket.
  it("keeps the displayed side and the ticket side equal on a later market after a Retry", async () => {
    mocks.walletState.setupComplete = true;
    mocks.walletState.activeMintUrl = "https://mint.example";
    mocks.settingsState.nostrSignerMode = "nsec";
    vi.mocked(fetchMarketDetail).mockImplementation(async (id) =>
      fundedSatYesNoMarket({ id, state: "open" }),
    );
    vi.mocked(fetchOrderBook).mockResolvedValue(book(400));
    const view = render(<MarketDetailPage />);
    await screen.findByRole("heading", { name: "Will it happen?" });
    act(() =>
      requestTradeRetry({
        conditionId: "condition-yesno",
        orderRouteId: "condition-yesno-Yes",
        tokenSide: "Outcome",
        side: "Sell",
        amountSubunits: 3_000,
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("trade-tab-sell")).toHaveAttribute("aria-selected", "true"),
    );
    fireEvent.click(screen.getByTestId("trade-tab-buy"));
    expect(screen.getByTestId("trade-tab-buy")).toHaveAttribute("aria-selected", "true");

    mocks.routeParams.id = "condition-other";
    view.rerender(<MarketDetailPage />);
    await waitFor(() =>
      expect(vi.mocked(fetchMarketDetail).mock.calls.at(-1)?.[0]).toBe("condition-other"),
    );
    await screen.findByRole("heading", { name: "Will it happen?" });

    expect(screen.getByTestId("trade-tab-buy")).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("trade-tab-sell")).toHaveAttribute("aria-selected", "false");
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getByTestId("trade-amount-input"), { target: { value: "1" } });
    await waitFor(() =>
      expect(mocks.previewFokOrder.mock.calls.at(-1)?.[0]).toMatchObject({
        marketId: "condition-other-Yes",
        side: "Buy",
      }),
    );
    expect(screen.getByTestId("trade-tab-buy")).toHaveAttribute("aria-selected", "true");
  });

  it("keeps a retry request for another market", async () => {
    vi.mocked(fetchMarketDetail).mockResolvedValue(fundedSatYesNoMarket({ state: "open" }));
    vi.mocked(fetchOrderBook).mockResolvedValue(book(400));
    const request = {
      conditionId: "condition-other",
      orderRouteId: "condition-other-Yes",
      tokenSide: "Outcome",
      side: "Buy",
      amountSubunits: 3_000,
    } as const;
    act(() => requestTradeRetry(request));
    render(<MarketDetailPage />);
    await screen.findByRole("heading", { name: "Will it happen?" });
    expect(useTradeRetryRequest.getState().request).toEqual(request);
    expect(screen.queryByTestId("trade-amount-input")).not.toBeInTheDocument();
  });

  it("selects the side of the pressed market card button once", async () => {
    mocks.routeLocation.state = { tradeSelection: { side: "no" } };
    vi.mocked(fetchMarketDetail).mockImplementation(async () =>
      fundedSatYesNoMarket({ state: "open" }),
    );
    vi.mocked(fetchOrderBook).mockResolvedValue(book(400));
    render(<MarketDetailPage />);

    expect(await screen.findByTestId("trade-amount-input")).toHaveValue(null);
    expect(screen.getByTestId("trade-tab-buy")).toHaveAttribute("aria-selected", "true");
    expect(screen.getAllByTestId("trade-outcome-no")[0]).toHaveClass("border-red-500");

    // A chart change updates the market. It must not undo the user's choice.
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.click(screen.getByRole("button", { name: "snapshot-24h" }));
    await waitFor(() =>
      expect(screen.getByTestId("chart-snapshot")).toHaveTextContent('"timeframe":"24h"'),
    );
    expect(screen.getAllByTestId("trade-outcome-yes")[0]).toHaveClass("border-emerald-500");
  });

  it.each([
    ["outcome-1", true],
    ["outcome-9", false],
  ])("selects a categorical card outcome only when the market has it (%s)", async (id, selects) => {
    mocks.routeParams.id = "condition-1";
    mocks.routeLocation.state = { tradeSelection: { side: "yes", outcomeId: id } };
    vi.mocked(fetchMarketDetail).mockResolvedValue(categoricalMarket());
    render(<MarketDetailPage />);
    await screen.findByRole("heading", { name: "Winner" });

    if (selects) {
      await waitFor(() => expect(screen.getByTestId("buy-yes-Bob")).toHaveClass("bg-emerald-500"));
    } else {
      expect(screen.queryByTestId("trade-amount-input")).not.toBeInTheDocument();
    }
  });

  it("does not attach an earlier failed attempt's fees to a new pre-submission refusal", async () => {
    mocks.walletState.setupComplete = true;
    mocks.walletState.activeMintUrl = "https://mint.example";
    mocks.settingsState.nostrSignerMode = "nsec";
    const openMarket = fundedSatYesNoMarket({ state: "open" });
    vi.mocked(fetchMarketDetail).mockResolvedValue(openMarket);
    vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
      marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
    );
    mockAcceptedOrder();
    vi.mocked(submitBrowserCtfRangeOrder).mockRejectedValueOnce(new Error("Order refused."));
    render(<MarketDetailPage />);
    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getByTestId("trade-amount-input"), { target: { value: "1" } });
    await waitFor(() => expect(screen.getByTestId("trade-confirm")).toBeEnabled());
    fireEvent.click(screen.getByTestId("trade-confirm"));
    await screen.findByTestId("trade-attempt-fees");
    await waitFor(() => expect(screen.getByTestId("trade-confirm")).toBeEnabled());
    vi.mocked(fetchMarketDetail).mockRejectedValueOnce(new Error("Market status unavailable"));
    fireEvent.click(screen.getByTestId("trade-confirm"));
    await waitFor(() =>
      expect(screen.getByTestId("trade-submit-status")).toHaveTextContent(
        en.trade.orderCheckFailed,
      ),
    );
    expect(screen.queryByTestId("trade-attempt-fees")).not.toBeInTheDocument();
    expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1);
  });

  it("hides the failed attempt fee snapshot on a signer handoff before obtaining new consent", async () => {
    mocks.walletState.setupComplete = true;
    mocks.walletState.activeMintUrl = "https://mint.example";
    mocks.settingsState.nostrSignerMode = "nsec";
    vi.mocked(fetchMarketDetail).mockResolvedValue(fundedSatYesNoMarket({ state: "open" }));
    vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
      marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
    );
    mockAcceptedOrder();
    vi.mocked(submitBrowserCtfRangeOrder).mockRejectedValueOnce(new Error("Order refused."));
    const rendered = render(<MarketDetailPage />);
    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getByTestId("trade-amount-input"), { target: { value: "1" } });
    await waitFor(() => expect(screen.getByTestId("trade-confirm")).toBeEnabled());
    fireEvent.click(screen.getByTestId("trade-confirm"));
    await screen.findByTestId("trade-attempt-fees");
    let resolveNewFees!: (fees: ReturnType<typeof rangeFeeFacts>) => void;
    vi.mocked(previewBrowserCtfRangeOrderFees).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveNewFees = resolve;
        }),
    );
    mocks.settingsState.nostrProfile = { pubkey: "b".repeat(64) };
    rendered.rerender(<MarketDetailPage />);
    await waitFor(() => expect(screen.queryByTestId("trade-attempt-fees")).not.toBeInTheDocument());
    expect(screen.getByTestId("trade-confirm")).toBeDisabled();
    await waitFor(() => expect(resolveNewFees).toBeTypeOf("function"));
    await act(async () => resolveNewFees(rangeFeeFacts("0")));
    await waitFor(() => expect(screen.getByTestId("trade-confirm")).toBeEnabled());
    expect(screen.queryByTestId("trade-attempt-fees")).not.toBeInTheDocument();
    expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1);
  });

  it("retries real fee preparation after a transient mint-metadata failure", async () => {
    const conditionId = "aa".repeat(32);
    const mintUrl = "https://phase6-metadata-retry.example";
    await configureRealRangeFeePreview({
      conditionId,
      mintUrl,
      failMetadataOnce: true,
    });

    render(<MarketDetailPage />);
    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getByTestId("trade-amount-input"), { target: { value: "1" } });

    expect(await screen.findByTestId("trade-feasibility-status")).toHaveTextContent(
      "Could not check the cost of this trade. Retry to continue.",
    );
    expect(screen.getByTestId("trade-confirm")).toBeDisabled();
    expect(screen.queryByText("private mint detail")).not.toBeInTheDocument();
    expect(mocks.loadRangeMintMetadata).toHaveBeenCalledTimes(1);
    expect(submitBrowserCtfRangeOrder).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() => expect(screen.getByTestId("trade-confirm")).toBeEnabled());
    expect(mocks.loadRangeMintMetadata).toHaveBeenCalledTimes(2);
    expect(mocks.getSettlementCapabilityAdmissionPolicy).toHaveBeenCalledTimes(1);
    expect(mocks.readRangeProofs).toHaveBeenCalledWith(
      mintUrl,
      expect.objectContaining({ keysetId: `01${"11".repeat(32)}`, unit: "msat" }),
    );
    expect(previewBrowserCtfRangeOrderFees).toHaveBeenLastCalledWith(
      expect.objectContaining({
        mintUrl,
        market: expect.objectContaining({ id: conditionId }),
        ticket: expect.objectContaining({
          marketId: `${conditionId}-Yes`,
          request: expect.objectContaining({
            outcomeId: "Yes",
            tokenSide: "Outcome",
            side: "Buy",
            amountSubunits: 1_000,
            timeInForce: "FOK",
          }),
        }),
      }),
    );
    expect(submitBrowserCtfRangeOrder).not.toHaveBeenCalled();
  });

  it("refreshes a nonfillable snapshot without a quote notification or another order", async () => {
    const conditionId = "ba".repeat(32);
    const mintUrl = "https://phase6-explicit-refresh.example";
    await configureRealRangeFeePreview({ conditionId, mintUrl });
    mocks.previewFokOrder.mockResolvedValue(nonfillablePreview());

    render(<MarketDetailPage />);
    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getByTestId("trade-amount-input"), { target: { value: "1" } });
    await screen.findByTestId("fok-preview-nonfillable");
    const callsBeforeRefresh = mocks.previewFokOrder.mock.calls.length;
    expect(screen.getByTestId("trade-confirm")).toBeDisabled();

    // No quote event arrives. The explicit action must read a new preview.
    mocks.previewFokOrder.mockResolvedValue(fillablePreview());
    fireEvent.click(screen.getByTestId("fok-preview-response-retry"));

    await waitFor(() => expect(screen.getByTestId("trade-confirm")).toBeEnabled());
    expect(mocks.previewFokOrder).toHaveBeenCalledTimes(callsBeforeRefresh + 1);
    expect(mocks.previewFokOrder.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({ marketId: `${conditionId}-Yes`, faceAmountSubunits: 1_000 }),
    );
    expect(screen.getByTestId("trade-amount-input")).toHaveValue(1);
    expect(submitBrowserCtfRangeOrder).not.toHaveBeenCalled();
  });

  it("does not restart held or completed fee selection for history and comment updates", async () => {
    const conditionId = "ba".repeat(32);
    await configureRealRangeFeePreview({
      conditionId,
      mintUrl: "https://display-fee-isolation.example",
      proofAmounts: [4_096],
    });
    const commentSnapshot = (content: string) => ({
      conditionId,
      snapshotEventOrder: content,
      comments: [
        {
          commentId: content,
          authorPubkey: "a".repeat(64),
          content,
          createdAt: "2026-09-27T17:00:00Z",
          trade: null,
        },
      ],
    });
    vi.mocked(fetchMarketPriceHistory).mockResolvedValue({
      conditionId,
      timeframe: "7d",
      snapshotEventOrder: "history-applied",
      asOf: "2026-09-27T17:01:00Z",
      outcomes: [
        {
          outcomeId: "Yes",
          data: [
            {
              eventOrder: "history-applied",
              timestamp: "2026-09-27T16:00:00Z",
              price: 620,
              volumeSubunits: 1_000,
              source: "fill",
            },
          ],
        },
      ],
    });
    let rejectHistory!: (error: Error) => void;
    vi.mocked(fetchMarketPriceHistory).mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectHistory = reject;
        }),
    );
    let releaseComments!: (value: Awaited<ReturnType<typeof fetchMarketComments>>) => void;
    vi.mocked(fetchMarketComments).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseComments = resolve;
        }),
    );
    let releaseFee!: () => void;
    const heldFee = new Promise<void>((resolve) => {
      releaseFee = resolve;
    });
    const realPreview = vi.mocked(previewBrowserCtfRangeOrderFees).getMockImplementation()!;
    vi.mocked(previewBrowserCtfRangeOrderFees).mockImplementationOnce(async (input) => {
      const result = await realPreview(input);
      await heldFee;
      return result;
    });
    const view = render(<MarketDetailPage />);
    try {
      await screen.findByRole("heading", { name: "Will it happen?" });
      fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
      fireEvent.change(screen.getByTestId("trade-amount-input"), { target: { value: "1" } });
      await waitFor(() => expect(previewBrowserCtfRangeOrderFees).toHaveBeenCalledTimes(1));
      expect(screen.getByTestId("trade-confirm")).toBeDisabled();

      await act(async () => {
        rejectHistory(new Error("503"));
        releaseComments(commentSnapshot("held-fee-comment-applied"));
      });
      // Observe the actual applied retry result. No later trade or book event
      // is injected, and timer scheduling is not a completion witness.
      await waitFor(() =>
        expect(screen.getByTestId("chart-latest-price")).toHaveTextContent("62.00%"),
      );
      expect(fetchMarketPriceHistory).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId("chart-snapshot")).toHaveTextContent("2026-09-27T17:01:00Z");
      expect(screen.getByTestId("chart-comments")).toHaveTextContent("held-fee-comment-applied");
      expect(previewBrowserCtfRangeOrderFees).toHaveBeenCalledTimes(1);
      await act(async () => {
        releaseFee();
        await vi.mocked(previewBrowserCtfRangeOrderFees).mock.results[0]!.value;
      });
      expect(screen.getByTestId("trade-confirm")).toBeEnabled();
      expect(mocks.readRangeProofs).toHaveBeenCalledTimes(1);

      vi.mocked(fetchMarketComments).mockResolvedValue(
        commentSnapshot("completed-fee-comment-applied"),
      );
      await act(async () => {
        for (const handler of mocks.commentHandlers)
          handler({ conditionId, eventOrder: "comment-2" });
      });
      expect(fetchMarketComments).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId("chart-comments")).toHaveTextContent(
        "completed-fee-comment-applied",
      );
      expect(screen.getByTestId("trade-confirm")).toBeEnabled();
      expect(previewBrowserCtfRangeOrderFees).toHaveBeenCalledTimes(1);

      // A genuine ticket change must still revoke consent and select again.
      fireEvent.change(screen.getByTestId("trade-amount-input"), { target: { value: "2" } });
      expect(screen.getByTestId("trade-confirm")).toBeDisabled();
      await waitFor(() => expect(previewBrowserCtfRangeOrderFees).toHaveBeenCalledTimes(2));
      await act(async () => {
        await vi.mocked(previewBrowserCtfRangeOrderFees).mock.results[1]!.value;
      });
      expect(previewBrowserCtfRangeOrderFees).toHaveBeenCalledTimes(2);
      expect(mocks.readRangeProofs).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId("trade-confirm")).toBeEnabled();
    } finally {
      releaseFee();
      rejectHistory?.(new Error("fixture cleanup"));
      releaseComments?.({ conditionId, snapshotEventOrder: null, comments: [] });
      view.unmount();
      await Promise.allSettled(
        vi.mocked(previewBrowserCtfRangeOrderFees).mock.results.map((result) => result.value),
      );
    }
  });

  it("revokes fee consent when an unselected outcome changes with the same selected ticket", async () => {
    const conditionId = "bc".repeat(32);
    await configureRealRangeFeePreview({ conditionId, mintUrl: "https://fee-shape.example" });
    const view = render(<MarketDetailPage />);
    try {
      await screen.findByRole("heading", { name: "Will it happen?" });
      fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
      fireEvent.change(screen.getByTestId("trade-amount-input"), { target: { value: "1" } });
      await waitFor(() => expect(previewBrowserCtfRangeOrderFees).toHaveBeenCalledTimes(1));
      await act(async () => {
        await vi.mocked(previewBrowserCtfRangeOrderFees).mock.results[0]!.value;
      });
      expect(screen.getByTestId("trade-confirm")).toBeEnabled();
      const original = vi.mocked(previewBrowserCtfRangeOrderFees).mock.calls[0]![0];
      if (original.market.type !== "yesno") throw new Error("Expected a yes/no market");
      const changed = {
        ...original.market,
        outcomes: original.market.outcomes!.map((outcome) =>
          outcome.id === "No" ? { ...outcome, label: "Changed unselected outcome" } : outcome,
        ),
      };
      vi.mocked(fetchMarketDetail).mockResolvedValue(changed);
      // The maintained status callback reloads the authoritative catalogue.
      // Open stays open; the selected YES ticket and amount remain unchanged.
      await act(async () => mocks.liveStatusHandlers.at(-1)?.({ conditionId, state: "open" }));
      await waitFor(() => expect(previewBrowserCtfRangeOrderFees).toHaveBeenCalledTimes(2));
      const refreshed = vi.mocked(previewBrowserCtfRangeOrderFees).mock.calls[1]![0];
      expect(refreshed.ticket).toEqual(original.ticket);
      expect(refreshed.market.outcomes).toEqual(changed.outcomes);
      await expect(
        vi.mocked(previewBrowserCtfRangeOrderFees).mock.results[1]!.value,
      ).rejects.toThrow("engine market disagrees with registered outcome authority");
      expect(screen.getByTestId("trade-confirm")).toBeDisabled();
      expect(submitBrowserCtfRangeOrder).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      await Promise.allSettled(
        vi.mocked(previewBrowserCtfRangeOrderFees).mock.results.map((result) => result.value),
      );
    }
  });

  it("allows a smaller amount after the FOK preview refuses the oversized request", async () => {
    const conditionId = "bb".repeat(32);
    const mintUrl = "https://phase6-smaller-correction.example";
    await configureRealRangeFeePreview({ conditionId, mintUrl });
    mocks.previewFokOrder.mockImplementation(async (request) =>
      request.faceAmountSubunits > 1_000
        ? { ...nonfillablePreview(), previewRevision: "capacity-test-revision" }
        : fillablePreview(),
    );

    render(<MarketDetailPage />);
    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getByTestId("trade-amount-input"), { target: { value: "2" } });

    expect(await screen.findByTestId("fok-preview-nonfillable")).toBeInTheDocument();
    await waitFor(() =>
      expect(mocks.previewFokOrder.mock.calls.at(-1)?.[0]).toEqual(
        expect.objectContaining({ faceAmountSubunits: 2_000 }),
      ),
    );
    expect(screen.getByTestId("trade-confirm")).toBeDisabled();
    expect(previewBrowserCtfRangeOrderFees).not.toHaveBeenCalled();
    expect(submitBrowserCtfRangeOrder).not.toHaveBeenCalled();

    fireEvent.change(screen.getByTestId("trade-amount-input"), { target: { value: "1" } });

    await waitFor(() => expect(screen.getByTestId("trade-confirm")).toBeEnabled());
    expect(mocks.previewFokOrder.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({ faceAmountSubunits: 1_000 }),
    );
    expect(previewBrowserCtfRangeOrderFees).toHaveBeenLastCalledWith(
      expect.objectContaining({
        mintUrl,
        ticket: expect.objectContaining({
          marketId: `${conditionId}-Yes`,
          request: expect.objectContaining({
            tokenSide: "Outcome",
            side: "Buy",
            price: 500,
            amountSubunits: 1_000,
          }),
        }),
      }),
    );
    expect(mocks.readRangeProofs).toHaveBeenCalledTimes(1);
    expect(submitBrowserCtfRangeOrder).not.toHaveBeenCalled();
  });

  it("discovers a fillable Buy beyond the old 20-point horizon", async () => {
    mocks.walletState.setupComplete = true;
    mocks.walletState.activeMintUrl = "https://mint.example";
    mocks.settingsState.nostrSignerMode = "nsec";
    vi.mocked(fetchMarketDetail).mockResolvedValue(fundedSatYesNoMarket({ state: "open" }));
    vi.mocked(fetchOrderBook).mockResolvedValue(askBook(400));
    mocks.previewFokOrder.mockImplementation(async (request) =>
      request.price >= 800
        ? { ...fillablePreview(), quotePaymentSubunits: 700, averagePrice: 700, worstPrice: 800 }
        : nonfillablePreview(),
    );
    mockAcceptedOrder();
    render(<MarketDetailPage />);
    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getByTestId("trade-outcome-yes"));
    fireEvent.change(screen.getByTestId("trade-amount-input"), { target: { value: "1" } });
    await waitFor(() => expect(screen.getByTestId("trade-confirm")).toBeEnabled());
    expect(mocks.previewFokOrderCapacity.mock.calls.at(-1)?.[0].price).toBe(999);
    expect(mocks.previewFokOrder.mock.calls.at(-1)?.[0].price).toBe(999);
    expect(screen.getByTestId("trade-quote-payment")).toHaveAttribute(
      "data-quote-payment-subunits",
      "700",
    );
    fireEvent.click(screen.getByTestId("trade-confirm"));
    await waitFor(() => expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1));
    expect(submitBrowserCtfRangeOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        ticket: expect.objectContaining({
          request: expect.objectContaining({
            price: 800,
            maxQuotePaymentSubunits: 700,
            minQuotePaymentSubunits: null,
          }),
        }),
      }),
    );
  });

  it("ignores a YES inventory result that completes after switching to NO", async () => {
    const conditionId = "dd".repeat(32);
    const mintUrl = "https://phase6-stale-outcome-inventory.example";
    await configureRealRangeFeePreview({ conditionId, mintUrl });
    let resolveYesInventory!: (proofs: Array<{ amount: number }>) => void;
    const yesInventory = new Promise<Array<{ amount: number }>>((resolve) => {
      resolveYesInventory = resolve;
    });
    const noInventory = [
      { id: `01${"11".repeat(32)}`, amount: 1_024, secret: "no-range-source", C: "02" },
    ];
    mocks.readRangeProofs
      .mockReset()
      .mockReturnValueOnce(yesInventory)
      .mockResolvedValueOnce(noInventory)
      .mockResolvedValue(noInventory);

    render(<MarketDetailPage />);
    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getByTestId("trade-amount-input"), { target: { value: "1" } });
    await waitFor(() => expect(mocks.readRangeProofs).toHaveBeenCalledTimes(1));
    expect(
      vi.mocked(previewBrowserCtfRangeOrderFees).mock.calls[0]?.[0].ticket.request.tokenSide,
    ).toBe("Outcome");

    fireEvent.click(screen.getAllByTestId("trade-outcome-no")[0]);

    await waitFor(() => expect(mocks.readRangeProofs).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId("trade-confirm")).toBeEnabled());
    expect(previewBrowserCtfRangeOrderFees).toHaveBeenLastCalledWith(
      expect.objectContaining({
        ticket: expect.objectContaining({
          marketId: `${conditionId}-Yes`,
          request: expect.objectContaining({ tokenSide: "Complement", side: "Buy" }),
        }),
      }),
    );

    await act(async () => {
      resolveYesInventory([]);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(screen.getByTestId("trade-confirm")).toBeEnabled();
    expect(screen.queryByTestId("trade-feasibility-status")).not.toBeInTheDocument();
    expect(submitBrowserCtfRangeOrder).not.toHaveBeenCalled();
  });

  it("shows the exact proof consolidation cost in the trade fee facts", async () => {
    mocks.walletState.setupComplete = true;
    mocks.walletState.activeMintUrl = "https://mint.example";
    mocks.settingsState.nostrSignerMode = "nsec";
    vi.mocked(previewBrowserCtfRangeOrderFees).mockResolvedValue(rangeFeeFacts("1500"));
    const market = fundedSatYesNoMarket({ state: "open" });
    vi.mocked(fetchMarketDetail).mockResolvedValue(market);
    vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
      marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
    );
    mockAcceptedOrder();

    render(<MarketDetailPage />);

    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
      target: { value: "1" },
    });

    const mintFees = await screen.findAllByTestId("trade-mint-fee");
    expect(mintFees[0]).toHaveTextContent("1.501 sats");
    fireEvent.click(screen.getAllByTestId("trade-confirm")[0]);

    await waitFor(() => expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1));
    expect(submitBrowserCtfRangeOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        consentedFeeFacts: rangeFeeFacts("1500"),
        ticket: expect.objectContaining({
          request: expect.objectContaining({
            side: "Buy",
            tokenSide: "Outcome",
            price: 500,
          }),
        }),
      }),
    );
  });

  it.each([
    [0, true, "20.000 sats"],
    [18, true, null],
    [1, true, "19.000 sats"],
    [2, true, null],
    [0, false, null],
  ] as const)(
    "shows the payment with %i prepaid (enabled: %s)",
    async (balance, enabled, purchase) => {
      mocks.walletState.setupComplete = true;
      mocks.walletState.activeMintUrl = "https://mint.example";
      mocks.settingsState.nostrSignerMode = "nsec";
      mocks.getParticipationScore.mockReset().mockResolvedValue({
        pubkey: "a".repeat(64),
        balance,
        purchasedTotal: 0,
        consumedTotal: 0,
        enabled,
      });
      mocks.previewBrowserCtfRangeOrderScore.mockReset().mockResolvedValue({ requiredScore: 2 });
      const market = fundedSatYesNoMarket({ state: "open" });
      vi.mocked(fetchMarketDetail).mockResolvedValue(market);
      vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
        marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
      );

      render(<MarketDetailPage />);

      await screen.findByRole("heading", { name: "Will it happen?" });
      fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
      fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
        target: { value: "1" },
      });
      await screen.findAllByTestId("trade-grand-total");
      await waitFor(() => expect(mocks.previewBrowserCtfRangeOrderScore).toHaveBeenCalled());
      expect(mocks.previewBrowserCtfRangeOrderScore).toHaveBeenCalledWith(
        expect.objectContaining({ mintUrl: "https://mint.example" }),
      );
      if (purchase === null) {
        await waitFor(() => expect(mocks.getParticipationScore).toHaveBeenCalled());
        expect(screen.queryByTestId("trade-first-trade-fee")).not.toBeInTheDocument();
      } else {
        const lines = await screen.findAllByTestId("trade-first-trade-fee");
        expect(lines[0]).toHaveTextContent(purchase);
      }
    },
  );

  it("reads Participation Score only after the user drafts a trade", async () => {
    mocks.walletState.setupComplete = true;
    mocks.walletState.activeMintUrl = "https://mint.example";
    mocks.settingsState.nostrSignerMode = "nsec";
    mocks.getParticipationScore.mockReset().mockResolvedValue({
      pubkey: "a".repeat(64),
      balance: 0,
      purchasedTotal: 0,
      consumedTotal: 0,
      enabled: true,
    });
    mocks.previewBrowserCtfRangeOrderScore.mockReset().mockResolvedValue({ requiredScore: 2 });
    vi.mocked(fetchMarketDetail).mockResolvedValue(fundedSatYesNoMarket({ state: "open" }));
    vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
      marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
    );

    render(<MarketDetailPage />);

    await screen.findByRole("heading", { name: "Will it happen?" });
    // The Score effect has committed with no draft. It starts no read then.
    expect(mocks.getParticipationScore).not.toHaveBeenCalled();

    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
      target: { value: "1" },
    });
    await waitFor(() => expect(mocks.getParticipationScore).toHaveBeenCalledOnce());
  });

  async function confirmRefreshedScorePurchase(purchase: number) {
    await screen.findAllByText(
      "The prepaid fee increased. Review the updated fee and confirm again.",
    );
    expect(vi.mocked(submitBrowserCtfRangeOrder).mock.calls[0][0].reviewedPurchaseScore).toBe(0);
    const fees = await screen.findAllByTestId("trade-first-trade-fee");
    expect(fees[0]).toHaveTextContent(`${purchase}.000 sats`);
    expect(submitBrowserCtfRangeOrder).toHaveBeenCalledOnce();
    fireEvent.click(screen.getAllByTestId("trade-confirm")[0]);
    await waitFor(() => expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(2));
    expect(vi.mocked(submitBrowserCtfRangeOrder).mock.calls[1][0].reviewedPurchaseScore).toBe(
      purchase,
    );
  }

  it.each(["balance", "preview", "success", "disabled"])(
    "gates confirmation while Score settles (%s)",
    async (status) => {
      mocks.walletState.setupComplete = true;
      mocks.walletState.activeMintUrl = "https://mint.example";
      mocks.settingsState.nostrSignerMode = "nsec";
      let finishRead!: () => void;
      const pending = new Promise<void>((resolve) => {
        finishRead = resolve;
      });
      mocks.getParticipationScore.mockImplementation(async () => {
        if (status === "balance") {
          await pending;
          throw new Error("offline");
        }
        return { enabled: status !== "disabled", balance: 0 };
      });
      mocks.previewBrowserCtfRangeOrderScore.mockImplementation(async () => {
        if (status !== "balance") await pending;
        if (status === "preview") throw new Error("offline");
        return { requiredScore: 2 };
      });
      mockAcceptedOrder();
      await renderTradeDraft();
      await screen.findAllByTestId("trade-grand-total");
      await waitFor(() => expect(mocks.getParticipationScore).toHaveBeenCalled());
      await waitFor(() => expect(mocks.previewBrowserCtfRangeOrderScore).toHaveBeenCalled());

      const confirm = screen.getAllByTestId("trade-confirm")[0];
      expect(screen.queryByTestId("trade-first-trade-fee")).not.toBeInTheDocument();
      if (status === "disabled") expect(confirm).toBeEnabled();
      else expect(confirm).toBeDisabled();
      await act(async () => finishRead());
      await waitFor(() => expect(confirm).toBeEnabled());
      if (status === "success") {
        expect(screen.getByTestId("trade-first-trade-fee")).toHaveTextContent("20.000 sats");
        return;
      }
      if (status === "disabled") return;
      vi.mocked(submitBrowserCtfRangeOrder).mockRejectedValueOnce(
        new ParticipationScoreConsentChangedError(),
      );
      mocks.getParticipationScore.mockResolvedValue({ enabled: true, balance: 0 });
      mocks.previewBrowserCtfRangeOrderScore.mockResolvedValue({ requiredScore: 2 });
      fireEvent.click(screen.getAllByTestId("trade-confirm")[0]);
      await confirmRefreshedScorePurchase(20);
    },
  );

  it.each([true, false])(
    "binds collateral top-up to the original click (purchase shown: %s)",
    async (shown) => {
      const mintUrl = "https://score-top-up.example";
      mocks.walletState.setupComplete = true;
      mocks.walletState.activeMintUrl = mintUrl;
      mocks.settingsState.nostrSignerMode = "nsec";
      mocks.getParticipationScore.mockResolvedValue({ enabled: true, balance: 0 });
      mocks.previewBrowserCtfRangeOrderScore.mockResolvedValue({ requiredScore: 2 });
      mockAcceptedOrder();
      const scopeId = browserWalletScopeIdFromMnemonic(mocks.walletState.mnemonic)!;
      const proof = selectableRegularProof(scopeId, mintUrl);
      // Simulate a collateral refusal with an already visible fee breakdown.
      const { MarketDetail } = marketDetailComponents;
      const panel = vi.spyOn(marketDetailComponents, "MarketDetail");
      let view: ReturnType<typeof render> | undefined;
      if (shown) {
        panel.mockImplementation((props) => (
          <MarketDetail {...props} tradeFeasibility={{ canBack: false, reason: "funds" }} />
        ));
      } else {
        vi.mocked(previewBrowserCtfRangeOrderFees).mockRejectedValue(insufficientExactFundsError());
        vi.mocked(submitBrowserCtfRangeOrder).mockRejectedValueOnce(
          new ParticipationScoreConsentChangedError(),
        );
      }
      try {
        view = await renderTradeDraft();
        if (shown) {
          expect(await screen.findByTestId("trade-first-trade-fee")).toHaveTextContent(
            "20.000 sats",
          );
        }
        fireEvent.click(await screen.findByRole("button", { name: "Top up sats wallet" }));
        const success = await screen.findByTestId("top-up-success");
        vi.mocked(previewBrowserCtfRangeOrderFees).mockResolvedValue(rangeFeeFacts());
        mocks.previewBrowserCtfRangeOrderScore.mockResolvedValue({ requiredScore: 25 });
        await act(async () => {
          await db.custodyProofs.add(proof);
        });
        await waitFor(() =>
          expect(screen.getByTestId("trade-first-trade-fee")).toHaveTextContent("25.000 sats"),
        );
        fireEvent.click(success);
        if (shown) {
          await waitFor(() => expect(submitBrowserCtfRangeOrder).toHaveBeenCalledOnce());
          expect(vi.mocked(submitBrowserCtfRangeOrder).mock.calls[0][0].reviewedPurchaseScore).toBe(
            20,
          );
        } else {
          await confirmRefreshedScorePurchase(25);
        }
      } finally {
        view?.unmount();
        panel.mockRestore();
        await db.custodyProofs.delete([scopeId, proof.proofId]);
      }
    },
  );

  it("uses the accepted Sell worst price and minimum proceeds", async () => {
    mocks.walletState.setupComplete = true;
    mocks.walletState.activeMintUrl = "https://mint.example";
    mocks.settingsState.nostrSignerMode = "nsec";
    const market = fundedSatYesNoMarket({
      state: "open",
      outcomeOrderBooks: { Yes: book(600), No: emptyBook },
    });
    vi.mocked(fetchMarketDetail).mockResolvedValue(market);
    vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
      marketId === "condition-yesno-Yes" ? book(600) : emptyBook,
    );
    mockAcceptedOrder();

    expect(mocks.routeParams.id).toBe("condition-yesno");
    expect(mocks.walletState.activeMintUrl).toBe("https://mint.example");
    expect(activeBrowserWalletScopeId()).toBe(
      browserWalletScopeIdFromMnemonic(mocks.walletState.mnemonic),
    );

    render(<MarketDetailPage />);

    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getByTestId("trade-tab-sell"));
    await waitFor(() => expect(mocks.readCanonicalSellHoldings).toHaveBeenCalled());
    await waitFor(() => expect(screen.getAllByTestId("trade-outcome-yes")[0]).toBeEnabled());
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
      target: { value: "1" },
    });
    await waitFor(() =>
      expect(screen.getByTestId("fok-preview-ready")).toHaveAttribute(
        "data-worst-price-numerator",
        "500",
      ),
    );
    await waitFor(() => expect(screen.getByTestId("trade-confirm")).toBeEnabled());
    fireEvent.click(screen.getByTestId("trade-confirm"));

    await waitFor(() => expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1));
    expect(submitBrowserCtfRangeOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        ticket: expect.objectContaining({
          request: expect.objectContaining({
            side: "Sell",
            tokenSide: "Outcome",
            price: 500,
            minQuotePaymentSubunits: 1_000,
            maxQuotePaymentSubunits: null,
          }),
        }),
      }),
    );
  });

  it.each([
    {
      name: "regular fee cash is available",
      scenarioId: "1",
      heldShareSubunits: [1_000],
      regularCashSubunits: [4],
      maxOutputs: 256,
      refusal: null,
    },
    {
      name: "regular fee cash is absent",
      scenarioId: "2",
      heldShareSubunits: [1_000],
      regularCashSubunits: [],
      maxOutputs: 256,
      refusal:
        "The wallet needs ordinary sats to pay the mint fee. Add sats to the wallet and try again.",
    },
    {
      name: "the held share is missing from custody",
      scenarioId: "3",
      heldShareSubunits: [],
      regularCashSubunits: [4],
      maxOutputs: 256,
      refusal: "Insufficient outcome tokens",
    },
    {
      // 6 authorization outputs plus 1 regular change output exceed 6.
      name: "fee cash is present but the mint output bound is too small",
      scenarioId: "4",
      heldShareSubunits: [1_000],
      regularCashSubunits: [2],
      maxOutputs: 6,
      refusal:
        "This order needs more wallet proofs than the mint accepts in one request. Try a smaller amount.",
    },
  ])(
    "previews an exact one-share 100% Sell when $name",
    async ({ scenarioId, heldShareSubunits, regularCashSubunits, maxOutputs, refusal }) => {
      const conditionId = `e${scenarioId}`.padEnd(64, "0");
      const mintUrl = `https://phase6-full-exit-${scenarioId}.example`;
      await configureRealRangeFeePreview({ conditionId, mintUrl, maxOutputs });
      mocks.sellHoldingsByOutcomeSet.set("Yes", {
        selectableSubunits: 1_000,
        reservedSubunits: 0,
      });
      const offeredKeysetId = `01${"22".repeat(32)}`;
      const regularKeysetId = `01${"11".repeat(32)}`;
      mocks.readRangeProofs
        .mockReset()
        .mockImplementation(async (_mintUrl: string, request: { keysetId: string }) =>
          rangeProofs(
            request.keysetId,
            request.keysetId === offeredKeysetId ? heldShareSubunits : regularCashSubunits,
          ),
        );
      const observedFeeFacts = observeRealRangeFeePreview();

      render(<MarketDetailPage />);
      await screen.findByRole("heading", { name: "Will it happen?" });
      fireEvent.click(screen.getByTestId("trade-tab-sell"));
      await waitFor(() => expect(mocks.readCanonicalSellHoldings).toHaveBeenCalled());
      fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
      fireEvent.click(screen.getByTestId("trade-sell-percentage-100"));

      const amountInput = screen.getByTestId("trade-amount-input") as HTMLInputElement;
      await waitFor(() => expect(amountInput.value).toBe("1"));
      await waitFor(() =>
        expect(mocks.previewFokOrder.mock.calls.at(-1)?.[0]).toEqual(
          expect.objectContaining({
            marketId: `${conditionId}-Yes`,
            side: "Sell",
            tokenSide: "Outcome",
            faceAmountSubunits: 1_000,
          }),
        ),
      );
      await waitFor(() =>
        expect(mocks.readRangeProofs).toHaveBeenCalledWith(
          mintUrl,
          expect.objectContaining({ keysetId: regularKeysetId, asset: { kind: "regular" } }),
        ),
      );

      if (refusal === null) {
        await waitFor(() => expect(screen.getByTestId("trade-confirm")).toBeEnabled());
        expect(observedFeeFacts.at(-1)).toEqual({
          settlementInputFeeSubunits: "1",
          sourcePreparationFeeSubunits: "1",
          consolidationFeeSubunits: "0",
          settlementAsset: { kind: "regular", unit: "msat" },
          sourcePreparationAsset: { kind: "regular", unit: "msat" },
          consolidationAsset: {
            kind: "conditional",
            unit: "msat",
            conditionId,
            outcomeCollection: "Yes",
          },
          sourceMode: "mixed-source-ctf-convert",
        });
        expect(getFeeBreakdownRow("trade-mint-fee")).toHaveTextContent("0.002 sats");
        expect(screen.queryByTestId("trade-feasibility-status")).not.toBeInTheDocument();
      } else {
        expect(await screen.findByTestId("trade-feasibility-status")).toHaveTextContent(refusal);
        expect(screen.getByTestId("trade-confirm")).toBeDisabled();
        expect(observedFeeFacts).toEqual([]);
      }

      expect(amountInput.value).toBe("1");
      expect(submitBrowserCtfRangeOrder).not.toHaveBeenCalled();
    },
  );

  it("does not let a stale 100% Sell fee response enable the 50% Sell", async () => {
    const conditionId = "e3".repeat(32);
    const mintUrl = "https://phase6-full-exit-stale.example";
    await configureRealRangeFeePreview({ conditionId, mintUrl });
    mocks.sellHoldingsByOutcomeSet.set("Yes", {
      selectableSubunits: 2_000,
      reservedSubunits: 0,
    });
    const offeredKeysetId = `01${"22".repeat(32)}`;
    const heldShares = rangeProofs(offeredKeysetId, [2_000]);
    const pendingReads: Array<() => void> = [];
    mocks.readRangeProofs
      .mockReset()
      .mockImplementation(async (_mintUrl: string, request: { keysetId: string }) => {
        const proofs =
          request.keysetId === offeredKeysetId ? heldShares : rangeProofs(request.keysetId, [4]);
        if (request.keysetId !== offeredKeysetId) return proofs;
        return new Promise((resolve) => pendingReads.push(() => resolve(proofs)));
      });
    const observedFeeFacts = observeRealRangeFeePreview();

    render(<MarketDetailPage />);
    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getByTestId("trade-tab-sell"));
    await waitFor(() => expect(mocks.readCanonicalSellHoldings).toHaveBeenCalled());
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.click(screen.getByTestId("trade-sell-percentage-100"));
    const amountInput = screen.getByTestId("trade-amount-input") as HTMLInputElement;
    await waitFor(() => expect(amountInput.value).toBe("2"));
    await waitFor(() => expect(pendingReads).toHaveLength(1));

    fireEvent.click(screen.getByTestId("trade-sell-percentage-50"));
    await waitFor(() => expect(amountInput.value).toBe("1"));
    await waitFor(() => expect(pendingReads).toHaveLength(2));

    await act(async () => {
      pendingReads[0]!();
      const index = vi
        .mocked(previewBrowserCtfRangeOrderFees)
        .mock.calls.findIndex(([input]) => input.ticket.request.amountSubunits === 2_000);
      expect(index).toBeGreaterThanOrEqual(0);
      await vi.mocked(previewBrowserCtfRangeOrderFees).mock.results[index]!.value;
    });
    await waitFor(() => expect(observedFeeFacts).toHaveLength(1));
    expect(screen.getByTestId("trade-confirm")).toBeDisabled();
    expect(screen.queryByTestId("trade-mint-fee")).not.toBeInTheDocument();

    await act(async () => {
      pendingReads[1]!();
      const index = vi
        .mocked(previewBrowserCtfRangeOrderFees)
        .mock.calls.findIndex(([input]) => input.ticket.request.amountSubunits === 1_000);
      expect(index).toBeGreaterThanOrEqual(0);
      await vi.mocked(previewBrowserCtfRangeOrderFees).mock.results[index]!.value;
    });
    await waitFor(() => expect(screen.getByTestId("trade-confirm")).toBeEnabled());
    expect(previewBrowserCtfRangeOrderFees).toHaveBeenLastCalledWith(
      expect.objectContaining({
        ticket: expect.objectContaining({
          request: expect.objectContaining({ side: "Sell", amountSubunits: 1_000 }),
        }),
      }),
    );
    expect(amountInput.value).toBe("1");
    expect(submitBrowserCtfRangeOrder).not.toHaveBeenCalled();
  });

  function selectableRegularProof(scopeId: string, mintUrl: string) {
    const proofMaterial = createDurableCustodyProofMaterialRecord({
      scopeId,
      normalizedMint: mintUrl,
      unit: "msat",
      proof: {
        id: `01${"11".repeat(32)}`,
        amount: Amount.from(1_000),
        secret: "inventory-wake-proof",
        C: `02${"22".repeat(32)}`,
        dleq: null,
        p2pkE: null,
        witness: null,
      },
    });
    return decodeBrowserCustodyProofRow({
      scopeId,
      normalizedMint: mintUrl,
      unit: "msat",
      assetKind: "regular",
      conditionId: null,
      outcomeCollection: null,
      baseAsset: "sat",
      ...proofMaterial,
      proofBody: new Uint8Array(proofMaterial.proofBody),
      revision: 0,
      selectability: "selectable",
      reservationOperationId: null,
      receivedAtMs: 1,
    });
  }

  it("refreshes exact fee preview when selectable inventory arrives without amount edits", async () => {
    mocks.walletState.setupComplete = true;
    const mintUrl = "https://inventory-wake.example";
    mocks.walletState.activeMintUrl = mintUrl;
    mocks.settingsState.nostrSignerMode = "nsec";
    vi.mocked(previewBrowserCtfRangeOrderFees)
      .mockResolvedValueOnce(rangeFeeFacts("0"))
      .mockResolvedValue(rangeFeeFacts("1500"));
    vi.mocked(fetchMarketDetail).mockResolvedValue(fundedSatYesNoMarket({ state: "open" }));
    vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
      marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
    );
    const scopeId = browserWalletScopeIdFromMnemonic(mocks.walletState.mnemonic)!;
    const proof = selectableRegularProof(scopeId, mintUrl);
    await db.custodyProofs.delete([scopeId, proof.proofId]);
    const rendered = render(<MarketDetailPage />);
    try {
      await screen.findByRole("heading", { name: "Will it happen?" });
      fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
      const amountInput = screen.getByTestId("trade-amount-input");
      fireEvent.change(amountInput, { target: { value: "1" } });
      await waitFor(() => expect(screen.getByTestId("trade-confirm")).toBeEnabled());
      await waitFor(() =>
        expect(getFeeBreakdownRow("trade-mint-fee")).toHaveTextContent("0.001 sats"),
      );
      const callsBeforeReceive = vi.mocked(previewBrowserCtfRangeOrderFees).mock.calls.length;

      await act(async () => {
        await db.custodyProofs.add(proof);
      });

      await waitFor(() =>
        expect(vi.mocked(previewBrowserCtfRangeOrderFees).mock.calls.length).toBeGreaterThan(
          callsBeforeReceive,
        ),
      );
      await waitFor(() =>
        expect(getFeeBreakdownRow("trade-mint-fee")).toHaveTextContent("1.501 sats"),
      );
      expect(amountInput).toHaveValue(1);
      expect(previewBrowserCtfRangeOrderFees).toHaveBeenLastCalledWith(
        expect.objectContaining({ mintUrl }),
      );
      expect(submitBrowserCtfRangeOrder).not.toHaveBeenCalled();
    } finally {
      rendered.unmount();
      await db.custodyProofs.delete([scopeId, proof.proofId]);
    }
  });

  it("invalidates fee consent when a new signer receives the same trade terms", async () => {
    mocks.walletState.setupComplete = true;
    mocks.walletState.activeMintUrl = "https://mint.example";
    mocks.settingsState.nostrSignerMode = "nsec";
    let resolveNewFees!: (fees: ReturnType<typeof rangeFeeFacts>) => void;
    const newFees = new Promise<ReturnType<typeof rangeFeeFacts>>((resolve) => {
      resolveNewFees = resolve;
    });
    vi.mocked(previewBrowserCtfRangeOrderFees)
      .mockResolvedValueOnce(rangeFeeFacts("0"))
      .mockReturnValue(newFees);
    vi.mocked(fetchMarketDetail).mockResolvedValue(fundedSatYesNoMarket({ state: "open" }));
    vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
      marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
    );
    const rendered = render(<MarketDetailPage />);
    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getByTestId("trade-amount-input"), { target: { value: "1" } });
    await waitFor(() => expect(screen.getByTestId("trade-confirm")).toBeEnabled());

    mocks.settingsState.nostrProfile = { pubkey: "b".repeat(64) };
    rendered.rerender(<MarketDetailPage />);
    await waitFor(() => expect(previewBrowserCtfRangeOrderFees).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId("trade-mint-fee")).not.toBeInTheDocument();
    expect(screen.getByTestId("trade-confirm")).toBeDisabled();
    await act(async () => resolveNewFees(rangeFeeFacts("1500")));
    await waitFor(() =>
      expect(getFeeBreakdownRow("trade-mint-fee")).toHaveTextContent("1.501 sats"),
    );
    await waitFor(() => expect(screen.getByTestId("trade-confirm")).toBeEnabled());
    expect(submitBrowserCtfRangeOrder).not.toHaveBeenCalled();
  });

  it("offers the halted earlier sell's retry when a second sell is refused", async () => {
    mocks.walletState.setupComplete = true;
    mocks.walletState.activeMintUrl = "https://mint.example";
    mocks.settingsState.nostrSignerMode = "nsec";
    vi.mocked(previewBrowserCtfRangeOrderFees).mockResolvedValue(rangeFeeFacts("0"));
    vi.mocked(fetchMarketDetail).mockResolvedValue(fundedSatYesNoMarket({ state: "open" }));
    vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
      marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
    );
    mockAcceptedOrder();
    vi.mocked(submitBrowserCtfRangeOrder).mockRejectedValueOnce(
      new BrowserCtfRangeOrderError(
        "source-preparation-pending",
        "An earlier sell in this market is still preparing its funds. Wait until it finishes.",
        null,
        { retry: { scopeId: "scope-earlier", operationId: "range-earlier" } },
      ),
    );

    render(<MarketDetailPage />);

    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
      target: { value: "1" },
    });
    await waitFor(() => expect(screen.getAllByTestId("trade-confirm")[0]).toBeEnabled());
    fireEvent.click(screen.getAllByTestId("trade-confirm")[0]);
    const status = await screen.findByTestId("trade-submit-status");
    await waitFor(() =>
      expect(status).toHaveTextContent("An earlier sell in this market is still preparing"),
    );
    fireEvent.click(within(status).getByRole("button", { name: "Retry" }));

    expect(mocks.retryRangeRecovery).toHaveBeenCalledWith({
      scopeId: "scope-earlier",
      operationId: "range-earlier",
    });
  });

  it("refreshes fee facts after a stale-fee submission refusal before requiring confirmation", async () => {
    mocks.walletState.setupComplete = true;
    mocks.walletState.activeMintUrl = "https://mint.example";
    mocks.settingsState.nostrSignerMode = "nsec";
    const feeFactsF0 = { ...rangeFeeFacts("0"), sourcePreparationFeeSubunits: "2" };
    const feeFactsF1 = rangeFeeFacts("1500");
    let resolveFeeFactsF1!: (feeFacts: typeof feeFactsF1) => void;
    const feeFactsF1Promise = new Promise<typeof feeFactsF1>((resolve) => {
      resolveFeeFactsF1 = resolve;
    });
    let feeFactsChanged = false;
    vi.mocked(previewBrowserCtfRangeOrderFees).mockImplementation(() =>
      feeFactsChanged ? feeFactsF1Promise : Promise.resolve(feeFactsF0),
    );
    const market = fundedSatYesNoMarket({ state: "open" });
    vi.mocked(fetchMarketDetail).mockResolvedValue(market);
    vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
      marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
    );
    mockAcceptedOrder();
    vi.mocked(submitBrowserCtfRangeOrder).mockImplementationOnce(async () => {
      feeFactsChanged = true;
      throw new BrowserCtfRangeOrderError(
        "source-preparation-failed",
        "The mint fees changed. No order was placed. Check the new cost and confirm again.",
      );
    });

    render(<MarketDetailPage />);

    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
      target: { value: "1" },
    });
    await waitFor(() =>
      expect(getFeeBreakdownRow("trade-mint-fee")).toHaveTextContent("0.003 sats"),
    );
    await waitFor(() => expect(screen.getAllByTestId("trade-confirm")[0]).toBeEnabled());

    fireEvent.click(screen.getAllByTestId("trade-confirm")[0]);
    await waitFor(() =>
      expect(screen.getByTestId("trade-submit-status")).toHaveTextContent(
        "The mint fees changed. No order was placed. Check the new cost and confirm again.",
      ),
    );
    expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByTestId("trade-mint-fee")).not.toBeInTheDocument());
    expect(screen.getAllByTestId("trade-confirm")[0]).toBeDisabled();
    expect(screen.getByTestId("trade-attempt-fees")).toHaveTextContent(
      "Mint fees can apply even without a trade.",
    );
    expect(getFeeBreakdownRow("trade-attempt-mint-fee")).toHaveTextContent("0.003 sats");

    await act(async () => {
      resolveFeeFactsF1(feeFactsF1);
    });
    await waitFor(() =>
      expect(getFeeBreakdownRow("trade-mint-fee")).toHaveTextContent("1.501 sats"),
    );
    expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1);
    expect(getFeeBreakdownRow("trade-attempt-mint-fee")).toHaveTextContent("0.003 sats");
    await waitFor(() => expect(screen.getAllByTestId("trade-confirm")[0]).toBeEnabled());
    fireEvent.click(screen.getAllByTestId("trade-confirm")[0]);

    await waitFor(() => expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(2));
    expect(submitBrowserCtfRangeOrder).toHaveBeenLastCalledWith(
      expect.objectContaining({ consentedFeeFacts: feeFactsF1 }),
    );
    await waitFor(() => expect(screen.queryByTestId("trade-attempt-fees")).not.toBeInTheDocument());
  });

  it.each([
    {
      side: "Buy",
      accepted: 400,
      worse: 500,
      bound: { maxQuotePaymentSubunits: 400, minQuotePaymentSubunits: null },
    },
    {
      side: "Sell",
      accepted: 400,
      worse: 300,
      bound: { maxQuotePaymentSubunits: null, minQuotePaymentSubunits: 400 },
    },
  ] as const)(
    "requires refresh and new confirmation after worse $side aggregate with the same worst price",
    async ({ side, accepted, worse, bound }) => {
      mocks.walletState.setupComplete = true;
      mocks.walletState.activeMintUrl = "https://mint.example";
      mocks.settingsState.nostrSignerMode = "nsec";
      mocks.previewFokOrder.mockResolvedValue({
        ...fillablePreview(),
        quotePaymentSubunits: accepted,
      });
      vi.mocked(fetchMarketDetail).mockResolvedValue(fundedSatYesNoMarket({ state: "open" }));
      vi.mocked(fetchOrderBook).mockResolvedValue(book(400));
      mockAcceptedOrder();
      render(<MarketDetailPage />);
      await screen.findByRole("heading", { name: "Will it happen?" });
      if (side === "Sell") fireEvent.click(screen.getByTestId("trade-tab-sell"));
      await waitFor(() => expect(screen.getByTestId("trade-outcome-yes")).toBeEnabled());
      fireEvent.click(screen.getByTestId("trade-outcome-yes"));
      fireEvent.change(screen.getByTestId("trade-amount-input"), { target: { value: "1" } });
      await waitFor(() => expect(screen.getByTestId("trade-confirm")).toBeEnabled());
      expect(previewBrowserCtfRangeOrderFees).toHaveBeenLastCalledWith(
        expect.objectContaining({
          ticket: expect.objectContaining({ request: expect.objectContaining(bound) }),
        }),
      );
      mocks.previewFokOrder.mockResolvedValue({
        ...fillablePreview(),
        quotePaymentSubunits: worse,
      });
      fireEvent.click(screen.getByTestId("trade-confirm"));
      await waitFor(() =>
        expect(screen.getByTestId("trade-submit-status")).toHaveTextContent(
          en.trade.numericRefusal.moved,
        ),
      );
      expect(submitBrowserCtfRangeOrder).not.toHaveBeenCalled();
      fireEvent.click(await screen.findByTestId("fok-preview-refresh"));
      await waitFor(() =>
        expect(screen.getByTestId("trade-quote-payment")).toHaveAttribute(
          "data-quote-payment-subunits",
          String(worse),
        ),
      );
      await waitFor(() => expect(screen.getByTestId("trade-confirm")).toBeEnabled());
      expect(submitBrowserCtfRangeOrder).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId("trade-confirm"));
      await waitFor(() => expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1));
      expect(submitBrowserCtfRangeOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          ticket: expect.objectContaining({
            request: expect.objectContaining({
              price: 500,
              maxQuotePaymentSubunits: side === "Buy" ? worse : null,
              minQuotePaymentSubunits: side === "Sell" ? worse : null,
            }),
          }),
        }),
      );
    },
  );

  it("refuses submission when the final FOK preview becomes nonfillable", async () => {
    mocks.walletState.setupComplete = true;
    mocks.walletState.activeMintUrl = "https://mint.example";
    mocks.settingsState.nostrSignerMode = "nsec";
    const market = fundedSatYesNoMarket({ state: "open" });
    vi.mocked(fetchMarketDetail).mockResolvedValue(market);
    vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
      marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
    );
    mockAcceptedOrder();

    render(<MarketDetailPage />);

    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
      target: { value: "1" },
    });
    await screen.findByTestId("fok-preview-ready");
    await waitFor(() => expect(screen.getAllByTestId("trade-confirm")[0]).toBeEnabled());

    mocks.previewFokOrder.mockResolvedValue(nonfillablePreview());
    fireEvent.click(screen.getAllByTestId("trade-confirm")[0]);

    await waitFor(() =>
      expect(screen.getByTestId("trade-submit-status")).toHaveTextContent(
        "The price moved before your order. Check the new price and try again.",
      ),
    );
    expect(submitBrowserCtfRangeOrder).not.toHaveBeenCalled();
  });

  it.each(["yes", "no"])(
    "reads only Bob's public book for categorical %s preflight",
    async (side) => {
      mocks.walletState.setupComplete = true;
      mocks.walletState.activeMintUrl = "https://mint.example";
      mocks.settingsState.nostrSignerMode = "nsec";
      const market = categoricalMarket();
      mocks.routeParams.id = market.id;
      vi.mocked(fetchMarketDetail).mockResolvedValue(market);
      vi.mocked(fetchOrderBook).mockResolvedValue(askBook(400));
      mockAcceptedOrder();
      render(<MarketDetailPage />);
      fireEvent.click(await screen.findByTestId(`buy-${side}-Bob`));
      fireEvent.change(screen.getByTestId("trade-amount-input"), { target: { value: "1" } });
      await screen.findByTestId("fok-preview-ready");
      await waitFor(() => expect(screen.getByTestId("trade-confirm")).toBeEnabled());
      fireEvent.click(screen.getByTestId("trade-confirm"));
      await waitFor(() => expect(submitBrowserCtfRangeOrder).toHaveBeenCalledOnce());
      const reads = vi
        .mocked(fetchOrderBook)
        .mock.calls.filter(([, , options]) => options?.retryRefreshing === false);
      expect(reads.map(([id]) => id)).toEqual(["condition-1-Bob"]);
    },
  );

  it("does not wait for a refreshing order book before submission", async () => {
    mocks.walletState.setupComplete = true;
    mocks.walletState.activeMintUrl = "https://mint.example";
    mocks.settingsState.nostrSignerMode = "nsec";
    const market = fundedSatYesNoMarket({ state: "open" });
    vi.mocked(fetchMarketDetail).mockResolvedValue(market);
    vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
      marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
    );
    mockAcceptedOrder();

    render(<MarketDetailPage />);

    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
      target: { value: "1" },
    });
    await screen.findByTestId("fok-preview-ready");
    await waitFor(() => expect(screen.getAllByTestId("trade-confirm")[0]).toBeEnabled());

    // After a fill the book answers "refreshing" until the bot quotes again.
    vi.mocked(fetchOrderBook).mockClear();
    vi.mocked(fetchOrderBook).mockRejectedValue(new Error("order-quotes-refreshing"));
    fireEvent.click(screen.getAllByTestId("trade-confirm")[0]);

    await waitFor(() => expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1));
    // The submit refresh reads each book once, without the refreshing retry.
    const submitReads = vi
      .mocked(fetchOrderBook)
      .mock.calls.filter(([, , options]) => options?.retryRefreshing === false);
    expect(submitReads.map(([marketId]) => marketId).sort()).toEqual([
      "condition-yesno-No",
      "condition-yesno-Yes",
    ]);
  });

  it("opens the trade top-up overlay from the page-level buy top-up button", async () => {
    mocks.walletState.setupComplete = true;
    mocks.walletState.activeMintUrl = "https://mint.example";
    mocks.settingsState.nostrSignerMode = "nsec";
    vi.mocked(previewBrowserCtfRangeOrderFees).mockRejectedValueOnce(insufficientExactFundsError());
    mocks.previewFokOrder.mockResolvedValue({
      ...fillablePreview(),
      averagePrice: 400,
      worstPrice: 400,
      currentLatestTradePrice: 400,
      projectedFinalPrice: 400,
    });
    vi.mocked(fetchMarketDetail).mockResolvedValue(yesNoMarket({ state: "open" }));
    vi.mocked(fetchOrderBook).mockResolvedValue(askBook(400));

    render(<MarketDetailPage />);

    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
      target: { value: "1" },
    });

    await screen.findAllByRole("button", { name: /Top up .+ wallet/i });
    const panelTopUpButton = screen
      .getAllByTestId("trade-confirm")
      .find((button) => /Top up .+ wallet/i.test(button.textContent ?? ""));
    expect(panelTopUpButton).toBeDefined();
    fireEvent.click(panelTopUpButton!);

    expect(await screen.findByRole("heading", { name: "Top Up Wallet" })).toBeInTheDocument();
    expect(screen.getByTestId("top-up-amount-input")).toBeInTheDocument();
    expect(mocks.topUpOverlayProps).toEqual({ deficit: 0, baseAsset: "sat", proofUnit: undefined });
  });

  it("keeps the captured bound when a better preview arrives during top-up", async () => {
    mocks.walletState.setupComplete = true;
    mocks.walletState.activeMintUrl = "https://mint.example";
    mocks.settingsState.nostrSignerMode = "nsec";
    // Funds remain unavailable until this test completes the top-up.
    vi.mocked(previewBrowserCtfRangeOrderFees).mockRejectedValue(insufficientExactFundsError());
    mocks.previewFokOrder.mockResolvedValue({
      ...fillablePreview(),
      averagePrice: 400,
      worstPrice: 400,
      currentLatestTradePrice: 400,
      projectedFinalPrice: 400,
    });
    const market = fundedSatYesNoMarket({ state: "open" });
    vi.mocked(fetchMarketDetail).mockResolvedValue(market);
    vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
      marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
    );
    mockAcceptedOrder();

    render(<MarketDetailPage />);

    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
      target: { value: "1" },
    });

    await waitFor(() =>
      expect(screen.getByTestId("fok-preview-ready")).toHaveAttribute(
        "data-worst-price-numerator",
        "400",
      ),
    );
    await waitFor(() =>
      expect(screen.getByTestId("trade-confirm")).toHaveTextContent("Top up sats wallet"),
    );
    fireEvent.click(screen.getByTestId("trade-confirm"));
    await screen.findByTestId("top-up-success");

    mocks.previewFokOrder.mockResolvedValue({
      ...fillablePreview(),
      averagePrice: 250,
      worstPrice: 250,
      currentLatestTradePrice: 250,
      projectedFinalPrice: 250,
    });
    await waitFor(() => expect(mocks.orderBookHandlers.has("condition-yesno-Yes")).toBe(true));
    await act(async () => {
      mocks.orderBookHandlers.get("condition-yesno-Yes")?.({
        marketId: "condition-yesno-Yes",
        bids: [],
        asks: [{ price: 250, amount: 100 }],
        spread: null,
      });
    });
    await waitFor(() =>
      expect(screen.getByTestId("fok-preview-ready")).toHaveAttribute(
        "data-worst-price-numerator",
        "250",
      ),
    );

    const previewCallsBeforeTopUp = mocks.previewFokOrder.mock.calls.length;
    vi.mocked(previewBrowserCtfRangeOrderFees).mockResolvedValue(rangeFeeFacts());
    fireEvent.click(screen.getByTestId("top-up-success"));
    await waitFor(() =>
      expect(screen.getByTestId("trade-submit-status")).toHaveTextContent(en.trade.feesChanged),
    );
    expect(
      mocks.previewFokOrder.mock.calls.slice(previewCallsBeforeTopUp).map(([request]) => request),
    ).toContainEqual(expect.objectContaining({ price: 400 }));
    expect(submitBrowserCtfRangeOrder).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.getByTestId("fok-preview-ready")).toHaveAttribute(
        "data-worst-price-numerator",
        "250",
      ),
    );
    await waitFor(() => expect(screen.getByTestId("trade-confirm")).toBeEnabled());
    fireEvent.click(screen.getByTestId("trade-confirm"));

    await waitFor(() => expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1));
    expect(submitBrowserCtfRangeOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        ticket: expect.objectContaining({
          request: expect.objectContaining({
            price: 250,
            maxQuotePaymentSubunits: 1_000,
            minQuotePaymentSubunits: null,
          }),
        }),
      }),
    );
  });

  it("keeps captured consent while discovery refreshes during top-up", async () => {
    mocks.walletState.setupComplete = true;
    mocks.walletState.activeMintUrl = "https://mint.example";
    mocks.settingsState.nostrSignerMode = "nsec";
    vi.mocked(previewBrowserCtfRangeOrderFees)
      .mockRejectedValueOnce(insufficientExactFundsError())
      .mockRejectedValueOnce(insufficientExactFundsError());
    mocks.previewFokOrder.mockResolvedValue({
      ...fillablePreview(),
      averagePrice: 400,
      worstPrice: 400,
      currentLatestTradePrice: 400,
      projectedFinalPrice: 400,
    });
    const market = fundedSatYesNoMarket({ state: "open" });
    vi.mocked(fetchMarketDetail).mockResolvedValue(market);
    vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
      marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
    );
    mockAcceptedOrder();

    render(<MarketDetailPage />);

    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
      target: { value: "1" },
    });
    await waitFor(() =>
      expect(screen.getByTestId("fok-preview-ready")).toHaveAttribute(
        "data-worst-price-numerator",
        "400",
      ),
    );
    await waitFor(() =>
      expect(screen.getByTestId("trade-confirm")).toHaveTextContent("Top up sats wallet"),
    );
    fireEvent.click(screen.getByTestId("trade-confirm"));
    await screen.findByTestId("top-up-success");
    mocks.previewFokOrderCapacity.mockImplementation((request: PreviewFokOrderCapacityRequest) =>
      Promise.resolve(capacityPreview(request, 500)),
    );
    mocks.previewFokOrder.mockResolvedValue({
      ...fillablePreview(),
      averagePrice: 250,
      worstPrice: 250,
      currentLatestTradePrice: 250,
      projectedFinalPrice: 250,
    });
    await waitFor(() => expect(mocks.orderBookHandlers.has("condition-yesno-Yes")).toBe(true));
    await act(async () => {
      mocks.orderBookHandlers.get("condition-yesno-Yes")?.({
        marketId: "condition-yesno-Yes",
        bids: [],
        asks: [{ price: 250, amount: 100 }],
        spread: null,
      });
    });
    await waitFor(() =>
      expect(screen.getByTestId("fok-preview-ready")).toHaveAttribute(
        "data-worst-price-numerator",
        "250",
      ),
    );
    await waitFor(() =>
      expect(screen.getByTestId("trade-confirm")).toHaveTextContent("Top up sats wallet"),
    );

    fireEvent.click(screen.getByTestId("top-up-success"));
    await waitFor(() =>
      expect(screen.getByTestId("trade-submit-status")).toHaveTextContent(en.trade.feesChanged),
    );
    expect(mocks.previewFokOrder.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({ price: 400 }),
    );
    expect(submitBrowserCtfRangeOrder).not.toHaveBeenCalled();
  });

  async function renderTradeDraft() {
    vi.mocked(fetchMarketDetail).mockResolvedValue(yesNoMarket({ state: "open" }));
    vi.mocked(fetchOrderBook).mockResolvedValue(askBook(400));
    const view = render(<MarketDetailPage />);

    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
      target: { value: "1" },
    });
    await screen.findByTestId("fok-preview-ready");
    return view;
  }

  it("disables trading without opening the dialog while the extension connects", async () => {
    storeBrowserAccount({ mode: "nip07" });
    mocks.settingsState.nostrSignerMode = "nip07";
    mocks.settingsState.signerConnectionStatus = "connecting";
    await renderTradeDraft();
    const button = screen.getByRole("button", { name: "Connecting to Nostr…" });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(useLoginDialogStore.getState().isOpen).toBe(false);
  });

  it("keeps the preview on the first extension connection", async () => {
    storeBrowserAccount({ mode: "nip07" });
    mocks.settingsState.nostrSignerMode = "nip07";
    mocks.settingsState.signerConnectionStatus = "connecting";
    const view = await renderTradeDraft();
    mocks.settingsState.signerConnectionStatus = "connected";
    mocks.signerRevision++;
    view.rerender(<MarketDetailPage />);
    await screen.findByTestId("fok-preview-ready");
    expect(screen.queryByTestId("trade-submit-status")).not.toBeInTheDocument();
  });

  it("invalidates consent when the ready public key changes", async () => {
    storeBrowserAccount({ mode: "nip07" });
    mocks.settingsState.nostrSignerMode = "nip07";
    const view = await renderTradeDraft();
    const pairedPubkey = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
    storeBrowserAccount({ mode: "nip07", pairedPubkey });
    mocks.walletState.pairedPubkey = mocks.settingsState.signerPublicKey = pairedPubkey;
    view.rerender(<MarketDetailPage />);
    expect(screen.queryByTestId("trade-submit-status")).not.toBeInTheDocument();
    expect(screen.queryByTestId("fok-preview-ready")).not.toBeInTheDocument();
  });

  it("reprices when the extension connects after the dialog closed", async () => {
    storeBrowserAccount({ mode: "nip07" });
    mocks.settingsState.nostrSignerMode = "nip07";
    mocks.settingsState.signerConnectionStatus = "disconnected";
    const view = await renderTradeDraft();
    fireEvent.click(screen.getByTestId("trade-confirm"));
    expect(useLoginDialogStore.getState().isOpen).toBe(true);
    mocks.settingsState.signerConnectionStatus = "connecting";
    act(() => useLoginDialogStore.getState().closeLogin());
    view.rerender(<MarketDetailPage />);
    mocks.settingsState.signerConnectionStatus = "connected";
    mocks.signerRevision++;
    view.rerender(<MarketDetailPage />);
    expect(screen.queryByTestId("trade-submit-status")).not.toBeInTheDocument();
    expect(submitBrowserCtfRangeOrder).not.toHaveBeenCalled();
  });

  it.each(incompleteAccounts)("reprices after %s without trading", async (screenName, device) => {
    storeBrowserAccount(device);
    mocks.walletState.setupComplete = true;
    mocks.walletState.pairedPubkey = screenName === "Reconnect" ? accountKey : null;
    mocks.settingsState.nostrSignerMode = "nsec";
    mocks.settingsState.signerConnectionStatus =
      screenName === "Reconnect" ? "disconnected" : "connected";
    const view = await renderTradeDraft();
    const callsBefore = mocks.previewFokOrder.mock.calls.length;
    fireEvent.click(screen.getByTestId("trade-confirm"));
    expect(useLoginDialogStore.getState().isOpen).toBe(true);
    storeBrowserAccount({});
    mocks.walletState.pairedPubkey = accountKey;
    mocks.settingsState.signerConnectionStatus = "connected";
    act(() => useLoginDialogStore.getState().closeLogin());
    view.rerender(<MarketDetailPage />);
    expect(screen.getByTestId("trade-confirm")).toBeDisabled();
    expect(screen.queryByTestId("fok-preview-ready")).not.toBeInTheDocument();
    await screen.findByTestId("fok-preview-ready");
    expect(mocks.previewFokOrder.mock.calls.length).toBeGreaterThan(callsBefore);
    expect(screen.queryByRole("dialog", { name: "Log in" })).not.toBeInTheDocument();
    expect(screen.getAllByTestId("trade-amount-input")[0]).toHaveValue(1);
    expect(screen.queryByTestId("trade-submit-status")).not.toBeInTheDocument();
    expect(submitBrowserCtfRangeOrder).not.toHaveBeenCalled();
  });

  it.each([
    { kind: "signer", flushEffects: true },
    { kind: "signer", flushEffects: false },
    { kind: "wallet", flushEffects: false },
    { kind: "signer-revision", flushEffects: false },
    { kind: "unmount", flushEffects: false },
  ])(
    "abandons deferred fee preview after $kind change (effects flushed: $flushEffects)",
    async ({ kind, flushEffects }) => {
      mocks.walletState.setupComplete = true;
      mocks.walletState.activeMintUrl = "https://mint.example";
      mocks.settingsState.nostrSignerMode = "nsec";
      let resolveFeePreview!: (fees: ReturnType<typeof rangeFeeFacts>) => void;
      const deferredFeePreview = new Promise<ReturnType<typeof rangeFeeFacts>>((resolve) => {
        resolveFeePreview = resolve;
      });
      vi.mocked(previewBrowserCtfRangeOrderFees)
        .mockRejectedValueOnce(insufficientExactFundsError())
        .mockReturnValueOnce(deferredFeePreview);
      const market = fundedSatYesNoMarket({ state: "open" });
      vi.mocked(fetchMarketDetail).mockResolvedValue(market);
      vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
        marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
      );
      mockAcceptedOrder();

      const rendered = render(<MarketDetailPage />);
      await screen.findByRole("heading", { name: "Will it happen?" });
      fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
      fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
        target: { value: "1" },
      });
      const confirm = screen.getAllByTestId("trade-confirm")[0];
      await waitFor(() => expect(confirm).toHaveTextContent("Top up sats wallet"));
      fireEvent.click(confirm);
      await screen.findByTestId("top-up-success");
      fireEvent.click(screen.getByTestId("top-up-success"));
      await waitFor(() => expect(previewBrowserCtfRangeOrderFees).toHaveBeenCalledTimes(2));

      if (kind === "wallet") mocks.walletScopeId = "wallet-profile-b";
      else if (kind === "signer-revision") mocks.signerRevision += 1;
      else if (kind === "unmount") rendered.unmount();
      else {
        mocks.settingsState.nostrSignerMode = "nip07";
        mocks.settingsState.nostrProfile = { pubkey: "b".repeat(64) };
      }
      if (flushEffects) rendered.rerender(<MarketDetailPage />);
      await act(async () => {
        resolveFeePreview(rangeFeeFacts());
      });

      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(submitBrowserCtfRangeOrder).not.toHaveBeenCalled();
    },
  );

  it("requires explicit fee confirmation after collateral top-up before submission", async () => {
    mocks.walletState.setupComplete = true;
    mocks.walletState.activeMintUrl = "https://mint.example";
    mocks.settingsState.nostrSignerMode = "nsec";
    vi.mocked(previewBrowserCtfRangeOrderFees).mockRejectedValueOnce(insufficientExactFundsError());
    const market = fundedSatYesNoMarket({ state: "open" });
    vi.mocked(fetchMarketDetail).mockResolvedValue(market);
    vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
      marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
    );
    mockAcceptedOrder();

    render(<MarketDetailPage />);

    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
      target: { value: "1" },
    });
    await waitFor(() =>
      expect(screen.getAllByTestId("trade-confirm")[0]).toHaveTextContent("Top up sats wallet"),
    );
    fireEvent.click(screen.getAllByTestId("trade-confirm")[0]);

    await screen.findByTestId("top-up-success");
    vi.mocked(previewBrowserCtfRangeOrderFees).mockResolvedValue(rangeFeeFacts("1500"));
    fireEvent.click(screen.getByTestId("top-up-success"));

    await waitFor(() =>
      expect(screen.getByTestId("trade-submit-status")).toHaveTextContent(en.trade.feesChanged),
    );
    expect(submitBrowserCtfRangeOrder).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.getAllByTestId("trade-confirm")[0]).not.toHaveTextContent("Top up sats wallet"),
    );
    await screen.findByTestId("fok-preview-ready");
    fireEvent.click(screen.getAllByTestId("trade-confirm")[0]);
    await waitFor(() => expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1));
    expect(submitBrowserCtfRangeOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        clientOrderId: expect.any(String),
        mintUrl: "https://mint.example",
        mnemonic: mocks.walletState.mnemonic,
        consentedFeeFacts: rangeFeeFacts("1500"),
        ticket: expect.objectContaining({
          marketId: "condition-yesno-Yes",
          request: expect.objectContaining({
            amountSubunits: 1_000,
            outcomeId: "Yes",
            side: "Buy",
            timeInForce: "FOK",
          }),
        }),
      }),
    );
  });

  it.each([false, true])(
    "resumes Score top-up only for the same signer (changed: %s)",
    async (changedSigner) => {
      mocks.walletState.setupComplete = true;
      mocks.walletState.activeMintUrl = "https://mint.example";
      mocks.settingsState.nostrSignerMode = "nsec";
      mocks.getExactUnitBalance.mockResolvedValue(5_000);
      const market = fundedSatYesNoMarket({ state: "open" });
      vi.mocked(fetchMarketDetail).mockResolvedValue(market);
      vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
        marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
      );
      vi.mocked(submitBrowserCtfRangeOrder).mockImplementation(async (input) => {
        await input.onScoreTopUpRequired?.({ requiredSats: 5, balanceSats: 0 });
        return {
          orderId: "order-score-1",
          status: "filled",
          remainingAmountSubunits: 0,
          fills: [],
          baseAsset: "sat",
          divisibility: 1_000,
          activeSettlementGroup: null,
        };
      });

      render(<MarketDetailPage />);

      await screen.findByRole("heading", { name: "Will it happen?" });
      fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
      fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
        target: { value: "1" },
      });
      fireEvent.change(screen.getByPlaceholderText("Share your reasoning..."), {
        target: { value: "Captured Score reasoning" },
      });
      await waitFor(() => expect(screen.getAllByTestId("trade-confirm")[0]).toBeEnabled());
      fireEvent.click(screen.getAllByTestId("trade-confirm")[0]);

      await screen.findByTestId("insufficient-balance-top-up");
      expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByTestId("insufficient-balance-top-up"));
      fireEvent.change(screen.getByPlaceholderText("Share your reasoning..."), {
        target: { value: "Next Score reasoning" },
      });
      if (changedSigner) {
        mocks.settingsState.nostrSignerMode = "nip07";
        mocks.settingsState.nostrProfile = { pubkey: "b".repeat(64) };
      }
      const topUpSuccess = await screen.findByTestId("top-up-success");
      await act(async () => {
        fireEvent.click(topUpSuccess);
        const submission = vi.mocked(submitBrowserCtfRangeOrder).mock.results[0].value;
        if (changedSigner) await expect(submission).rejects.toThrow();
        else await expect(submission).resolves.toMatchObject({ orderId: "order-score-1" });
      });

      await waitFor(() => expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1));
      expect(mocks.getExactUnitBalance).toHaveBeenCalledWith("https://mint.example", "msat");
      expect(screen.queryByRole("dialog", { name: "Top Up Wallet" })).not.toBeInTheDocument();
      expect(screen.getAllByTestId("trade-amount-input")[0]).toHaveValue(1);
      expect(screen.getByPlaceholderText("Share your reasoning...")).toHaveValue(
        "Next Score reasoning",
      );
      expect(signTradeComment).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: "condition-yesno" }),
        "Captured Score reasoning",
        vi.mocked(submitBrowserCtfRangeOrder).mock.calls[0][0].ticket.request,
      );
    },
  );

  it("passes Score top-up through the msat overlay and balance boundary", async () => {
    mocks.walletState.setupComplete = true;
    mocks.walletState.activeMintUrl = "https://mint.example";
    mocks.settingsState.nostrSignerMode = "nsec";
    let balanceMsat = 4_999;
    mocks.getExactUnitBalance.mockImplementation(async () => balanceMsat);
    const market = fundedSatYesNoMarket({ state: "open" });
    vi.mocked(fetchMarketDetail).mockResolvedValue(market);
    vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
      marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
    );
    vi.mocked(submitBrowserCtfRangeOrder).mockImplementation(async (input) => {
      await input.onScoreTopUpRequired?.({ requiredSats: 5, balanceSats: 0 });
      return {
        orderId: "order-score-msat-boundary",
        status: "filled",
        remainingAmountSubunits: 0,
        fills: [],
        baseAsset: "sat",
        divisibility: 1_000,
        activeSettlementGroup: null,
      };
    });

    render(<MarketDetailPage />);

    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
      target: { value: "1" },
    });
    await waitFor(() => expect(screen.getAllByTestId("trade-confirm")[0]).toBeEnabled());
    fireEvent.click(screen.getAllByTestId("trade-confirm")[0]);

    await screen.findByTestId("insufficient-balance-top-up");
    fireEvent.click(screen.getByTestId("insufficient-balance-top-up"));
    await waitFor(() => expect(mocks.topUpOverlayProps).not.toBeNull());
    expect(mocks.topUpOverlayProps).toEqual({
      deficit: 5_000,
      baseAsset: "sat",
      proofUnit: "msat",
    });

    mocks.getExactUnitBalance.mockClear();
    fireEvent.click(await screen.findByTestId("top-up-success"));
    await waitFor(() => expect(mocks.getExactUnitBalance).toHaveBeenCalledTimes(1));
    expect(mocks.getExactUnitBalance).toHaveBeenCalledWith("https://mint.example", "msat");
    expect(screen.getByTestId("insufficient-balance-top-up")).toBeInTheDocument();

    balanceMsat = 5_000;
    fireEvent.click(screen.getByTestId("insufficient-balance-top-up"));
    fireEvent.click(await screen.findByTestId("top-up-success"));
    await waitFor(() => expect(mocks.getExactUnitBalance).toHaveBeenCalledTimes(2));
    const submission = vi.mocked(submitBrowserCtfRangeOrder).mock.results[0]?.value;
    await expect(submission).resolves.toMatchObject({ orderId: "order-score-msat-boundary" });
  });

  it("formats fractional Score balance and top-up amounts as sats", async () => {
    mocks.walletState.setupComplete = true;
    mocks.walletState.activeMintUrl = "https://mint.example";
    mocks.settingsState.nostrSignerMode = "nsec";
    mocks.getExactUnitBalance.mockResolvedValue(4_999);
    const market = fundedSatYesNoMarket({ state: "open" });
    vi.mocked(fetchMarketDetail).mockResolvedValue(market);
    vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
      marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
    );
    vi.mocked(submitBrowserCtfRangeOrder).mockImplementation(async (input) => {
      await input.onScoreTopUpRequired?.({ requiredSats: 3.201, balanceSats: 1.6 });
      return {
        orderId: "order-score-fractional-display",
        status: "filled",
        remainingAmountSubunits: 0,
        fills: [],
        baseAsset: "sat",
        divisibility: 1_000,
        activeSettlementGroup: null,
      };
    });

    render(<MarketDetailPage />);

    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
      target: { value: "1" },
    });
    await waitFor(() => expect(screen.getAllByTestId("trade-confirm")[0]).toBeEnabled());
    fireEvent.click(screen.getAllByTestId("trade-confirm")[0]);

    await screen.findByTestId("insufficient-balance-top-up");
    const scoreDialog = screen.getByRole("dialog", { name: "Top up the prepaid fee" });
    expect(
      within(scoreDialog).getByRole("heading", { name: "Top up the prepaid fee" }),
    ).toBeInTheDocument();
    expect(
      within(scoreDialog).getByRole("button", { name: "About the prepaid fee" }),
    ).toBeInTheDocument();
    expect(screen.getByText("3.201 sats")).toBeInTheDocument();
    expect(screen.getByText("1.6 sats")).toBeInTheDocument();
    expect(screen.getByText("1.601 sats")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("insufficient-balance-top-up"));
    expect(
      await screen.findByText("Amount must be at least 1.601 sats to cover the prepaid fee."),
    ).toBeInTheDocument();
    expect(
      within(screen.getByRole("dialog", { name: "Top Up Wallet" })).getByRole("button", {
        name: "About the prepaid fee",
      }),
    ).toBeInTheDocument();
    expect(mocks.topUpOverlayProps).toEqual({
      deficit: 1_601,
      baseAsset: "sat",
      proofUnit: "msat",
    });
  });

  it.each([
    { label: "unknown", balanceSats: null },
    { label: "known", balanceSats: 0 },
  ])(
    "shows $label unavailable Score recovery and retries the same submission",
    async ({ label, balanceSats }) => {
      mocks.walletState.setupComplete = true;
      mocks.walletState.activeMintUrl = "https://mint.example";
      mocks.settingsState.nostrSignerMode = "nsec";
      const market = fundedSatYesNoMarket({ state: "open" });
      vi.mocked(fetchMarketDetail).mockResolvedValue(market);
      vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
        marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
      );
      vi.mocked(submitBrowserCtfRangeOrder).mockImplementation(async (input) => {
        await input.onScoreTopUpRequired?.({
          requiredSats: 5,
          balanceSats,
          recoveryStatus: "unavailable",
        });
        return {
          orderId: `order-score-retry-${label}`,
          status: "filled",
          remainingAmountSubunits: 0,
          fills: [],
          baseAsset: "sat",
          divisibility: 1_000,
          activeSettlementGroup: null,
        };
      });

      render(<MarketDetailPage />);

      await screen.findByRole("heading", { name: "Will it happen?" });
      fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
      fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
        target: { value: "1" },
      });
      await waitFor(() => expect(screen.getAllByTestId("trade-confirm")[0]).toBeEnabled());
      fireEvent.click(screen.getAllByTestId("trade-confirm")[0]);

      await screen.findByTestId("insufficient-balance-retry");
      expect(screen.getByTestId("insufficient-balance-top-up")).toBeInTheDocument();
      expect(screen.getByRole("status")).toHaveTextContent(
        "Wallet recovery is currently unavailable",
      );
      if (balanceSats === null) {
        expect(screen.getByText("The balance in this browser is unavailable.")).toBeInTheDocument();
        expect(screen.queryByText("You have")).not.toBeInTheDocument();
      } else {
        expect(screen.getByText(/You have/)).toBeInTheDocument();
      }

      fireEvent.click(screen.getByTestId("insufficient-balance-retry"));
      const submission = vi.mocked(submitBrowserCtfRangeOrder).mock.results[0]?.value;
      await expect(submission).resolves.toMatchObject({ orderId: `order-score-retry-${label}` });
      await waitFor(() => expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1));
      expect(screen.queryByTestId("insufficient-balance-retry")).not.toBeInTheDocument();
    },
  );

  it("keeps the same Score submission pending across repeated unavailable recovery callbacks", async () => {
    mocks.walletState.setupComplete = true;
    mocks.walletState.activeMintUrl = "https://mint.example";
    mocks.settingsState.nostrSignerMode = "nsec";
    const market = fundedSatYesNoMarket({ state: "open" });
    vi.mocked(fetchMarketDetail).mockResolvedValue(market);
    vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
      marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
    );

    let recoveryRequests = 0;
    vi.mocked(submitBrowserCtfRangeOrder).mockImplementation(async (input) => {
      const requestRecovery = async () => {
        recoveryRequests += 1;
        await input.onScoreTopUpRequired?.({
          requiredSats: 5,
          balanceSats: null,
          recoveryStatus: "unavailable",
        });
      };
      await requestRecovery();
      await requestRecovery();
      return {
        orderId: "order-score-repeated-recovery",
        status: "filled",
        remainingAmountSubunits: 0,
        fills: [],
        baseAsset: "sat",
        divisibility: 1_000,
        activeSettlementGroup: null,
      };
    });

    render(<MarketDetailPage />);

    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
      target: { value: "1" },
    });
    await waitFor(() => expect(screen.getAllByTestId("trade-confirm")[0]).toBeEnabled());
    fireEvent.click(screen.getAllByTestId("trade-confirm")[0]);

    await screen.findByTestId("insufficient-balance-retry");
    const submission = vi.mocked(submitBrowserCtfRangeOrder).mock.results[0]?.value;
    let submissionSettled = false;
    void submission?.then(() => {
      submissionSettled = true;
    });
    expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1);
    expect(recoveryRequests).toBe(1);
    expect(submissionSettled).toBe(false);
    expect(screen.getByTestId("insufficient-balance-top-up")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("insufficient-balance-retry"));
    await waitFor(() => expect(recoveryRequests).toBe(2));
    expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1);
    expect(submissionSettled).toBe(false);
    expect(screen.getByTestId("insufficient-balance-retry")).toBeInTheDocument();
    expect(screen.getByTestId("insufficient-balance-top-up")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("insufficient-balance-retry"));
    await expect(submission).resolves.toMatchObject({
      orderId: "order-score-repeated-recovery",
    });
    expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1);
    expect(submissionSettled).toBe(true);
    expect(screen.queryByTestId("insufficient-balance-retry")).not.toBeInTheDocument();
  });

  it("cancels an in-flight Score top-up without starting another submission", async () => {
    mocks.walletState.setupComplete = true;
    mocks.walletState.activeMintUrl = "https://mint.example";
    mocks.settingsState.nostrSignerMode = "nsec";
    const market = fundedSatYesNoMarket({ state: "open" });
    vi.mocked(fetchMarketDetail).mockResolvedValue(market);
    vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
      marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
    );
    const reviewedFees = { ...rangeFeeFacts("0"), sourcePreparationFeeSubunits: "2" };
    vi.mocked(previewBrowserCtfRangeOrderFees).mockResolvedValue(reviewedFees);
    vi.mocked(submitBrowserCtfRangeOrder).mockImplementation(async (input) => {
      await input.onScoreTopUpRequired?.({
        requiredSats: 5,
        balanceSats: 0,
        recoveryStatus: "unavailable",
      });
      return {
        orderId: "order-score-cancelled",
        status: "filled",
        remainingAmountSubunits: 0,
        fills: [],
        baseAsset: "sat",
        divisibility: 1_000,
        activeSettlementGroup: null,
      };
    });

    render(<MarketDetailPage />);

    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
      target: { value: "1" },
    });
    await waitFor(() => expect(screen.getAllByTestId("trade-confirm")[0]).toBeEnabled());
    fireEvent.click(screen.getAllByTestId("trade-confirm")[0]);

    await screen.findByTestId("insufficient-balance-cancel");
    fireEvent.click(screen.getByTestId("insufficient-balance-cancel"));

    await waitFor(() => expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId("insufficient-balance-cancel")).not.toBeInTheDocument();
    expect(screen.queryByTestId("insufficient-balance-top-up")).not.toBeInTheDocument();
    expect(screen.getByTestId("trade-submit-status")).toHaveTextContent(
      "The prepaid fee top-up was cancelled. No order was placed.",
    );
    expect(
      within(screen.getByTestId("trade-submit-status")).getByRole("button", {
        name: "About the prepaid fee",
      }),
    ).toBeInTheDocument();
    const retainedFees = await screen.findByTestId("trade-attempt-fees");
    expect(retainedFees).toHaveTextContent("Mint fees can apply even without a trade.");
    expect(screen.getByTestId("trade-attempt-fee-breakdown")).not.toHaveAttribute("open");
    expect(screen.getByTestId("trade-attempt-fee-summary")).toHaveTextContent("0.003 sats");
    expect(getFeeBreakdownRow("trade-attempt-mint-fee")).toHaveTextContent("0.003 sats");
    expect(submitBrowserCtfRangeOrder).toHaveBeenLastCalledWith(
      expect.objectContaining({ consentedFeeFacts: reviewedFees }),
    );
    expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1);
  });

  it("does not auto-submit when collateral remains insufficient after top-up", async () => {
    mocks.walletState.setupComplete = true;
    mocks.walletState.activeMintUrl = "https://mint.example";
    mocks.settingsState.nostrSignerMode = "nsec";
    vi.mocked(previewBrowserCtfRangeOrderFees).mockRejectedValue(insufficientExactFundsError());
    const market = fundedSatYesNoMarket({ state: "open" });
    vi.mocked(fetchMarketDetail).mockResolvedValue(market);
    vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
      marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
    );
    mockAcceptedOrder();

    render(<MarketDetailPage />);

    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
      target: { value: "1" },
    });
    await waitFor(() =>
      expect(screen.getAllByTestId("trade-confirm")[0]).toHaveTextContent("Top up sats wallet"),
    );
    fireEvent.click(screen.getAllByTestId("trade-confirm")[0]);

    await screen.findByTestId("top-up-success");
    fireEvent.click(screen.getByTestId("top-up-success"));

    await waitFor(() =>
      expect(screen.getByTestId("trade-submit-status")).toHaveTextContent(
        en.walletRecovery.errors["insufficient-funds"],
      ),
    );
    expect(previewBrowserCtfRangeOrderFees).toHaveBeenCalledTimes(2);
    expect(submitBrowserCtfRangeOrder).not.toHaveBeenCalled();
  });

  describe("on a phone", () => {
    // The order form is a sheet, closed until an action at the bottom opens it.
    const sheet = () => screen.getByTestId("trading-panel-responsive");
    const expectSheet = (state: "open" | "closed") => {
      const closed = ["max-lg:invisible", "max-lg:translate-y-full"];
      if (state === "open") {
        expect(sheet()).not.toHaveClass(...closed);
        expect(screen.getByTestId("trade-sheet-backdrop")).toBeInTheDocument();
        expect(screen.queryByTestId("market-actions")).not.toBeInTheDocument();
      } else {
        expect(sheet()).toHaveClass(...closed);
        expect(screen.queryByTestId("trade-sheet-backdrop")).not.toBeInTheDocument();
      }
    };

    beforeEach(() => {
      // The window of the unit tests, which matches no query.
      windowWidth.mockRestore();
      mocks.walletState.setupComplete = true;
      mocks.walletState.activeMintUrl = "https://mint.example";
      mocks.settingsState.nostrSignerMode = "nsec";
      vi.mocked(fetchMarketDetail).mockResolvedValue(fundedSatYesNoMarket({ state: "open" }));
      vi.mocked(fetchOrderBook).mockResolvedValue(book(400));
    });

    it("says in the sheet that a market without funding has nothing to trade against", async () => {
      vi.mocked(fetchMarketDetail).mockResolvedValue(yesNoMarket({ state: "open" }));
      vi.mocked(fetchOrderBook).mockResolvedValue(emptyBook);
      render(<MarketDetailPage />);
      await screen.findByRole("heading", { name: "Will it happen?" });

      // The action of the page opens the sheet with its side.
      fireEvent.click(await screen.findByTestId("market-action-yes"));

      expectSheet("open");
      for (const side of ["buy", "sell"]) {
        fireEvent.click(screen.getByTestId(`trade-tab-${side}`));
        expect(await screen.findByTestId("empty-trade-liquidity")).toHaveTextContent(
          "Refresh the market",
        );
        expect(screen.queryByTestId("trade-amount-input")).not.toBeInTheDocument();
        expect(screen.queryByTestId("number-pad")).not.toBeInTheDocument();
        expect(screen.queryByTestId("trade-confirm")).not.toBeInTheDocument();
      }
      const before = vi.mocked(fetchMarketDetail).mock.calls.length;
      fireEvent.click(screen.getByTestId("empty-book-refresh"));
      await waitFor(() =>
        expect(vi.mocked(fetchMarketDetail).mock.calls.length).toBeGreaterThan(before),
      );
      fireEvent.click(screen.getByTestId("trade-tab-liquidity"));
      expect(screen.getByTestId("trade-tab-liquidity")).toHaveAttribute("aria-selected", "true");
    });

    it("opens the order sheet on the pressed side and orders the shares of the keypad", async () => {
      mockAcceptedOrder();
      render(<MarketDetailPage />);
      await screen.findByRole("heading", { name: "Will it happen?" });
      expectSheet("closed");

      fireEvent.click(await screen.findByTestId("market-action-no"));

      expectSheet("open");
      expect(screen.getByTestId("trade-tab-buy")).toHaveAttribute("aria-selected", "true");
      expect(screen.getByTestId("trade-outcome-no")).toHaveClass("border-red-500");
      const amount = screen.getByTestId("trade-amount-input");
      expect(amount).toHaveAttribute("inputmode", "none");
      expect(amount).toHaveValue("");

      fireEvent.click(screen.getByTestId("number-pad-3"));

      expect(amount).toHaveValue("3");
      await waitFor(() =>
        expect(mocks.previewFokOrder.mock.calls.at(-1)?.[0]).toMatchObject({
          marketId: "condition-yesno-Yes",
          side: "Buy",
          tokenSide: "Complement",
          faceAmountSubunits: 3_000,
        }),
      );
      await waitFor(() => expect(screen.getByTestId("trade-confirm")).toBeEnabled());
      expect(screen.getByTestId("trade-confirm")).toHaveTextContent("Buy 3 NO shares");
      fireEvent.click(screen.getByTestId("trade-confirm"));

      await waitFor(() => expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1));
      expect(submitBrowserCtfRangeOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          ticket: expect.objectContaining({
            request: expect.objectContaining({
              side: "Buy",
              tokenSide: "Complement",
              amountSubunits: 3_000,
            }),
          }),
        }),
      );
      // The engine accepted the order: the sheet gives way to the page.
      await waitFor(() => expectSheet("closed"));
    });

    it("orders the shares that the typed sats buy", async () => {
      useOrderUnitStore.setState({ unit: "sats" });
      render(<MarketDetailPage />);
      await screen.findByRole("heading", { name: "Will it happen?" });
      fireEvent.click(await screen.findByTestId("market-action-yes"));
      expect(screen.queryByTestId("trade-amount-input")).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId("number-pad-2"));

      expect(screen.getByTestId("trade-spend-input")).toHaveValue("2");
      // Two sats at the best price of the book, 0.4 sats a share.
      await waitFor(() =>
        expect(mocks.previewFokOrder.mock.calls.at(-1)?.[0]).toMatchObject({
          marketId: "condition-yesno-Yes",
          side: "Buy",
          tokenSide: "Outcome",
          faceAmountSubunits: 5_000,
        }),
      );
      expect(screen.getByTestId("trade-unit-switch")).toHaveTextContent("5 shares");
      await waitFor(() => expect(screen.getByTestId("trade-confirm")).toBeEnabled());
      expect(screen.getByTestId("trade-confirm")).toHaveTextContent("Buy 2 sats of YES");
      fireEvent.click(screen.getByTestId("trade-confirm"));

      await waitFor(() => expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1));
      expect(submitBrowserCtfRangeOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          ticket: expect.objectContaining({
            request: expect.objectContaining({ side: "Buy", amountSubunits: 5_000 }),
          }),
        }),
      );
    });

    it("keeps the order sheet open when the accepted order ended without a trade", async () => {
      vi.mocked(submitBrowserCtfRangeOrder).mockResolvedValue({
        orderId: "cancelled-order",
        status: "cancelled",
        remainingAmountSubunits: 1_000,
        fills: [],
        baseAsset: "sat",
        divisibility: 1_000,
        activeSettlementGroup: null,
      });
      render(<MarketDetailPage />);
      await screen.findByRole("heading", { name: "Will it happen?" });
      fireEvent.click(await screen.findByTestId("market-action-yes"));
      fireEvent.click(screen.getByTestId("number-pad-1"));
      await waitFor(() => expect(screen.getByTestId("trade-confirm")).toBeEnabled());
      fireEvent.click(screen.getByTestId("trade-confirm"));

      await waitFor(() =>
        expect(screen.getByTestId("trade-submit-status")).toHaveTextContent(en.trade.fokCancelled),
      );
      // The person can try again from the same form.
      expectSheet("open");
    });

    it("keeps the sheet and a draft that the person typed while the order was sent", async () => {
      type Accepted = Awaited<ReturnType<typeof submitBrowserCtfRangeOrder>>;
      let accept: (order: Accepted) => void = () => {};
      vi.mocked(submitBrowserCtfRangeOrder).mockImplementation(
        () => new Promise<Accepted>((resolve) => (accept = resolve)),
      );
      render(<MarketDetailPage />);
      await screen.findByRole("heading", { name: "Will it happen?" });
      fireEvent.click(await screen.findByTestId("market-action-yes"));
      fireEvent.click(screen.getByTestId("number-pad-1"));
      await waitFor(() => expect(screen.getByTestId("trade-confirm")).toBeEnabled());
      fireEvent.click(screen.getByTestId("trade-confirm"));
      await waitFor(() => expect(submitBrowserCtfRangeOrder).toHaveBeenCalledTimes(1));

      // The next order, before the answer of the engine.
      fireEvent.click(screen.getByTestId("number-pad-2"));
      expect(screen.getByTestId("trade-amount-input")).toHaveValue("12");
      await act(async () =>
        accept({
          orderId: "order-sent-first",
          status: "filled",
          remainingAmountSubunits: 0,
          fills: [],
          baseAsset: "sat",
          divisibility: 1_000,
          activeSettlementGroup: null,
        }),
      );

      await waitFor(() =>
        expect(screen.getByTestId("trade-confirm")).not.toHaveTextContent("Submitting order..."),
      );
      expectSheet("open");
      expect(screen.getByTestId("trade-amount-input")).toHaveValue("12");
    });

    it("keeps the draft of a closed sheet and shows it again", async () => {
      render(<MarketDetailPage />);
      await screen.findByRole("heading", { name: "Will it happen?" });
      fireEvent.click(await screen.findByTestId("market-action-yes"));
      fireEvent.click(screen.getByTestId("number-pad-1"));
      fireEvent.click(screen.getByTestId("number-pad-2"));
      expect(screen.getByTestId("trade-amount-input")).toHaveValue("12");

      fireEvent.keyDown(document, { key: "Escape" });

      expectSheet("closed");
      fireEvent.click(screen.getByTestId("market-action-yes"));

      expectSheet("open");
      expect(screen.getByTestId("trade-outcome-yes")).toHaveClass("border-emerald-500");
      expect(screen.getByTestId("trade-amount-input")).toHaveValue("12");
    });

    it("opens the Sell tab from the position above the actions and sells a part of it", async () => {
      render(<MarketDetailPage />);
      await screen.findByRole("heading", { name: "Will it happen?" });
      // The wallet can sell 10,000 subunits of each side: ten shares.
      const position = await screen.findByTestId("market-position-yes");
      expect(position).toHaveTextContent("10 shares");
      expect(screen.getByTestId("market-position-no")).toHaveTextContent("10 shares");

      fireEvent.click(position);

      expectSheet("open");
      expect(screen.getByTestId("trade-tab-sell")).toHaveAttribute("aria-selected", "true");
      expect(screen.queryByTestId("number-pad")).not.toBeInTheDocument();
      expect(screen.queryByTestId("trade-amount-input")).not.toBeInTheDocument();
      const slider = await screen.findByTestId("trade-sell-slider");
      await waitFor(() => expect(slider).toBeEnabled());
      // The slider has one place for each of the ten shares.
      fireEvent.change(slider, { target: { value: "5" } });

      expect(screen.getByTestId("trade-sell-value")).toHaveTextContent(/^5$/);
      expect(screen.getByTestId("trade-sell-part")).toHaveTextContent("5 / 10");
      await waitFor(() =>
        expect(mocks.previewFokOrder.mock.calls.at(-1)?.[0]).toMatchObject({
          marketId: "condition-yesno-Yes",
          side: "Sell",
          tokenSide: "Outcome",
          faceAmountSubunits: 5_000,
        }),
      );
      await waitFor(() => expect(screen.getByTestId("trade-confirm")).toBeEnabled());
      expect(screen.getByTestId("trade-confirm")).toHaveTextContent("Sell 5 YES shares");
      expect(submitBrowserCtfRangeOrder).not.toHaveBeenCalled();
    });

    it("removes the actions and the order form when a push closes the market", async () => {
      render(<MarketDetailPage />);
      await screen.findByRole("heading", { name: "Will it happen?" });
      expect(await screen.findByTestId("market-actions")).toBeInTheDocument();
      fireEvent.click(screen.getByTestId("market-action-yes"));
      fireEvent.click(screen.getByTestId("number-pad-1"));

      await waitFor(() => expect(mocks.liveStatusHandlers.length).toBeGreaterThan(0));
      vi.mocked(fetchMarketDetail).mockResolvedValue(fundedSatYesNoMarket({ state: "closed" }));
      act(() => {
        mocks.liveStatusHandlers.at(-1)?.({
          conditionId: "condition-yesno",
          state: "closed",
          closedAt: "2026-06-24T00:00:00Z",
        });
      });

      expect(await screen.findByText("Market Closed")).toBeInTheDocument();
      expect(screen.queryByTestId("market-actions")).not.toBeInTheDocument();
      expect(screen.queryByTestId("market-action-yes")).not.toBeInTheDocument();
      expect(screen.queryByTestId("number-pad")).not.toBeInTheDocument();
      expect(screen.queryByTestId("trade-amount-input")).not.toBeInTheDocument();
      expect(screen.queryByTestId("trade-confirm")).not.toBeInTheDocument();
      expect(screen.queryByRole("tablist", { name: "Trade" })).not.toBeInTheDocument();
    });

    it("opens the order sheet when the person pressed a side on a market card", async () => {
      mocks.routeLocation.state = { tradeSelection: { side: "no" } };
      render(<MarketDetailPage />);
      await screen.findByRole("heading", { name: "Will it happen?" });
      // The page took the side of the card.
      await waitFor(() =>
        expect(screen.getByTestId("trade-outcome-no")).toHaveClass("border-red-500"),
      );

      // The sheet opens one render after the page took the side.
      await waitFor(() => expectSheet("open"));
    });

    it("opens the order sheet for a retried order", async () => {
      render(<MarketDetailPage />);
      await screen.findByRole("heading", { name: "Will it happen?" });

      act(() =>
        requestTradeRetry({
          conditionId: "condition-yesno",
          orderRouteId: "condition-yesno-Yes",
          tokenSide: "Outcome",
          side: "Buy",
          amountSubunits: 3_000,
        }),
      );
      // The form has the retried order.
      await waitFor(() => expect(screen.getByTestId("trade-amount-input")).toHaveValue("3"));

      expectSheet("open");
    });

    it("shows one part of the page for each tab", async () => {
      render(<MarketDetailPage />);
      await screen.findByRole("heading", { name: "Will it happen?" });
      const tabs = screen
        .getAllByRole("tab")
        .filter((tab) => tab.getAttribute("data-testid")?.startsWith("market-tab-"));
      expect(tabs.map((tab) => tab.getAttribute("aria-selected"))).toEqual(
        tabs.map((tab) => String(tab.getAttribute("data-testid") === "market-tab-overview")),
      );
      const book = screen.getByTestId("order-book-section");
      expect(book).toHaveClass("max-lg:hidden");

      fireEvent.click(screen.getByTestId("market-tab-book"));

      expect(book).not.toHaveClass("max-lg:hidden");
      expect(screen.getByTestId("market-tab-book")).toHaveAttribute("aria-selected", "true");
      expect(screen.getByTestId("market-tab-overview")).toHaveAttribute("aria-selected", "false");
    });
  });

  describe("the first order of an empty wallet", () => {
    async function openTopUp() {
      mocks.walletState.setupComplete = true;
      mocks.walletState.activeMintUrl = "https://mint.example";
      mocks.settingsState.nostrSignerMode = "nsec";
      mocks.getExactUnitBalance.mockResolvedValue(0);
      mocks.getParticipationScore.mockResolvedValue({ enabled: true, balance: 0 });
      mocks.previewBrowserCtfRangeOrderScore.mockResolvedValue({ requiredScore: 2 });
      vi.mocked(previewBrowserCtfRangeOrderFees).mockRejectedValue(insufficientExactFundsError());
      mocks.estimateBrowserCtfRangeOrderFees.mockResolvedValue({
        ...rangeFeeFacts(),
        sourcePreparationFeeSubunits: "64",
      });
      mockAcceptedOrder();
      await renderTradeDraft();
      expect(await screen.findByTestId("trade-first-trade-fee")).toHaveTextContent("20.000 sats");
      fireEvent.click(await screen.findByRole("button", { name: "Top up sats wallet" }));
      return screen.findByTestId("top-up-success");
    }

    it("tops up from the full cost and sends the order at the lower exact fee", async () => {
      const success = await openTopUp();
      const { price } = vi.mocked(mocks.estimateBrowserCtfRangeOrderFees).mock.calls[0]![0].ticket
        .request;
      // One share at its worst price, 65 msat of mint fees, and the prepaid fee.
      expect(mocks.topUpOverlayProps?.deficit).toBe(price + 65 + 20_000);
      const exact = { ...rangeFeeFacts(), sourcePreparationFeeSubunits: "3" };
      vi.mocked(previewBrowserCtfRangeOrderFees).mockResolvedValue(exact);
      fireEvent.click(success);

      await waitFor(() => expect(submitBrowserCtfRangeOrder).toHaveBeenCalledOnce());
      expect(submitBrowserCtfRangeOrder).toHaveBeenCalledWith(
        expect.objectContaining({ consentedFeeFacts: exact, reviewedPurchaseScore: 20 }),
      );
    });

    it("asks again when the exact fee is higher than the shown fee", async () => {
      const success = await openTopUp();
      vi.mocked(previewBrowserCtfRangeOrderFees).mockResolvedValue({
        ...rangeFeeFacts(),
        sourcePreparationFeeSubunits: "65",
      });
      fireEvent.click(success);

      await waitFor(() =>
        expect(screen.getByTestId("trade-submit-status")).toHaveTextContent(en.trade.feesChanged),
      );
      expect(submitBrowserCtfRangeOrder).not.toHaveBeenCalled();
    });

    it("offers a top-up when the balance covers the shares but not the prepaid fee", async () => {
      mocks.walletState.setupComplete = true;
      mocks.walletState.activeMintUrl = "https://mint.example";
      mocks.settingsState.nostrSignerMode = "nsec";
      mocks.getExactUnitBalance.mockResolvedValue(5_000);
      mocks.getParticipationScore.mockResolvedValue({ enabled: true, balance: 0 });
      mocks.previewBrowserCtfRangeOrderScore.mockResolvedValue({ requiredScore: 2 });
      await renderTradeDraft();

      expect(await screen.findByRole("button", { name: "Top up sats wallet" })).toBeEnabled();
    });
  });

  it("drops a pending sat market order intent when order details change during top-up", async () => {
    mocks.walletState.setupComplete = true;
    mocks.walletState.activeMintUrl = "https://mint.example";
    mocks.settingsState.nostrSignerMode = "nsec";
    vi.mocked(previewBrowserCtfRangeOrderFees).mockRejectedValueOnce(insufficientExactFundsError());
    const market = fundedSatYesNoMarket({ state: "open" });
    vi.mocked(fetchMarketDetail).mockResolvedValue(market);
    vi.mocked(fetchOrderBook).mockImplementation(async (marketId) =>
      marketId === "condition-yesno-Yes" ? askBook(400) : emptyBook,
    );
    mockAcceptedOrder();

    render(<MarketDetailPage />);

    await screen.findByRole("heading", { name: "Will it happen?" });
    fireEvent.click(screen.getAllByTestId("trade-outcome-yes")[0]);
    fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
      target: { value: "1" },
    });
    await waitFor(() =>
      expect(screen.getAllByTestId("trade-confirm")[0]).toHaveTextContent("Top up sats wallet"),
    );
    fireEvent.click(screen.getAllByTestId("trade-confirm")[0]);

    await screen.findByTestId("top-up-success");
    fireEvent.change(screen.getAllByTestId("trade-amount-input")[0], {
      target: { value: "2" },
    });
    fireEvent.click(screen.getByTestId("top-up-success"));

    await screen.findAllByText(
      "Order details changed during top-up. Review the order and confirm again.",
    );
    expect(submitBrowserCtfRangeOrder).not.toHaveBeenCalled();
  });
});

describe("marketDetailDataReducer", () => {
  beforeEach(() => {
    mocks.windowPriceHistory.mockClear();
  });

  it.each([null, "0001", "0002"])(
    "keeps the committed funding pair when REST returns revision %s",
    (fundingRevision) => {
      const initial = yesNoMarket({ ammBotBudgetSubunits: 10_000, fundingRevision: "0001" });
      const before = createMarketDetailDataState(initial);
      const funded = marketDetailDataReducer(before, {
        type: "marketFundingUpdated",
        observation: {
          conditionId: initial.id,
          ammBotBudgetSubunits: 30_000,
          fundingRevision: "0002",
        },
      });
      expect(funded.core).toMatchObject({
        ammBotBudgetSubunits: 30_000,
        fundingRevision: "0002",
      });
      expect(funded.booksByMarketId).toBe(before.booksByMarketId);
      expect(funded.confirmedTradesByConditionId).toBe(before.confirmedTradesByConditionId);
      const refreshed = marketDetailDataReducer(funded, {
        type: "marketSnapshotLoaded",
        detail: { ...initial, title: "Refreshed title", fundingRevision },
      });
      expect(refreshed.core).toMatchObject({
        title: "Refreshed title",
        ammBotBudgetSubunits: 30_000,
        fundingRevision: "0002",
      });
    },
  );

  it("marks comments unavailable for the active market only, and a route change clears it", () => {
    const initial = yesNoMarket({ ammBotBudgetSubunits: 30_000, fundingRevision: "0002" });
    const state = createMarketDetailDataState(initial);
    const unavailable = marketDetailDataReducer(state, {
      type: "commentsUnavailableChanged",
      marketId: initial.id,
      unavailable: true,
    });
    expect(composeMarketDetail(unavailable, "7d")?.commentsUnavailable).toBe(true);
    expect(
      marketDetailDataReducer(unavailable, {
        type: "commentsUnavailableChanged",
        marketId: "other",
        unavailable: false,
      }),
    ).toBe(unavailable);
    const ready = marketDetailDataReducer(unavailable, {
      type: "commentsUnavailableChanged",
      marketId: initial.id,
      unavailable: false,
    });
    expect(composeMarketDetail(ready, "7d")?.commentsUnavailable).toBe(false);
    const switched = marketDetailDataReducer(unavailable, {
      type: "routeChanged",
      routeId: "other",
    });
    expect(switched.commentsUnavailable).toBe(false);
  });

  it("ignores duplicate funding and a late update after a condition switch", () => {
    const initial = yesNoMarket({ ammBotBudgetSubunits: 30_000, fundingRevision: "0002" });
    const state = createMarketDetailDataState(initial);
    const action = {
      type: "marketFundingUpdated" as const,
      observation: {
        conditionId: initial.id,
        ammBotBudgetSubunits: 30_000,
        fundingRevision: "0002",
      },
    };
    expect(marketDetailDataReducer(state, action)).toBe(state);
    const switched = marketDetailDataReducer(state, { type: "routeChanged", routeId: "other" });
    expect(marketDetailDataReducer(switched, action)).toBe(switched);
  });

  it.each(["1h", "24h", "7d", "30d", "all"] as const)(
    "%s replaces complete history without inserting live fills or retaining omitted outcomes",
    (timeframe) => {
      const initial = categoricalMarket() as CategoricalMarketDetail;
      initial.registeredPrimitiveOutcomeIds = ["Alice", "Bob", "Carol"];
      const fine = {
        timeframe,
        asOf: "2026-08-18T00:00:00Z",
        snapshotEventOrder: "opaque",
        data: [
          { timestamp: "2026-08-17T23:00:00Z", eventOrder: "z", price: 40 },
          { timestamp: "2026-08-17T23:00:01Z", eventOrder: "a", price: 42 },
        ],
      };
      const state = marketDetailDataReducer(createMarketDetailDataState(initial), {
        type: "historyLoaded",
        marketId: initial.id,
        timeframe,
        historiesByOutcomeSetId: { Alice: fine, Bob: fine },
      });
      const live = marketDetailDataReducer(state, {
        type: "confirmedTradeRecorded",
        conditionId: initial.id,
        trade: {
          primitiveOutcomeId: "Alice",
          fillId: "00000000-0000-0000-0000-000000000001",
          executedAt: "2026-08-18T00:00:00Z",
          eventOrder: "0003",
          priceTick: 620,
          divisibility: 1000,
          faceAmountSubunits: 1000,
        },
      });
      expect(live.historiesByMarketId).toBe(state.historiesByMarketId);
      const coarse = { ...fine, data: [fine.data[1]] };
      const replaced = marketDetailDataReducer(live, {
        type: "historyLoaded",
        marketId: initial.id,
        timeframe,
        historiesByOutcomeSetId: { Alice: coarse },
      });
      expect(replaced.historiesByMarketId[initial.id]?.[timeframe]).toEqual({ Alice: coarse });
      const view = composeMarketDetail(replaced, timeframe);
      expect(view?.type).toBe("categorical");
      if (view?.type === "categorical") {
        expect(view.outcomePriceHistories.Bob).toBeUndefined();
        expect(view.outcomePriceHistories.Alice.data).toEqual([fine.data[1]]);
      }
    },
  );

  it("replaces independently widened all buckets and retains inactive snapshots during refresh", () => {
    const market = categoricalMarket();
    const point = (timestamp: string, price: number) => ({
      timestamp,
      eventOrder: "opaque",
      price,
    });
    const fine: PriceHistory = {
      timeframe: "all",
      asOf: "2026-09-27T17:00:00Z",
      data: [
        point("2026-09-27T16:00:00Z", 40),
        point("2026-09-27T16:01:00Z", 42),
        point("2026-09-27T16:02:00Z", 44),
      ],
    };
    const replace = (
      state: ReturnType<typeof createMarketDetailDataState>,
      histories: Record<string, PriceHistory>,
    ) =>
      marketDetailDataReducer(state, {
        type: "historyLoaded",
        marketId: market.id,
        timeframe: "all",
        historiesByOutcomeSetId: histories,
      });
    const initial = replace(createMarketDetailDataState(market), { Alice: fine, Bob: fine });
    const aliceWide = { ...fine, data: [fine.data[0], fine.data[2]] };
    const aliceReplacement = replace(initial, { Alice: aliceWide, Bob: fine });
    expect(aliceReplacement.historiesByMarketId[market.id]?.all?.Alice.data).toEqual(
      aliceWide.data,
    );
    expect(aliceReplacement.historiesByMarketId[market.id]?.all?.Bob.data).toEqual(fine.data);
    const bobWide = { ...fine, data: [fine.data[2]] };
    const bobReplacement = replace(aliceReplacement, { Alice: aliceWide, Bob: bobWide });
    expect(bobReplacement.historiesByMarketId[market.id]?.all).toEqual({
      Alice: aliceWide,
      Bob: bobWide,
    });
    const invalidated = marketDetailDataReducer(bobReplacement, {
      type: "historyInvalidated",
      marketId: market.id,
      timeframe: "all",
    });
    expect(invalidated.historiesByMarketId[market.id]?.["7d"]).toEqual(
      initial.historiesByMarketId[market.id]?.["7d"],
    );
    expect(invalidated.historiesByMarketId[market.id]?.all).toEqual({
      Alice: aliceWide,
      Bob: bobWide,
    });
  });

  it("rejects a snapshot whose expected route differs from the active route", () => {
    const initial = createMarketDetailDataState(yesNoMarket());
    const routeB = marketDetailDataReducer(initial, {
      type: "routeChanged",
      routeId: "condition-other",
    });

    const stale = marketDetailDataReducer(routeB, {
      type: "marketSnapshotLoaded",
      detail: yesNoMarket({ id: "condition-yesno", title: "Stale A" }),
      expectedRouteId: "condition-yesno",
    });

    expect(stale).toBe(routeB);
    expect(stale.activeRouteId).toBe("condition-other");
    expect(stale.core).toBeNull();
  });

  it("preserves yes/no chart history and comments across submit refresh", () => {
    const history = {
      timeframe: "7d" as const,
      data: [
        {
          eventOrder: "2026-01-01T00:00:00Z",
          timestamp: "2026-01-01T00:00:00Z",
          price: 51,
          volume: 10,
        },
      ],
    };
    const initial = yesNoMarket({
      priceHistory: history,
      comments: [loadedComment],
      outcomeOrderBooks: {
        Yes: askBook(55),
        No: book(45),
      },
    });
    const refresh = yesNoMarket({
      id: initial.id,
      state: "closed",
      priceHistory: { data: [], timeframe: "7d" },
      comments: [],
      recentTrades: [],
      relatedMarkets: [],
      orderBook: emptyBook,
      outcomeOrderBooks: {},
    });

    const state = marketDetailDataReducer(createMarketDetailDataState(initial), {
      type: "marketSubmitRefreshLoaded",
      detail: refresh,
      booksByOutcomeSetId: booksByOutcomeSetFromDetail(refresh, []),
      replaceOutcomeSetIds: [],
    });
    const view = composeMarketDetail(state, "7d");

    expect(view?.state).toBe("closed");
    expect(view?.priceHistory.data).toEqual(history.data);
    expect(view?.orderBook).toBe(initial.outcomeOrderBooks?.Yes);
    expect(view?.comments).toEqual([loadedComment]);
  });

  it("does not use price history as current market price authority", () => {
    const initial = yesNoMarket({
      currentOdds: { yes: 50, no: 50 },
      priceHistory: {
        timeframe: "7d",
        data: [
          {
            eventOrder: "2026-01-01T00:00:00Z",
            timestamp: "2026-01-01T00:00:00Z",
            price: 80,
            source: "fill",
          },
        ],
      },
    });

    const view = composeMarketDetail(createMarketDetailDataState(initial), "7d");

    expect(view?.type).toBe("yesno");
    if (view?.type === "yesno") {
      expect(view.currentOdds).toEqual({ yes: null, no: null });
    }
  });

  it("does not use independent price histories as categorical current prices", () => {
    const initial = categoricalMarket() as CategoricalMarketDetail;
    initial.outcomes = [
      { id: "outcome-0", label: "Alice", odds: 33.33 },
      { id: "outcome-1", label: "Bob", odds: 33.33 },
      { id: "outcome-2", label: "Carol", odds: 33.33 },
    ];
    initial.priceHistory = {
      timeframe: "7d",
      data: [
        {
          eventOrder: "2026-01-01T00:00:00Z",
          timestamp: "2026-01-01T00:00:00Z",
          price: 80,
          source: "fill",
        },
      ],
    };
    initial.outcomePriceHistories = {
      Alice: {
        timeframe: "7d",
        data: [
          {
            eventOrder: "2026-01-01T00:00:00Z",
            timestamp: "2026-01-01T00:00:00Z",
            price: 80,
            source: "fill",
          },
        ],
      },
      Bob: {
        timeframe: "7d",
        data: [
          {
            eventOrder: "2026-01-01T00:00:00Z",
            timestamp: "2026-01-01T00:00:00Z",
            price: 10,
            source: "fill",
          },
        ],
      },
      Carol: {
        timeframe: "7d",
        data: [
          {
            eventOrder: "2026-01-01T00:00:00Z",
            timestamp: "2026-01-01T00:00:00Z",
            price: 10,
            source: "fill",
          },
        ],
      },
    };

    const view = composeMarketDetail(createMarketDetailDataState(initial), "7d");

    expect(view?.type).toBe("categorical");
    if (view?.type === "categorical") {
      expect(view.outcomes.map((outcome) => outcome.odds)).toEqual([null, null, null]);
    }
  });

  it("preserves categorical histories and comments across lifecycle refresh", () => {
    const initial = categoricalMarket() as CategoricalMarketDetail;
    initial.priceHistory = {
      timeframe: "7d",
      data: [
        {
          eventOrder: "2026-01-01T00:00:00Z",
          timestamp: "2026-01-01T00:00:00Z",
          price: 34,
          volume: 1,
        },
      ],
    };
    initial.outcomePriceHistories = {
      Alice: initial.priceHistory,
      Bob: {
        timeframe: "7d",
        data: [
          {
            eventOrder: "2026-01-01T00:00:00Z",
            timestamp: "2026-01-01T00:00:00Z",
            price: 33,
            volume: 1,
          },
        ],
      },
      Carol: {
        timeframe: "7d",
        data: [
          {
            eventOrder: "2026-01-01T00:00:00Z",
            timestamp: "2026-01-01T00:00:00Z",
            price: 33,
            volume: 1,
          },
        ],
      },
    };
    initial.comments = [loadedComment];
    const refresh: CategoricalMarketDetail = {
      ...initial,
      state: "closed",
      priceHistory: { data: [], timeframe: "7d" },
      outcomePriceHistories: {},
      comments: [],
      recentTrades: [],
      relatedMarkets: [],
      orderBook: emptyBook,
      outcomeOrderBooks: {},
    };

    const state = marketDetailDataReducer(createMarketDetailDataState(initial), {
      type: "marketSnapshotLoaded",
      detail: refresh,
    });
    const view = composeMarketDetail(state, "7d");

    expect(view?.state).toBe("closed");
    expect(view?.comments).toEqual([loadedComment]);
    expect(view?.type).toBe("categorical");
    if (view?.type === "categorical") {
      expect(view.outcomePriceHistories.Alice.data).toEqual(
        initial.outcomePriceHistories.Alice.data,
      );
      expect(view.outcomePriceHistories.Bob.data).toEqual(initial.outcomePriceHistories.Bob.data);
    }
  });

  it("updates live books without erasing history or comments", () => {
    const history = {
      timeframe: "7d" as const,
      data: [
        {
          eventOrder: "2026-01-01T00:00:00Z",
          timestamp: "2026-01-01T00:00:00Z",
          price: 49,
          volume: 4,
        },
      ],
    };
    const initial = yesNoMarket({
      priceHistory: history,
      comments: [loadedComment],
      outcomeOrderBooks: {
        Yes: askBook(55),
        No: book(45),
      },
    });
    const liveBook = {
      bids: [{ price: 52, amount: 100, total: 100 }],
      asks: [],
      spread: 0,
    };

    const state = marketDetailDataReducer(createMarketDetailDataState(initial), {
      type: "orderBookUpdated",
      marketId: initial.id,
      outcomeSetId: "Yes",
      orderBook: liveBook,
    });
    const view = composeMarketDetail(state, "7d");

    expect(view?.orderBook).toBe(liveBook);
    expect(view?.priceHistory.data).toEqual(history.data);
    expect(view?.comments).toEqual([loadedComment]);
  });

  it("does not let late REST books overwrite a newer live book", () => {
    const initial = yesNoMarket({
      outcomeOrderBooks: {
        Yes: book(50),
        No: book(45),
      },
    });
    const liveBook = book(58);
    const restBook = book(51);
    const stateWithLive = marketDetailDataReducer(createMarketDetailDataState(initial), {
      type: "orderBookUpdated",
      marketId: initial.id,
      outcomeSetId: "Yes",
      orderBook: liveBook,
    });

    const stateAfterRest = marketDetailDataReducer(stateWithLive, {
      type: "booksLoaded",
      marketId: initial.id,
      booksByOutcomeSetId: { Yes: restBook },
      replaceOutcomeSetIds: ["Yes"],
    });
    const view = composeMarketDetail(stateAfterRest, "7d");

    expect(view?.orderBook).toBe(liveBook);
  });

  it("retains a newer live trade when a stale REST snapshot completes", () => {
    const initial = yesNoMarket();
    const initialState = createMarketDetailDataState(initial);
    expect(initialState.registeredPrimitiveOutcomeIdsByConditionId[initial.id]).toEqual([
      "YES",
      "NO",
    ]);
    const liveTrade: LatestConfirmedTrade = {
      primitiveOutcomeId: "YES",
      fillId: "00000000-0000-0000-0000-000000000001",
      executedAt: "2026-08-18T00:00:00Z",
      eventOrder: "0001",
      priceTick: 620,
      divisibility: 1_000,
      faceAmountSubunits: 1000,
    };
    const stateWithLive = marketDetailDataReducer(initialState, {
      type: "confirmedTradeRecorded",
      conditionId: initial.id,
      trade: liveTrade,
    });

    expect(stateWithLive.confirmedTradesByConditionId[initial.id]).toEqual([liveTrade]);

    const repaired = marketDetailDataReducer(stateWithLive, {
      type: "marketSnapshotLoaded",
      detail: {
        ...initial,
        state: "closed",
        latestConfirmedTrades: [
          {
            ...liveTrade,
            fillId: "00000000-0000-0000-0000-000000000002",
            eventOrder: "0000",
          },
        ],
      },
    });

    expect(repaired.confirmedTradesByConditionId[initial.id]).toEqual([liveTrade]);
    const composed = composeMarketDetail(repaired, "7d");
    expect(composed?.latestConfirmedTrades).toEqual([liveTrade]);
    expect(composed && composed.type === "yesno" ? composed.currentOdds : null).toEqual({
      yes: 620,
      no: 380,
    });
  });

  it("rejects changed REST facts for a fill already accepted from live", () => {
    const initial = yesNoMarket();
    const liveTrade: LatestConfirmedTrade = {
      primitiveOutcomeId: "YES",
      fillId: "00000000-0000-0000-0000-000000000003",
      executedAt: "2026-08-18T00:00:00Z",
      eventOrder: "0001",
      priceTick: 620,
      divisibility: 1_000,
      faceAmountSubunits: 1000,
    };
    const stateWithLive = marketDetailDataReducer(createMarketDetailDataState(initial), {
      type: "confirmedTradeRecorded",
      conditionId: initial.id,
      trade: liveTrade,
    });

    const conflictingRest = marketDetailDataReducer(stateWithLive, {
      type: "marketSnapshotLoaded",
      detail: {
        ...initial,
        state: "closed",
        latestConfirmedTrades: [
          {
            ...liveTrade,
            eventOrder: "0002",
            priceTick: 180,
            faceAmountSubunits: 2000,
          },
        ],
      },
    });

    expect(conflictingRest.confirmedTradesByConditionId[initial.id]).toEqual([liveTrade]);
    const composed = composeMarketDetail(conflictingRest, "7d");
    expect(composed && composed.type === "yesno" ? composed.currentOdds : null).toEqual({
      yes: 620,
      no: 380,
    });
  });

  it.each([
    { latestConfirmedTradesValid: false, latestConfirmedTrades: [] },
    { registeredPrimitiveOutcomeIds: ["OTHER", "UNKNOWN"], divisibility: 1_000_000 },
  ])("retains validated price context across an invalid same-market refresh: %j", (change) => {
    const confirmed: LatestConfirmedTrade = {
      primitiveOutcomeId: "YES",
      fillId: "00000000-0000-0000-0000-000000000031",
      executedAt: "2026-08-18T00:00:00Z",
      eventOrder: "0001",
      priceTick: 610,
      divisibility: 1_000,
      faceAmountSubunits: 1000,
    };
    const initial = yesNoMarket({
      latestConfirmedTrades: [confirmed],
      latestConfirmedTradesValid: true,
    });
    const refreshed = marketDetailDataReducer(createMarketDetailDataState(initial), {
      type: "marketSnapshotLoaded",
      detail: { ...initial, ...change, title: "Updated metadata" } as MarketDetail,
    });
    const view = composeMarketDetail(refreshed, "7d");
    expect(view?.title).toBe("Updated metadata");
    expect(view?.divisibility).toBe(1000);
    expect(view?.registeredPrimitiveOutcomeIds).toEqual(["YES", "NO"]);
    expect(view?.latestConfirmedTradesValid).toBe(true);
    expect(view && view.type === "yesno" ? view.currentOdds : null).toEqual({ yes: 610, no: 390 });
    const live = marketDetailDataReducer(refreshed, {
      type: "confirmedTradeRecorded",
      conditionId: initial.id,
      trade: {
        ...confirmed,
        fillId: "00000000-0000-0000-0000-000000000032",
        eventOrder: "0002",
        priceTick: 650,
      },
    });
    const liveView = composeMarketDetail(live, "7d");
    expect(liveView && liveView.type === "yesno" ? liveView.currentOdds : null).toEqual({
      yes: 650,
      no: 350,
    });
  });

  it("accepts a validated live fill after an initially unavailable price snapshot", () => {
    const initial = yesNoMarket({ latestConfirmedTrades: [], latestConfirmedTradesValid: false });
    const state = marketDetailDataReducer(createMarketDetailDataState(initial), {
      type: "confirmedTradeRecorded",
      conditionId: initial.id,
      trade: {
        primitiveOutcomeId: "YES",
        fillId: "00000000-0000-0000-0000-000000000033",
        executedAt: "2026-08-18T00:00:00Z",
        eventOrder: "0001",
        priceTick: 610,
        divisibility: 1000,
        faceAmountSubunits: 1000,
      },
    });
    const view = composeMarketDetail(state, "7d");
    expect(view?.latestConfirmedTradesValid).toBe(false);
    expect(view && view.type === "yesno" ? view.currentOdds : null).toEqual({ yes: 610, no: 390 });
  });

  it("recovers a categorical live price without claiming that unknown outcomes never traded", () => {
    const initial = {
      ...categoricalMarket(),
      registeredPrimitiveOutcomeIds: ["outcome-0", "outcome-1", "outcome-2"],
      latestConfirmedTrades: [],
      latestConfirmedTradesValid: false,
    } as MarketDetail;
    const recovered = marketDetailDataReducer(createMarketDetailDataState(initial), {
      type: "confirmedTradeRecorded",
      conditionId: initial.id,
      trade: {
        primitiveOutcomeId: "outcome-0",
        fillId: "00000000-0000-0000-0000-000000000034",
        executedAt: "2026-08-18T00:00:00Z",
        eventOrder: "0001",
        priceTick: 610,
        divisibility: 1000,
        faceAmountSubunits: 1000,
      },
    });
    const view = composeMarketDetail(recovered, "7d");
    expect(view?.latestConfirmedTradesValid).toBe(false);
    expect(view?.priceRefreshUnavailable).toBe(true);
    expect(view?.type === "categorical" && view.outcomes.map((outcome) => outcome.odds)).toEqual([
      610,
      null,
      null,
    ]);
    const changedContext = marketDetailDataReducer(recovered, {
      type: "marketSnapshotLoaded",
      detail: {
        ...initial,
        divisibility: 1_000_000,
        registeredPrimitiveOutcomeIds: ["Other", "Unknown"],
      },
    });
    const retained = composeMarketDetail(changedContext, "7d");
    expect(retained?.divisibility).toBe(1000);
    expect(retained?.registeredPrimitiveOutcomeIds).toEqual(initial.registeredPrimitiveOutcomeIds);
    expect(retained?.latestConfirmedTradesValid).toBe(false);
    expect(
      retained?.type === "categorical" && retained.outcomes.map((outcome) => outcome.odds),
    ).toEqual([610, null, null]);
  });

  it("ignores a malformed live delta without erasing the confirmed price", () => {
    const confirmed: LatestConfirmedTrade = {
      primitiveOutcomeId: "YES",
      fillId: "00000000-0000-0000-0000-000000000021",
      executedAt: "2026-08-18T00:00:00Z",
      eventOrder: "0001",
      priceTick: 610,
      divisibility: 1_000,
      faceAmountSubunits: 1000,
    };
    const initial = yesNoMarket({
      latestConfirmedTrades: [confirmed],
      latestConfirmedTradesValid: true,
    });
    const initialState = createMarketDetailDataState(initial);
    const stateAfterMalformed = marketDetailDataReducer(initialState, {
      type: "confirmedTradeRecorded",
      conditionId: initial.id,
      trade: {
        ...confirmed,
        fillId: "malformed-fill-id",
        eventOrder: "0002",
        priceTick: 900,
      },
    });

    expect(stateAfterMalformed.confirmedTradesByConditionId[initial.id]).toEqual([confirmed]);
    const composed = composeMarketDetail(stateAfterMalformed, "7d");
    expect(composed?.latestConfirmedTrades).toEqual([confirmed]);
    expect(composed && composed.type === "yesno" ? composed.currentOdds : null).toEqual({
      yes: 610,
      no: 390,
    });
  });
});

describe("resolveTradeOrderBooks", () => {
  it("treats the public singleton book as complementary liquidity for categorical NO selections", () => {
    const market = categoricalMarket();
    market.outcomeOrderBooks = {
      Alice: {
        bids: [{ price: 60, amount: 100, total: 100 }],
        asks: [{ price: 35, amount: 100, total: 100 }],
        spread: 25,
      },
    };

    const books = resolveTradeOrderBooks(market, {
      side: "no",
      outcomeId: "outcome-0",
    });

    expect(books?.outcomeSets.selectedOutcomeSetId).toBe("Bob|Carol");
    expect(books?.selectedBook).toBeNull();
    expect(books?.complementBook).toBe(market.outcomeOrderBooks.Alice);
  });

  it("uses the public singleton book as direct liquidity for categorical YES selections", () => {
    const market = categoricalMarket();
    market.outcomeOrderBooks = { Alice: askBook(35) };

    const books = resolveTradeOrderBooks(market, {
      side: "yes",
      outcomeId: "outcome-0",
    });

    expect(books?.outcomeSets.selectedOutcomeSetId).toBe("Alice");
    expect(books?.selectedBook).toBe(market.outcomeOrderBooks.Alice);
    expect(books?.complementBook).toBeNull();
  });
});

describe("pending top-up order intent", () => {
  it("binds a sat top-up intent to market, selection, amount, comment, and required subunits", () => {
    const market = yesNoMarket({
      id: "condition-sat",
      baseAsset: "sat",
      baseUnit: "sats",
      divisibility: 1_000,
    });

    const intent = buildPendingTopUpOrderIntent({
      market,
      tradeSelection: { side: "yes" },
      tradeAmount: 2,
      tradeSide: "Buy",
      comment: "  auto after top-up  ",
      baseAsset: "sat",
      required: 900,
      inputGeneration: 7,
    });

    expect(intent).toMatchObject({
      marketId: "condition-sat",
      selectionKey: "yes:",
      tradeAmount: 2,
      tradeSide: "Buy",
      comment: "auto after top-up",
      baseAsset: "sat",
      required: 900,
      inputGeneration: 7,
    });
    expect(
      intent &&
        pendingTopUpOrderIntentMatches(intent, {
          market,
          tradeSelection: { side: "yes" },
          tradeAmount: 2,
          tradeSide: "Buy",
        }),
    ).toBe(true);
  });

  it("drops a pending top-up intent when amount or selection changes before success", () => {
    const market = yesNoMarket({ id: "condition-sat", baseAsset: "sat" });
    const intent = buildPendingTopUpOrderIntent({
      market,
      tradeSelection: { side: "yes" },
      tradeAmount: 2,
      tradeSide: "Buy",
      baseAsset: "sat",
      required: 1_998,
    });

    expect(intent).not.toBeNull();
    expect(
      pendingTopUpOrderIntentMatches(intent!, {
        market,
        tradeSelection: { side: "yes" },
        tradeAmount: 3,
        tradeSide: "Buy",
      }),
    ).toBe(false);
    expect(
      pendingTopUpOrderIntentMatches(intent!, {
        market,
        tradeSelection: { side: "no" },
        tradeAmount: 2,
        tradeSide: "Buy",
      }),
    ).toBe(false);
  });
});
