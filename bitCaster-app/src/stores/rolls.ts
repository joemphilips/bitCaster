import { create } from "zustand";
import type { RollProgress } from "@bitcaster/client-sdk/numericRoll";
import { previewBrowserRoll, readBrowserRolls, runBrowserRoll } from "@/lib/browserNumericRoll";
import {
  activeBrowserWalletActivation,
  type BrowserWalletActivation,
} from "@/lib/browserWalletProfile";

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

interface RollsState {
  wallet: BrowserWalletActivation | null;
  /** The newest roll of each position, by the market ID of the position. */
  rolls: Rolls;
  load: () => Promise<void>;
  /** It continues when its caller leaves the page. */
  run: (preview: RollPreview) => Promise<RollProgress>;
}

export const useRollsStore = create<RollsState>()((set, get) => {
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
      // No wallet, or no connection.
      const saved = await readBrowserRolls().catch(() => null);
      if (saved === null) return;
      change(wallet, (rolls) => ({
        ...Object.fromEntries([...saved].reverse().map((roll) => [rollMarketId(roll), roll])),
        // Only this tab knows that a roll runs.
        ...Object.fromEntries(
          Object.entries(rolls).filter(([, { status }]) => status === "running"),
        ),
      }));
    },
    run: async (preview) => {
      const wallet = preview.activation;
      enter(wallet);
      const show = (roll: RollProgress) =>
        change(wallet, (rolls) => ({ ...rolls, [rollMarketId(roll)]: roll }));
      try {
        const roll = await runBrowserRoll(preview, show);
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
