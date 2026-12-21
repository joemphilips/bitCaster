import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DurableWalletErrors } from "../DurableWalletErrors";
import { useNotificationsStore } from "@/stores/notifications";
import type { CtfRangeOrderLock } from "@/lib/ctfRangeOrderFunds";
import { formatClockTime } from "@/lib/format";
import en from "@/i18n/locales/en.json";

const mocks = vi.hoisted(() => ({
  acknowledge: vi.fn().mockResolvedValue(undefined),
  retry: vi.fn().mockResolvedValue(undefined),
  readPage: vi.fn(),
  scopeId: "scope-1",
  page: {
    messages: [
      {
        scopeId: "scope-1",
        operationId: "range-1",
        revision: 3,
        code: "mint-source-uncertain",
        kind: "funds",
        status: "active",
        observedAtMs: 10,
        acknowledgedAtMs: null,
      },
    ] as Array<{
      scopeId: string;
      operationId: string;
      revision: number;
      code: string;
      kind: string;
      status: string;
      observedAtMs: number;
      acknowledgedAtMs: null;
      mintError?: { code: number; detail: string };
      retryable?: true;
      fundsReleased?: true;
    }>,
    nextCursor: null,
    orderMarkets: {} as Record<string, string>,
    orderFunds: {} as Record<string, "pending" | "refunded">,
    orderLocks: {} as Record<string, CtfRangeOrderLock>,
  },
}));

vi.mock("dexie-react-hooks", () => ({
  useLiveQuery: (query: () => unknown) => {
    query();
    return mocks.page;
  },
}));
vi.mock("@/lib/browserWalletProfile", () => ({
  browserWalletScopeIdFromMnemonic: () => mocks.scopeId,
}));
vi.mock("@/stores/wallet", () => ({
  useWalletStore: (selector: (state: { mnemonic: string }) => unknown) =>
    selector({ mnemonic: "seed words" }),
}));
vi.mock("@/stores/ctf-range-order-messages", () => ({
  acknowledgeBrowserCtfRangeMessage: mocks.acknowledge,
  pageActiveBrowserCtfRangeMessages: mocks.readPage,
}));
vi.mock("@/lib/browserCtfRangeRecoveryRetry", () => ({
  retryBrowserCtfRangeOrderRecovery: mocks.retry,
}));
vi.mock("@/stores/ctf-range-order-db", () => ({
  readCtfRangePreparation: vi.fn().mockResolvedValue(null),
}));

describe("DurableWalletErrors", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.readPage.mockResolvedValue({ messages: [], nextCursor: null });
    useNotificationsStore.setState({ items: [] });
  });

  it.each([
    ["pending", en.settlementProgress.fundsPending],
    ["refunded", en.settlementProgress.fundsReturned],
  ] as const)(
    "adds the %s funds sentence, with its fees, to a refused order request",
    (funds, sentence) => {
      const original = mocks.page;
      const base = original.messages[0]!;
      mocks.page = {
        ...original,
        messages: [
          { ...base, operationId: "range-1", code: "order-submission-rejected", kind: "order" },
          { ...base, operationId: "range-2", code: "order-submission-uncertain", kind: "order" },
        ],
        orderMarkets: { "range-1": "condition-a-Alpha", "range-2": "condition-a-Alpha" },
        orderFunds: { "range-1": funds },
      };
      try {
        render(<DurableWalletErrors />);

        const [refused, uncertain] = screen.getAllByRole("alert");
        expect(refused).toHaveTextContent(
          `${en.walletRecovery.errors["order-submission-rejected"]} ${sentence}`,
        );
        // No refund follows from an uncertain result, so it names no funds.
        expect(uncertain).not.toHaveTextContent(/Your funds/);
      } finally {
        mocks.page = original;
      }
    },
  );

  it("names the locked funds of a refused order request and when the lock ends", () => {
    const original = mocks.page;
    const base = original.messages[0]!;
    const unlockAtMs = Date.UTC(2026, 10, 19, 5, 5);
    mocks.page = {
      ...original,
      messages: [
        { ...base, operationId: "range-1", code: "order-submission-rejected", kind: "order" },
      ],
      orderMarkets: { "range-1": "condition-a-Alpha" },
      orderFunds: { "range-1": "pending" },
      orderLocks: {
        "range-1": {
          side: "Sell",
          lockedSubunits: 1_000,
          divisibility: 1_000,
          unlockAtMs,
          retry: {
            conditionId: "condition-a",
            orderRouteId: "condition-a-Alpha",
            tokenSide: "Outcome",
            side: "Sell",
            amountSubunits: 1_000,
          },
        },
      },
    };
    try {
      render(<DurableWalletErrors />);
      const locked = en.settlementProgress.fundsLockedShares_one
        .replace("{{amount}}", "1 share")
        .replace("{{time}}", formatClockTime(unlockAtMs, Date.now(), "en"));
      expect(screen.getByRole("alert")).toHaveTextContent(
        `${en.walletRecovery.errors["order-submission-rejected"]} ${locked}`,
      );
    } finally {
      mocks.page = original;
    }
  });

  it("names the order of an order alert by its market, and keeps the operation of a funds alert", () => {
    const original = mocks.page;
    const funds = original.messages[0]!;
    mocks.page = {
      ...original,
      messages: [
        { ...funds, operationId: "range-1", code: "order-submission-rejected", kind: "order" },
        { ...funds, operationId: "range-2", code: "order-market-closed", kind: "order" },
        { ...funds, operationId: "range-3" },
      ],
      orderMarkets: { "range-1": "condition-a-Alpha", "range-2": "condition-b-Beta" },
    };
    useNotificationsStore.setState({
      items: [
        {
          id: "order-1-failed",
          kind: "Failed",
          orderId: "order-1",
          marketId: "condition-a-Alpha",
          filledAmountSubunits: 0,
          remainingAmountSubunits: 1_000,
          unit: "sat",
          divisibility: 1_000,
          marketTitle: "Will Alice win the cup?",
          occurredAt: 1,
          read: false,
        },
      ],
    });
    try {
      render(<DurableWalletErrors />);

      const [titled, untitled, fundsAlert] = screen.getAllByRole("alert");
      expect(titled).toHaveTextContent("Order on “Will Alice win the cup?”");
      expect(titled).not.toHaveTextContent(/Operation/);
      // The failure list and the progress list name the order in the same style and place.
      const line = within(titled).getByText("Order on “Will Alice win the cup?”");
      expect(line).toHaveClass("text-xs", "font-medium", "break-words");
      expect(line).not.toHaveClass("opacity-75");
      expect(line.previousElementSibling).toHaveTextContent(en.walletRecovery.orderFailure);
      // Without a stored title, the alert names the outcome.
      expect(untitled).toHaveTextContent("Order on “Beta”");
      expect(untitled).not.toHaveTextContent(/Operation/);
      expect(fundsAlert).toHaveTextContent("Operation: range-3");
    } finally {
      mocks.page = original;
    }
  });

  it("restores a durable funds error and acknowledges only its exact revision", () => {
    render(<DurableWalletErrors />);

    expect(screen.getByRole("alert")).toHaveTextContent(
      "The mint result is uncertain. Funds recovery is pending.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Dismiss this wallet alert" }));

    expect(mocks.acknowledge).toHaveBeenCalledWith({
      scopeId: "scope-1",
      operationId: "range-1",
      revision: 3,
      code: "mint-source-uncertain",
      acknowledgedAtMs: expect.any(Number),
    });
  });

  it.each([
    "score-top-up-required",
    "score-top-up-cancelled",
    "settlement-capability-score-required",
  ])("puts the first-trade fee help next to the %s alert", (code) => {
    const original = mocks.page;
    mocks.page = { ...original, messages: [{ ...original.messages[0]!, code, kind: "order" }] };
    try {
      render(<DurableWalletErrors />);

      const alert = screen.getByRole("alert");
      expect(alert).toHaveTextContent("first-trade fee");
      expect(
        within(alert).getByRole("button", { name: "About the first-trade fee" }),
      ).toHaveAccessibleDescription(
        "An anti-spam fee. You usually pay it only on your first trade. Larger wallets prepay for about 50 trades. Small wallets use up to a quarter of spare sats unless this trade needs more. See the technical documentation.",
      );
    } finally {
      mocks.page = original;
    }
  });

  it("shows the stored mint code without its detail", () => {
    const original = mocks.page;
    mocks.page = {
      ...original,
      messages: [
        {
          ...original.messages[0]!,
          mintError: { code: 11008, detail: "Duplicate outputs" },
        },
      ],
    };
    try {
      render(<DurableWalletErrors />);

      const alert = screen.getByRole("alert");
      expect(alert).toHaveTextContent("Mint code: 11008");
      expect(alert).not.toHaveTextContent("Duplicate outputs");
      expect(within(alert).queryByRole("button", { name: "Retry" })).toBeNull();
    } finally {
      mocks.page = original;
    }
  });

  it("says that the funds are available again after the mint refused an order", () => {
    const original = mocks.page;
    mocks.page = {
      ...original,
      messages: [
        {
          ...original.messages[0]!,
          code: "order-attempt-ended",
          kind: "order",
          mintError: { code: 11008, detail: "Duplicate outputs" },
          fundsReleased: true as const,
        },
      ],
    };
    try {
      render(<DurableWalletErrors />);

      const alert = screen.getByRole("alert");
      expect(alert).toHaveTextContent(en.walletRecovery.orderFailure);
      expect(alert).toHaveTextContent(
        "The mint refused this order. No order was submitted. The reserved funds, less any mint fee already paid, are available again.",
      );
      expect(alert).toHaveTextContent("Mint code: 11008");
    } finally {
      mocks.page = original;
    }
  });

  it("offers a manual retry for a halted recovery alert", () => {
    const original = mocks.page;
    mocks.page = {
      ...original,
      messages: [
        {
          ...original.messages[0]!,
          code: "recovery-pending",
          mintError: { code: 11002, detail: "Token pending" },
          retryable: true as const,
        },
      ],
    };
    try {
      render(<DurableWalletErrors />);

      const alert = screen.getByRole("alert");
      expect(alert).toHaveTextContent("Mint code: 11002");
      fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));

      expect(mocks.retry).toHaveBeenCalledWith({ scopeId: "scope-1", operationId: "range-1" });
      expect(mocks.acknowledge).not.toHaveBeenCalled();
    } finally {
      mocks.page = original;
    }
  });

  it("shows no first-trade fee help on another alert", () => {
    render(<DurableWalletErrors />);

    expect(screen.queryByRole("button", { name: "About the first-trade fee" })).toBeNull();
  });

  // An empty row in the stack would add one more uneven gap.
  it("renders no paging row when there is no other page", () => {
    render(<DurableWalletErrors />);

    const section = screen.getByRole("region", { name: en.walletRecovery.title });
    expect(section.children).toHaveLength(1);
    expect(section.firstElementChild).toHaveAttribute("role", "alert");
  });

  it("can read later alerts without dismissing an unresolved alert", () => {
    const cursor = {
      observedAtMs: 10,
      operationId: "range-1",
      revision: 3,
      code: "mint-source-uncertain",
    };
    Object.assign(mocks.page, { nextCursor: cursor });
    render(<DurableWalletErrors />);
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(mocks.readPage).toHaveBeenLastCalledWith({
      scopeId: "scope-1",
      limit: 8,
      after: cursor,
    });
    expect(mocks.acknowledge).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "First alerts" }));
    expect(mocks.readPage).toHaveBeenLastCalledWith({ scopeId: "scope-1", limit: 8 });
    expect(mocks.acknowledge).not.toHaveBeenCalled();
    Object.assign(mocks.page, { nextCursor: null });
  });

  it("keeps First available when a later page becomes empty", () => {
    Object.assign(mocks.page, {
      nextCursor: {
        observedAtMs: 10,
        operationId: "range-1",
        revision: 3,
        code: "mint-source-uncertain",
      },
    });
    const view = render(<DurableWalletErrors />);
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    const messages = mocks.page.messages;
    Object.assign(mocks.page, { messages: [], nextCursor: null });
    view.rerender(<DurableWalletErrors />);
    expect(screen.getByRole("button", { name: "First alerts" })).toBeVisible();
    expect(mocks.acknowledge).not.toHaveBeenCalled();
    Object.assign(mocks.page, { messages });
  });

  it("starts at the first page when the wallet scope changes", () => {
    Object.assign(mocks.page, {
      nextCursor: {
        observedAtMs: 10,
        operationId: "range-1",
        revision: 3,
        code: "mint-source-uncertain",
      },
    });
    const view = render(<DurableWalletErrors />);
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    mocks.scopeId = "scope-2";
    Object.assign(mocks.page, { nextCursor: null });
    view.rerender(<DurableWalletErrors />);
    expect(mocks.readPage).toHaveBeenLastCalledWith({ scopeId: "scope-2", limit: 8 });
    expect(screen.queryByRole("button", { name: "First alerts" })).not.toBeInTheDocument();
    expect(mocks.acknowledge).not.toHaveBeenCalled();
    mocks.scopeId = "scope-1";
  });
});
