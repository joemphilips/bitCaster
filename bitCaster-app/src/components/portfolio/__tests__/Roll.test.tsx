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
import { RollError, type RollProgress } from "@bitcaster/client-sdk/numericRoll";
import i18n from "@/i18n";
import { useAutomaticRoll } from "@/hooks/useAutomaticRoll";
import { useAutomaticRollStore } from "@/stores/automaticRoll";
import { useFuturesStore } from "@/stores/futures";
import { useRollsStore, type RollPreview } from "@/stores/rolls";
import { useSettingsStore } from "@/stores/settings";
import { useToastStore } from "@/stores/toast";
import type { NumericMarketDetail } from "@/types/market-detail";
import { AutomaticRollSetting } from "@/components/settings/AutomaticRollSetting";
import { RollDialog } from "../RollDialog";
import { UnfinishedRolls } from "../UnfinishedRolls";

const wallet = vi.hoisted(() => ({
  activation: { scopeId: "wallet-1", epoch: 1 },
  preview: vi.fn(),
  run: vi.fn(),
  read: vi.fn(),
}));
vi.mock("@/lib/browserNumericRoll", () => ({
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
  market(TARGET, "2027-06-25T03:00:00Z", 2_400_000),
];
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
const preview = (change: Partial<RollProgress> = {}, side = "Sell") =>
  ({
    row: progress(change),
    progress: progress(change),
    order: {
      ticket: { request: { side, amountSubunits: 500_000_000 } },
      bound: 249_000_000,
    },
    previous: null,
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
  useSettingsStore.setState({ signerConnectionStatus: "connected", signerPublicKey: "c" });
});
afterEach(cleanup);

it("shows the first sale, the largest purchase and the new end, and closes when it is done", async () => {
  wallet.preview.mockResolvedValue(preview());
  let end!: (roll: RollProgress) => void;
  wallet.run.mockImplementation((_, onProgress) => {
    onProgress(progress({ status: "running", sold: 300, bought: 360, goal: 360 }));
    return new Promise((resolve) => (end = resolve));
  });
  const onClose = vi.fn();
  show(<RollDialog marketId={`${SOURCE}-HI`} onClose={onClose} />);
  const button = await screen.findByRole("button", { name: "Move" });
  await waitFor(() => expect(button).toBeEnabled());
  expect(screen.getByText(/500 shares, at least 249,000 sats/)).toBeInTheDocument();
  // The next range is 1.2 times as wide.
  expect(screen.getByText("up to 600 shares")).toBeInTheDocument();
  expect(screen.getByText("Jun 25, 2027")).toBeInTheDocument();
  fireEvent.click(button);
  expect(await screen.findByText("300 of 500 shares moved")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
  await act(async () => end(progress({ status: "done", canContinue: false })));
  expect(onClose).toHaveBeenCalledOnce();
  expect(useToastStore.getState().toasts).toHaveLength(1);
});

it("says why it stopped and continues from a new preview", async () => {
  const stopped = progress({ sold: 300, bought: 120, goal: 360, stopReason: "price" });
  wallet.preview.mockResolvedValueOnce(preview()).mockResolvedValue(preview(stopped, "Buy"));
  wallet.run.mockResolvedValue(stopped);
  show(<RollDialog marketId={`${SOURCE}-HI`} onClose={() => {}} />, "ja");
  const button = await screen.findByRole("button", { name: "移す" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  expect(await screen.findByRole("alert")).toHaveTextContent("価格が変わりました");
  expect(screen.getByText("500枚のうち100枚を移しました")).toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole("button", { name: "続ける" })).toBeEnabled());
  // The sale is complete for now: only the purchase is next.
  expect(screen.queryByText(/以上/)).toBeNull();
  expect(screen.getByText("最大480 枚")).toBeInTheDocument();
  expect(wallet.preview).toHaveBeenCalledTimes(2);
});

it("gives the reason when no move is possible", async () => {
  wallet.preview.mockRejectedValue(new RollError("too-small"));
  show(<RollDialog marketId={`${SOURCE}-HI`} onClose={() => {}} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("too small to move");
  expect(screen.getByRole("button", { name: "Move" })).toBeDisabled();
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
  [{ sold: 300, bought: 120, goal: 360 }, "US dollar 1x: 100 of 500 shares moved", true],
  [{ status: "recovering", canContinue: false }, "US dollar 1x: 0 of 500 shares moved", false],
  [{ sold: 0 }, null, false],
  [{ status: "done", canContinue: false, sold: 500 }, null, false],
  [{ stopReason: "market", canContinue: false, sold: 300 }, null, false],
] as const)("shows an unfinished move above the portfolio (%o)", (change, text, canContinue) => {
  useRollsStore.setState({ rolls: { [`${SOURCE}-HI`]: progress(change) } });
  const onContinue = vi.fn();
  show(<UnfinishedRolls onContinue={onContinue} />);
  const line = screen.queryByRole("status");
  if (text === null) return expect(line).toBeNull();
  expect(line).toHaveTextContent(text);
  const button = screen.queryByRole("button", { name: "Continue" });
  if (!canContinue) return expect(button).toBeNull();
  fireEvent.click(button!);
  expect(onContinue).toHaveBeenCalledWith(`${SOURCE}-HI`);
});

it("moves by itself only for the wallet that turned it on, and only from an old wide market", async () => {
  wallet.preview.mockImplementation(async (id: string) => {
    if (id.endsWith("LO")) throw new RollError("funds");
    return preview();
  });
  wallet.run.mockResolvedValue(progress({ status: "done", canContinue: false }));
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
  const control = screen.getByRole("switch", { name: /^Move 1x positions/ });
  expect(control).toHaveAttribute("aria-checked", "false");
  fireEvent.click(control);
  expect(control).toHaveAttribute("aria-checked", "true");
  expect(useAutomaticRollStore.getState().scopeId).toBe("wallet-1");
  fireEvent.click(control);
  expect(useAutomaticRollStore.getState().scopeId).toBeNull();
  act(() => useFuturesStore.setState({ markets: [] }));
  expect(screen.queryByRole("switch")).toBeNull();
});

it("stops before the next move when another tab turned it off", async () => {
  useAutomaticRollStore.getState().setScopeId("wallet-1");
  wallet.preview.mockImplementation(async () => {
    localStorage.setItem(
      "bitcaster-automatic-roll",
      JSON.stringify({ state: { scopeId: null }, version: 0 }),
    );
    throw new RollError("price");
  });
  renderHook(() => useAutomaticRoll());
  await waitFor(() => expect(useAutomaticRollStore.getState().scopeId).toBeNull());
  expect(wallet.preview).toHaveBeenCalledOnce();
});
