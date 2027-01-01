import "fake-indexeddb/auto";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deriveDurableCustodyScopeId,
  deriveDurableCustodyWalletId,
} from "@bitcaster/client-sdk/durableCustody";
import {
  encodeCtfRangeOrderPreparationArtifact,
  type CtfRangeOrderPreparationRecord,
} from "@bitcaster/client-sdk/ctfRangeOrderJournal";
import type {
  OrderLifecycleStatus,
  OrderSettlementFailureReason,
  SettlementGroupStatus,
  SettlementGroupSummary,
} from "@bitcaster/client-sdk/engineClient";
import { BitcasterDB } from "@/stores/proof-db";
import { useOrderSettlementObservations } from "@/stores/orderSettlementObservations";
import { useNotificationsStore, type Notification } from "@/stores/notifications";
import { usePendingTradesStore } from "@/stores/pendingTrades";
import { browserRangeCustodyOperationId } from "@/lib/ctfRangeOrderFunds";
import { recordBrowserCtfRangeMessage } from "@/stores/ctf-range-order-messages";
import {
  ORDER_FAILURE_NOTICES_MAX,
  ORDER_FAILURE_NOTICES_STORAGE_KEY,
  orderFailureNoticeKey,
  useOrderFailureNotices,
  type OrderFailureNotice,
} from "@/stores/orderFailureNotices";
import { publishSettlementProgressHint } from "@/lib/settlementProgressHints";
import { SETTLEMENT_COMPLETION_NOTICE_MS } from "@/hooks/useSettlementProgress";
import { useTradeRetryRequest } from "@/stores/tradeRetryRequest";
import { formatClockTime } from "@/lib/format";
import {
  RANGE_FIXTURE_CONDITION_ID,
  RANGE_FIXTURE_OUTCOME,
  ctfRangePreparationRecordFixture,
} from "@/test/ctfRangePreparationRecordFixture";
import { SettlementProgress } from "../SettlementProgress";
import i18n from "@/i18n";
import en from "@/i18n/locales/en.json";
import ja from "@/i18n/locales/ja.json";

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  readFailure: vi.fn(),
  scopeId: "",
  walletId: "a".repeat(64),
  signerRevision: 0,
  signerListeners: new Set<() => void>(),
}));
vi.mock("@/lib/settlementProgressReader", () => ({
  readSettlementProgress: mocks.read,
  readSettlementFailure: mocks.readFailure,
}));
vi.mock("@/lib/browserWalletProfile", () => ({
  browserWalletScopeIdFromMnemonic: () => mocks.scopeId,
  browserWalletIdFromMnemonic: () => mocks.walletId,
}));
vi.mock("@/stores/wallet", () => ({
  useWalletStore: (select: (state: { mnemonic: string }) => unknown) =>
    select({ mnemonic: "test" }),
}));
vi.mock("@/lib/nostr", () => ({
  getNostrSignerRevision: () => mocks.signerRevision,
  subscribeToNostrSignerRevision: (listener: () => void) => {
    mocks.signerListeners.add(listener);
    return () => mocks.signerListeners.delete(listener);
  },
}));
vi.mock("@/stores/ctf-range-order-db", async (original) => {
  const actual = await original<typeof import("@/stores/ctf-range-order-db")>();
  return {
    ...actual,
    pageActiveCtfRangePreparations: (
      input: Parameters<typeof actual.pageActiveCtfRangePreparations>[0],
    ) => actual.pageActiveCtfRangePreparations(input, database),
    readCtfRangePreparation: (scopeId: string, rangeOperationId: string) =>
      actual.readCtfRangePreparation(scopeId, rangeOperationId, database),
  };
});
vi.mock("@/lib/ctfRangeOrderFunds", async (original) => {
  const actual = await original<typeof import("@/lib/ctfRangeOrderFunds")>();
  return {
    ...actual,
    readCtfRangeOrderFunds: (scopeId: string, operationId: string) =>
      actual.readCtfRangeOrderFunds(scopeId, operationId, database),
    // The test database is the wallet database of the rendered scope only.
    walletDatabaseFor: (scopeId: string) => (scopeId === mocks.scopeId ? database : null),
  };
});
vi.mock("@/stores/ctf-range-order-messages", async (original) => {
  const actual = await original<typeof import("@/stores/ctf-range-order-messages")>();
  return {
    ...actual,
    readBrowserCtfRangeOrderRefusalOperations: (scopeId: string, operationIds: readonly string[]) =>
      actual.readBrowserCtfRangeOrderRefusalOperations(scopeId, operationIds, database),
  };
});

let database: BitcasterDB;
beforeEach(() => {
  database = new BitcasterDB(`progress-ui-${crypto.randomUUID()}`);
  // fake-indexeddb clones bytes in Node's realm, outside jsdom's Uint8Array.
  database.ctfRangePreparations.hook(
    "reading",
    (record) =>
      record && {
        ...record,
        preparationBytes: Uint8Array.from(Object.values(record.preparationBytes)),
      },
  );
  mocks.scopeId = fixture().scopeId;
  mocks.signerRevision = 0;
  mocks.read.mockReset().mockResolvedValue(statusRead(group("Reconciling")));
  mocks.readFailure.mockReset().mockResolvedValue(null);
  useOrderSettlementObservations.setState({ byOrderId: {} });
  localStorage.clear();
  useOrderFailureNotices.setState({ notices: {} });
  useNotificationsStore.setState({ items: [] });
  usePendingTradesStore.setState({ byOrderId: {} });
  useTradeRetryRequest.setState({ request: null });
});
afterEach(async () => {
  vi.restoreAllMocks();
  database.close();
  await database.delete();
  localStorage.clear();
});

/** Group states in which the order can still complete. */
const progressStatuses = [
  "Prepared",
  "SubmissionPending",
  "Reconciling",
  "Confirmed",
] as const satisfies readonly SettlementGroupStatus[];
/** Group states that fail the order: the engine marks it `failed`, and a FOK order never rests. */
const failedStatuses = [
  "DefinitivelyRejected",
  "Refundable",
  "ExpiredBeforeSubmission",
  "RejectedBeforeSubmission",
] as const satisfies readonly SettlementGroupStatus[];
const pending = "Refund pending less fees, after the order expires";
const currentStep = () => document.querySelector('ol [aria-current="step"]');
async function failurePane() {
  await waitFor(() => expect(screen.getAllByText("Failed").length).toBeGreaterThan(0));
  return screen.getByRole("region", { name: en.settlementProgress.title });
}
function expectFailedStep(pane: HTMLElement, step: string) {
  expect(pane.querySelectorAll("ol > li")).toHaveLength(4);
  expect(within(pane).getByText("failed").closest("li")).toHaveTextContent(step);
  expect(currentStep()).toBeNull();
}

describe("active settlement progress", () => {
  it("keeps public content visible when the local journal cannot be read", async () => {
    await database.ctfRangePreparations.put({
      ...fixture(),
      preparationBytes: new Uint8Array([0]),
    });
    render(
      <>
        <main>Public market</main>
        <SettlementProgress canReadStatus />
      </>,
    );
    expect(
      await screen.findByText(
        "Wallet progress is unavailable. Keep your wallet data and reload to try again.",
      ),
    ).toBeVisible();
    expect(screen.getByRole("main")).toHaveTextContent("Public market");
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it("pages at eight operations without deleting journal rows", async () => {
    for (let index = 1; index <= 9; index++) {
      const record = fixture();
      await database.ctfRangePreparations.put({
        ...record,
        rangeOperationId: `range-${index}`,
        clientOrderId: `client-${index}`,
        createdAtMs: index,
        updatedAtMs: index + 1,
        capability: {
          ...record.capability!,
          orderId: `11111111-1111-4111-8111-${String(index).padStart(12, "0")}`,
        },
      });
    }
    render(<SettlementProgress canReadStatus={false} />);
    let region = await screen.findByRole("region", { name: en.settlementProgress.title });
    expect(within(region).getAllByRole("list", { name: "Progress" })).toHaveLength(8);
    fireEvent.click(within(region).getByRole("button", { name: "Next" }));
    await waitFor(() => {
      region = screen.getByRole("region", { name: en.settlementProgress.title });
      expect(within(region).getAllByRole("list", { name: "Progress" })).toHaveLength(1);
    });
    fireEvent.click(within(region).getByRole("button", { name: en.settlementProgress.first }));
    await waitFor(() => expect(screen.getAllByRole("list", { name: "Progress" })).toHaveLength(8));
    expect(await database.ctfRangePreparations.count()).toBe(9);
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it.each(["wallet", "signer"])("ignores a pending result after the %s changes", async (change) => {
    const record = fixture();
    const otherScope = deriveDurableCustodyScopeId({
      scopeKind: "wallet",
      walletId: deriveDurableCustodyWalletId(new Uint8Array(32).fill(8)),
    });
    await database.ctfRangePreparations.bulkPut([record, { ...record, scopeId: otherScope }]);
    let finish!: (value: ReturnType<typeof statusRead>) => void;
    mocks.read
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      )
      .mockResolvedValue(statusRead(group("SubmissionPending")));
    const view = render(<SettlementProgress canReadStatus />);
    await waitFor(() => expect(mocks.read).toHaveBeenCalledTimes(1));
    const oldSignal = mocks.read.mock.calls[0][2] as AbortSignal;
    act(() => {
      if (change === "wallet") mocks.scopeId = otherScope;
      else {
        mocks.signerRevision++;
        for (const notify of mocks.signerListeners) notify();
      }
    });
    view.rerender(<SettlementProgress canReadStatus />);
    await waitFor(() => expect(mocks.read).toHaveBeenCalledTimes(2));
    expect(currentStep()).toHaveTextContent("Settle");
    expect(oldSignal.aborted).toBe(true);
    await act(async () => finish(statusRead(group("Confirmed"))));
    expect(currentStep()).toHaveTextContent("Settle");
  });

  it.each(progressStatuses)("shows %s from an authoritative observation", async (status) => {
    await database.ctfRangePreparations.put(fixture());
    mocks.read.mockResolvedValue(statusRead(group(status)));
    render(<SettlementProgress canReadStatus />);
    const active = await screen.findByRole("region", { name: en.settlementProgress.title });
    await waitFor(() => expect(mocks.read).toHaveBeenCalledTimes(1));
    const step = status === "Confirmed" ? "receive" : "settle";
    await waitFor(() => expect(currentStep()).toHaveTextContent(en.settlementProgress.steps[step]));
    for (const copy of [en, ja]) expect(copy.settlementProgress.steps[step]).not.toBe("");
    if (status === "Reconciling") {
      expect(await within(active).findByText(en.settlementProgress.slow)).toBeVisible();
      expect(currentStep()).toHaveTextContent("delayed");
    } else expect(active).not.toHaveTextContent(en.settlementProgress.slow);
    expect(active).not.toHaveTextContent("Mint fees");
    expect(screen.queryByText("Failed")).toBeNull();
  });

  it.each(failedStatuses)("marks Settle as failed without a reason for %s", async (status) => {
    await database.ctfRangePreparations.put(fixture());
    mocks.read.mockResolvedValue(statusRead(group(status)));
    render(<SettlementProgress canReadStatus />);
    const failed = await failurePane();
    await waitFor(() => expect(failureLines(failed)).toEqual(["Buy Alpha", "Failed", pending]));
    expect(within(failed).getByRole("button", { name: dismissName("Alpha") })).toBeVisible();
    expectFailedStep(failed, "Settle");

    expect(stored("range-1")).toMatchObject({ reason: "Unspecified", dismissed: false });
  });

  it.each(["OwnOutputReused", "GroupOutputReused"] as const)(
    "shows the %s reason beside Failed",
    async (reason) => {
      await database.ctfRangePreparations.put(fixture());
      mocks.read.mockResolvedValue(statusRead(group("DefinitivelyRejected")));
      mocks.readFailure.mockResolvedValue(failure(reason));
      render(<SettlementProgress canReadStatus />);
      const failed = await failurePane();
      await waitFor(() =>
        expect(failureLines(failed)).toEqual([
          "Buy Alpha",
          `Failed ${en.settlementProgress[reason]}`,
          pending,
        ]),
      );
      expect(within(failed).getByText("Failed").closest("p")).toHaveClass("text-rose-700");
      expectFailedStep(failed, "Settle");

      expect(ja.settlementProgress[reason]).toMatch(/\S/);
      expect(ja.settlementProgress[reason]).not.toBe(en.settlementProgress[reason]);
    },
  );

  it("keeps other operations in the same pane as a failure", async () => {
    const record = fixture();
    await database.ctfRangePreparations.bulkPut([
      record,
      {
        ...record,
        rangeOperationId: "range-2",
        clientOrderId: "client-2",
        capability: null,
        lifecycleState: "prepared",
        createdAtMs: 3,
        updatedAtMs: 4,
      },
    ]);
    mocks.read.mockResolvedValue(statusRead(group("DefinitivelyRejected")));
    mocks.readFailure.mockResolvedValue(failure("OwnOutputReused"));
    render(<SettlementProgress canReadStatus />);
    const failed = await failurePane();
    expect(failed.querySelectorAll("ul")).toHaveLength(2);
    const active = failed.querySelectorAll("ul")[1];
    expect(active.children).toHaveLength(1);
    expect(currentStep()).toHaveTextContent("Prepare");

    expect(
      within(active).queryByText(en.settlementProgress.OwnOutputReused),
    ).not.toBeInTheDocument();
  });

  it("keeps the last step but replaces the delay when a refresh fails", async () => {
    await database.ctfRangePreparations.put(fixture());
    render(<SettlementProgress canReadStatus />);
    await screen.findByText(en.settlementProgress.slow);
    mocks.read.mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(screen.getByRole("button", { name: en.settlementProgress.refresh }));
    await screen.findByText(en.settlementProgress.statusUnknown);
    expect(currentStep()).toHaveTextContent("Settle");
    expect(currentStep()).toHaveTextContent("status unknown");
    expect(screen.queryByText(en.settlementProgress.slow)).toBeNull();
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  it("keeps a temporary status read failure in the progress pane", async () => {
    await database.ctfRangePreparations.put(fixture());
    mocks.read.mockRejectedValue(new Error("offline"));
    render(<SettlementProgress canReadStatus />);
    const active = await screen.findByRole("region", { name: en.settlementProgress.title });
    await waitFor(() =>
      expect(within(active).getByText(en.settlementProgress.statusUnknown)).toBeVisible(),
    );
    await waitFor(() =>
      expect(
        within(active).getByRole("button", { name: en.settlementProgress.refresh }),
      ).toBeEnabled(),
    );
    expect(screen.queryByText("Failed")).toBeNull();

    expect(within(active).queryByRole("button", { name: dismissName("Alpha") })).toBeNull();
    expect(useOrderFailureNotices.getState().notices).toEqual({});
  });

  it("shows no reason line when the engine records none for a rejection", async () => {
    await database.ctfRangePreparations.put(fixture());
    mocks.read.mockResolvedValue(statusRead(group("DefinitivelyRejected")));
    render(<SettlementProgress canReadStatus />);
    const failed = await failurePane();
    await waitFor(() => expect(mocks.readFailure).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(failureLines(failed)).toEqual(["Buy Alpha", "Failed", pending]));
    expect(stored("range-1")?.reason).toBe("Unspecified");
  });

  it("adds the reason line when a later read finds the specific reason, and keeps a dismissal", async () => {
    await database.ctfRangePreparations.put(fixture());
    mocks.read.mockResolvedValue(statusRead(group("DefinitivelyRejected")));
    mocks.readFailure
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(failure("OwnOutputReused"));
    render(<SettlementProgress canReadStatus />);
    const failed = await failurePane();
    await waitFor(() => expect(mocks.readFailure).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(failureLines(failed)).toEqual(["Buy Alpha", "Failed", pending]));

    // The next settlement hint for this order reads the reason again.
    act(() =>
      publishSettlementProgressHint({
        orderId: fixture().capability!.orderId,
        marketId: fixture().orderRouteId,
      }),
    );
    expect(await within(failed).findByText(en.settlementProgress.OwnOutputReused)).toBeVisible();
    expect(failureLines(failed)).toEqual([
      "Buy Alpha",
      `Failed ${en.settlementProgress.OwnOutputReused}`,
      pending,
    ]);

    // A dismissed generic failure stays dismissed when its reason is found.
    act(() => {
      useOrderFailureNotices.setState({ notices: {} });
      useOrderFailureNotices.getState().record({
        scopeId: fixture().scopeId,
        operationId: "range-1",
        orderId: fixture().capability!.orderId,
        marketId: fixture().orderRouteId,
        reason: "Unspecified",
        marketTitle: null,
      });
      useOrderFailureNotices.getState().dismiss(fixture().scopeId, ["range-1"]);
    });
    act(() =>
      publishSettlementProgressHint({
        orderId: fixture().capability!.orderId,
        marketId: fixture().orderRouteId,
      }),
    );
    await waitFor(() => expect(stored("range-1")?.reason).toBe("OwnOutputReused"));
    expect(stored("range-1")?.dismissed).toBe(true);
    expect(
      screen.queryByRole("region", { name: en.settlementProgress.title }),
    ).not.toBeInTheDocument();
  });

  it("keeps the failure reason after the refund ends the operation, until the user dismisses it", async () => {
    const preparing = {
      ...fixture(),
      rangeOperationId: "range-2",
      clientOrderId: "client-2",
      capability: null,
      lifecycleState: "prepared" as const,
      createdAtMs: 3,
      updatedAtMs: 4,
    };
    await database.ctfRangePreparations.bulkPut([fixture(), preparing]);
    mocks.read.mockResolvedValue(statusRead(group("DefinitivelyRejected")));
    mocks.readFailure.mockResolvedValue(failure("OwnOutputReused"));
    const view = render(<SettlementProgress canReadStatus />);
    await failurePane();
    await waitFor(() => expect(currentStep()).toHaveTextContent("Prepare"));

    // Wallet recovery refunds the order: it aborts the custody operation and
    // ends the journal in one transaction. The other operation ends in the
    // same write, so the in-progress section closes when the panel has read
    // the ended journal.
    await act(async () => {
      await database.transaction(
        "rw",
        database.ctfRangePreparations,
        database.custodyOperations,
        async () => {
          await database.custodyOperations.put(custodyOperation("range-1", "aborted"));
          await database.ctfRangePreparations.bulkPut([
            { ...fixture(), lifecycleState: "terminal" },
            { ...preparing, lifecycleState: "terminal" },
          ]);
        },
      );
    });
    await waitFor(() => expect(currentStep()).toBeNull());
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Refunded: Alpha"));

    const failed = screen.getByRole("region", { name: en.settlementProgress.title });
    expect(await within(failed).findByText(en.settlementProgress.refunded)).toBeVisible();
    expect(failureLines(failed)).toEqual([
      "Buy Alpha",
      `Failed ${en.settlementProgress.OwnOutputReused}`,
      en.settlementProgress.refunded,
    ]);
    expect(screen.queryByText("Complete")).toBeNull();

    // A reload recreates the failure from the persisted notice.
    view.unmount();
    await reloadNotices();
    const reloaded = render(<SettlementProgress canReadStatus />);
    const again = await failurePane();
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    expect(failureLines(again)).toEqual([
      "Buy Alpha",
      `Failed ${en.settlementProgress.OwnOutputReused}`,
      en.settlementProgress.refunded,
    ]);

    const dismiss = within(again).getAllByRole("button", {
      name: dismissName("Alpha"),
    });
    expect(dismiss).toHaveLength(1);
    fireEvent.click(dismiss[0]);
    expect(
      screen.queryByRole("region", { name: en.settlementProgress.title }),
    ).not.toBeInTheDocument();

    // The dismissal of this order stays after a reload. Another failure that
    // is still shown proves that the panel rendered the reloaded notices.
    reloaded.unmount();
    useOrderFailureNotices.getState().record({
      scopeId: fixture().scopeId,
      operationId: "range-3",
      orderId: "33333333-3333-4333-8333-333333333333",
      marketId: fixture().orderRouteId,
      reason: "Unspecified",
      marketTitle: null,
    });
    await reloadNotices();
    expect(stored("range-1")?.dismissed).toBe(true);
    render(<SettlementProgress canReadStatus />);
    const remaining = await failurePane();
    expect(within(remaining).getAllByRole("list", { name: "Progress" })).toHaveLength(1);
    // Its journal record is gone, so the panel makes no refund claim for it.
    await waitFor(() => expect(failureLines(remaining)).toEqual(["Alpha", "Failed"]));
    expect(remaining).not.toHaveTextContent(en.settlementProgress.OwnOutputReused);
    expect(mocks.read).toHaveBeenCalledTimes(1);
  });

  it("shows a dismissed reason again after a reload when the dismissal could not be stored", async () => {
    await database.ctfRangePreparations.put(fixture());
    mocks.read.mockResolvedValue(statusRead(group("DefinitivelyRejected")));
    mocks.readFailure.mockResolvedValue(failure("GroupOutputReused"));
    const view = render(<SettlementProgress canReadStatus />);
    const failed = await failurePane();
    await within(failed).findByText(en.settlementProgress.GroupOutputReused);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    fireEvent.click(within(failed).getByRole("button", { name: dismissName("Alpha") }));
    expect(
      screen.queryByRole("region", { name: en.settlementProgress.title }),
    ).not.toBeInTheDocument();
    expect(currentStep()).toBeNull();

    view.unmount();
    await reloadNotices();
    render(<SettlementProgress canReadStatus />);
    const again = await failurePane();
    expect(within(again).getByText(en.settlementProgress.GroupOutputReused)).toBeVisible();
  });

  it("keeps the failure of another wallet for its return, and does not show it here", async () => {
    const otherScope = deriveDurableCustodyScopeId({
      scopeKind: "wallet",
      walletId: deriveDurableCustodyWalletId(new Uint8Array(32).fill(8)),
    });
    useOrderFailureNotices.getState().record({
      scopeId: otherScope,
      operationId: "range-9",
      orderId: "99999999-9999-4999-8999-999999999999",
      marketId: "condition-a-Alpha",
      reason: "OwnOutputReused",
      marketTitle: null,
    });
    await database.ctfRangePreparations.put(fixture());
    const view = render(<SettlementProgress canReadStatus />);
    await screen.findByText(en.settlementProgress.slow);
    expect(screen.queryByText("Failed")).toBeNull();

    expect(Object.values(useOrderFailureNotices.getState().notices)).toHaveLength(1);

    // The user switches back to that wallet.
    act(() => {
      mocks.scopeId = otherScope;
    });
    view.rerender(<SettlementProgress canReadStatus />);
    const failed = await failurePane();
    expect(within(failed).getByText(en.settlementProgress.OwnOutputReused)).toBeVisible();
  });

  it("keeps paging when every operation on the first page failed", async () => {
    for (let index = 1; index <= 9; index++) {
      const record = fixture();
      await database.ctfRangePreparations.put({
        ...record,
        rangeOperationId: `range-${index}`,
        clientOrderId: `client-${index}`,
        createdAtMs: index,
        updatedAtMs: index + 1,
        ...(index === 9
          ? { lifecycleState: "prepared" as const, capability: null }
          : {
              capability: {
                ...record.capability!,
                orderId: `11111111-1111-4111-8111-${String(index).padStart(12, "0")}`,
              },
            }),
      });
    }
    mocks.read.mockResolvedValue(statusRead(group("Refundable")));
    render(<SettlementProgress canReadStatus />);
    const failed = await failurePane();
    await waitFor(() =>
      expect(Object.keys(useOrderFailureNotices.getState().notices)).toHaveLength(8),
    );
    // The failure list shows its first page.
    expect(within(failed).getAllByRole("list", { name: "Progress" })).toHaveLength(3);
    const active = screen.getByRole("region", { name: en.settlementProgress.title });
    expect(currentStep()).toBeNull();
    const paging = within(active).getAllByRole("button", { name: "Next" });
    expect(paging).toHaveLength(2);
    fireEvent.click(paging[1]);
    await waitFor(() => expect(currentStep()).toHaveTextContent("Prepare"));
  });

  it("keeps the market title of a failed order after the bell is cleared, or names its outcome", async () => {
    await database.ctfRangePreparations.put(fixture());
    mocks.read.mockResolvedValue(statusRead(group("Refundable")));
    useNotificationsStore.setState({ items: [failedNotification("Will Alice win the cup?")] });
    const view = render(<SettlementProgress canReadStatus />);
    const failed = await failurePane();
    expect(within(failed).getByText("Will Alice win the cup?")).toBeVisible();
    expect(failed).not.toHaveTextContent(/Operation/);
    // The notice stored the title when it recorded the failure.
    act(() => useNotificationsStore.setState({ items: [] }));
    expect(within(failed).getByText("Will Alice win the cup?")).toBeVisible();
    expect(
      within(failed).getByRole("button", { name: dismissName("Will Alice win the cup?") }),
    ).toBeVisible();

    // Without a known title, the label names the outcome.
    view.unmount();
    act(() => useOrderFailureNotices.setState({ notices: {} }));
    render(<SettlementProgress canReadStatus />);
    const untitled = await failurePane();
    expect(within(untitled).getByText("Buy Alpha").closest("p")).toHaveTextContent(/^Buy Alpha$/);
  });

  it("keeps a long market title whole and lets it wrap", async () => {
    const title = `Will ${"a very long market title ".repeat(12)}resolve?`.replace(/ +/g, " ");
    await database.ctfRangePreparations.put(fixture());
    mocks.read.mockResolvedValue(statusRead(group("Refundable")));
    useNotificationsStore.setState({ items: [failedNotification(title)] });
    render(<SettlementProgress canReadStatus />);
    const failed = await failurePane();
    const label = within(failed).getByText(title);
    expect(label).toBeVisible();
    expect(label.parentElement).toHaveClass("break-words", "line-clamp-2");
  });

  it("says that the funds were returned once the refund ends the operation", async () => {
    const preparing = {
      ...fixture(),
      rangeOperationId: "range-2",
      clientOrderId: "client-2",
      capability: null,
      lifecycleState: "prepared" as const,
      createdAtMs: 3,
      updatedAtMs: 4,
    };
    await database.ctfRangePreparations.bulkPut([fixture(), preparing]);
    mocks.read.mockResolvedValue(statusRead(group("DefinitivelyRejected")));
    render(<SettlementProgress canReadStatus />);
    const failed = await failurePane();
    await waitFor(() => expect(failed).toHaveTextContent(pending));

    // The refund aborts the custody operation and ends the journal together.
    await act(async () => {
      await database.transaction(
        "rw",
        database.ctfRangePreparations,
        database.custodyOperations,
        async () => {
          await database.custodyOperations.put(custodyOperation("range-1", "aborted"));
          await database.ctfRangePreparations.bulkPut([
            { ...fixture(), lifecycleState: "terminal" },
            { ...preparing, lifecycleState: "terminal" },
          ]);
        },
      );
    });
    expect(await within(failed).findByText(en.settlementProgress.refunded)).toBeVisible();
    expect(stored("range-1")?.funds).toBe("refunded");
  });

  it("removes the failure when its settlement completed after all", async () => {
    await database.ctfRangePreparations.put(fixture());
    mocks.read.mockResolvedValue(statusRead(group("Refundable")));
    render(<SettlementProgress canReadStatus />);
    await failurePane();
    // The settlement committed after all: the custody operation reconciled.
    await act(async () => {
      await database.transaction(
        "rw",
        database.ctfRangePreparations,
        database.custodyOperations,
        async () => {
          await database.custodyOperations.put(custodyOperation("range-1", "reconciled"));
          await database.ctfRangePreparations.put({ ...fixture(), lifecycleState: "terminal" });
        },
      );
    });
    await waitFor(() => expect(stored("range-1")?.funds).toBe("settled"));
    expect(
      screen.queryByRole("region", { name: en.settlementProgress.title }),
    ).not.toBeInTheDocument();
  });

  it("makes no refund claim when the operation ended without a known refund", async () => {
    await database.ctfRangePreparations.put(fixture());
    mocks.read.mockResolvedValue(statusRead(group("Refundable")));
    render(<SettlementProgress canReadStatus />);
    const failed = await failurePane();
    // The journal ended, and no custody operation records a refund or a settlement.
    await act(async () => {
      await database.ctfRangePreparations.put({ ...fixture(), lifecycleState: "terminal" });
    });
    await waitFor(() => expect(stored("range-1")?.funds).toBe("ended"));
    await waitFor(() => expect(failureLines(failed)).toEqual(["Buy Alpha", "Failed"]));
    expect(failed).not.toHaveTextContent(en.settlementProgress.refunded);
  });

  it("names each order in progress by its market, not by its operation", async () => {
    await database.ctfRangePreparations.put(fixture());
    usePendingTradesStore.setState({
      byOrderId: {
        [fixture().capability!.orderId]: {
          orderId: fixture().capability!.orderId,
          walletId: mocks.walletId,
          marketId: fixture().orderRouteId,
          marketTitle: "Will Alice win the cup?",
          submittedAt: 1,
          baseAsset: "sat",
          divisibility: 1_000,
        },
      },
    });
    render(<SettlementProgress canReadStatus />);
    const active = await screen.findByRole("region", { name: en.settlementProgress.title });
    expect(await within(active).findByText(en.settlementProgress.slow)).toBeVisible();
    expect(within(active).getByText("Will Alice win the cup?")).toBeVisible();
    expect(active).not.toHaveTextContent(/Operation/);
  });

  it("shows an order that ended without a trade as final, with no Refresh control", async () => {
    const record = fixture();
    await database.ctfRangePreparations.put({
      ...record,
      lifecycleState: "order-request-rejected",
      capability: null,
    });
    render(<SettlementProgress canReadStatus />);
    const active = await screen.findByRole("region", { name: en.settlementProgress.title });
    expect(active).toHaveTextContent(en.settlementProgress.ended);
    expect(active).toHaveTextContent(pending);
    expect(within(active).getByText("no trade").closest("li")).toHaveTextContent("Match");

    expect(
      within(active).queryByRole("button", { name: en.settlementProgress.refresh }),
    ).not.toBeInTheDocument();
  });

  // Each tab bounds the notices after its own record or dismissal only. A
  // bound after another tab's write evicts that tab's notices, the union
  // merge brings them back, and the two tabs write to each other without end.
  it("does not write the notices again after another tab changes them", async () => {
    const { record, settleFunds } = useOrderFailureNotices.getState();
    const keys: string[] = [];
    for (let index = 1; index <= ORDER_FAILURE_NOTICES_MAX; index++) {
      record(
        {
          scopeId: fixture().scopeId,
          operationId: `ended-${index}`,
          orderId: `order-ended-${index}`,
          marketId: fixture().orderRouteId,
          reason: "Unspecified",
          marketTitle: null,
        },
        index,
      );
      keys.push(orderFailureNoticeKey(fixture().scopeId, `ended-${index}`));
    }
    settleFunds(Object.fromEntries(keys.map((key) => [key, "ended" as const])));
    render(<SettlementProgress canReadStatus={false} />);
    const failed = await failurePane();
    expect(within(failed).getAllByRole("list", { name: "Progress" })).toHaveLength(3);
    const setItem = vi.spyOn(Storage.prototype, "setItem");

    // A tab of another wallet records a failure of an ended operation.
    const otherKey = orderFailureNoticeKey("other-scope", "other-1");
    const bytes = realGetItem.call(localStorage, ORDER_FAILURE_NOTICES_STORAGE_KEY)!;
    const state = JSON.parse(bytes) as { state: { notices: Record<string, unknown> } };
    state.state.notices[otherKey] = {
      scopeId: "other-scope",
      operationId: "other-1",
      orderId: "order-other-1",
      marketId: fixture().orderRouteId,
      reason: "Unspecified",
      marketTitle: null,
      recordedAtMs: 0,
      dismissed: false,
      funds: "ended",
    };
    realSetItem.call(localStorage, ORDER_FAILURE_NOTICES_STORAGE_KEY, JSON.stringify(state));
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: ORDER_FAILURE_NOTICES_STORAGE_KEY,
        storageArea: localStorage,
      }),
    );
    await waitFor(() => expect(useOrderFailureNotices.getState().notices[otherKey]).toBeDefined());
    // Let the effects and the journal-free bound of this render finish.
    await act(async () => {
      for (let turn = 0; turn < 10; turn++) await Promise.resolve();
    });

    expect(useOrderFailureNotices.getState().notices[otherKey]).toBeDefined();
    expect(setItem.mock.calls.filter(([key]) => key === ORDER_FAILURE_NOTICES_STORAGE_KEY)).toEqual(
      [],
    );
  });

  it("keeps the dismissal of an active failed order when older failures are evicted", async () => {
    // Dismissed failures of ended operations: their journal records are gone.
    const { record, dismiss } = useOrderFailureNotices.getState();
    for (let index = 1; index <= ORDER_FAILURE_NOTICES_MAX; index++) {
      record(
        {
          scopeId: fixture().scopeId,
          operationId: `ended-${index}`,
          orderId: `order-ended-${index}`,
          marketId: fixture().orderRouteId,
          reason: "Unspecified",
          marketTitle: null,
        },
        index,
      );
      dismiss(fixture().scopeId, [`ended-${index}`]);
    }
    await database.ctfRangePreparations.put(fixture());
    mocks.read.mockResolvedValue(statusRead(group("Refundable")));
    render(<SettlementProgress canReadStatus />);
    const failed = await failurePane();
    expect(within(failed).getAllByRole("list", { name: "Progress" })).toHaveLength(1);
    fireEvent.click(within(failed).getByRole("button", { name: dismissName("Alpha") }));
    await waitFor(() => expect(stored("ended-1")).toBeUndefined());
    expect(stored("ended-2")?.dismissed).toBe(true);
    expect(stored("range-1")?.dismissed).toBe(true);
    expect(
      screen.queryByRole("region", { name: en.settlementProgress.title }),
    ).not.toBeInTheDocument();
  });

  it("reconstructs progress from the reopened journal without the pending-trade cache", async () => {
    await database.ctfRangePreparations.put(fixture());
    database.close();
    await database.open();
    render(<SettlementProgress canReadStatus />);
    expect(await screen.findByText(en.settlementProgress.slow)).toBeVisible();
    expect(mocks.read).toHaveBeenCalledWith(
      "condition-a-Alpha",
      "11111111-1111-4111-8111-111111111111",
      expect.any(AbortSignal),
    );
  });

  it("keeps local preparation distinct and makes no unauthenticated read", async () => {
    await database.ctfRangePreparations.put(fixture());
    const view = render(<SettlementProgress canReadStatus={false} />);
    expect(await screen.findByText(en.settlementProgress.signInForStatus)).toBeVisible();
    expect(mocks.read).not.toHaveBeenCalled();
    await act(async () => {
      await database.ctfRangePreparations.put({
        ...fixture(),
        capability: null,
        lifecycleState: "prepared",
      });
    });
    await waitFor(() => expect(currentStep()).toHaveTextContent("Prepare"));
    view.rerender(<SettlementProgress canReadStatus />);
    await waitFor(() => expect(currentStep()).toHaveTextContent("Prepare"));
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it.each([
    ["prepared", "prepare", null],
    ["capability-requested", "match", null],
    ["capability-bound", "match", "capability"],
  ] as const)(
    "shows the exact local %s state without reading remote status",
    async (lifecycleState, message, capability) => {
      await database.ctfRangePreparations.put({
        ...fixture(),
        lifecycleState,
        capability: capability === null ? null : fixture().capability,
      });
      render(<SettlementProgress canReadStatus />);
      expect(await screen.findByText(en.settlementProgress.steps[message])).toBeVisible();
      expect(currentStep()).toHaveTextContent(en.settlementProgress.steps[message]);
      expect(mocks.read).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["order-request-rejected", null, true],
    ["submission-rejected", "capability", true],
    ["order-request-rejected", null, false],
  ] as const)(
    "shows a stopped %s order attempt as ended without a trade in the progress pane",
    async (lifecycleState, capability, canReadStatus) => {
      await database.ctfRangePreparations.put({
        ...fixture(),
        lifecycleState,
        capability: capability === null ? null : fixture().capability,
      });
      render(<SettlementProgress canReadStatus={canReadStatus} />);
      const active = await screen.findByRole("region", { name: en.settlementProgress.title });
      expect(active).toHaveTextContent(en.settlementProgress.ended);
      expect(active).toHaveTextContent(pending);
      expect(within(active).getByText("no trade").closest("li")).toHaveTextContent("Match");

      expect(screen.queryByText("Failed")).toBeNull();

      expect(useOrderFailureNotices.getState().notices).toEqual({});
      expect(mocks.read).not.toHaveBeenCalled();
      expect(mocks.readFailure).not.toHaveBeenCalled();
    },
  );

  it("shows a refused order request only in its wallet alert", async () => {
    const record = fixture();
    await database.ctfRangePreparations.bulkPut([
      { ...record, lifecycleState: "order-request-rejected", capability: null },
      {
        ...record,
        rangeOperationId: "range-2",
        clientOrderId: "client-2",
        capability: null,
        lifecycleState: "prepared",
        createdAtMs: 3,
        updatedAtMs: 4,
      },
    ]);
    await recordBrowserCtfRangeMessage(
      {
        scopeId: record.scopeId,
        operationId: record.rangeOperationId,
        revision: record.revision - 1,
        code: "order-submission-uncertain",
        kind: "order",
        observedAtMs: 5,
      },
      database,
    );
    render(<SettlementProgress canReadStatus />);
    const items = () => document.querySelectorAll("ul > li");

    await waitFor(() => expect(items()).toHaveLength(2));
    // An order alert that is not a refusal keeps the neutral text.
    expect(items()[0]).toHaveTextContent(en.settlementProgress.ended);
    expect(items()[0]).toHaveTextContent(pending);

    // The wallet records the engine refusal as an order alert after the journal write.
    await act(async () => {
      await recordBrowserCtfRangeMessage(
        {
          scopeId: record.scopeId,
          operationId: record.rangeOperationId,
          revision: record.revision,
          code: "order-submission-rejected",
          kind: "order",
          observedAtMs: 10,
        },
        database,
      );
    });
    await waitFor(() => expect(items()).toHaveLength(1));
    expect(currentStep()).toHaveTextContent("Prepare");
    expect(screen.queryByText(en.settlementProgress.ended)).not.toBeInTheDocument();
    expect(screen.queryByText("Failed")).toBeNull();

    expect(useOrderFailureNotices.getState().notices).toEqual({});
  });

  it.each(["failed", "rejected_capacity"] as const)(
    "shows an accepted order that ended %s with no settlement group as a failed trade",
    async (status) => {
      await database.ctfRangePreparations.put(fixture());
      mocks.read.mockResolvedValue(statusRead(null, status));
      render(<SettlementProgress canReadStatus />);
      const failed = await failurePane();
      await waitFor(() => expect(failureLines(failed)).toEqual(["Buy Alpha", "Failed", pending]));
      expectFailedStep(failed, "Match");

      expect(mocks.readFailure).not.toHaveBeenCalled();
    },
  );

  it("shows an expired order as a failed trade with no reason line", async () => {
    await database.ctfRangePreparations.put(fixture());
    mocks.read.mockResolvedValue(statusRead(null, "expired"));
    render(<SettlementProgress canReadStatus />);
    const failed = await failurePane();
    await waitFor(() => expect(failureLines(failed)).toEqual(["Buy Alpha", "Failed", pending]));
    expectFailedStep(failed, "Match");
  });

  describe("an engine-cancelled FOK", () => {
    const capability = () => fixture().capability;
    // Two shares at 512 msat: the inputs are 1,024 msat and a 1 msat input fee.
    const cancelledBuy = () =>
      ctfRangePreparationRecordFixture({
        scopeId: fixture().scopeId,
        operationId: "range-1",
        side: "Buy",
        tokenSide: "Complement",
        price: 512,
        amountSubunits: 2_000,
        capability: capability(),
      });

    it("leaves the in-progress list for the failure notice with its reason, locked sats and lock end", async () => {
      const record = cancelledBuy();
      await database.ctfRangePreparations.put(record);
      mocks.read.mockResolvedValue(statusRead(null, "cancelled"));
      render(<SettlementProgress canReadStatus />);
      const failed = await failurePane();
      const funds = lockedSats("1.025 sats", record.authorizationExpiresAtUnixSeconds * 1_000);
      await waitFor(() =>
        expect(failureLines(failed)).toEqual([
          "Buy NO",
          `Failed ${en.settlementProgress.FokCancelled}`,
          funds,
        ]),
      );
      expect(
        within(failed).getByRole("button", { name: retryName(RANGE_FIXTURE_OUTCOME) }),
      ).toBeVisible();
      expectFailedStep(failed, "Match");

      expect(stored("range-1")).toMatchObject({
        reason: "FokCancelled",
        funds: "pending",
        dismissed: false,
      });
    });

    it("names the locked shares of a Sell", async () => {
      const record = ctfRangePreparationRecordFixture({
        scopeId: fixture().scopeId,
        operationId: "range-1",
        side: "Sell",
        price: 512,
        amountSubunits: 3_000,
        capability: capability(),
      });
      await database.ctfRangePreparations.put(record);
      mocks.read.mockResolvedValue(statusRead(null, "cancelled"));
      render(<SettlementProgress canReadStatus />);
      const failed = await failurePane();
      expect(failed).toHaveTextContent("Sell YES");
      await waitFor(() =>
        expect(failed).toHaveTextContent(
          lockedSats("3 shares", record.authorizationExpiresAtUnixSeconds * 1_000),
        ),
      );
    });

    it("says that the funds were returned after the refund, removes Retry, and stays until dismissed", async () => {
      const record = cancelledBuy();
      await database.ctfRangePreparations.put(record);
      mocks.read.mockResolvedValue(statusRead(null, "cancelled"));
      const view = render(<SettlementProgress canReadStatus />);
      const failed = await failurePane();
      await within(failed).findByRole("button", { name: retryName(RANGE_FIXTURE_OUTCOME) });

      await act(async () => {
        await database.transaction(
          "rw",
          database.ctfRangePreparations,
          database.custodyOperations,
          async () => {
            await database.custodyOperations.put(custodyOperation("range-1", "aborted"));
            await database.ctfRangePreparations.put({ ...record, lifecycleState: "terminal" });
          },
        );
      });
      await waitFor(() =>
        expect(failureLines(failed)).toEqual([
          "Buy NO",
          `Failed ${en.settlementProgress.FokCancelled}`,
          en.settlementProgress.refunded,
        ]),
      );
      expect(
        within(failed).queryByRole("button", { name: retryName(RANGE_FIXTURE_OUTCOME) }),
      ).toBeNull();

      // The notice stays after a reload, until the user dismisses it.
      view.unmount();
      await reloadNotices();
      render(<SettlementProgress canReadStatus />);
      const again = await failurePane();
      expect(within(again).getByText(en.settlementProgress.refunded)).toBeVisible();
      fireEvent.click(
        within(again).getByRole("button", { name: dismissName(RANGE_FIXTURE_OUTCOME) }),
      );
      expect(
        screen.queryByRole("region", { name: en.settlementProgress.title }),
      ).not.toBeInTheDocument();
    });

    it("asks the market page for the same order when the user selects Retry", async () => {
      const record = cancelledBuy();
      await database.ctfRangePreparations.put(record);
      mocks.read.mockResolvedValue(statusRead(null, "cancelled"));
      const navigate = vi.fn();
      render(<SettlementProgress canReadStatus onNavigate={navigate} />);
      const failed = await failurePane();
      fireEvent.click(
        await within(failed).findByRole("button", { name: retryName(RANGE_FIXTURE_OUTCOME) }),
      );
      expect(useTradeRetryRequest.getState().request).toEqual({
        conditionId: RANGE_FIXTURE_CONDITION_ID,
        orderRouteId: `${RANGE_FIXTURE_CONDITION_ID}-${RANGE_FIXTURE_OUTCOME}`,
        tokenSide: "Complement",
        side: "Buy",
        amountSubunits: 2_000,
      });
      expect(navigate).toHaveBeenCalledWith(`/markets/${RANGE_FIXTURE_CONDITION_ID}`);
      // Retry never submits: the notice and its journal stay as they were.
      expect(stored("range-1")?.dismissed).toBe(false);
      expect((await database.ctfRangePreparations.toArray())[0]?.lifecycleState).toBe(
        "order-submitted",
      );
    });

    it("gives the dismiss control a normal touch size", async () => {
      await database.ctfRangePreparations.put(cancelledBuy());
      mocks.read.mockResolvedValue(statusRead(null, "cancelled"));
      render(<SettlementProgress canReadStatus />);
      const failed = await failurePane();
      const dismiss = within(failed).getByRole("button", {
        name: dismissName(RANGE_FIXTURE_OUTCOME),
      });
      expect(dismiss.className).toMatch(/\bh-11\b/);
      expect(dismiss.className).toMatch(/\bw-11\b/);
    });
  });

  // A retry from a wallet that another browser uses can repeat the penalty.
  it("offers no Retry when this wallet was used in two places", async () => {
    const record = ctfRangePreparationRecordFixture({
      scopeId: fixture().scopeId,
      operationId: "range-1",
      side: "Buy",
      price: 512,
      amountSubunits: 2_000,
      capability: fixture().capability,
    });
    await database.ctfRangePreparations.put(record);
    mocks.read.mockResolvedValue(statusRead(group("DefinitivelyRejected")));
    mocks.readFailure.mockResolvedValue(failure("OwnOutputReused"));
    render(<SettlementProgress canReadStatus />);
    const failed = await failurePane();
    const funds = lockedSats("1.025 sats", record.authorizationExpiresAtUnixSeconds * 1_000);
    await waitFor(() =>
      expect(failureLines(failed)).toEqual([
        `Buy ${RANGE_FIXTURE_OUTCOME}`,
        `Failed ${en.settlementProgress.OwnOutputReused}`,
        funds,
      ]),
    );
    expect(
      within(failed).queryByRole("button", { name: retryName(RANGE_FIXTURE_OUTCOME) }),
    ).toBeNull();
  });

  it("keeps a stopped wait in progress with its locked funds and lock end, and no Retry", async () => {
    const record = ctfRangePreparationRecordFixture({
      scopeId: fixture().scopeId,
      operationId: "range-1",
      side: "Buy",
      price: 512,
      amountSubunits: 2_000,
      lifecycleState: "order-request-rejected",
    });
    await database.ctfRangePreparations.put(record);
    render(<SettlementProgress canReadStatus />);
    const active = await screen.findByRole("region", { name: en.settlementProgress.title });
    const funds = lockedSats("1.025 sats", record.authorizationExpiresAtUnixSeconds * 1_000);
    expect(active).toHaveTextContent(en.settlementProgress.ended);
    expect(active).toHaveTextContent(funds);

    expect(within(active).queryByRole("button", { name: /Retry/ })).toBeNull();
    expect(screen.queryByText("Failed")).toBeNull();

    expect(useOrderFailureNotices.getState().notices).toEqual({});
  });

  it("renders no paging row when the in-progress list has no other page", async () => {
    await database.ctfRangePreparations.put(fixture());
    render(<SettlementProgress canReadStatus />);
    const active = await screen.findByRole("region", { name: en.settlementProgress.title });
    await within(active).findByText(en.settlementProgress.slow);
    expect(within(active).queryByRole("button", { name: "Next" })).toBeNull();
    // Every child of the section holds content; no empty paging row remains.
    expect([...active.children].filter((child) => child.textContent === "")).toEqual([]);
  });

  it("shows the accepted submission state while settlement status is still unknown", async () => {
    // The read stays pending, so the status stays unknown. The read starts in
    // an effect after the first paint: wait for its call, not for the text.
    mocks.read.mockReturnValue(new Promise(() => {}));
    await database.ctfRangePreparations.put(fixture());
    render(<SettlementProgress canReadStatus />);
    await waitFor(() =>
      expect(mocks.read).toHaveBeenCalledWith(
        "condition-a-Alpha",
        "11111111-1111-4111-8111-111111111111",
        expect.any(AbortSignal),
      ),
    );
    expect(currentStep()).toHaveTextContent("Settle");
  });

  it("removes terminal journal rows without claiming a trade or refund outcome", async () => {
    await database.ctfRangePreparations.put(fixture());
    render(<SettlementProgress canReadStatus />);
    await screen.findByText(en.settlementProgress.slow);
    await act(async () => {
      await database.ctfRangePreparations.put({ ...fixture(), lifecycleState: "terminal" });
    });
    await waitFor(() =>
      expect(
        screen.queryByRole("region", { name: en.settlementProgress.title }),
      ).not.toBeInTheDocument(),
    );
    expect(currentStep()).toBeNull();
    expect(screen.queryByText(en.settlementProgress.completed)).not.toBeInTheDocument();
  });

  it("replaces a pending status when the order observation reports the order filled", async () => {
    await database.ctfRangePreparations.put(fixture());
    mocks.read.mockResolvedValue(statusRead(group("SubmissionPending")));
    render(<SettlementProgress canReadStatus />);
    await waitFor(() => expect(currentStep()).toHaveTextContent("Settle"));
    act(() =>
      useOrderSettlementObservations.setState({
        byOrderId: {
          [fixture().capability!.orderId]: {
            walletId: mocks.walletId,
            signerRevision: 0,
            marketId: fixture().orderRouteId,
            orderId: fixture().capability!.orderId,
            status: "filled",
            group: { ...group("Confirmed"), revision: 2 },
          },
        },
      }),
    );
    expect(currentStep()).toHaveTextContent("Receive");

    expect(mocks.read).toHaveBeenCalledTimes(1);
  });

  it("shows a short final state when a confirmed trade's journal becomes terminal, then closes", async () => {
    await database.ctfRangePreparations.put(fixture());
    mocks.read.mockResolvedValue(statusRead(group("Confirmed")));
    render(<SettlementProgress canReadStatus />);
    await waitFor(() => expect(currentStep()).toHaveTextContent("Receive"), { timeout: 5000 });

    // The live query uses zero-delay timeouts, so a fake clock stalls it. Hold
    // only the close timeout and run it explicitly. The hook test owns its delay.
    const closes: Array<() => void> = [];
    const realSetTimeout = globalThis.setTimeout;
    const schedule = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      handler: () => void,
      delay?: number,
    ) => {
      if (delay !== SETTLEMENT_COMPLETION_NOTICE_MS) return realSetTimeout(handler, delay);
      closes.push(handler);
      return realSetTimeout(() => {}, 0);
    }) as typeof setTimeout);
    try {
      await act(async () => {
        await database.ctfRangePreparations.put({ ...fixture(), lifecycleState: "terminal" });
      });
      // The terminal read can remove and remount the region. Wait on the live
      // document, then acquire the current region for the remaining assertions.
      expect(
        await screen.findByText(en.settlementProgress.completed, undefined, {
          timeout: 5_000,
        }),
      ).toBeVisible();
      const region = screen.getByRole("region", { name: en.settlementProgress.title });
      expect(within(region).getByText(en.settlementProgress.completed)).toBeVisible();
      expect(currentStep()).toBeNull();
      expect(within(region).getAllByText("done")).toHaveLength(4);
      await waitFor(() =>
        expect(screen.getByRole("status")).toHaveTextContent("Trade complete: Alpha"),
      );

      expect(
        within(region).queryByRole("button", { name: en.settlementProgress.refresh }),
      ).not.toBeInTheDocument();
      expect(closes).toHaveLength(1);
      act(() => closes[0]());
      expect(
        screen.queryByRole("region", { name: en.settlementProgress.title }),
      ).not.toBeInTheDocument();
    } finally {
      schedule.mockRestore();
    }
    expect(ja.settlementProgress.completed).not.toBe("");
  }, 15_000);
});

describe("failed trade list", () => {
  const failedTitle = en.settlementProgress.title;

  it("shows three failures on each page, with paging controls in fixed places", async () => {
    seedFailures(4);
    render(<SettlementProgress canReadStatus />);
    const failed = await screen.findByRole("region", { name: failedTitle });
    const previous = within(failed).getByRole("button", { name: en.common.previous });
    const next = within(failed).getByRole("button", { name: en.common.next });
    expect(marketLines(failed)).toEqual(["Market 1", "Market 2", "Market 3"]);
    expect(previous).toBeDisabled();
    expect(previous.compareDocumentPosition(next)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    // The same touch target as the dismiss-all control.
    const dismissAll = within(failed).getByRole("button", {
      name: en.settlementProgress.dismissAllFailures,
    });
    for (const control of [previous, next, dismissAll]) expect(control).toHaveClass("min-h-11");

    fireEvent.click(next);
    expect(marketLines(failed)).toEqual(["Market 4"]);
    expect(next).toBeDisabled();
    expect(previous).toBeEnabled();

    fireEvent.click(previous);
    expect(marketLines(failed)).toEqual(["Market 1", "Market 2", "Market 3"]);
  });

  it.each([
    ["en", en],
    ["ja", ja],
  ] as const)("keeps one %s heading as the failure count changes", async (language, copy) => {
    await i18n.changeLanguage(language);
    try {
      seedFailures(4);
      render(<SettlementProgress canReadStatus />);
      const heading = await screen.findByRole("heading", { name: copy.settlementProgress.title });
      const dismiss = copy.settlementProgress.dismissFailure.replace("{{market}}", "Market 1");
      fireEvent.click(screen.getByRole("button", { name: dismiss }));
      expect(heading).toBeVisible();
      expect(
        screen.getAllByText(copy.settlementProgress.failed, { selector: "strong" }),
      ).toHaveLength(3);
    } finally {
      await i18n.changeLanguage("en");
    }
  });

  it("dismisses the failures of every page with one control", async () => {
    seedFailures(4);
    render(<SettlementProgress canReadStatus />);
    const failed = await screen.findByRole("region", { name: failedTitle });

    fireEvent.click(
      within(failed).getByRole("button", { name: en.settlementProgress.dismissAllFailures }),
    );

    await waitFor(() =>
      expect(screen.queryByRole("region", { name: failedTitle })).not.toBeInTheDocument(),
    );
    for (const operationId of ["failed-1", "failed-2", "failed-3", "failed-4"])
      expect(stored(operationId)?.dismissed).toBe(true);
  });

  it("offers no dismiss-all control for one failure", async () => {
    seedFailures(1);
    render(<SettlementProgress canReadStatus />);
    const failed = await screen.findByRole("region", { name: failedTitle });
    expect(within(failed).getByRole("button", { name: dismissName("Market 1") })).toBeVisible();
    expect(
      within(failed).queryByRole("button", { name: en.settlementProgress.dismissAllFailures }),
    ).not.toBeInTheDocument();
  });

  // Otherwise the next dismiss control moves under the pointer, and a second
  // click dismisses a failure that the user did not read.
  it("keeps the place of a failure dismissed with the mouse until the pointer leaves the list", async () => {
    seedFailures(4);
    render(<SettlementProgress canReadStatus />);
    const failed = await screen.findByRole("region", { name: failedTitle });
    const list = failed.querySelector("ul")!;
    const next = within(failed).getByRole("button", { name: dismissName("Market 2") });

    fireEvent(
      within(failed).getByRole("button", { name: dismissName("Market 1") }),
      new PointerEvent("click", { bubbles: true, pointerType: "mouse" }),
    );

    await waitFor(() => expect(stored("failed-1")?.dismissed).toBe(true));
    expect(marketLines(failed)).toEqual(["Market 2", "Market 3"]);
    expect(list.children).toHaveLength(3);
    expect(list.children[0]).toHaveAttribute("aria-hidden", "true");
    expect(list.children[0]).toHaveClass("invisible");
    expect(list.children[1]).toContainElement(next);

    fireEvent.pointerLeave(list);
    expect(marketLines(failed)).toEqual(["Market 2", "Market 3", "Market 4"]);
    expect(list.children).toHaveLength(3);
    expect(list.children[0]).toContainElement(next);
  });

  it("removes a failure dismissed with the keyboard at once and focuses the next dismiss control", async () => {
    seedFailures(2);
    render(<SettlementProgress canReadStatus />);
    const failed = await screen.findByRole("region", { name: failedTitle });
    const first = within(failed).getByRole("button", { name: dismissName("Market 1") });
    first.focus();

    fireEvent.click(first, { detail: 0 });

    await waitFor(() => expect(marketLines(failed)).toEqual(["Market 2"]));
    expect(failed.querySelector("ul")!.children).toHaveLength(1);
    expect(within(failed).getByRole("button", { name: dismissName("Market 2") })).toHaveFocus();
  });

  it("focuses the heading when the keyboard dismisses the last failure of the list", async () => {
    seedFailures(3);
    render(<SettlementProgress canReadStatus />);
    const failed = await screen.findByRole("region", { name: failedTitle });
    const last = within(failed).getByRole("button", { name: dismissName("Market 3") });
    last.focus();

    fireEvent.click(last, { detail: 0 });

    await waitFor(() => expect(marketLines(failed)).toEqual(["Market 1", "Market 2"]));
    expect(within(failed).getByRole("heading")).toHaveFocus();
  });

  it("announces new failures and refunds once and returns focus to main", async () => {
    seedFailures(1);
    render(
      <main tabIndex={-1}>
        <SettlementProgress canReadStatus />
      </main>,
    );
    const live = screen.getByRole("status");
    expect(live).toBeEmptyDOMElement();
    const { record, settleFunds } = useOrderFailureNotices.getState();
    const notice = {
      scopeId: mocks.scopeId,
      operationId: "new",
      orderId: "order",
      marketId: "condition-Yes",
      marketTitle: "New market",
      reason: "Unspecified" as const,
    };
    act(() => record(notice));
    expect(live).toHaveTextContent("Trade failed: New market");
    const message = live.firstChild;
    act(() => record({ ...notice, reason: "GroupOutputReused" }));
    expect(live.firstChild).toBe(message);
    act(() => settleFunds({ [orderFailureNoticeKey(mocks.scopeId, "new")]: "refunded" }));
    expect(live).toHaveTextContent("Refunded: New market");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss all failures" }), { detail: 0 });
    expect(screen.getByRole("main")).toHaveFocus();
  });

  it.each([
    ["YES", "NO"],
    ["NO", "YES"],
    ["Alpha", "Not Alpha"],
  ])("labels the complement of %s in active and stored failed trades", async (name, label) => {
    seedFailures(1, name, "Complement");
    await reloadNotices();
    await database.ctfRangePreparations.put({
      ...fixture(),
      orderRouteId: `condition-a-${name}`,
      tokenSide: "Complement",
    });
    render(<SettlementProgress canReadStatus={false} />);
    expect(await screen.findByText(`Buy ${label}`)).toBeVisible();
    expect(screen.getByText(`Sell ${label}`)).toBeVisible();
  });

  it.each([
    ["HI", "Long"],
    ["LO", "Short"],
  ])("shows the outcome %s of a price market as %s", async (name, label) => {
    seedFailures(1, name);
    await database.ctfRangePreparations.put({ ...fixture(), orderRouteId: `condition-a-${name}` });
    render(<SettlementProgress canReadStatus={false} />);
    expect(await screen.findByText(`Buy ${label}`)).toBeVisible();
    expect(screen.getByText(`Sell ${label}`)).toBeVisible();
  });

  it("names the market of a failure and of an order in progress in one style and place", async () => {
    seedFailures(1);
    await database.ctfRangePreparations.put(fixture());
    render(<SettlementProgress canReadStatus />);
    const failed = await screen.findByRole("region", { name: failedTitle });
    const active = await screen.findByRole("region", { name: en.settlementProgress.title });
    const failedLine = within(failed).getByText("Market 1").closest("p")!;
    const activeLine = (await within(active).findByText("Buy Alpha")).closest("p")!;
    expect(failedLine).toHaveClass("line-clamp-2", "break-words");
    expect(activeLine).toHaveClass("line-clamp-2", "break-words");
    for (const line of [failedLine, activeLine]) expect(line.previousElementSibling).toBeNull();
  });
});

describe("trade pill", () => {
  let scroll!: (inView: boolean) => void;
  const pill = () => screen.queryByTestId("trade-pill");
  beforeEach(() => {
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: IntersectionObserverCallback) {
          scroll = (isIntersecting) =>
            act(() =>
              callback(
                [{ isIntersecting } as IntersectionObserverEntry],
                {} as IntersectionObserver,
              ),
            );
        }
        observe() {}
        disconnect() {}
      },
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it("shows the newest trade only while the card is out of view, and a press shows the card", async () => {
    const record = fixture();
    await database.ctfRangePreparations.bulkPut([
      record,
      {
        ...record,
        rangeOperationId: "range-2",
        clientOrderId: "client-2",
        side: "Sell",
        capability: null,
        lifecycleState: "prepared",
        createdAtMs: 3,
        updatedAtMs: 4,
      },
    ]);
    render(<SettlementProgress canReadStatus />);
    const card = await screen.findByRole("region", { name: en.settlementProgress.title });
    await waitFor(() =>
      expect(within(card).getAllByRole("list", { name: "Progress" })).toHaveLength(2),
    );
    scroll(true);
    expect(pill()).toBeNull();
    scroll(false);
    expect(pill()).toHaveTextContent("Sell AlphaPrepare+1");
    expect(card).not.toContainElement(pill());
    const scrollIntoView = vi.fn();
    card.scrollIntoView = scrollIntoView;
    fireEvent.click(pill()!);
    expect(scrollIntoView).toHaveBeenCalledOnce();
    expect(within(card).getByRole("heading")).toHaveFocus();
    scroll(true);
    expect(pill()).toBeNull();
  });

  it("does not repeat a completion that the user saw in the card", async () => {
    await database.ctfRangePreparations.put(fixture());
    mocks.read.mockResolvedValue(statusRead(group("Confirmed")));
    render(<SettlementProgress canReadStatus />);
    await waitFor(() => expect(currentStep()).toHaveTextContent("Receive"));
    await act(async () => {
      await database.ctfRangePreparations.put({ ...fixture(), lifecycleState: "terminal" });
    });
    await screen.findByText("Complete");
    scroll(true);
    scroll(false);
    expect(pill()).toBeNull();
  });

  it("says that the trade completed, and then goes", async () => {
    await database.ctfRangePreparations.put(fixture());
    mocks.read.mockResolvedValue(statusRead(group("Confirmed")));
    render(<SettlementProgress canReadStatus />);
    await waitFor(() => expect(currentStep()).toHaveTextContent("Receive"));
    scroll(false);
    expect(pill()).toHaveTextContent("Buy AlphaReceive");
    await act(async () => {
      await database.ctfRangePreparations.put({ ...fixture(), lifecycleState: "terminal" });
    });
    await waitFor(() => expect(pill()).toHaveTextContent("Buy AlphaComplete"));
    await waitFor(() => expect(pill()).toBeNull(), {
      timeout: SETTLEMENT_COMPLETION_NOTICE_MS + 2_000,
    });
  }, 10_000);

  it("shows a failure until the user saw it on the card", async () => {
    seedFailures(1);
    render(<SettlementProgress canReadStatus />);
    await failurePane();
    // The user saw this failure before the card went out of view.
    scroll(true);
    scroll(false);
    expect(pill()).toBeNull();
    act(() =>
      useOrderFailureNotices.getState().record({
        scopeId: fixture().scopeId,
        operationId: "failed-2",
        orderId: "order-2",
        marketId: fixture().orderRouteId,
        side: "Buy",
        tokenSide: "Outcome",
        reason: "Unspecified",
        marketTitle: null,
      }),
    );
    await waitFor(() => expect(pill()).toHaveTextContent("Buy AlphaFailed"));
    scroll(true);
    scroll(false);
    expect(pill()).toBeNull();
  });
});

/** Final failures of this wallet, so no journal read takes part. */
function seedFailures(
  count: number,
  name = "Yes",
  tokenSide: OrderFailureNotice["tokenSide"] = "Outcome",
) {
  const scopeId = fixture().scopeId;
  useOrderFailureNotices.setState({
    notices: Object.fromEntries(
      Array.from({ length: count }, (_, index) => {
        const operationId = `failed-${index + 1}`;
        const notice: OrderFailureNotice = {
          failedStep: "settle",
          side: "Sell",
          tokenSide,
          scopeId,
          operationId,
          orderId: `order-${index + 1}`,
          marketId: `condition-${index + 1}-${name}`,
          reason: "Unspecified",
          recordedAtMs: index + 1,
          dismissed: false,
          marketTitle: `Market ${index + 1}`,
          funds: "refunded",
        };
        return [orderFailureNoticeKey(scopeId, operationId), notice];
      }),
    ),
  });
}

/** The market titles of the failures that the list shows. */
function marketLines(region: HTMLElement): string[] {
  return within(region)
    .getAllByText(/^Market [0-9]+$/)
    .filter((item) => !item.closest("[aria-hidden=true]"))
    .map((item) => item.textContent!);
}

const realGetItem = Storage.prototype.getItem;
const realSetItem = Storage.prototype.setItem;

/**
 * A reload starts with no memory state and reads the persisted notices again.
 * Clearing the memory state also writes it, so put the stored bytes back.
 */
async function reloadNotices() {
  const bytes = realGetItem.call(localStorage, ORDER_FAILURE_NOTICES_STORAGE_KEY);
  useOrderFailureNotices.setState({ notices: {} });
  if (bytes === null) localStorage.removeItem(ORDER_FAILURE_NOTICES_STORAGE_KEY);
  else realSetItem.call(localStorage, ORDER_FAILURE_NOTICES_STORAGE_KEY, bytes);
  await act(() => useOrderFailureNotices.persist.rehydrate());
}

function stored(operationId: string) {
  return useOrderFailureNotices.getState().notices[
    orderFailureNoticeKey(fixture().scopeId, operationId)
  ];
}

function dismissName(market: string): string {
  return en.settlementProgress.dismissFailure.replace("{{market}}", market);
}

function retryName(market: string): string {
  return en.settlementProgress.retryTrade.replace("{{market}}", market);
}

/** The text lines of the first failure notice in a region, without its controls. */
function failureLines(region: HTMLElement): string[] {
  const notice = region.querySelector("ul > li")!;
  return [...notice.querySelectorAll("p")].map((line) => line.textContent!.trim());
}

/**
 * The clock time of the lock end, which the line rounds up to its minute. The
 * rounding and the format have their own tests.
 */
function endTime(atMs: number): string {
  return formatClockTime(Math.ceil(atMs / 60_000) * 60_000, Date.now(), "en");
}

function lockedSats(amount: string, unlockAtMs: number): string {
  return "Refund pending {{amount}} less fees, after {{time}}"
    .replace("{{amount}}", amount)
    .replace("{{time}}", endTime(unlockAtMs));
}

/** A custody operation row of a range operation, with only the state that the panel reads. */
function custodyOperation(rangeOperationId: string, operationState: "aborted" | "reconciled") {
  return {
    scopeId: fixture().scopeId,
    operationId: browserRangeCustodyOperationId(fixture().scopeId, rangeOperationId),
    revision: 1,
    operationState,
    nextAttemptAtMs: null,
    estimatedBytes: 0,
    record: {} as never,
  };
}

function statusRead(
  readGroup: SettlementGroupSummary | null,
  status: OrderLifecycleStatus = "matched",
) {
  return { status, group: readGroup };
}

function failedNotification(marketTitle: string): Notification {
  return {
    id: `${fixture().capability!.orderId}-failed`,
    kind: "Failed",
    orderId: fixture().capability!.orderId,
    marketId: fixture().orderRouteId,
    filledAmountSubunits: 0,
    remainingAmountSubunits: 1_000,
    unit: "sat",
    divisibility: 1_000,
    marketTitle,
    occurredAt: 1,
    read: false,
  };
}

function failure(reason: OrderSettlementFailureReason) {
  return { groupId: "group-1", reason, failedAt: "2026-09-07T00:00:01Z" };
}

function group(status: SettlementGroupStatus): SettlementGroupSummary {
  return {
    groupId: "group-1",
    status,
    revision: 1,
    coalescingDeadline: "2026-09-07T00:00:00Z",
    frozenAt: null,
  };
}

function fixture(): CtfRangeOrderPreparationRecord {
  return {
    scopeId: deriveDurableCustodyScopeId({
      scopeKind: "wallet",
      walletId: deriveDurableCustodyWalletId(new Uint8Array(32).fill(7)),
    }),
    rangeOperationId: "range-1",
    sourceOperationId: "source-1",
    authorizationId: "auth-1",
    clientOrderId: "client-1",
    orderRouteId: "condition-a-Alpha",
    normalizedMint: "https://mint.example",
    conditionId: "condition-a",
    unit: "msat",
    tokenSide: "Outcome",
    side: "Buy",
    priceSubunits: 500,
    amountSubunits: 1_000,
    minimumFillAmountSubunits: 1_000,
    divisibility: 1_000,
    authorizationExpiresAtUnixSeconds: 1_000,
    preparationBytes: encodeCtfRangeOrderPreparationArtifact({ version: 1 }),
    feeConsentBytes: null,
    createdAtMs: 1,
    updatedAtMs: 2,
    lifecycleState: "order-submitted",
    revision: 3,
    capability: {
      artifactId: "11111111-1111-4111-8111-111111111111",
      orderId: "11111111-1111-4111-8111-111111111111",
      bindingDigest: "22".repeat(32),
      artifactDigest: "33".repeat(32),
    },
  };
}
