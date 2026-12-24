import { stepSegmentClass } from "@/components/shell/TradeSteps";
import { Check } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { CreationStep } from "@/types/market-creation";

const steps: CreationStep[] = ["sign", "fee", "announcement", "mint", "engine"];

export function CreationProgress({ step }: { step: CreationStep }) {
  const { t } = useTranslation();
  const current = steps.indexOf(step);
  return (
    <div className="w-full max-w-sm">
      <h1 className="mb-6 text-center text-xl font-semibold">
        {t("marketCreation.creatingMarket")}
      </h1>
      <div
        role="progressbar"
        aria-label={t("marketCreation.creatingMarket")}
        aria-valuemin={1}
        aria-valuemax={steps.length}
        aria-valuenow={current + 1}
        aria-valuetext={t(`marketCreation.progress.${step}`)}
        className="mb-5 grid grid-cols-5 gap-1"
      >
        {steps.map((name, index) => (
          <div
            key={name}
            className={`h-1.5 rounded ${stepSegmentClass[index < current ? "done" : index === current ? "current" : "remaining"]}`}
          />
        ))}
      </div>
      <ol className="space-y-3 text-sm">
        {steps.map((name, index) => (
          <li
            key={name}
            aria-current={index === current ? "step" : undefined}
            className={`flex items-center gap-3 ${index < current ? "text-emerald-700 dark:text-emerald-400" : index === current ? "font-semibold text-blue-700 dark:text-blue-400" : "text-slate-500 dark:text-slate-400"}`}
          >
            <span className="flex h-6 w-6 items-center justify-center rounded-full border border-current">
              {index < current ? (
                <Check aria-label={t("marketCreation.completedStep")} size={16} />
              ) : (
                index + 1
              )}
            </span>
            {t(`marketCreation.progress.${name}`)}
          </li>
        ))}
      </ol>
    </div>
  );
}
