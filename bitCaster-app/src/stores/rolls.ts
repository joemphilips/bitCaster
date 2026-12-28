import type { TFunction } from "i18next";
import i18n from "@/i18n";
import { create } from "zustand";
import type { RollProgress } from "@bitcaster/client-sdk/numericRoll";
import { formatAmount } from "@/lib/formatAmount";
import { previewBrowserRoll, readBrowserRolls, runBrowserRoll } from "@/lib/browserNumericRoll";
import {
  activeBrowserWalletActivation,
  type BrowserWalletActivation,
} from "@/lib/browserWalletProfile";
import { useToastStore } from "@/stores/toast";

export type RollPreview = Awaited<ReturnType<typeof previewBrowserRoll>>;
type Rolls = Readonly<Record<string, RollProgress>>;

/** The market ID of the position that a roll moves. */
const rollMarketId = ({ sourceConditionId, side }: RollProgress) => `${sourceConditionId}-${side}`;

/** The shares that are in the next market already, in shares of the first market. */
export function movedShares({
  sold,
  bought,
  goal,
}: Pick<RollProgress, "sold" | "bought" | "goal">) {
  return goal > 0 ? Math.floor((sold * bought) / goal) : 0;
}

/** Whole sats, without the msats of the fees. */
export const rollSats = (msat: number) => formatAmount(Math.floor(msat / 1000) * 1000, "sat");

/** An order of the move is open. */
export const rollWaits = ({ status }: RollProgress) =>
  status === "running" || status === "recovering";

const withRest = (text: string, { cash }: RollProgress, t: TFunction) =>
  cash >= 1000 ? `${text} (${t("futures.roll.left", { amount: rollSats(cash) })})` : text;

export function rollSummary(roll: RollProgress, t: TFunction) {
  const moved = t("futures.roll.moved", {
    moved: movedShares(roll).toLocaleString(),
    shares: roll.shares.toLocaleString(),
  });
  return rollWaits(roll) ? moved : withRest(moved, roll, t);
}

/** The report of a complete move. The sats of the sale can be too few for the last shares. */
const rollDone = (roll: RollProgress, t: TFunction) =>
  withRest(
    roll.bought < roll.goal
      ? t("futures.roll.bought", {
          bought: roll.bought.toLocaleString(),
          goal: roll.goal.toLocaleString(),
        })
      : t("futures.roll.done"),
    roll,
    t,
  );

interface RollsState {
  wallet: BrowserWalletActivation | null;
  /** The newest roll of each position, by the market ID of the position. */
  rolls: Rolls;
  load: () => Promise<void>;
  /** It continues when its caller leaves the page. */
  run: (preview: RollPreview, signal?: AbortSignal) => Promise<RollProgress>;
}

export const useRollsStore = create<RollsState>()((set, get) => {
  let reads = 0;
  const enter = (wallet: BrowserWalletActivation) => {
    if (get().wallet !== wallet) set({ wallet, rolls: {} });
  };
  const change = (wallet: BrowserWalletActivation, next: (rolls: Rolls) => Rolls) => {
    if (get().wallet === wallet) set(({ rolls }) => ({ rolls: next(rolls) }));
  };
  return {
    wallet: null,
    rolls: {},
    load: async () => {
      const wallet = activeBrowserWalletActivation();
      enter(wallet);
      const read = ++reads;
      // No wallet, or no connection.
      const saved = await readBrowserRolls().catch(() => null);
      if (saved === null || read !== reads) return;
      change(wallet, (rolls) => ({
        ...Object.fromEntries([...saved].reverse().map((roll) => [rollMarketId(roll), roll])),
        // Only this tab knows that a roll runs.
        ...Object.fromEntries(
          Object.entries(rolls).filter(([, { status }]) => status === "running"),
        ),
      }));
    },
    run: async (preview, signal) => {
      const wallet = preview.activation;
      enter(wallet);
      const show = (roll: RollProgress) =>
        change(wallet, (rolls) => ({ ...rolls, [rollMarketId(roll)]: roll }));
      try {
        const roll = await runBrowserRoll(preview, show, signal);
        show(roll);
        return roll;
      } catch (error) {
        change(wallet, ({ [rollMarketId(preview.progress)]: _, ...rolls }) => rolls);
        void get().load();
        throw error;
      }
    },
  };
});

/** Calls the listener once when a move is complete, also when its last order ends in the recovery. */
export function onRollDone(listener: (marketId: string, roll: RollProgress) => void) {
  return useRollsStore.subscribe(({ rolls }, { rolls: before }) => {
    for (const [marketId, roll] of Object.entries(rolls)) {
      const old = before[marketId];
      if (roll.status === "done" && old?.rollId === roll.rollId && old.status !== "done")
        listener(marketId, roll);
    }
  });
}

onRollDone((_, roll) =>
  useToastStore.getState().addToast({ type: "success", message: rollDone(roll, i18n.t) }),
);
