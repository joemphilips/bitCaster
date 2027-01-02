import { useTranslation } from "react-i18next";
import { activeBrowserWalletScopeId } from "@/lib/browserWalletProfile";
import { useAutomaticRollStore } from "@/stores/automaticRoll";
import { useFuturesStore } from "@/stores/futures";
import { HEADING, SettingSwitch } from "./AccountSettings";

/** An engine without an open numeric market shows no setting for it. */
export function AutomaticRollSetting() {
  const { t } = useTranslation();
  const hasFutures = useFuturesStore((s) => !!s.markets?.length);
  const wallet = activeBrowserWalletScopeId();
  const { scopeId, setScopeId } = useAutomaticRollStore();
  if (!hasFutures || wallet === null) return null;
  const on = scopeId === wallet;
  return (
    <div>
      <h3 className={HEADING}>{t("nav.futures")}</h3>
      <SettingSwitch
        label={t("futures.roll.automatic")}
        checked={on}
        disabled={false}
        onChange={() => setScopeId(on ? null : wallet)}
      />
    </div>
  );
}
