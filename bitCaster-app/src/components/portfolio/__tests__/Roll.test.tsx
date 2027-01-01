import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RollError, type RollLink, type RollProgress } from "@bitcaster/client-sdk/numericRoll";
import i18n from "@/i18n";
import { useAutomaticRoll } from "@/hooks/useAutomaticRoll";
import { useAutomaticRollStore } from "@/stores/automaticRoll";
import { useFuturesStore } from "@/stores/futures";
import { useRollsStore, type RollPreview } from "@/stores/rolls";
import { useSettingsStore } from "@/stores/settings";
import { useToastStore } from "@/stores/toast";
import { useWalletStore } from "@/stores/wallet";
import type { NumericMarketDetail } from "@/types/market-detail";
import { AutomaticRollSetting } from "@/components/settings/AutomaticRollSetting";
import { RollDialog } from "../RollDialog";
import { UnfinishedRolls } from "../UnfinishedRolls";

const wallet = vi.hoisted(() => ({
  activation: { scopeId: "wallet-1", epoch: 1 },
  preview: vi.fn(),
  run: vi.fn(),
  read: vi.fn(),
  pay: vi.fn(),
}));
vi.mock("@/lib/browserNumericRoll", () => ({
  payRollFee: wallet.pay,
  previewBrowserRoll: wallet.preview,
  runBrowserRoll: wallet.run,
  readBrowserRolls: wallet.read,
}));
vi.mock("@/lib/browserWalletProfile", async (original) => ({
  ...(await original<object>()),
  activeBrowserWalletActivation: () => wallet.activation,
  activeBrowserWalletScopeId: () => wallet.activation.scopeId,
}));

const SOURCE = "a".repeat(64);
const TARGET = "b".repeat(64);
const market = (id: string, endsAt: string, upper: number) =>
  ({
    id,
    facts: { feed: "usd1", unit: "msats/USD", slot: "w202703261500", lower: 0, upper, endsAt },
    end: null,
    result: null,
    currentConditionId: TARGET,
  }) as NumericMarketDetail;
const markets = [
  market(SOURCE, "2027-03-26T15:00:00Z", 2_000_000),
  market(TARGET, "2027-06-25T12:00:00Z", 2_400_000),
];
const SALE: RollLink = { operationId: "sale", kind: "sale" };
const progress = (change: Partial<RollProgress> = {}): RollProgress => ({
  rollId: "roll",
  mint: "https://mint.test",
  sourceConditionId: SOURCE,
  side: "HI",
  targetConditionId: TARGET,
  shares: 500,
  orders: [],
  createdAtMs: 1,
  revision: 1,
  sold: 0,
  bought: 0,
  cash: 0,
  goal: 0,
  status: "stopped",
  stopReason: "interrupted",
  canContinue: true,
  ...change,
});
const preview = (
  change: Partial<RollProgress> = {},
  side = "Sell",
  amountSubunits = 500_000_000,
  bound = 249_000_997,
) =>
  ({
    row: progress(change),
    progress: progress(change),
    order: {
      ticket: { request: { side, amountSubunits } },
      bound,
    },
    previous: null,
    source: markets[0]!.facts,
    target: markets[1]!.facts,
    activation: wallet.activation,
  }) as unknown as RollPreview;

const show = (element: React.ReactElement, language = "en") =>
  render(<I18nextProvider i18n={i18n.cloneInstance({ lng: language })}>{element}</I18nextProvider>);

beforeEach(() => {
  vi.resetAllMocks();
  wallet.activation = { scopeId: "wallet-1", epoch: 1 };
  wallet.read.mockResolvedValue([]);
  useFuturesStore.setState({ markets, failed: false });
  useRollsStore.setState({ wallet: wallet.activation, rolls: {} });
  useToastStore.setState({ toasts: [] });
  useAutomaticRollStore.setState({ scopeId: null });
  useWalletStore.setState({ activeMintUrl: "https://mint.test/" });
  useSettingsStore.setState({ signerConnectionStatus: "connected", signerPublicKey: "c" });
});
afterEach(cleanup);

it("shows the first sale, the largest purchase and the new end, and closes when it is done", async () => {
  wallet.preview.mockResolvedValue(preview());
  // The list of the view "Futures" can be older than the next market.
  useFuturesStore.setState({ markets: [markets[0]!] });
  let end!: (roll: RollProgress) => void;
  wallet.run.mockImplementation((_, onProgress) => {
    onProgress(progress({ status: "running", sold: 300, bought: 360, goal: 360 }));
    return new Promise((resolve) => (end = resolve));
  });
  const onClose = vi.fn();
  show(<RollDialog marketId={`${SOURCE}-HI`} onClose={onClose} />);
  const button = await screen.findByRole("button", { name: "Extend" });
  await waitFor(() => expect(button).toBeEnabled());
  expect(screen.getByText(/500 shares, about 249,000 sats/)).toBeInTheDocument();
  // The next range is 1.2 times as wide.
  expect(screen.getByText("up to 600 shares")).toBeInTheDocument();
  expect(screen.getByText("Jun 25, 2027")).toBeInTheDocument();
  fireEvent.click(button);
  expect(await screen.findByText("300 of 500 shares extended")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Resume" })).toBeDisabled();
  await act(async () => end(progress({ status: "done", canContinue: false })));
  expect(onClose).toHaveBeenCalled();
  expect(useToastStore.getState().toasts).toHaveLength(1);
});

it("says what is left when the sats did not pay every share", async () => {
  const done = { status: "done", canContinue: false, sold: 500, bought: 597, goal: 600 } as const;
  wallet.preview.mockResolvedValue(preview());
  wallet.run.mockImplementation(async (_, onProgress) => {
    onProgress(progress({ status: "running" }));
    return progress({ ...done, cash: 1_497_999 });
  });
  show(<RollDialog marketId={`${SOURCE}-HI`} onClose={() => {}} />);
  const button = await screen.findByRole("button", { name: "Extend" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  await waitFor(() => expect(useToastStore.getState().toasts).toHaveLength(1));
  expect(useToastStore.getState().toasts[0]?.message).toBe(
    "597 of 600 shares bought (1,497 sats left)",
  );
});

it.each([
  [999, "Your position continues in the next market."],
  [2_500, "Your position continues in the next market. (2 sats left)"],
])("reports a move once when its last order ends in the recovery (%i msat)", async (cash, text) => {
  const recovering = progress({ status: "recovering", canContinue: false, sold: 500, goal: 600 });
  useRollsStore.setState({ rolls: { [`${SOURCE}-HI`]: recovering } });
  const onClose = vi.fn(() => unmount());
  const { unmount } = show(<RollDialog marketId={`${SOURCE}-HI`} onClose={onClose} />);
  const done = progress({ status: "done", canContinue: false, sold: 500, bought: 600, goal: 600 });
  wallet.read.mockResolvedValue([{ ...done, cash }]);
  await act(async () => useRollsStore.getState().load());
  await act(async () => useRollsStore.getState().load());
  expect(onClose).toHaveBeenCalledOnce();
  expect(wallet.preview).not.toHaveBeenCalled();
  expect(useToastStore.getState().toasts.map(({ message }) => message)).toEqual([text]);
});

it("closes when another tab completed the move before the start", async () => {
  wallet.preview.mockResolvedValue(preview());
  wallet.run.mockResolvedValue(progress({ status: "done", canContinue: false }));
  const onClose = vi.fn();
  show(<RollDialog marketId={`${SOURCE}-HI`} onClose={onClose} />);
  const button = await screen.findByRole("button", { name: "Extend" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  await waitFor(() => expect(onClose).toHaveBeenCalled());
});

it("opens a position again after its move is complete", async () => {
  const done = progress({ status: "done", canContinue: false });
  useRollsStore.setState({ rolls: { [`${SOURCE}-HI`]: done } });
  wallet.preview.mockResolvedValue(preview({ rollId: "next" }));
  const onClose = vi.fn();
  show(<RollDialog marketId={`${SOURCE}-HI`} onClose={onClose} />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Extend" })).toBeEnabled());
  expect(onClose).not.toHaveBeenCalled();
  expect(useToastStore.getState().toasts).toEqual([]);
});

it("names all shares to sell when the first sale can take only a part", async () => {
  wallet.preview.mockResolvedValue(
    preview({ sold: 50, bought: 60, goal: 60 }, "Sell", 100_000_000, 49_000_997),
  );
  show(<RollDialog marketId={`${SOURCE}-HI`} onClose={() => {}} />);
  expect(
    await screen.findByText("450 shares, the first 100 shares for about 49,000 sats"),
  ).toBeInTheDocument();
  cleanup();
  // The purchase comes first when the last sale is not yet used. The rest is sold after it.
  wallet.preview.mockResolvedValue(preview({ sold: 50, bought: 0, goal: 60 }, "Buy"));
  show(<RollDialog marketId={`${SOURCE}-HI`} onClose={() => {}} />);
  expect(await screen.findByText("450 shares")).toBeInTheDocument();
});

it("says why it stopped and continues from a new preview", async () => {
  const stopped = progress({ sold: 300, bought: 120, goal: 360, stopReason: "price" });
  wallet.preview.mockResolvedValueOnce(preview()).mockResolvedValue(preview(stopped, "Buy"));
  wallet.run.mockResolvedValue(stopped);
  const { unmount } = show(<RollDialog marketId={`${SOURCE}-HI`} onClose={() => {}} />, "ja");
  const button = await screen.findByRole("button", { name: "継続する" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  expect(await screen.findByRole("alert")).toHaveTextContent("価格が変わりました");
  expect(screen.getByText("500枚のうち100枚を継続しました")).toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole("button", { name: "再開する" })).toBeEnabled());
  // The sale is complete for now: only the purchase is next.
  expect(screen.queryByText(/約/)).toBeNull();
  expect(screen.getByText("最大480 枚")).toBeInTheDocument();
  expect(wallet.preview).toHaveBeenCalledTimes(2);
  // The reason is still there when the user opens it again later.
  unmount();
  show(<RollDialog marketId={`${SOURCE}-HI`} onClose={() => {}} />, "ja");
  expect(await screen.findByRole("alert")).toHaveTextContent("価格が変わりました");
});

it("waits while an order recovers, and then shows how the move continues", async () => {
  const recovering = progress({ status: "recovering", canContinue: false, sold: 300, goal: 360 });
  wallet.preview.mockResolvedValue(preview());
  wallet.run.mockResolvedValue(recovering);
  show(<RollDialog marketId={`${SOURCE}-HI`} onClose={() => {}} />);
  const button = await screen.findByRole("button", { name: "Extend" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  expect(await screen.findByText("0 of 500 shares extended")).toBeInTheDocument();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("button", { name: "Resume" })).toBeDisabled();
  // The recovery ends: the store reads the saved move again.
  const saved = progress({ sold: 300, bought: 360, goal: 360, stopReason: "failed" });
  wallet.preview.mockResolvedValue(preview(saved));
  wallet.read.mockResolvedValue([saved]);
  await act(async () => useRollsStore.getState().load());
  await waitFor(() => expect(screen.getByRole("button", { name: "Resume" })).toBeEnabled());
  expect(screen.getByRole("alert")).toHaveTextContent("Trade failed");
});

it("keeps the reason of a stop before the first sale", async () => {
  wallet.preview.mockResolvedValue(preview({ stopReason: "score" }));
  show(<RollDialog marketId={`${SOURCE}-HI`} onClose={() => {}} />);
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Your prepaid fee balance must be topped up.",
  );
  expect(screen.getByRole("button", { name: "Extend" })).toBeEnabled();
  cleanup();
  // A move that never started has no reason.
  wallet.preview.mockResolvedValue(preview({ revision: 0 }));
  show(<RollDialog marketId={`${SOURCE}-HI`} onClose={() => {}} />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Extend" })).toBeEnabled());
  expect(screen.queryByRole("alert")).toBeNull();
});

it("shows the prepaid fee and pays it before the move", async () => {
  const short = preview({ stopReason: "score", purchaseScore: 120 });
  wallet.preview.mockResolvedValue(short);
  wallet.pay
    .mockRejectedValueOnce(new RollError("funds"))
    .mockRejectedValueOnce(new Error("offline"));
  wallet.run.mockResolvedValue(progress({ status: "done", canContinue: false }));
  const onClose = vi.fn();
  show(<RollDialog marketId={`${SOURCE}-HI`} onClose={onClose} />);
  const move = async () => {
    const button = await screen.findByRole("button", { name: "Extend" });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
  };
  expect(await screen.findByText("120 sats")).toBeInTheDocument();
  expect(screen.getByText("Prepaid fee")).toBeInTheDocument();
  expect(screen.queryByRole("alert")).toBeNull();
  await move();
  expect(await screen.findByRole("alert")).toHaveTextContent("Not enough sats");
  await move();
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("did not finish"));
  expect(wallet.run).not.toHaveBeenCalled();
  await move();
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(wallet.pay).toHaveBeenCalledTimes(3);
  expect(wallet.run).toHaveBeenCalledOnce();
});

it("cannot start without a quote, but can end after the last sale", async () => {
  wallet.preview.mockResolvedValue({ ...preview({ revision: 0 }), order: null });
  show(<RollDialog marketId={`${SOURCE}-HI`} onClose={() => {}} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Try again in a few minutes");
  expect(screen.getByRole("button", { name: "Extend" })).toBeDisabled();
  cleanup();
  wallet.preview.mockResolvedValue({ ...preview({ sold: 500, bought: 599 }), order: null });
  show(<RollDialog marketId={`${SOURCE}-HI`} onClose={() => {}} />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Resume" })).toBeEnabled());
});

it("gives the reason when no move is possible, and can read the amounts again", async () => {
  wallet.preview
    .mockRejectedValueOnce(new RollError("price"))
    .mockResolvedValue(preview({ revision: 0 }));
  show(<RollDialog marketId={`${SOURCE}-HI`} onClose={() => {}} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("The price moved");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Extend" })).toBeEnabled());
  expect(screen.queryByRole("alert")).toBeNull();
  expect(wallet.run).not.toHaveBeenCalled();
});

it("keeps a move that this tab runs when the saved moves are read again", async () => {
  const running = progress({ status: "running", sold: 100, bought: 60, goal: 120 });
  let end!: (roll: RollProgress) => void;
  wallet.run.mockImplementation((_, onProgress) => {
    onProgress(running);
    return new Promise((resolve) => (end = resolve));
  });
  const run = useRollsStore.getState().run(preview());
  wallet.read.mockResolvedValue([progress({ sold: 100 }), progress({ side: "LO", sold: 7 })]);
  await useRollsStore.getState().load();
  const { rolls } = useRollsStore.getState();
  expect(rolls[`${SOURCE}-HI`]).toBe(running);
  expect(rolls[`${SOURCE}-LO`]?.sold).toBe(7);
  // Another wallet does not see the end of this one.
  wallet.activation = { scopeId: "wallet-2", epoch: 2 };
  wallet.read.mockResolvedValue([]);
  await useRollsStore.getState().load();
  end(progress({ status: "done" }));
  await run;
  expect(useRollsStore.getState().rolls).toEqual({});
});

it("keeps the newest read when an older one ends last", async () => {
  let old!: (rolls: RollProgress[]) => void;
  wallet.read.mockReturnValueOnce(new Promise((resolve) => (old = resolve)));
  const first = useRollsStore.getState().load();
  await useRollsStore.getState().load();
  old([progress({ status: "recovering" })]);
  await first;
  expect(useRollsStore.getState().rolls).toEqual({});
});

it("shows the newest saved move of a position, and drops a run that failed", async () => {
  wallet.read.mockResolvedValue([progress({ sold: 2 }), progress({ sold: 1 })]);
  await useRollsStore.getState().load();
  expect(useRollsStore.getState().rolls[`${SOURCE}-HI`]?.sold).toBe(2);
  wallet.run.mockImplementation(async (_, onProgress) => {
    onProgress(progress({ status: "running" }));
    throw new Error("closed");
  });
  await expect(useRollsStore.getState().run(preview())).rejects.toThrow("closed");
  await waitFor(() => expect(useRollsStore.getState().rolls[`${SOURCE}-HI`]?.sold).toBe(2));
});

it.each([
  [
    { orders: [SALE], sold: 300, bought: 120, goal: 360, cash: 90_000_999 },
    "US dollar 1x Long: 100 of 500 shares extended (90,000 sats left)",
    true,
  ],
  [{ orders: [SALE] }, "US dollar 1x Long: 0 of 500 shares extended", true],
  [{ orders: [SALE], sold: 300, mint: "https://other.test" }, null, false],
  [
    { status: "recovering", canContinue: false },
    "US dollar 1x Long: 0 of 500 shares extended",
    false,
  ],
  [{ orders: [] }, null, false],
  [
    { orders: [], stopReason: "score" },
    "0 of 500 shares extended – Your prepaid fee balance must be topped up.",
    true,
  ],
  [{ status: "done", canContinue: false, sold: 500 }, null, false],
  [{ stopReason: "market", canContinue: false, sold: 300 }, null, false],
] satisfies [Partial<RollProgress>, string | null, boolean][])(
  "shows an unfinished move above the portfolio (%o)",
  (change, text, canContinue) => {
    useRollsStore.setState({ rolls: { [`${SOURCE}-HI`]: progress(change) } });
    const onContinue = vi.fn();
    show(<UnfinishedRolls onContinue={onContinue} />);
    const line = screen.queryByRole("status");
    if (text === null) return expect(line).toBeNull();
    expect(line).toHaveTextContent(text);
    const button = screen.queryByRole("button", { name: "Resume" });
    if (!canContinue) return expect(button).toBeNull();
    fireEvent.click(button!);
    expect(onContinue).toHaveBeenCalledWith(`${SOURCE}-HI`);
  },
);

it("moves by itself only for the wallet that turned it on, and only from an old wide market", async () => {
  wallet.preview.mockImplementation(async (id: string) => {
    if (id.endsWith("LO")) throw new RollError("funds");
    return preview();
  });
  wallet.run.mockImplementation(async (_, onProgress) => {
    onProgress(progress({ status: "running" }));
    return progress({ status: "done", canContinue: false });
  });
  const narrow = ["n10", "n20"].map((slot, i) => {
    const old = market("cd"[i]!.repeat(64), "2027-03-26T15:00:00Z", 2_000_000);
    return { ...old, facts: { ...old.facts, slot } };
  });
  useFuturesStore.setState({ markets: [...narrow, ...markets] });
  const { rerender, unmount } = renderHook(() => useAutomaticRoll());
  await act(async () => {});
  expect(wallet.preview).not.toHaveBeenCalled();
  act(() => useAutomaticRollStore.getState().setScopeId("wallet-2"));
  rerender();
  await act(async () => {});
  expect(wallet.preview).not.toHaveBeenCalled();
  act(() => useAutomaticRollStore.getState().setScopeId("wallet-1"));
  await waitFor(() => expect(wallet.preview).toHaveBeenCalledTimes(2));
  expect(wallet.preview.mock.calls.flat()).toEqual([`${SOURCE}-HI`, `${SOURCE}-LO`]);
  await waitFor(() => expect(useToastStore.getState().toasts).toHaveLength(1));
  expect(wallet.run).toHaveBeenCalledOnce();
  unmount();
});

it("has one switch for the wallet, and only when a numeric market is open", () => {
  show(<AutomaticRollSetting />);
  const control = screen.getByRole("switch", { name: /^Extend 1x positions/ });
  expect(control).toHaveAttribute("aria-checked", "false");
  fireEvent.click(control);
  expect(control).toHaveAttribute("aria-checked", "true");
  expect(useAutomaticRollStore.getState().scopeId).toBe("wallet-1");
  fireEvent.click(control);
  expect(useAutomaticRollStore.getState().scopeId).toBeNull();
  act(() => useFuturesStore.setState({ markets: [] }));
  expect(screen.queryByRole("switch")).toBeNull();
});

it("starts no move after another tab turned it off", async () => {
  wallet.activation = { scopeId: "wallet-3", epoch: 1 };
  useAutomaticRollStore.getState().setScopeId("wallet-3");
  wallet.preview.mockImplementation(async () => {
    localStorage.setItem(
      "bitcaster-automatic-roll",
      JSON.stringify({ state: { scopeId: null }, version: 0 }),
    );
    return preview();
  });
  renderHook(() => useAutomaticRoll());
  await waitFor(() => expect(useAutomaticRollStore.getState().scopeId).toBeNull());
  expect(wallet.preview).toHaveBeenCalledOnce();
  expect(wallet.run).not.toHaveBeenCalled();
});

it.each([
  ["this tab", "wallet-5", () => useAutomaticRollStore.getState().setScopeId(null)],
  [
    "another tab",
    "wallet-6",
    () => {
      const key = "bitcaster-automatic-roll";
      localStorage.setItem(key, JSON.stringify({ state: { scopeId: null }, version: 0 }));
      window.dispatchEvent(new StorageEvent("storage", { key }));
    },
  ],
])("starts no other order after the user turned it off in %s", async (_, scopeId, turnOff) => {
  wallet.activation = { scopeId, epoch: 1 };
  useAutomaticRollStore.getState().setScopeId(scopeId);
  wallet.preview.mockResolvedValue(preview());
  wallet.run.mockReturnValue(new Promise(() => {}));
  renderHook(() => useAutomaticRoll());
  await waitFor(() => expect(wallet.run).toHaveBeenCalledOnce());
  const signal = wallet.run.mock.calls[0][2] as AbortSignal;
  // A new read of the markets leaves it alone.
  act(() => useFuturesStore.setState({ markets: [...markets] }));
  expect(signal.aborted).toBe(false);
  act(turnOff);
  expect(signal.aborted).toBe(true);
});

it("moves no 10x position that the list of the engine calls 1x", async () => {
  wallet.activation = { scopeId: "wallet-7", epoch: 1 };
  useAutomaticRollStore.getState().setScopeId("wallet-7");
  const narrow = { ...preview(), source: { ...markets[0]!.facts, slot: "n10" } };
  wallet.preview.mockResolvedValue(narrow);
  renderHook(() => useAutomaticRoll());
  await waitFor(() => expect(wallet.preview).toHaveBeenCalledTimes(2));
  await act(async () => {});
  expect(wallet.run).not.toHaveBeenCalled();
});

it("tries a position once, and leaves a move with an order to the user", async () => {
  wallet.activation = { scopeId: "wallet-4", epoch: 1 };
  useAutomaticRollStore.getState().setScopeId("wallet-4");
  wallet.preview.mockImplementation(async (id: string) =>
    preview(id.endsWith("LO") ? { side: "LO", orders: [SALE] } : {}),
  );
  wallet.run.mockResolvedValue(progress({ stopReason: "refused" }));
  renderHook(() => useAutomaticRoll());
  await waitFor(() => expect(wallet.preview).toHaveBeenCalledTimes(2));
  // The next read of the open markets.
  act(() => useFuturesStore.setState({ markets: [...markets] }));
  await waitFor(() => expect(wallet.preview).toHaveBeenCalledTimes(3));
  await act(async () => {});
  expect(wallet.preview.mock.calls.flat()).toEqual([
    `${SOURCE}-HI`,
    `${SOURCE}-LO`,
    `${SOURCE}-LO`,
  ]);
  expect(wallet.run).toHaveBeenCalledOnce();
});
