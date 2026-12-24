import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserOnchainMintResult } from "../browserOnchainDeposit";
import {
  claimDepositNotice,
  clearDepositMarks,
  endDepositWait,
  markDepositWait,
  waitingDeposits,
} from "../onchainDepositMarks";
import { createOnchainDepositReads } from "../onchainDepositReads";

vi.mock("@/lib/browserOnchainDeposit", () => ({ browserOnchainDepositController: {} }));

const START_MS = 1_800_000_000_000;
const HOUR_MS = 60 * 60 * 1_000;
const OPEN_MS = 5_000;
const CLOSED_MS = 30_000;

let visibility: DocumentVisibilityState;
const mint = vi.fn<(id: string) => Promise<BrowserOnchainMintResult>>();
const onCredit = vi.fn();
let reads: ReturnType<typeof createOnchainDepositReads>;

function result(mintedMsat = "0"): BrowserOnchainMintResult {
  return { kind: "outcome", outcome: { kind: "settled", mintedMsat, quote: {} as never } };
}

function setVisibility(value: DocumentVisibilityState) {
  visibility = value;
  document.dispatchEvent(new Event("visibilitychange"));
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers({ now: START_MS });
  localStorage.clear();
  mint.mockReset().mockImplementation(async () => result());
  onCredit.mockReset();
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  reads = createOnchainDepositReads({ mint, onCredit });
});

afterEach(() => {
  reads.stop();
  vi.useRealTimers();
  Reflect.deleteProperty(document, "visibilityState");
});

describe("on-chain deposit reads", () => {
  it("reads every 5 seconds for the open view, and every 30 seconds after it closes", async () => {
    const view = vi.fn();
    const close = reads.show("a", view);
    await pass(3 * OPEN_MS);
    expect(mint).toHaveBeenCalledTimes(3);
    expect(view).toHaveBeenCalledTimes(3);

    close();
    await pass(CLOSED_MS - 1);
    expect(mint).toHaveBeenCalledTimes(3);
    await pass(1);
    expect(mint).toHaveBeenCalledTimes(4);
    await pass(2 * CLOSED_MS);
    expect(mint).toHaveBeenCalledTimes(6);
    expect(view).toHaveBeenCalledTimes(3);
  });

  it("stops one hour after the user last saw the address, also when each read fails", async () => {
    mint.mockRejectedValue(new Error("offline"));
    reads.show("a", vi.fn())();
    // The interval doubles from 30 seconds to at most 60 seconds, so the last read is at 59:30.
    await pass(HOUR_MS);
    expect(mint).toHaveBeenCalledTimes(60);
    await pass(2 * HOUR_MS);
    expect(mint).toHaveBeenCalledTimes(60);
  });

  it("counts the hour from the last sight of an address that stayed open", async () => {
    const close = reads.show("a", vi.fn());
    // The computer slept.
    setVisibility("hidden");
    await pass(2 * HOUR_MS);
    setVisibility("visible");
    await pass(OPEN_MS);
    close();
    mint.mockClear();
    await pass(HOUR_MS - 2 * CLOSED_MS);
    expect(mint.mock.calls.length).toBeGreaterThan(100);
  });

  it("stops when the view closes after the wait ended", async () => {
    const close = reads.show("a", vi.fn());
    mint.mockImplementation(async (id) => {
      endDepositWait(id);
      return result("5000");
    });
    await pass(2 * OPEN_MS);
    close();
    await pass(HOUR_MS);
    expect(mint).toHaveBeenCalledTimes(2);
    expect(onCredit).not.toHaveBeenCalled();
  });

  it("looks again when the timer fires if the quote waits and the tab is visible", async () => {
    reads.show("ended", vi.fn())();
    reads.show("a", vi.fn())();
    // Another tab read the credit. No event told this tab that it is hidden.
    endDepositWait("ended");
    visibility = "hidden";
    await pass(CLOSED_MS);
    expect(mint).not.toHaveBeenCalled();
    setVisibility("visible");
    await pass(OPEN_MS);
    expect(mint.mock.calls).toEqual([["a"]]);
  });

  const sleep = () => vi.setSystemTime(Date.now() + 3 * HOUR_MS);
  const hide = async () => {
    setVisibility("hidden");
    await pass(3 * HOUR_MS);
    setVisibility("visible");
  };
  it.each([
    ["a sleep", sleep, CLOSED_MS, true],
    ["a sleep", sleep, CLOSED_MS, false],
    ["hours in a hidden tab", hide, OPEN_MS, true],
  ])("asks again after %s and a failed read", async (_name, wait, firstMs, detected) => {
    reads.show("a", vi.fn())();
    await wait();
    mint.mockRejectedValueOnce(new Error("offline"));
    await pass(firstMs);
    expect(mint).toHaveBeenCalledTimes(1);
    mint.mockImplementation(async (id) => {
      if (detected) markDepositWait(id, Date.now());
      return result();
    });
    // The first answer decides if the quote still waits.
    await pass(2 * CLOSED_MS);
    expect(mint).toHaveBeenCalledTimes(2);
    await pass(10 * CLOSED_MS);
    expect(mint).toHaveBeenCalledTimes(detected ? 12 : 2);
  });

  it("ends the reads one hour after a sleep when the mint stays away", async () => {
    let fail!: (error: Error) => void;
    mint.mockImplementation((id) =>
      id === "slow" ? new Promise((_, reject) => (fail = reject)) : Promise.reject(new Error()),
    );
    reads.show("ended", vi.fn())();
    reads.show("a", vi.fn())();
    endDepositWait("ended");
    sleep();
    await pass(CLOSED_MS);
    reads.show("slow", vi.fn())();
    await pass(1.5 * HOUR_MS);
    const count = (quote: string) => mint.mock.calls.filter(([id]) => id === quote).length;
    expect(count("a")).toBe(60);
    // A read that takes long is not a sleep, and an ended wait gets no new hour.
    fail(new Error("offline"));
    await pass(HOUR_MS);
    expect([count("slow"), count("ended")]).toEqual([1, 0]);
  });

  it("does not bring a read forward when the tab is hidden for a moment", async () => {
    reads.show("a", vi.fn())();
    setVisibility("hidden");
    setVisibility("visible");
    await pass(CLOSED_MS - 1);
    expect(mint).not.toHaveBeenCalled();
    await pass(1);
    expect(mint).toHaveBeenCalledOnce();
  });

  it.each(["closes", "opens"])(
    "leaves a credit to a view that %s during the read",
    async (what) => {
      const close = reads.show("a", vi.fn());
      if (what === "opens") close();
      mint.mockImplementationOnce(async () => {
        if (what === "opens") reads.show("a", vi.fn());
        else close();
        return result("5000");
      });
      await pass(CLOSED_MS);
      expect(mint).toHaveBeenCalled();
      expect(onCredit).not.toHaveBeenCalled();
    },
  );

  it("stores nothing for an open view after a logout in another tab", async () => {
    reads.show("a", vi.fn());
    clearDepositMarks();
    await pass(3 * OPEN_MS);
    expect(localStorage).toHaveLength(0);
  });

  it("tells a credit that comes without a view", async () => {
    reads.show("a", vi.fn())();
    mint.mockResolvedValueOnce(result("5000"));
    await pass(CLOSED_MS);
    expect(onCredit).toHaveBeenCalledOnce();
    await pass(CLOSED_MS);
    expect(onCredit).toHaveBeenCalledOnce();
  });

  it("follows after a reload only the quotes that still wait", async () => {
    markDepositWait("old", START_MS - HOUR_MS);
    markDepositWait("recent", START_MS - HOUR_MS / 2);
    reads.followWaiting();
    await pass(CLOSED_MS - 1);
    // The next start check does not move the time of the read.
    reads.followWaiting();
    await pass(1);
    expect(mint.mock.calls).toEqual([["recent"]]);
  });

  it("waits for the end of the refusal backoff", async () => {
    reads.show("a", vi.fn())();
    mint.mockImplementationOnce(async (id) => {
      markDepositWait(id, Date.now());
      return { kind: "refused", retryAtMs: Date.now() + HOUR_MS };
    });
    await pass(CLOSED_MS);
    await pass(HOUR_MS - 1);
    expect(mint).toHaveBeenCalledTimes(1);
    await pass(1);
    expect(mint).toHaveBeenCalledTimes(2);
  });

  it("keeps the retry of a refusal, and gains no time, when each timer fires a little late", async () => {
    reads = createOnchainDepositReads({
      mint,
      onCredit,
      clock: {
        now: () => Date.now(),
        setTimeout: (run, ms) => setTimeout(run, ms + 50),
        clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
      },
    });
    reads.show("a", vi.fn())();
    mint.mockRejectedValue(new Error("offline")).mockImplementationOnce(async (id) => {
      markDepositWait(id, Date.now());
      return { kind: "refused", retryAtMs: Date.now() + HOUR_MS };
    });
    await pass(CLOSED_MS + HOUR_MS + 100);
    // The retry is due at the end of the hour. It fails, and no new hour starts.
    expect(mint).toHaveBeenCalledTimes(2);
    await pass(HOUR_MS);
    expect(mint).toHaveBeenCalledTimes(2);
  });

  it("reads nothing in a hidden tab, and 5 seconds after it becomes visible", async () => {
    reads.show("a", vi.fn())();
    setVisibility("hidden");
    await pass(10 * CLOSED_MS);
    expect(mint).not.toHaveBeenCalled();
    setVisibility("visible");
    await pass(OPEN_MS - 1);
    expect(mint).not.toHaveBeenCalled();
    await pass(1);
    expect(mint).toHaveBeenCalledTimes(1);
  });

  it("never overlaps two reads of one quote, and a slow mint does not hold another quote", async () => {
    mint.mockImplementation((id) =>
      id === "slow" ? new Promise(() => {}) : Promise.resolve(result()),
    );
    const close = reads.show("slow", vi.fn());
    reads.show("a", vi.fn());
    await pass(OPEN_MS);
    close();
    reads.show("slow", vi.fn());
    setVisibility("visible");
    await pass(4 * OPEN_MS);
    expect(mint.mock.calls.filter(([id]) => id === "slow")).toHaveLength(1);
    expect(mint.mock.calls.filter(([id]) => id === "a")).toHaveLength(5);
  });

  it("forgets the quotes and a late answer when the wallet closes", async () => {
    let answer!: (value: BrowserOnchainMintResult) => void;
    mint.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const view = vi.fn();
    const close = reads.show("a", view);
    await pass(OPEN_MS);
    reads.show("b", vi.fn());
    reads.stop();
    answer(result("5000"));
    await pass(0);
    close();
    await pass(HOUR_MS);
    expect(mint).toHaveBeenCalledOnce();
    expect(view).not.toHaveBeenCalled();
    expect(onCredit).not.toHaveBeenCalled();
  });
});

describe("on-chain deposit marks", () => {
  const WAITS = "bitcaster-onchain-deposit-waits";
  const NOTICES = "bitcaster-onchain-deposit-notices";

  it("gives each notice once, and none when browser storage refuses the mark", () => {
    expect(["a", "b", "b", "c"].map(claimDepositNotice)).toEqual([true, true, false, true]);
    const refuse = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    expect(claimDepositNotice("d")).toBe(false);
    expect(() => markDepositWait("a", START_MS)).not.toThrow();
    refuse.mockRestore();
    expect(claimDepositNotice("d")).toBe(true);
  });

  it("drops the oldest notice marks above 1,000 and keeps the waiting quotes", () => {
    markDepositWait("quote", START_MS);
    for (let index = 0; index <= 1_000; index += 1) claimDepositNotice(`n-${index}`);
    expect(["n-1", "n-1000", "n-0"].map(claimDepositNotice)).toEqual([false, false, true]);
    expect(waitingDeposits(START_MS)).toEqual(["quote"]);
  });

  it("drops the quotes that wait no more, also after the clock went back", () => {
    markDepositWait("old", START_MS);
    markDepositWait("new", START_MS + HOUR_MS + 1);
    expect(localStorage.getItem(WAITS)).toBe(JSON.stringify({ new: START_MS + HOUR_MS + 1 }));
    expect(waitingDeposits(START_MS + 1)).toEqual(["new"]);
    expect(waitingDeposits(START_MS)).toEqual([]);
  });

  it("keeps a notice mark that another tab writes while this tab renews a wait", () => {
    markDepositWait("quote", START_MS);
    const getItem = vi.spyOn(Storage.prototype, "getItem").mockImplementationOnce(() => {
      claimDepositNotice("a");
      return null;
    });
    markDepositWait("quote", START_MS);
    getItem.mockRestore();
    expect(claimDepositNotice("a")).toBe(false);
  });

  it.each(["{", "null", "3", "[1]", '{"a":"x"}'])("reads the malformed %s as no marks", (value) => {
    localStorage.setItem(WAITS, value);
    localStorage.setItem(NOTICES, value);
    expect(waitingDeposits(START_MS)).toEqual([]);
    expect(claimDepositNotice("a")).toBe(true);
  });

  it("holds nothing after the logout", () => {
    markDepositWait("quote", START_MS);
    claimDepositNotice("a");
    clearDepositMarks();
    endDepositWait("quote");
    expect(localStorage).toHaveLength(0);
  });
});
