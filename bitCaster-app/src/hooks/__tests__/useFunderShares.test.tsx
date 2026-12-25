import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { FunderShare } from "@/types/portfolio";

type OwnPage = {
  shares: { conditionId: string; state: string; amountMsat: number }[];
  nextCursor: string | null;
};

const mocks = vi.hoisted(() => ({
  account: "alice" as string | null,
  connected: "alice" as string | null,
  activation: { scopeId: "scope", epoch: 1 },
  activationChanged: () => {},
  read: vi.fn(),
  catalogue: vi.fn(),
  cashOut: vi.fn(),
  local: vi.fn(),
  localChanged: () => {},
  signer: {},
  refused: vi.fn(),
  check: vi.fn(),
  takeBack: vi.fn(),
}));

vi.mock("dexie-react-hooks", async () => {
  const { useEffect, useState } = await import("react");
  return {
    // Reads again when the test calls `localChanged`, as Dexie does after a write. It also keeps
    // the last value until the next read ends, as Dexie does.
    useLiveQuery: (query: () => Promise<unknown>, deps: unknown[]) => {
      const [value, setValue] = useState<unknown>();
      const [revision, setRevision] = useState(0);
      useEffect(() => {
        mocks.localChanged = () => setRevision((current) => current + 1);
        void query().then(setValue);
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [revision, ...deps]);
      return value;
    },
  };
});
vi.mock("@/lib/browserFunderShare", () => ({
  readBrowserFunderShares: mocks.local,
  cashOutBrowserFunderShare: mocks.cashOut,
}));
vi.mock("@/lib/browserRefusedFunding", () => ({
  readBrowserRefusedFundings: mocks.refused,
  checkOpenBrowserFundings: mocks.check,
  takeBackBrowserRefusedFunding: mocks.takeBack,
}));
vi.mock("@/lib/browserWalletProfile", () => ({
  activeBrowserWalletActivation: () => mocks.activation,
  subscribeBrowserWalletActivation: (listener: () => void) => {
    mocks.activationChanged = listener;
    return () => {};
  },
}));
vi.mock("@/hooks/useConnectedSignerPubkey", () => ({
  useConnectedSignerPubkey: () => mocks.connected,
}));
vi.mock("@/stores/wallet", () => ({
  useWalletStore: (selector: (state: unknown) => unknown) =>
    selector({ pairedPubkey: mocks.account }),
}));
vi.mock("@/lib/nostr", () => ({ getNdk: () => ({ signer: mocks.signer }) }));
vi.mock("@/lib/markets", () => ({
  createAuthenticatedBrowserEngineClient: () => ({ getOwnFunderShares: mocks.read }),
}));
vi.mock("@/lib/marketCatalogueBatches", () => ({ loadMarketCatalogue: mocks.catalogue }));

import { useFunderShares } from "../useFunderShares";
import { useRefusedFundings } from "../useRefusedFundings";

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const D = "d".repeat(64);
const own = (conditionId: string, state: string, amountMsat = 5_000) => ({
  conditionId,
  state,
  amountMsat,
});
const page = (shares: OwnPage["shares"], nextCursor: string | null = null): OwnPage => ({
  shares,
  nextCursor,
});

let visibility: DocumentVisibilityState;
function setVisibility(value: DocumentVisibilityState) {
  visibility = value;
  document.dispatchEvent(new Event("visibilitychange"));
}
const showAgain = () => act(async () => setVisibility("visible"));
/** The stored cash-outs of the active wallet and account. */
const storedShares = (shares: { unfinished?: unknown[]; settled?: string[] } = {}) => ({
  accountSubject: mocks.account,
  activation: mocks.activation,
  unfinished: [],
  settled: [],
  ...shares,
});
const conditions = (shares: FunderShare[]) => shares.map(({ conditionId }) => conditionId);
const summary = (shares: FunderShare[]) =>
  shares.map(({ conditionId, status, amountMsat, cashOutPending }) => ({
    conditionId,
    status,
    amountMsat,
    cashOutPending,
  }));

beforeEach(() => {
  mocks.account = "alice";
  mocks.connected = "alice";
  mocks.read.mockReset().mockResolvedValue(page([]));
  mocks.catalogue
    .mockReset()
    .mockImplementation(
      async (ids: string[]) =>
        new Map(ids.map((id) => [id, { title: `Market ${id[0]}`, thumbnailUrl: `/${id[0]}.png` }])),
    );
  mocks.cashOut.mockReset();
  mocks.local.mockReset().mockImplementation(async () => storedShares());
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });
});

afterEach(() => {
  Reflect.deleteProperty(document, "visibilityState");
});

describe("useFunderShares", () => {
  it("gives a row to each growing and each payable share of all pages", async () => {
    mocks.read
      .mockResolvedValueOnce(page([own(A, "accruing", 0), own(B, "payable", 7_000)], "next"))
      .mockResolvedValueOnce(page([own(C, "paid"), own(D, "none", 0)]));

    const { result } = renderHook(() => useFunderShares());

    await waitFor(() => expect(result.current.shares[0]?.marketLoading).toBe(false));
    expect(result.current.shares).toEqual([
      {
        id: `funder-share:${A}`,
        conditionId: A,
        marketTitle: "Market a",
        marketLoading: false,
        marketImageUrl: "/a.png",
        amountMsat: 0,
        status: "active",
        cashOutPending: false,
      },
      {
        id: `funder-share:${B}`,
        conditionId: B,
        marketTitle: "Market b",
        marketLoading: false,
        marketImageUrl: "/b.png",
        amountMsat: 7_000,
        status: "closed",
        cashOutPending: false,
      },
    ]);
    expect(mocks.read.mock.calls.map(([query]) => query)).toEqual([
      { pageSize: 200, cursor: undefined },
      { pageSize: 200, cursor: "next" },
    ]);
    expect(mocks.cashOut).not.toHaveBeenCalled();
  });

  it.each(["accruing", "payable", "paid", "none"])(
    "keeps an unfinished local cash-out visible when the engine says %s",
    async (state) => {
      mocks.read.mockResolvedValue(page([own(A, state, 9_000)]));
      mocks.local.mockImplementation(async () =>
        storedShares({ unfinished: [{ conditionId: A, amountMsat: 7_000 }] }),
      );

      const { result } = renderHook(() => useFunderShares());

      await waitFor(() => expect(mocks.read).toHaveBeenCalledOnce());
      await waitFor(() =>
        expect(summary(result.current.shares)).toEqual([
          // The stored plan has the amount of the outputs.
          { conditionId: A, status: "closed", amountMsat: 7_000, cashOutPending: true },
        ]),
      );
      expect(mocks.cashOut).not.toHaveBeenCalled();
    },
  );

  it("shows an unfinished cash-out without a signer, and reads no engine data", async () => {
    mocks.connected = null;
    mocks.local.mockImplementation(async () =>
      storedShares({ unfinished: [{ conditionId: A, amountMsat: 7_000 }] }),
    );

    const { result } = renderHook(() => useFunderShares());

    await waitFor(() => expect(result.current.shares).toHaveLength(1));
    setVisibility("visible");
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it("does not read the shares of a signer that is not the wallet account", async () => {
    mocks.connected = "bob";
    renderHook(() => useFunderShares());
    await showAgain();
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it("drops the engine and the stored rows of the last account when the account changes", async () => {
    mocks.read.mockResolvedValueOnce(page([own(A, "payable")]));
    mocks.local.mockImplementation(async () =>
      storedShares({ unfinished: [{ conditionId: C, amountMsat: 7_000 }] }),
    );
    const view = renderHook(() => useFunderShares());
    await waitFor(() => expect(conditions(view.result.current.shares)).toEqual([A, C]));

    let answer!: (value: OwnPage) => void;
    mocks.read.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    mocks.local.mockReturnValue(new Promise(() => {}));
    mocks.account = mocks.connected = "bob";
    view.rerender();

    // Both reads for the new account still run.
    expect(view.result.current.shares).toEqual([]);
    await act(async () => answer(page([own(B, "payable")])));
    expect(conditions(view.result.current.shares)).toEqual([B]);
  });

  it("drops the stored rows of the last wallet of the same account", async () => {
    mocks.read.mockResolvedValue(page([own(A, "payable"), own(B, "payable")]));
    mocks.local.mockImplementation(async () =>
      storedShares({ unfinished: [{ conditionId: C, amountMsat: 7_000 }], settled: [A] }),
    );
    const view = renderHook(() => useFunderShares());
    await waitFor(() => expect(conditions(view.result.current.shares)).toEqual([B, C]));

    mocks.local.mockReturnValue(new Promise(() => {}));
    mocks.activation = { scopeId: "other", epoch: 2 };
    act(() => mocks.activationChanged());

    // The engine rows belong to the account, not to the wallet.
    expect(conditions(view.result.current.shares)).toEqual([A, B]);
  });

  it("ignores a late answer for the last account", async () => {
    let answer!: (value: OwnPage) => void;
    mocks.read.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    mocks.read.mockReturnValue(new Promise(() => {}));
    const view = renderHook(() => useFunderShares());
    mocks.account = mocks.connected = "bob";
    view.rerender();
    await act(async () => answer(page([own(A, "payable")])));
    expect(view.result.current.shares).toEqual([]);
    mocks.account = mocks.connected = "alice";
    view.rerender();
    expect(mocks.read).toHaveBeenCalledTimes(3);
    expect(view.result.current.shares).toEqual([]);
  });

  it("reads again only for a visible page", async () => {
    visibility = "hidden";
    const view = renderHook(() => useFunderShares());
    expect(mocks.read).not.toHaveBeenCalled();
    await act(async () => setVisibility("visible"));
    expect(mocks.read).toHaveBeenCalledTimes(1);
    await act(async () => setVisibility("hidden"));
    expect(mocks.read).toHaveBeenCalledTimes(1);
    mocks.read.mockResolvedValue(page([own(A, "payable")]));
    await showAgain();
    await waitFor(() => expect(view.result.current.shares).toHaveLength(1));

    view.unmount();
    setVisibility("visible");
    expect(mocks.read).toHaveBeenCalledTimes(2);
  });

  it("keeps the shown rows after a failed read, also a failed second page", async () => {
    mocks.read.mockResolvedValueOnce(page([own(A, "payable")]));
    const { result } = renderHook(() => useFunderShares());
    await waitFor(() => expect(result.current.shares).toHaveLength(1));

    mocks.read.mockResolvedValueOnce(page([own(B, "payable")], "next"));
    mocks.read.mockRejectedValueOnce(new Error("offline"));
    await showAgain();

    expect(mocks.read).toHaveBeenCalledTimes(3);
    expect(conditions(result.current.shares)).toEqual([A]);
  });

  it("shows engine rows when this browser has no readable cash-outs", async () => {
    mocks.local.mockRejectedValue(new Error("no wallet account"));
    mocks.read.mockResolvedValue(page([own(A, "payable")]));
    const { result } = renderHook(() => useFunderShares());
    await waitFor(() => expect(result.current.shares).toHaveLength(1));
  });

  it("shows a placeholder title until the catalogue answers, then reads a missing title again", async () => {
    let answer!: (value: Map<string, unknown>) => void;
    mocks.catalogue.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    mocks.read.mockImplementation(async () => page([own(A, "accruing")]));
    const { result } = renderHook(() => useFunderShares());
    await waitFor(() => expect(result.current.shares[0]?.marketLoading).toBe(true));

    await act(async () => answer(new Map()));
    expect(result.current.shares[0]).toMatchObject({
      marketLoading: false,
      marketTitle: `Market ${A.slice(0, 12)}`,
    });
    await act(async () => void (await i18n.changeLanguage("ja")));
    expect(result.current.shares[0].marketTitle).toBe(`マーケット ${A.slice(0, 12)}`);
    await act(async () => void (await i18n.changeLanguage("en")));

    await showAgain();
    await waitFor(() => expect(result.current.shares[0].marketTitle).toBe("Market a"));
    await showAgain();
    expect(mocks.catalogue).toHaveBeenCalledTimes(2);
  });

  it.each(["paid", "paid-elsewhere"])(
    "removes the row after %s, also for an older answer of the engine",
    async (outcome) => {
      mocks.read.mockResolvedValueOnce(page([own(A, "payable", 7_000), own(B, "payable")]));
      const { result } = renderHook(() => useFunderShares());
      await waitFor(() => expect(result.current.shares).toHaveLength(2));
      let answer!: (value: OwnPage) => void;
      mocks.read.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      mocks.cashOut.mockImplementation(async () => {
        mocks.local.mockImplementation(async () => storedShares({ settled: [A] }));
        mocks.localChanged();
        return outcome;
      });

      await act(async () => {
        expect(await result.current.cashOut(result.current.shares[0])).toBe(outcome);
      });

      expect(mocks.cashOut.mock.calls).toEqual([[A, 7_000]]);
      expect(conditions(result.current.shares)).toEqual([B]);
      expect(mocks.read).toHaveBeenCalledTimes(2);
      await act(async () => answer(page([own(A, "payable", 7_000), own(B, "payable")])));
      expect(conditions(result.current.shares)).toEqual([B]);
    },
  );

  it("keeps the row and reads again after pending", async () => {
    mocks.read.mockResolvedValueOnce(page([own(A, "payable")]));
    const { result } = renderHook(() => useFunderShares());
    await waitFor(() => expect(result.current.shares).toHaveLength(1));
    mocks.read.mockResolvedValue(page([own(A, "accruing")]));
    mocks.cashOut.mockImplementation(async () => {
      mocks.local.mockImplementation(async () =>
        storedShares({ unfinished: [{ conditionId: A, amountMsat: 5_000 }] }),
      );
      mocks.localChanged();
      return "pending";
    });

    await act(async () => {
      await result.current.cashOut(result.current.shares[0]);
    });

    expect(mocks.read).toHaveBeenCalledTimes(2);
    expect(summary(result.current.shares)).toEqual([
      { conditionId: A, status: "closed", amountMsat: 5_000, cashOutPending: true },
    ]);
  });

  it("reads again after a failed cash-out", async () => {
    mocks.read.mockResolvedValueOnce(page([own(A, "payable")]));
    const { result } = renderHook(() => useFunderShares());
    await waitFor(() => expect(result.current.shares).toHaveLength(1));
    mocks.read.mockResolvedValue(page([own(A, "accruing")]));
    mocks.cashOut.mockRejectedValue(new Error("offline"));

    await act(async () => {
      await expect(result.current.cashOut(result.current.shares[0])).rejects.toThrow("offline");
    });

    expect(result.current.shares[0].status).toBe("active");
  });
});

describe("useRefusedFundings", () => {
  const payment = (conditionId: string) => ({
    transferId: `payment-${conditionId[0]}`,
    revision: 3,
    conditionId,
    amountMsat: 2_997,
    mintFeeMsat: 3,
  });
  const row = (conditionId: string) => ({
    ...payment(conditionId),
    id: `refused-funding:payment-${conditionId[0]}`,
    marketTitle: `Market ${conditionId[0]}`,
    marketLoading: false,
    marketImageUrl: `/${conditionId[0]}.png`,
  });
  const signalOf = (call: number): AbortSignal => mocks.check.mock.calls[call]![2];

  beforeEach(() => {
    mocks.refused.mockReset().mockResolvedValue([payment(A)]);
    mocks.check.mockReset().mockResolvedValue(undefined);
    mocks.takeBack.mockReset();
  });

  it("asks the engine only when the page is visible, and keeps the rows after a failure", async () => {
    visibility = "hidden";
    const view = renderHook(() => useRefusedFundings());
    await waitFor(() => expect(view.result.current.fundings).toEqual([row(A)]));
    expect(mocks.check).not.toHaveBeenCalled();

    mocks.check.mockRejectedValueOnce(new Error("offline"));
    await showAgain();
    expect(mocks.check.mock.calls).toEqual([[mocks.signer, "alice", expect.any(AbortSignal)]]);
    await act(async () => setVisibility("hidden"));
    expect(signalOf(0).aborted).toBe(true);
    expect(view.result.current.fundings).toEqual([row(A)]);
    await showAgain();
    view.unmount();
    expect(signalOf(1).aborted).toBe(true);
    await showAgain();
    expect(mocks.check).toHaveBeenCalledTimes(2);
    expect(mocks.takeBack).not.toHaveBeenCalled();
  });

  it("shows the rows but asks nothing without the signer of the account", async () => {
    mocks.connected = "bob";
    const { result } = renderHook(() => useRefusedFundings());
    await waitFor(() => expect(result.current.fundings).toHaveLength(1));
    expect(mocks.check).not.toHaveBeenCalled();
  });

  it("drops the rows and the read of the last wallet", async () => {
    const view = renderHook(() => useRefusedFundings());
    await waitFor(() => expect(view.result.current.fundings).toHaveLength(1));
    let answer!: (value: unknown) => void;
    mocks.refused.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    mocks.activation = { scopeId: "third", epoch: 3 };
    act(() => mocks.activationChanged());

    expect(view.result.current.fundings).toEqual([]);
    expect(signalOf(0).aborted).toBe(true);
    expect(mocks.check).toHaveBeenCalledTimes(2);
    await act(async () => answer([payment(B)]));
    await waitFor(() => expect(view.result.current.fundings).toEqual([row(B)]));
  });

  it("shows the new amount when the shown one is not right any more", async () => {
    mocks.refused.mockResolvedValue([payment(A), payment(B)]);
    const { result } = renderHook(() => useRefusedFundings());
    await waitFor(() => expect(result.current.fundings).toEqual([row(A), row(B)]));
    const press = async (amountMsat: number, revision: number) => {
      mocks.takeBack.mockResolvedValue({ state: "changed", revision, amountMsat, mintFeeMsat: 1 });
      await act(async () => void (await result.current.takeBack(result.current.fundings[0]!)));
    };
    const shown = () => result.current.fundings.map(({ amountMsat }) => amountMsat);
    await press(1_998, 3);
    expect(mocks.takeBack.mock.calls).toEqual([[row(A)]]);
    const other = { amountMsat: 1_998, mintFeeMsat: 1 };
    expect(result.current.fundings).toEqual([{ ...row(A), ...other }, row(B)]);

    // Another tab stores a new amount. The next press here finds one more change.
    mocks.refused.mockResolvedValue([{ ...payment(A), revision: 4, amountMsat: 999 }, payment(B)]);
    await act(async () => mocks.localChanged());
    expect(shown()).toEqual([999, 2_997]);
    await press(500, 4);
    expect(shown()).toEqual([500, 2_997]);
  });
});
