// The real Dexie live query starts only with an IndexedDB global.
import "@/i18n";
import "fake-indexeddb/auto";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  walletRecoveryEmptyIsTerminal,
  type WalletRecoveryStatus,
} from "@bitcaster/client-sdk/walletRecoveryStatus";
import { beginWalletRecoveryPass, walletRecoveryTag } from "@/lib/walletRecoveryPassSummary";

// The funds and positions reads of the Portfolio are typed holdings reads
// (issue #161). The real live query runs. Only the custody sources, the
// engine and the wallet profile are replaced.

const { SCOPE_ID, MINT_URL } = vi.hoisted(() => ({
  SCOPE_ID: "custody:wallet:" + "a".repeat(64),
  MINT_URL: "https://mint.example",
}));

const mocks = vi.hoisted(() => {
  let activation: Readonly<{ scopeId: string | null; epoch: number }> = Object.freeze({
    scopeId: null,
    epoch: 0,
  });
  const listeners = new Set<() => void>();
  return {
    readFunds: vi.fn(),
    readPositions: vi.fn(),
    catalogue: vi.fn(),
    activation: () => activation,
    activate(scopeId: string | null) {
      activation = Object.freeze({ scopeId, epoch: activation.epoch + 1 });
      for (const listener of [...listeners]) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
});

vi.mock("@/stores/proof-db", () => ({
  db: {},
  getCanonicalCurrentProofs: mocks.readFunds,
  isCtfProof: () => false,
}));
vi.mock("@/stores/portfolio-custody", () => ({
  readCanonicalPortfolioCustody: mocks.readPositions,
}));
vi.mock("@/stores/wallet", () => {
  const state = {
    setupComplete: true,
    mnemonic: "test mnemonic",
    mints: [{ url: MINT_URL }],
    activeMintUrl: `${MINT_URL}/`,
  };
  return { useWalletStore: (selector: (value: typeof state) => unknown) => selector(state) };
});
vi.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (state: object) => unknown) =>
    selector({ nostrProfile: null, signerConnectionStatus: "disconnected" }),
}));
vi.mock("@/stores/activity-log", () => ({
  useActivityLogStore: (selector: (state: object) => unknown) => selector({ items: [] }),
}));
vi.mock("@/hooks/useActivityCatalogue", () => ({
  useActivityCatalogue: (activity: unknown) => activity,
}));
vi.mock("@/lib/browserWalletProfile", () => ({
  browserWalletIdFromMnemonic: () => "a".repeat(64),
  browserWalletScopeIdFromMnemonic: () => SCOPE_ID,
  activeBrowserWalletScopeId: () => mocks.activation().scopeId,
  activeBrowserWalletActivation: mocks.activation,
  subscribeBrowserWalletActivation: mocks.subscribe,
}));
vi.mock("@/lib/nostr", () => ({
  getNostrSignerRevision: () => 0,
  subscribeToNostrSignerRevision: () => () => {},
}));
vi.mock("@/lib/markets", () => ({
  // The display-only projection stays unread, so only the local reads decide.
  createAuthenticatedBrowserEngineClient: () => ({
    getPortfolio: () => new Promise(() => {}),
    getAssetMonitoringAssets: () => new Promise(() => {}),
  }),
}));
vi.mock("@/lib/marketHub", () => ({
  observePortfolioValuations: () => ({
    replaceConditionIds: async () => {},
    dispose: () => {},
  }),
}));
vi.mock("@/lib/marketCatalogueBatches", () => ({
  loadMarketCatalogue: mocks.catalogue,
}));

import { usePortfolioState } from "../usePortfolioState";

function currentTag() {
  return walletRecoveryTag(mocks.activation() as { scopeId: string; epoch: number }, [MINT_URL]);
}

function completedAfter(passSeq: number): WalletRecoveryStatus {
  return { kind: "completed", tag: currentTag(), passSeq, coverage: "full" };
}

function completePass(): void {
  const pass = beginWalletRecoveryPass(currentTag(), () => true);
  pass.complete();
}

beforeEach(() => {
  mocks.activate(SCOPE_ID);
  mocks.readFunds.mockResolvedValue([]);
  mocks.readPositions.mockResolvedValue([]);
  mocks.catalogue.mockResolvedValue(new Map());
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("usePortfolioState holdings reads", () => {
  it.each([
    { resultValue: 1, payout: 250_000, winner: true, loser: false, pending: false },
    {
      reason: "outage",
      resultValue: 1,
      payout: 250_000,
      winner: true,
      loser: false,
      pending: false,
    },
    { resultValue: 0, payout: 0, winner: false, loser: true, pending: false },
    { resultValue: null, payout: null, winner: false, loser: false, pending: true },
    // Before its result, the token has the value of the last index.
    { end: 3, resultValue: null, payout: 750_000, winner: false, loser: false, pending: true },
    { index: 2, resultValue: null, payout: 500_000, winner: false, loser: false, pending: false },
    { index: null, resultValue: null, payout: null, winner: false, loser: false, pending: false },
  ])(
    "shows a numeric HI holding at result $resultValue, end $end, and index $index",
    async ({ reason = "knock-out", index, end, resultValue, payout, winner, loser, pending }) => {
      const open = index !== undefined;
      const conditionId = "ab".repeat(32);
      mocks.readPositions.mockResolvedValue([
        {
          normalizedMint: MINT_URL,
          conditionId,
          unit: "msat",
          assetKind: "conditional",
          outcomeCollection: "HI",
          baseAsset: "sat",
          amount: 1_000_000,
          receivedAtMs: 1,
          selectability: "selectable",
          claimRecoveryPending: false,
        },
      ]);
      mocks.catalogue.mockResolvedValue(
        new Map([
          [
            conditionId,
            {
              conditionId,
              state: open ? "open" : "closed",
              outcomes: ["HI", "LO"],
              divisibility: 1_000_000,
              title: "usd1-n10-000001",
              numeric: { lower: 0, upper: 4, feed: "usd1", unit: "msats/USD", slot: "n10" },
              numericStatus: {
                resultValue,
                end: open ? null : { reason, print: end === undefined ? null : { index: end } },
                index: index == null ? null : { value: index },
              },
            },
          ],
        ]),
      );
      const view = renderHook(() => usePortfolioState());
      await waitFor(() => expect(view.result.current.positions).toHaveLength(1));
      expect(mocks.catalogue).toHaveBeenCalledWith([conditionId], { includeNumeric: true });
      expect(view.result.current.positions[0]).toMatchObject({
        marketTitle: "US dollar 10x",
        futures: { ended: open ? null : reason === "knock-out" ? "early" : "on-time" },
        outcomeLabel: "HI",
        status: open ? "active" : "closed",
        currentValueMsat: payout ?? 0,
        valueKnown: payout !== null,
        isWinner: winner,
        isLoser: loser,
        isPending: pending,
        canClaimPayout: winner,
        canDiscard: false,
      });
      view.unmount();
    },
  );

  it("offers the next market only for a position at the active mint", async () => {
    const conditionId = "ab".repeat(32);
    const position = {
      normalizedMint: MINT_URL,
      conditionId,
      unit: "msat",
      assetKind: "conditional",
      outcomeCollection: "HI",
      baseAsset: "sat",
      amount: 1_000_000,
      receivedAtMs: 1,
      selectability: "selectable",
      claimRecoveryPending: false,
    };
    mocks.readPositions.mockResolvedValue([
      position,
      { ...position, normalizedMint: "https://other-mint.test" },
    ]);
    mocks.catalogue.mockResolvedValue(
      new Map([
        [
          conditionId,
          {
            conditionId,
            state: "open",
            outcomes: ["HI", "LO"],
            divisibility: 1_000_000,
            numeric: { lower: 0, upper: 4, feed: "usd1", unit: "msats/USD", slot: "w202703261500" },
            numericStatus: {
              resultValue: null,
              end: null,
              index: null,
              currentConditionId: "cd".repeat(32),
            },
          },
        ],
      ]),
    );
    const { result } = renderHook(() => usePortfolioState());
    await waitFor(() => expect(result.current.positions).toHaveLength(2));
    expect(result.current.positions.map((p) => [p.mintUrl, p.futures?.next])).toEqual(
      expect.arrayContaining([
        [MINT_URL, true],
        ["https://other-mint.test", false],
      ]),
    );
  });

  it("is unhydrated, not empty, before the first read completes", () => {
    mocks.readFunds.mockReturnValue(new Promise(() => {}));
    mocks.readPositions.mockReturnValue(new Promise(() => {}));

    const { result } = renderHook(() => usePortfolioState());

    expect(result.current.holdings.funds).toEqual({ kind: "unhydrated" });
    expect(result.current.holdings.positions).toEqual({ kind: "unhydrated" });
  });

  it("gives a failed read, not an empty list, when custody is unavailable", async () => {
    mocks.readFunds.mockResolvedValue(null);
    mocks.readPositions.mockResolvedValue(null);

    const { result } = renderHook(() => usePortfolioState());

    await waitFor(() => expect(result.current.holdings.funds).toEqual({ kind: "failed" }));
    await waitFor(() => expect(result.current.holdings.positions).toEqual({ kind: "failed" }));
    const status = completedAfter(0);
    expect(walletRecoveryEmptyIsTerminal(status, result.current.holdings.funds)).toBe(false);
    expect(walletRecoveryEmptyIsTerminal(status, result.current.holdings.positions)).toBe(false);
    // The shared status row reports a failed local read. The monitoring notice does not.
    expect(result.current.monitoring.error).toBeNull();
  });

  it("gives a failed read instead of a thrown error", async () => {
    mocks.readFunds.mockRejectedValue(new Error("IndexedDB is unavailable"));
    mocks.readPositions.mockRejectedValue(new Error("IndexedDB is unavailable"));

    const { result } = renderHook(() => usePortfolioState());

    await waitFor(() => expect(result.current.holdings.funds).toEqual({ kind: "failed" }));
    await waitFor(() => expect(result.current.holdings.positions).toEqual({ kind: "failed" }));
    expect(walletRecoveryEmptyIsTerminal(completedAfter(0), result.current.holdings.funds)).toBe(
      false,
    );
  });

  it("reads again after each completed pass, so an empty read before the pass is not final", async () => {
    const { result } = renderHook(() => usePortfolioState());
    await waitFor(() => expect(result.current.holdings.funds.kind).toBe("ok"));
    const before = result.current.holdings.funds;
    const readsBefore = mocks.readFunds.mock.calls.length;

    // The pass completes after this empty read began.
    act(() => completePass());
    const status = completedAfter(1);
    expect(walletRecoveryEmptyIsTerminal(status, before)).toBe(false);

    await waitFor(() =>
      expect(result.current.holdings.funds).toMatchObject({ kind: "ok", afterPassSeq: 1 }),
    );
    await waitFor(() =>
      expect(result.current.holdings.positions).toMatchObject({ kind: "ok", afterPassSeq: 1 }),
    );
    expect(mocks.readFunds.mock.calls.length).toBeGreaterThan(readsBefore);
    expect(walletRecoveryEmptyIsTerminal(status, result.current.holdings.funds)).toBe(true);
    expect(walletRecoveryEmptyIsTerminal(status, result.current.holdings.positions)).toBe(true);
  });

  it("tags each read with its activation, so a read of an earlier activation is not final", async () => {
    const { result } = renderHook(() => usePortfolioState());
    await waitFor(() => expect(result.current.holdings.funds.kind).toBe("ok"));
    const earlier = result.current.holdings.funds;

    act(() => mocks.activate(SCOPE_ID));

    expect(walletRecoveryEmptyIsTerminal(completedAfter(0), earlier)).toBe(false);
    await waitFor(() =>
      expect(result.current.holdings.funds).toMatchObject({ kind: "ok", tag: currentTag() }),
    );
    expect(walletRecoveryEmptyIsTerminal(completedAfter(0), result.current.holdings.funds)).toBe(
      true,
    );
  });
});
