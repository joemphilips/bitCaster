import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import { NUMERIC_MARKET_DIVISIBILITY } from "@bitcaster/client-sdk/marketUnits";
import { RollError, rollGoal, type RollStop } from "@bitcaster/client-sdk/numericRoll";
import { NativeDialog } from "@/components/shared/NativeDialog";
import { payRollFee, previewBrowserRoll } from "@/lib/browserNumericRoll";
import {
  movedShares,
  onRollDone,
  rollSats,
  rollWaits,
  useRollsStore,
  type RollPreview,
} from "@/stores/rolls";

/** Moves one position to the next market of its asset and leverage. */
export function RollDialog({ marketId, onClose }: { marketId: string; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const [preview, setPreview] = useState<RollPreview | null>(null);
  const [stop, setStop] = useState<RollStop | "fee" | null>(null);
  const [failedPreview, setFailedPreview] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const roll = useRollsStore((s) => s.rolls[marketId]);
  const run = useRollsStore((s) => s.run);
  const running = roll !== undefined && rollWaits(roll);

  useEffect(() => onRollDone((done) => done === marketId && onClose()), [marketId, onClose]);

  useEffect(() => {
    if (running) return;
    let current = true;
    setPreview(null);
    setFailedPreview(false);
    void previewBrowserRoll(marketId).then(
      (value) => {
        if (current) setPreview(value);
      },
      (error: unknown) => {
        if (!current) return;
        setStop(error instanceof RollError ? error.reason : "interrupted");
        setFailedPreview(true);
      },
    );
    return () => {
      current = false;
    };
  }, [attempt, marketId, running]);

  const start = async () => {
    if (!preview) return;
    setStop(null);
    setPreview(null);
    try {
      if (preview.progress.purchaseScore) await payRollFee(preview);
    } catch (error) {
      setStop(error instanceof RollError ? error.reason : "fee");
      return setAttempt((current) => current + 1);
    }
    const result = await run(preview).catch(() => null);
    // Another tab can complete the move before this one starts.
    if (result?.status === "done") return onClose();
    if (result?.status !== "recovering") setStop(result?.stopReason ?? "interrupted");
    setAttempt((current) => current + 1);
  };

  const readAgain = () => {
    setStop(null);
    setAttempt((current) => current + 1);
  };

  const progress = running ? roll : (preview?.progress ?? roll);
  const started = progress !== undefined && progress.sold > 0;
  // A flow limit gives no sale now. After the last sale, the rest can be too small for a purchase.
  const canStart =
    preview?.progress.canContinue &&
    (preview.order || preview.progress.sold === preview.row.shares);
  const reason =
    stop ??
    (preview?.progress.canContinue && !canStart
      ? "refused"
      : progress && progress.revision > 0
        ? progress.stopReason
        : null);
  const fee = preview?.progress.purchaseScore;
  const sale = preview?.order?.ticket.request.side === "Sell" ? preview.order : null;
  const count = (shares: number) =>
    t("trade.shareCount", { count: shares, formattedCount: shares.toLocaleString() });
  const unsold = preview ? preview.row.shares - preview.progress.sold : 0;
  const first = sale ? sale.ticket.request.amountSubunits / NUMERIC_MARKET_DIVISIBILITY : 0;
  const lines = !running &&
    preview && [
      // One sale can be too large for the market. The others follow without a new question.
      unsold > 0 && [
        t("trade.sell"),
        sale
          ? `${count(unsold)}, ${t(first < unsold ? "futures.roll.first" : "futures.roll.about", {
              shares: count(first),
              amount: rollSats(sale.bound),
            })}`
          : count(unsold),
      ],
      [
        t("trade.buy"),
        t("futures.roll.upTo", {
          shares: count(
            rollGoal(preview.row.shares, preview.source, preview.target) - preview.progress.bought,
          ),
        }),
      ],
      fee && [t("participationScore.name"), rollSats(fee * 1000)],
      [
        t("futures.roll.newEnd"),
        new Date(preview.target.endsAt).toLocaleDateString(i18n.language, { dateStyle: "medium" }),
      ],
    ];
  return (
    <NativeDialog ariaLabel={t("futures.roll.title")} onDismiss={onClose}>
      {(dismiss) => (
        <div className="flex min-h-full items-center justify-center p-4">
          <section className="w-full max-w-md space-y-4 rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-700 shadow-2xl dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
            <h2 className="text-lg font-semibold text-slate-900 dark:text-white">
              {t("futures.roll.title")}
            </h2>
            {started && (
              <p role="status">
                {t("futures.roll.moved", {
                  moved: movedShares(progress).toLocaleString(),
                  shares: progress.shares.toLocaleString(),
                })}
              </p>
            )}
            {lines && (
              <dl className="space-y-2">
                {lines.map(
                  (line) =>
                    line && (
                      <div key={line[0]} className="flex justify-between gap-4">
                        <dt>{line[0]}</dt>
                        <dd className="text-right font-medium text-slate-900 dark:text-white">
                          {line[1]}
                        </dd>
                      </div>
                    ),
                )}
              </dl>
            )}
            {reason !== null && !running && !(reason === "score" && fee) && (
              <p role="alert" className="text-amber-700 dark:text-amber-400">
                {t(`futures.roll.stop.${reason}`)}
              </p>
            )}
            <div className="flex gap-3">
              <button
                type="button"
                onClick={dismiss}
                className="flex-1 rounded-lg border border-slate-200 py-2.5 font-medium transition-colors hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-700"
              >
                {t("common.close")}
              </button>
              <button
                type="button"
                disabled={running || (preview ? !canStart : !failedPreview)}
                onClick={() => (preview ? void start() : readAgain())}
                className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg bg-blue-600 py-2.5 font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
              >
                {(running || (preview === null && !failedPreview)) && (
                  <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />
                )}
                {failedPreview
                  ? t("common.retry")
                  : t(started ? "futures.roll.continue" : "futures.roll.confirm")}
              </button>
            </div>
          </section>
        </div>
      )}
    </NativeDialog>
  );
}
