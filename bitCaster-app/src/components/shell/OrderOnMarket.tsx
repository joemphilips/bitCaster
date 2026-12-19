import { useTranslation } from "react-i18next";

/**
 * The market of an order message. The wallet alert, the failure list and the
 * progress list show it in one style, before the message text.
 */
export function OrderOnMarket({ market }: { market: string }) {
  const { t } = useTranslation();
  return (
    <p className="break-words text-xs font-medium">
      {t("settlementProgress.orderOnMarket", { market })}
    </p>
  );
}
