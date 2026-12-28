import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import { futuresTitle } from "@/lib/numericMarket";
import { useFuturesStore } from "@/stores/futures";
import { movedShares, useRollsStore } from "@/stores/rolls";

/** The moves to a next market that did not finish. The sats of a move are in the wallet. */
export function UnfinishedRolls({ onContinue }: { onContinue: (marketId: string) => void }) {
  const { t } = useTranslation();
  const rolls = useRollsStore((s) => s.rolls);
  const markets = useFuturesStore((s) => s.markets);
  return Object.entries(rolls).map(([marketId, roll]) => {
    const waiting = roll.status === "running" || roll.status === "recovering";
    if (!waiting && !(roll.canContinue && roll.sold > 0)) return null;
    const target = markets?.find(({ id }) => id === roll.targetConditionId);
    return (
      <div
        key={marketId}
        role="status"
        className="mx-4 mt-4 flex max-w-6xl items-center justify-between gap-4 xl:mx-auto rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-200"
      >
        <span>
          {target && <b className="font-semibold">{futuresTitle(target.facts, t)}: </b>}
          {t("futures.roll.moved", {
            moved: movedShares(roll).toLocaleString(),
            shares: roll.shares.toLocaleString(),
          })}
        </span>
        {waiting ? (
          <Loader2 aria-label={t("common.loading")} className="h-4 w-4 animate-spin" />
        ) : (
          <button
            type="button"
            className="shrink-0 font-medium underline"
            onClick={() => onContinue(marketId)}
          >
            {t("futures.roll.continue")}
          </button>
        )}
      </div>
    );
  });
}
