import { CircleCheck, Clock, Lock, X } from "lucide-react";
import { Trans, useTranslation } from "react-i18next";
import type { SettlementEntryDisplay, TradeStep } from "@/hooks/useSettlementProgress";
import type { OrderFailureFunds } from "@/stores/orderFailureNotices";
import type { CtfRangeOrderLock } from "@/lib/ctfRangeOrderFunds";
import { refundText } from "@/lib/orderFailureText";

const steps: TradeStep[] = ["prepare", "match", "settle", "receive"];
export type TradeDisplay = SettlementEntryDisplay | { kind: "complete" };

export const stepSegmentClass = {
  done: "bg-emerald-500",
  current: "bg-blue-500",
  remaining: "bg-slate-300 dark:bg-slate-700",
  failed: "bg-rose-500",
  ended: "bg-slate-400 dark:bg-slate-500",
  slow: "bg-amber-500",
  unknown:
    "bg-[repeating-linear-gradient(-45deg,theme(colors.slate.300)_0_3px,theme(colors.slate.100)_3px_6px)] dark:bg-[repeating-linear-gradient(-45deg,theme(colors.slate.600)_0_3px,theme(colors.slate.800)_3px_6px)]",
};
const labelClass = {
  done: "text-emerald-700 dark:text-emerald-400",
  current: "font-semibold text-blue-700 dark:text-blue-400",
  remaining: "text-slate-500 dark:text-slate-400",
  failed: "font-semibold text-rose-700 dark:text-rose-400",
  ended: "font-semibold text-slate-700 dark:text-slate-300",
  slow: "font-semibold text-amber-700 dark:text-amber-400",
  unknown: "font-semibold text-slate-700 dark:text-slate-300",
};

function stepState(display: TradeDisplay, index: number): keyof typeof stepSegmentClass {
  if (display.kind === "complete") return "done";
  const at = steps.indexOf(display.kind === "refusal" ? "match" : display.step);
  if (index !== at) return index < at ? "done" : "remaining";
  if (display.kind === "failed") return "failed";
  if (display.kind === "refusal") return "ended";
  if (display.condition === "normal") return "current";
  return display.condition === "slow" ? "slow" : "unknown";
}

export function TradeSteps({ display }: { display: TradeDisplay }) {
  const { t } = useTranslation();
  return (
    <ol
      aria-label={t("settlementProgress.progressName")}
      className="col-span-full row-start-2 mt-2 grid max-w-md grid-cols-4 gap-1 self-start lg:col-start-2 lg:col-end-3 lg:row-span-3 lg:row-start-1 lg:mt-[7px]"
    >
      {steps.map((step, index) => {
        const state = stepState(display, index);
        const moving = state === "current" || state === "slow";
        const Icon = state === "slow" ? Clock : state === "failed" || state === "ended" ? X : null;
        return (
          <li key={step} aria-current={moving || state === "unknown" ? "step" : undefined}>
            <span
              className={`relative block h-1.5 overflow-hidden rounded motion-safe:transition-colors motion-safe:duration-300 motion-safe:ease-out ${stepSegmentClass[state]}`}
            >
              {moving && (
                <span className="absolute inset-0 bg-gradient-to-r from-transparent via-white/50 to-transparent motion-safe:animate-[shimmer_1.6s_linear_infinite] motion-reduce:hidden dark:via-white/30" />
              )}
            </span>
            <span className={`mt-[5px] flex items-center gap-[3px] text-xs ${labelClass[state]}`}>
              {Icon && <Icon size={12} strokeWidth={2.75} aria-hidden />}
              {t(`settlementProgress.steps.${step}`)}
              {state !== "remaining" && state !== "current" && (
                <span className="sr-only">{t(`settlementProgress.stepState.${state}`)}</span>
              )}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/** The four steps without their names. */
export function StepBar({ display }: { display: TradeDisplay }) {
  return (
    <span aria-hidden className="flex shrink-0 gap-0.5">
      {steps.map((step, index) => {
        const state = stepState(display, index);
        return (
          <span
            key={step}
            className={`h-1.5 w-3 rounded-sm motion-safe:transition-colors ${stepSegmentClass[state]} ${
              state === "current" || state === "slow" ? "motion-safe:animate-pulse" : ""
            }`}
          />
        );
      })}
    </span>
  );
}

export function RefundLine({
  funds,
  lock,
}: {
  funds: OrderFailureFunds;
  lock: CtfRangeOrderLock | null;
}) {
  const { t, i18n } = useTranslation();
  const text = refundText(t, funds, { lock, locale: i18n.language });
  if (text === null) return null;
  const Icon = funds === "refunded" ? CircleCheck : Lock;
  return (
    <p className="mt-1.5 flex gap-1 text-xs text-slate-700 dark:text-slate-300">
      <Icon
        size={14}
        aria-hidden
        className={`mt-px shrink-0 ${funds === "refunded" ? "text-emerald-500" : "text-slate-500 dark:text-slate-400"}`}
      />
      <span>
        <Trans
          i18nKey={text.i18nKey}
          values={text.values}
          components={{
            status: <strong className="font-semibold" />,
            amount: (
              <span className="whitespace-nowrap font-semibold tabular-nums text-slate-900 dark:text-slate-100" />
            ),
          }}
        />
      </span>
    </p>
  );
}
