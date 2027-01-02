import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { FunderShare, Position, RefusedFunding } from "@/types/portfolio";
import { I18nextProvider } from "react-i18next";
import i18n from "@/i18n";
import { useNotificationsStore } from "@/stores/notifications";
import { useTradeRetryRequest } from "@/stores/tradeRetryRequest";

// --- mocks -----------------------------------------------------------------

const removeProofs = vi.fn().mockResolvedValue(undefined);
const cashuMocks = vi.hoisted(() => {
  const walletListeners = new Set<
    (current: { mnemonic: string }, previous: { mnemonic: string }) => void
  >();
  const walletState = new Proxy(
    { mnemonic: "fresh fake wallet seed" },
    {
      set(target, property, value) {
        const previous = { ...target };
        Reflect.set(target, property, value);
        walletListeners.forEach((listener) => listener({ ...target }, previous));
        return true;
      },
    },
  );
  return {
    claimPortfolioPosition: vi.fn(),
    removePortfolioPosition: vi.fn(),
    addActivity: vi.fn(),
    recordCashOut: vi.fn(),
    cashOutFunderShare: vi.fn(),
    takeBackFunding: vi.fn(),
    navigate: vi.fn(),
    walletState,
    walletListeners,
  };
});

vi.mock("@/stores/proof-db", () => ({
  removeProofs: (...args: unknown[]) => removeProofs(...args),
}));

vi.mock("@/lib/browserPortfolioClaim", () => ({
  claimPortfolioPosition: cashuMocks.claimPortfolioPosition,
}));
vi.mock("@/lib/browserPortfolioRemove", () => ({
  removePortfolioPosition: cashuMocks.removePortfolioPosition,
}));

vi.mock("react-router", () => {
  const location = { key: "default", pathname: "/portfolio", search: "" };
  const searchParams = new URLSearchParams();
  return {
    useNavigate: () => cashuMocks.navigate,
    useLocation: () => location,
    useSearchParams: () => [searchParams],
  };
});

vi.mock("@/components/deposit-withdraw/DepositWithdrawOverlay", () => ({
  DepositWithdrawOverlay: ({ mode }: { mode: string }) => (
    <div data-testid="payment-overlay">{mode}</div>
  ),
}));

vi.mock("@/stores/settings", () => {
  const state = { nostrSignerMode: "none", nostrProfile: null, relays: [] };
  return {
    useSettingsStore: Object.assign((selector: (s: unknown) => unknown) => selector(state), {
      getState: () => state,
      subscribe: () => () => {},
    }),
  };
});

vi.mock("@/stores/activity-log", () => ({
  useActivityLogStore: (selector: (s: unknown) => unknown) =>
    selector({ items: [], addActivity: cashuMocks.addActivity }),
}));

vi.mock("@/stores/wallet", () => ({
  useBalance: () => 0,
  useWalletStore: Object.assign((select: (s: object) => unknown) => select({}), {
    getState: () => cashuMocks.walletState,
    subscribe: (
      listener: (current: { mnemonic: string }, previous: { mnemonic: string }) => void,
    ) => {
      cashuMocks.walletListeners.add(listener);
      return () => cashuMocks.walletListeners.delete(listener);
    },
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
    activeBrowserWalletScopeId: () => cashuMocks.walletState.mnemonic,
    activeBrowserWalletActivation: () => noActivation,
    subscribeBrowserWalletActivation: () => () => {},
    browserWalletIdFromMnemonic: (mnemonic: string) =>
      mnemonic === "other fake wallet seed" ? "b".repeat(64) : "a".repeat(64),
    isActiveBrowserWalletId: (walletId: string, mnemonic: string) =>
      mnemonic === cashuMocks.walletState.mnemonic &&
      walletId === (mnemonic === "other fake wallet seed" ? "b".repeat(64) : "a".repeat(64)),
  };
});

// usePortfolioState is heavy (Dexie live queries + fetch); supply fixed state.
let mockPositions: Position[] = [];
let mockPositionsTab: "active" | "closed" = "closed";
const setPositionsTab = vi.fn();
vi.mock("../usePortfolioState", () => ({
  usePortfolioState: () => ({
    walletState: "ready",
    baseCurrency: "BTC",
    selectedTimeRange: "ALL",
    plChartData: { "1D": [], "1W": [], "1M": [], ALL: [] },
    stats: {
      positionsValueMsat: 0,
      totalValueMsat: 0,
      predictionsCount: 0,
    },
    positions: mockPositions,
    recordCashOut: cashuMocks.recordCashOut,
    funds: [],
    holdings: { funds: { kind: "unhydrated" }, positions: { kind: "unhydrated" } },
    activity: [],
    createdMarkets: [],
    positionsTab: mockPositionsTab,
    setSelectedTimeRange: vi.fn(),
    setPositionsTab,
    saveProfile: vi.fn(),
  }),
}));

let mockShares: FunderShare[] = [];
vi.mock("@/hooks/useFunderShares", () => ({
  useFunderShares: () => ({ shares: mockShares, cashOut: cashuMocks.cashOutFunderShare }),
}));
let mockFundings: RefusedFunding[] = [];
vi.mock("@/hooks/useRefusedFundings", () => ({
  useRefusedFundings: () => ({ fundings: mockFundings, takeBack: cashuMocks.takeBackFunding }),
}));

import { PortfolioPage } from "../PortfolioPage";

function closedPosition(overrides: Partial<Position>): Position {
  return {
    id: "cond1-A|B",
    marketId: "cond1-A|B",
    marketTitle: "Lost market",
    marketImageUrl: "/test-market.svg",
    baseAsset: "sat",
    divisibility: 1_000,
    side: "Outcome",
    outcomeId: "A|B",
    outcomeLabel: "A|B",
    shares: 100,
    currentValueMsat: 0,
    status: "closed",
    isWinner: false,
    isLoser: true,
    isPending: false,
    acquiredDate: new Date(0).toISOString(),
    mintUrl: "https://mint.example",
    ...overrides,
  };
}

type Operation = "claim" | "remove";
const coordinator = (operation: Operation) =>
  operation === "claim" ? cashuMocks.claimPortfolioPosition : cashuMocks.removePortfolioPosition;
function positionFor(operation: Operation, overrides: Partial<Position> = {}) {
  return closedPosition({
    isWinner: operation === "claim",
    isLoser: operation === "remove",
    canClaimPayout: operation === "claim",
    ...overrides,
  });
}
const removalConfirmation = () => screen.getByTestId("position-removal-confirmation");
const actionDialog = () => screen.getByRole("dialog", { name: "Position action" });
async function startAction(operation: Operation, confirm = true) {
  await userEvent.click(
    screen.getByLabelText(operation === "claim" ? /^cash out /i : /remove losing token for/i),
  );
  if (operation === "remove" && confirm) {
    await userEvent.click(within(removalConfirmation()).getByRole("button", { name: "Remove" }));
  }
}
function expectCommittedPayout(amount = 125) {
  expect(cashuMocks.addActivity).toHaveBeenCalledOnce();
  expect(cashuMocks.addActivity).toHaveBeenCalledWith(
    expect.objectContaining({
      walletId: "a".repeat(64),
      type: "payout_claimed",
      amountSubunits: amount,
      status: "completed",
    }),
  );
}
const claimFailure = {
  code: "claim-failed",
  category: "counter-readiness",
  message: "private protocol material",
  attemptRef: "claim-attempt-456",
  operationRef: "operation-789",
};
const removeFailure = {
  code: "remove-failed",
  stage: "local-commit",
  attemptRef: "remove-attempt",
  message: "private protocol material",
};

describe("PortfolioPage position action dialogs", () => {
  beforeEach(() => {
    cashuMocks.walletState.mnemonic = "fresh fake wallet seed";
    for (const operation of ["claim", "remove"] as const) {
      coordinator(operation).mockReset();
      coordinator(operation).mockResolvedValue({ kind: "completed", committedPayoutAmount: 0 });
    }
    cashuMocks.addActivity.mockReset();
    cashuMocks.recordCashOut.mockReset();
    cashuMocks.cashOutFunderShare.mockReset();
    mockShares = [];
    useNotificationsStore.getState().clear();
    removeProofs.mockReset();
    removeProofs.mockResolvedValue(undefined);
    mockPositions = [closedPosition({})];
    mockPositionsTab = "closed";
  });

  it.each(["claim", "remove"] as const)(
    "shows %s progress and keeps a late committed payout under its captured wallet",
    async (operation) => {
      mockPositions = [positionFor(operation)];
      let commit!: (leg: { keysetId: string; payoutAmount: number }) => void;
      let finish!: (result: { kind: "pending"; committedPayoutAmount: number }) => void;
      coordinator(operation).mockImplementationOnce(({ onCommittedLeg }) => {
        commit = onCommittedLeg;
        return new Promise((resolve) => {
          finish = resolve;
        });
      });
      const view = render(<PortfolioPage />);
      await startAction(operation);
      expect(screen.getByRole("status")).toHaveTextContent(
        operation === "claim" ? "Claiming your payout" : "Removing the token",
      );
      // A repeated action must not start another coordinator.
      if (operation === "claim") await userEvent.click(screen.getByLabelText(/^cash out /i));
      else expect(screen.queryByLabelText(/remove losing token for/i)).not.toBeInTheDocument();
      expect(coordinator(operation)).toHaveBeenCalledOnce();
      cashuMocks.walletState.mnemonic = "other fake wallet seed";
      view.rerender(<PortfolioPage />);
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      await act(async () => {
        commit({ keysetId: "winning-leg", payoutAmount: 125 });
        finish({ kind: "pending", committedPayoutAmount: 125 });
      });
      expectCommittedPayout();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    },
  );

  it("keeps slow removal in place and synchronously rejects duplicate confirmation", async () => {
    let finish!: (value: { kind: string; committedPayoutAmount: number }) => void;
    cashuMocks.removePortfolioPosition.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    render(<PortfolioPage />);
    await startAction("remove", false);
    const confirm = within(removalConfirmation()).getByRole("button", { name: "Remove" });
    act(() => {
      fireEvent.click(confirm);
      fireEvent.click(confirm);
    });
    expect(cashuMocks.removePortfolioPosition).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Removing the token");
    await act(async () => finish({ kind: "completed", committedPayoutAmount: 0 }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("invalidates confirmation across batched wallet A to B to A", async () => {
    render(<PortfolioPage />);
    await startAction("remove", false);
    const confirm = within(removalConfirmation()).getByRole("button", { name: "Remove" });
    act(() => {
      cashuMocks.walletState.mnemonic = "other fake wallet seed";
      cashuMocks.walletState.mnemonic = "fresh fake wallet seed";
      fireEvent.click(confirm);
    });
    expect(cashuMocks.removePortfolioPosition).not.toHaveBeenCalled();
    expect(screen.queryByTestId("position-removal-confirmation")).not.toBeInTheDocument();
  });

  it.each(["claim", "remove"] as const)(
    "keeps a newer operation busy after stale %s completion",
    async (kind) => {
      mockPositions = [positionFor(kind)];
      const finish: Array<(value: { kind: string; committedPayoutAmount: number }) => void> = [];
      coordinator(kind).mockImplementation(() => new Promise((resolve) => finish.push(resolve)));
      render(<PortfolioPage />);
      await startAction(kind);
      act(() => {
        cashuMocks.walletState.mnemonic = "other fake wallet seed";
        cashuMocks.walletState.mnemonic = "fresh fake wallet seed";
      });
      await startAction(kind);
      expect(coordinator(kind)).toHaveBeenCalledTimes(2);
      await act(async () => finish[0]({ kind: "pending", committedPayoutAmount: 0 }));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(screen.getByRole("status")).toHaveTextContent(
        kind === "claim" ? "Claiming your payout" : "Removing the token",
      );
      await act(async () => finish[1]({ kind: "completed", committedPayoutAmount: 0 }));
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
    },
  );

  it("does not publish stale removal feedback after unmount", async () => {
    let finish!: (value: { kind: string; committedPayoutAmount: number }) => void;
    cashuMocks.removePortfolioPosition.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const view = render(<PortfolioPage />);
    await startAction("remove");
    view.unmount();
    await act(async () => finish({ kind: "pending", committedPayoutAmount: 0 }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it.each(["completed", "unmounted", "pending", "error"])(
    "ends only the matching won notice on a positive completed cash out (%s)",
    async (kind) => {
      const position = positionFor("claim");
      mockPositions = [position];
      for (const scope of [cashuMocks.walletState.mnemonic, "other"]) {
        useNotificationsStore.getState().add({
          id: `cond1-position_result-${scope}`,
          kind: "position_won",
          orderId: "",
          conditionId: "cond1",
          marketId: position.marketId,
          filledAmountSubunits: 0,
          remainingAmountSubunits: 0,
          unit: "sat",
          occurredAt: 1,
          read: false,
        });
      }
      const view = render(<PortfolioPage />);
      cashuMocks.claimPortfolioPosition.mockImplementation(async () => {
        if (kind === "unmounted") view.unmount();
        return {
          kind: kind === "unmounted" ? "completed" : kind,
          committedPayoutAmount: 1234,
          error: claimFailure,
        };
      });
      await startAction("claim");
      const notices = useNotificationsStore.getState().items;
      if (kind === "completed" || kind === "unmounted") {
        expect(notices.map((n) => n.id)).toEqual(["cond1-position_result-other"]);
        if (kind === "completed")
          expect(cashuMocks.recordCashOut).toHaveBeenCalledWith(position.id);
      } else {
        expect(notices).toHaveLength(2);
        expect(cashuMocks.recordCashOut).not.toHaveBeenCalled();
      }
    },
  );

  async function claimWithTimers() {
    await act(async () => fireEvent.click(screen.getByLabelText(/^cash out /i)));
  }

  it("celebrates only completed exact fractional credit and never hides a residual holding", async () => {
    vi.useFakeTimers();
    try {
      mockPositions = [positionFor("claim")];
      cashuMocks.claimPortfolioPosition.mockResolvedValue({
        kind: "completed",
        committedPayoutAmount: 1234,
      });
      const view = render(<PortfolioPage />);
      await claimWithTimers();
      const snapshot = screen.getByTestId("claim-celebration");
      expect(within(snapshot).getByRole("group", { name: "1.234 sats" })).toBeVisible();
      mockPositions = [positionFor("claim", { marketTitle: "Residual holding", shares: 7 })];
      view.rerender(<PortfolioPage />);
      expect(screen.getByText("Residual holding")).toBeVisible();
      expect(snapshot).toHaveTextContent("Lost market");
      await act(async () => vi.advanceTimersByTimeAsync(2999));
      expect(screen.getByTestId("claim-celebration")).toBeInTheDocument();
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(screen.queryByTestId("claim-celebration")).not.toBeInTheDocument();
      expect(screen.getByText("Residual holding")).toBeVisible();
      expect(removeProofs).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN])(
    "does not celebrate invalid/zero completed credit %s",
    async (amount) => {
      mockPositions = [positionFor("claim")];
      cashuMocks.claimPortfolioPosition.mockResolvedValue({
        kind: "completed",
        committedPayoutAmount: amount,
      });
      render(<PortfolioPage />);
      await startAction("claim");
      expect(screen.queryByTestId("claim-celebration")).not.toBeInTheDocument();
    },
  );

  it.each(["pending", "partial", "error", "stopped"])(
    "does not celebrate %s despite a committed leg",
    async (kind) => {
      mockPositions = [positionFor("claim")];
      cashuMocks.claimPortfolioPosition.mockImplementation(async ({ onCommittedLeg }) => {
        onCommittedLeg({ payoutAmount: 1234, keysetId: "credited" });
        return { kind, committedPayoutAmount: 1234, error: claimFailure };
      });
      render(<PortfolioPage />);
      await startAction("claim");
      expectCommittedPayout(1234);
      expect(screen.queryByTestId("claim-celebration")).not.toBeInTheDocument();
    },
  );

  it("creates one snapshot from the terminal result, not repeated credit callbacks", async () => {
    mockPositions = [positionFor("claim")];
    cashuMocks.claimPortfolioPosition.mockImplementation(async ({ onCommittedLeg }) => {
      onCommittedLeg({ payoutAmount: 1000, keysetId: "one" });
      onCommittedLeg({ payoutAmount: 2000, keysetId: "two" });
      expect(screen.queryByTestId("claim-celebration")).not.toBeInTheDocument();
      return { kind: "completed", committedPayoutAmount: 3000 };
    });
    render(<PortfolioPage />);
    await startAction("claim");
    expect(screen.getAllByTestId("claim-celebration")).toHaveLength(1);
    expect(
      within(screen.getByTestId("claim-celebration")).getByRole("group", { name: "3 sats" }),
    ).toBeVisible();
  });

  it("expires only the matching completed claim while a newer same-id claim stays visible", async () => {
    vi.useFakeTimers();
    try {
      mockPositions = [positionFor("claim")];
      cashuMocks.claimPortfolioPosition.mockResolvedValue({
        kind: "completed",
        committedPayoutAmount: 1000,
      });
      render(<PortfolioPage />);
      await claimWithTimers();
      await act(async () => vi.advanceTimersByTimeAsync(1000));
      cashuMocks.claimPortfolioPosition.mockResolvedValue({
        kind: "completed",
        committedPayoutAmount: 2000,
      });
      await claimWithTimers();
      expect(screen.getAllByTestId("claim-celebration")).toHaveLength(2);
      await act(async () => vi.advanceTimersByTimeAsync(2000));
      const remaining = screen.getByTestId("claim-celebration");
      expect(within(remaining).getByRole("group", { name: "2 sats" })).toBeVisible();
      await act(async () => vi.advanceTimersByTimeAsync(1000));
      expect(screen.queryByTestId("claim-celebration")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the unverified warning after the completed credit celebration expires", async () => {
    vi.useFakeTimers();
    try {
      mockPositions = [positionFor("claim")];
      cashuMocks.claimPortfolioPosition.mockResolvedValue({
        kind: "completed",
        committedPayoutAmount: 125,
        oracleEvidence: { status: "unverified" },
      });
      render(<PortfolioPage />);
      await claimWithTimers();
      expect(screen.getByTestId("claim-celebration")).toBeInTheDocument();
      expect(actionDialog()).toHaveTextContent("evidence from the intended oracle");
      await act(async () => vi.advanceTimersByTimeAsync(3000));
      expect(screen.queryByTestId("claim-celebration")).not.toBeInTheDocument();
      expect(actionDialog()).toHaveTextContent("evidence from the intended oracle");
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops celebration across batched wallet changes and rejects old positive completion", async () => {
    mockPositions = [positionFor("claim")];
    let finish!: (value: { kind: string; committedPayoutAmount: number }) => void;
    cashuMocks.claimPortfolioPosition.mockResolvedValueOnce({
      kind: "completed",
      committedPayoutAmount: 1000,
    });
    cashuMocks.claimPortfolioPosition.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    render(<PortfolioPage />);
    await startAction("claim");
    expect(screen.getByTestId("claim-celebration")).toBeInTheDocument();
    await startAction("claim");
    act(() => {
      cashuMocks.walletState.mnemonic = "other fake wallet seed";
      cashuMocks.walletState.mnemonic = "fresh fake wallet seed";
    });
    await act(async () => finish({ kind: "completed", committedPayoutAmount: 2000 }));
    expect(screen.queryByTestId("claim-celebration")).not.toBeInTheDocument();
  });

  it("does not create or retain celebration after unmount", async () => {
    vi.useFakeTimers();
    try {
      mockPositions = [positionFor("claim")];
      cashuMocks.claimPortfolioPosition.mockResolvedValue({
        kind: "completed",
        committedPayoutAmount: 1000,
      });
      const view = render(<PortfolioPage />);
      await claimWithTimers();
      view.unmount();
      await act(async () => vi.advanceTimersByTimeAsync(3000));
      expect(screen.queryByTestId("claim-celebration")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("claims an unvalued local winner with the exact canonical target", async () => {
    mockPositions = [
      positionFor("claim", {
        id: "cond1-A",
        marketId: "cond1-A",
        outcomeId: "A",
        outcomeLabel: "A",
        currentValueMsat: 0,
        valueKnown: false,
      }),
    ];
    render(<PortfolioPage />);
    await startAction("claim");
    expect(cashuMocks.claimPortfolioPosition).toHaveBeenCalledWith(
      expect.objectContaining({
        mintUrl: "https://mint.example",
        conditionId: "cond1",
        outcomeCollection: "A",
      }),
    );
    expect(cashuMocks.addActivity).not.toHaveBeenCalled();
  });

  it("keeps the irreversible deletion warning in the Japanese confirmation", async () => {
    render(
      <I18nextProvider i18n={i18n.cloneInstance({ lng: "ja" })}>
        <PortfolioPage />
      </I18nextProvider>,
    );
    await userEvent.click(screen.getByLabelText(/ハズレのトークンを削除/));
    const dialog = removalConfirmation();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(dialog).toHaveTextContent("このハズレのトークンをウォレットから削除しますか？");
    expect(dialog).toHaveTextContent("元に戻せません。");
    expect(cashuMocks.removePortfolioPosition).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole("button", { name: "キャンセル" }));
    expect(cashuMocks.removePortfolioPosition).not.toHaveBeenCalled();
  });

  it("passes the explicitly confirmed target to removal without deleting cached proofs", async () => {
    render(<PortfolioPage />);
    await startAction("remove", false);
    expect(removalConfirmation()).toHaveTextContent("cannot be undone");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(cashuMocks.removePortfolioPosition).not.toHaveBeenCalled();
    await userEvent.click(within(removalConfirmation()).getByRole("button", { name: "Remove" }));
    expect(cashuMocks.removePortfolioPosition).toHaveBeenCalledWith(
      expect.objectContaining({
        mintUrl: "https://mint.example",
        conditionId: "cond1",
        outcomeCollection: "A|B",
      }),
    );
    expect(removeProofs).not.toHaveBeenCalled();
    expect(cashuMocks.claimPortfolioPosition).not.toHaveBeenCalled();
  });

  it.each(["Cancel", "Escape"] as const)(
    "makes no coordinator call after %s",
    async (dismissal) => {
      render(<PortfolioPage />);
      await startAction("remove", false);
      if (dismissal === "Cancel") {
        await userEvent.click(
          within(removalConfirmation()).getByRole("button", { name: "Cancel" }),
        );
      } else {
        fireEvent.keyDown(removalConfirmation(), { key: "Escape" });
      }
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(cashuMocks.removePortfolioPosition).not.toHaveBeenCalled();
      expect(cashuMocks.claimPortfolioPosition).not.toHaveBeenCalled();
      expect(removeProofs).not.toHaveBeenCalled();
    },
  );

  it("discards an open confirmation when the wallet changes, even if it later changes back", async () => {
    const view = render(<PortfolioPage />);
    await startAction("remove", false);
    const staleConfirm = within(removalConfirmation()).getByRole("button", {
      name: "Remove",
    });
    cashuMocks.walletState.mnemonic = "other fake wallet seed";
    // A click before React sees the new wallet must also be fenced.
    fireEvent.click(staleConfirm);
    expect(cashuMocks.removePortfolioPosition).not.toHaveBeenCalled();
    view.rerender(<PortfolioPage />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    cashuMocks.walletState.mnemonic = "fresh fake wallet seed";
    view.rerender(<PortfolioPage />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(cashuMocks.removePortfolioPosition).not.toHaveBeenCalled();
  });

  it.each([
    { mintUrl: "https://other-mint.example" },
    { marketId: "other-condition-A|B" },
    { outcomeLabel: "B" },
    { isWinner: true },
    { isPending: true },
  ])("revalidates the confirmed position after it changes: %j", async (changed) => {
    const view = render(<PortfolioPage />);
    await startAction("remove", false);
    const confirm = within(removalConfirmation()).getByRole("button", { name: "Remove" });
    mockPositions = [closedPosition(changed)];
    view.rerender(<PortfolioPage />);
    if (screen.queryByTestId("position-removal-confirmation"))
      await userEvent.click(within(removalConfirmation()).getByRole("button", { name: "Remove" }));
    else fireEvent.click(confirm);
    expect(cashuMocks.removePortfolioPosition).not.toHaveBeenCalled();
    expect(removeProofs).not.toHaveBeenCalled();
  });

  it.each(["claim", "remove"] as const)(
    "shows safe copyable %s failure details until explicit dismissal, without expiry",
    async (operation) => {
      mockPositions = [positionFor(operation)];
      coordinator(operation).mockResolvedValue({
        kind: "error",
        committedPayoutAmount: 0,
        error:
          operation === "claim" ? claimFailure : { ...removeFailure, stage: "claim", claimFailure },
      });
      const view = render(<PortfolioPage />);
      await startAction(operation);
      const message = within(actionDialog()).getByText(
        /Wallet counter recovery for this keyset is incomplete/,
      );
      expect(message).toHaveClass("select-text", "whitespace-pre-wrap");
      expect(message).toHaveTextContent("Claim reference: claim-attempt-456");
      expect(message).toHaveTextContent("Saved operation: operation-789");
      if (operation === "remove")
        expect(message).toHaveTextContent("Removal reference: claim: remove-attempt");
      expect(actionDialog()).not.toHaveTextContent("private protocol material");
      vi.useFakeTimers();
      try {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(120_000);
        });
        view.rerender(<PortfolioPage />);
        expect(actionDialog()).toHaveTextContent("claim-attempt-456");
      } finally {
        vi.useRealTimers();
      }
      await userEvent.click(within(actionDialog()).getByRole("button", { name: "Close" }));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(cashuMocks.addActivity).not.toHaveBeenCalled();
    },
  );

  it.each(["pending", "error"] as const)(
    "records only the committed Claim leg for %s",
    async (kind) => {
      mockPositions = [positionFor("claim")];
      cashuMocks.claimPortfolioPosition.mockImplementation(async ({ onCommittedLeg }) => {
        await onCommittedLeg({ keysetId: "winning-leg", payoutAmount: 125 });
        return { kind, committedPayoutAmount: 125, error: claimFailure };
      });
      render(<PortfolioPage />);
      await startAction("claim");
      expectCommittedPayout();
      expect(actionDialog()).toHaveTextContent(
        kind === "error" ? "claim-attempt-456" : "The claim is not finished",
      );
    },
  );

  it.each(["completed", "pending"])(
    "shows the unverified oracle warning after a %s Claim until explicit dismissal",
    async (kind) => {
      mockPositions = [positionFor("claim")];
      cashuMocks.claimPortfolioPosition.mockResolvedValue({
        kind,
        committedPayoutAmount: 0,
        oracleEvidence: {
          status: "unverified",
          reason: "unavailable",
          warning:
            "The mint reports this outcome, but we have not verified evidence from the intended oracle.",
        },
      });
      const view = render(<PortfolioPage />);
      await startAction("claim");
      expect(actionDialog()).toHaveTextContent(
        "The mint reports this outcome, but we have not verified evidence from the intended oracle.",
      );
      vi.useFakeTimers();
      try {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(120_000);
        });
        view.rerender(<PortfolioPage />);
        expect(actionDialog()).toHaveTextContent("evidence from the intended oracle");
      } finally {
        vi.useRealTimers();
      }
      await userEvent.click(within(actionDialog()).getByRole("button", { name: "Close" }));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    },
  );

  it.each(["pending", "error", "stopped", "partial", "completed"] as const)(
    "keeps the oracle warning and committed activity after %s Remove",
    async (kind) => {
      cashuMocks.removePortfolioPosition.mockImplementation(async ({ onCommittedLeg }) => {
        await onCommittedLeg({ payoutAmount: 60, keysetId: "winner" });
        return {
          kind,
          committedPayoutAmount: 60,
          error: kind === "error" || kind === "partial" ? removeFailure : null,
          oracleEvidence: {
            status: "unverified",
            reason: "unavailable",
            warning:
              "The mint reports this outcome, but we have not verified evidence from the intended oracle.",
          },
        };
      });
      const view = render(<PortfolioPage />);
      await startAction("remove");
      expectCommittedPayout(60);
      expect(actionDialog()).toHaveTextContent("evidence from the intended oracle");
      if (kind === "pending") expect(actionDialog()).toHaveTextContent("Removal is not finished");
      if (kind === "stopped") expect(actionDialog()).toHaveTextContent("Removal stopped");
      if (kind === "error" || kind === "partial")
        expect(actionDialog()).toHaveTextContent("local-commit: remove-attempt");
      vi.useFakeTimers();
      try {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(120_000);
        });
        view.rerender(<PortfolioPage />);
        expect(actionDialog()).toHaveTextContent("evidence from the intended oracle");
      } finally {
        vi.useRealTimers();
      }
      await userEvent.click(within(actionDialog()).getByRole("button", { name: "Close" }));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expectCommittedPayout(60);
      expect(removeProofs).not.toHaveBeenCalled();
    },
  );

  it("records a verified payout and stops when the displayed loser was stale", async () => {
    cashuMocks.removePortfolioPosition.mockImplementation(async ({ onCommittedLeg }) => {
      await onCommittedLeg({ payoutAmount: 60, keysetId: "winner" });
      return { kind: "stopped", reason: "winning-payout", committedPayoutAmount: 60 };
    });
    render(<PortfolioPage />);
    await startAction("remove");
    expectCommittedPayout(60);
    expect(actionDialog()).toHaveTextContent("Removal stopped");
    expect(removeProofs).not.toHaveBeenCalled();
  });

  it.each([
    ["pending", false, "Removal is not finished"],
    ["partial", false, "Removal is not finished"],
    ["partial", true, "Removal could not finish"],
    ["error", true, "Removal could not finish"],
  ] as const)(
    "shows safe %s removal details (failure=%s) without inventing a payout",
    async (kind, failed, text) => {
      cashuMocks.removePortfolioPosition.mockResolvedValue({
        kind,
        committedPayoutAmount: 0,
        error: failed ? removeFailure : null,
      });
      render(<PortfolioPage />);
      await startAction("remove");
      expect(actionDialog()).toHaveTextContent(text);
      expect(actionDialog()).not.toHaveTextContent("evidence from the intended oracle");
      expect(actionDialog()).not.toHaveTextContent("private protocol material");
      if (failed) expect(actionDialog()).toHaveTextContent("local-commit: remove-attempt");
      expect(cashuMocks.addActivity).not.toHaveBeenCalled();
      expect(removeProofs).not.toHaveBeenCalled();
    },
  );

  it.each(["claim", "remove"] as const)(
    "does not expose a thrown %s protocol error",
    async (operation) => {
      mockPositions = [positionFor(operation)];
      coordinator(operation).mockRejectedValue(new Error("private protocol material cashuAsecret"));
      render(<PortfolioPage />);
      await startAction(operation);
      expect(actionDialog()).toHaveTextContent(
        operation === "claim" ? "The claim did not finish" : "Removal could not finish",
      );
      expect(actionDialog()).not.toHaveTextContent("private protocol material");
      expect(actionDialog()).not.toHaveTextContent("cashuAsecret");
    },
  );

  it("dismisses an old-wallet message on wallet change", async () => {
    cashuMocks.removePortfolioPosition.mockResolvedValue({
      kind: "pending",
      committedPayoutAmount: 0,
    });
    const view = render(<PortfolioPage />);
    await startAction("remove");
    expect(actionDialog()).toHaveTextContent("Removal is not finished");
    cashuMocks.walletState.mnemonic = "other fake wallet seed";
    view.rerender(<PortfolioPage />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it.each(["Deposit", "Withdraw"])(
    "closes an open %s view on a wallet change, also when the wallet changes back",
    async (action) => {
      const view = render(<PortfolioPage />);
      await userEvent.click(screen.getByRole("button", { name: action }));
      expect(screen.getByTestId("payment-overlay")).toHaveTextContent(action.toLowerCase());

      // Both changes arrive before the next render, as from another tab.
      act(() => {
        cashuMocks.walletState.mnemonic = "other fake wallet seed";
        cashuMocks.walletState.mnemonic = "fresh fake wallet seed";
      });
      view.rerender(<PortfolioPage />);

      // A withdrawal view can hold a token of the former wallet.
      expect(screen.queryByTestId("payment-overlay")).not.toBeInTheDocument();
    },
  );

  it.each(["claim", "remove"] as const)(
    "keeps the durable %s recovery status after the message is dismissed and rerendered",
    async (operation) => {
      mockPositions = [positionFor(operation)];
      coordinator(operation).mockResolvedValue({ kind: "pending", committedPayoutAmount: 0 });
      const view = render(<PortfolioPage />);
      await startAction(operation);
      mockPositions = [
        positionFor(operation, {
          claimRecoveryPending: operation === "claim",
          removalPending: operation === "remove",
        }),
      ];
      view.rerender(<PortfolioPage />);
      await userEvent.click(within(actionDialog()).getByRole("button", { name: "Close" }));
      view.rerender(<PortfolioPage />);
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(screen.getByRole("status")).toHaveTextContent(
        operation === "claim" ? "The claim is not finished" : "Removal is not finished",
      );
      expect(coordinator(operation)).toHaveBeenCalledOnce();
    },
  );

  describe("funder share", () => {
    const share: FunderShare = {
      id: "funder-share:cond2",
      conditionId: "cond2",
      marketTitle: "Funded market",
      marketLoading: false,
      marketImageUrl: "",
      amountMsat: 1_234,
      status: "closed",
      cashOutPending: false,
    };
    const startCashOut = () =>
      userEvent.click(screen.getByRole("button", { name: "Cash out Funded market (Liquidity)" }));

    beforeEach(() => {
      mockPositions = [];
      mockShares = [share];
    });

    it("celebrates a paid share like a winning token", async () => {
      cashuMocks.cashOutFunderShare.mockImplementation(async () => {
        mockShares = [];
        return "paid";
      });
      render(<PortfolioPage />);
      expect(cashuMocks.cashOutFunderShare).not.toHaveBeenCalled();
      await startCashOut();

      expect(cashuMocks.cashOutFunderShare.mock.calls).toEqual([[share]]);
      const celebration = screen.getByTestId("claim-celebration");
      expect(celebration).toHaveTextContent("Funded market");
      expect(within(celebration).getByRole("group", { name: "1.234 sats" })).toBeVisible();
      expect(screen.queryByRole("button", { name: /Funded market/ })).not.toBeInTheDocument();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      // The stored cash-out gives the Activity entry, not this page.
      expect(cashuMocks.addActivity).not.toHaveBeenCalled();
      expect(cashuMocks.recordCashOut).not.toHaveBeenCalled();
    });

    it.each([
      ["pending", "The claim is not finished."],
      ["error", "The claim did not finish."],
      ["paid-elsewhere", null],
    ])("shows the present message for %s and no celebration", async (outcome, message) => {
      cashuMocks.cashOutFunderShare.mockImplementation(async () => {
        if (outcome === "error") throw new Error("private protocol material");
        if (outcome === "paid-elsewhere") mockShares = [];
        return outcome;
      });
      render(<PortfolioPage />);
      await startCashOut();

      if (message === null) expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      else {
        expect(actionDialog()).toHaveTextContent(message);
        expect(actionDialog()).not.toHaveTextContent("private protocol material");
      }
      expect(screen.queryByTestId("claim-celebration")).not.toBeInTheDocument();
      const button = screen.queryByRole("button", { name: "Cash out Funded market (Liquidity)" });
      if (outcome === "paid-elsewhere") expect(button).not.toBeInTheDocument();
      else expect(button).toBeEnabled();
    });

    it("shares the guard and the progress message with a claim", async () => {
      mockPositions = [positionFor("claim")];
      let finish!: (value: string) => void;
      cashuMocks.cashOutFunderShare.mockImplementation(
        () => new Promise((resolve) => (finish = resolve)),
      );
      render(<PortfolioPage />);
      await startCashOut();

      expect(screen.getByRole("status")).toHaveTextContent("Claiming your payout");
      const buttons = screen.getAllByRole("button", { name: /^Cash out/ });
      expect(buttons).toHaveLength(2);
      for (const button of buttons) {
        expect(button).toBeDisabled();
        fireEvent.click(button);
      }
      expect(cashuMocks.claimPortfolioPosition).not.toHaveBeenCalled();
      expect(cashuMocks.cashOutFunderShare).toHaveBeenCalledOnce();
      await act(async () => finish("pending"));
      expect(screen.queryByText(/Claiming your payout/)).not.toBeInTheDocument();
    });

    it("gives no feedback to another wallet", async () => {
      let finish!: (value: string) => void;
      cashuMocks.cashOutFunderShare.mockImplementation(
        () => new Promise((resolve) => (finish = resolve)),
      );
      const view = render(<PortfolioPage />);
      await startCashOut();
      act(() => {
        cashuMocks.walletState.mnemonic = "other fake wallet seed";
      });
      view.rerender(<PortfolioPage />);
      await act(async () => finish("paid"));
      expect(screen.queryByTestId("claim-celebration")).not.toBeInTheDocument();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
  });

  describe("refused payment", () => {
    const funding: RefusedFunding = {
      id: "refused-funding:payment-1",
      transferId: "payment-1",
      conditionId: "cond3",
      marketTitle: "Ended market",
      marketLoading: false,
      marketImageUrl: "",
      amountMsat: 1_234,
      mintFeeMsat: 0,
    };
    let finish!: (value: object | Promise<never>) => void;
    beforeEach(() => {
      mockPositions = [];
      mockFundings = [funding];
      cashuMocks.takeBackFunding
        .mockReset()
        .mockReturnValue(new Promise((resolve) => (finish = resolve)));
    });
    afterEach(() => {
      mockFundings = [];
    });

    it.each([
      ["returned", { state: "returned", amountMsat: 1_200 }, null],
      ["changed", { state: "changed", amountMsat: 1_200, mintFeeMsat: 34 }, null],
      ["spent", { state: "spent" }, "This ecash was already spent."],
      ["pending", { state: "pending" }, "The claim is not finished."],
      ["failed", new Error("private protocol material"), "The claim did not finish."],
      ["other wallet", { state: "spent" }, null],
    ])("runs once and gives one short feedback: %s", async (name, outcome, message) => {
      const view = render(<PortfolioPage />);
      expect(cashuMocks.takeBackFunding).not.toHaveBeenCalled();
      const button = screen.getByRole("button", { name: /^Take back Ended market/ });
      act(() => {
        fireEvent.click(button);
        fireEvent.click(button);
      });
      expect(cashuMocks.takeBackFunding.mock.calls).toEqual([[funding]]);
      if (name === "other wallet") cashuMocks.walletState.mnemonic = "other fake wallet seed";
      view.rerender(<PortfolioPage />);
      await act(async () => finish(outcome instanceof Error ? Promise.reject(outcome) : outcome));

      if (message === null) expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      else expect(actionDialog()).toHaveTextContent(message);
      expect(screen.queryByText(/private protocol material/)).not.toBeInTheDocument();
      const amount = screen.queryByRole("group", { name: "1.2 sats" });
      if (name === "returned") {
        expect(amount!.parentElement).toHaveTextContent(/1\.2 sats are back in your balance\.$/);
      } else expect(amount).not.toBeInTheDocument();
    });
  });

  it("opens the market with the sale of the position for its Sell, and the market only for the row", async () => {
    mockPositions = [closedPosition({ status: "active", isLoser: false, valueKnown: false })];
    mockPositionsTab = "active";
    cashuMocks.navigate.mockClear();
    render(<PortfolioPage />);
    await userEvent.click(screen.getByText("Lost market"));
    expect(cashuMocks.navigate.mock.calls).toEqual([["/markets/cond1"]]);
    expect(useTradeRetryRequest.getState().request).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Sell Lost market" }));
    expect(cashuMocks.navigate.mock.calls).toEqual([["/markets/cond1"], ["/markets/cond1"]]);
    // The page of the market finds the form selection that sells this token.
    expect(useTradeRetryRequest.getState().request).toEqual({
      conditionId: "cond1",
      heldOutcomeSetId: "A|B",
      side: "Sell",
      amountSubunits: 0,
    });
    useTradeRetryRequest.setState({ request: null });
  });

  it.each(["winner", "pending"] as const)("never offers Remove for a %s position", (kind) => {
    mockPositions = [
      closedPosition({
        isWinner: kind === "winner",
        isLoser: false,
        isPending: kind === "pending",
        finalOutcome: kind === "pending" ? null : "A",
        valueKnown: kind !== "pending",
        currentValueMsat: kind === "winner" ? 100_000 : 100,
      }),
    ];
    render(<PortfolioPage />);
    expect(screen.queryByLabelText(/remove losing token for/i)).not.toBeInTheDocument();
    if (kind === "winner") {
      expect(screen.getByText("Won")).toBeInTheDocument();
      expect(screen.getByRole("group", { name: "100 sats" })).toBeInTheDocument();
      expect(screen.getByLabelText(/^cash out /i)).toBeInTheDocument();
    } else {
      expect(screen.queryByLabelText(/^cash out /i)).not.toBeInTheDocument();
      expect(screen.getByText("Price estimate unavailable")).toBeInTheDocument();
    }
    expect(removeProofs).not.toHaveBeenCalled();
    expect(cashuMocks.removePortfolioPosition).not.toHaveBeenCalled();
  });
});
