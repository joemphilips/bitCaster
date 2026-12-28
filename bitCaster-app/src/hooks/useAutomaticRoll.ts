import { useEffect, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { NUMERIC_OUTCOMES } from "@bitcaster/client-sdk/ctfNumericCondition";
import { useConnectedSignerPubkey } from "@/hooks/useConnectedSignerPubkey";
import { previewBrowserRoll } from "@/lib/browserNumericRoll";
import {
  activeBrowserWalletScopeId,
  subscribeBrowserWalletActivation,
} from "@/lib/browserWalletProfile";
import { hasNextMarket } from "@/lib/numericMarket";
import { useAutomaticRollStore } from "@/stores/automaticRoll";
import { useFuturesStore } from "@/stores/futures";
import { useRollsStore } from "@/stores/rolls";
import { useToastStore } from "@/stores/toast";

/**
 * Moves the positions of the wallet to the next market after each read of the open markets,
 * when the user turned it on. The next market opens four weeks before the end of the first one.
 */
export function useAutomaticRoll(): void {
  const { t } = useTranslation();
  const markets = useFuturesStore((s) => s.markets);
  const signer = useConnectedSignerPubkey();
  const scopeId = useSyncExternalStore(
    subscribeBrowserWalletActivation,
    activeBrowserWalletScopeId,
  );
  const enabled = useAutomaticRollStore((s) => scopeId !== null && s.scopeId === scopeId);
  useEffect(() => {
    if (!enabled || signer === null || markets === null) return;
    let active = true;
    void (async () => {
      for (const market of markets.filter((m) => hasNextMarket(m.id, m.facts, m)))
        for (const side of NUMERIC_OUTCOMES) {
          // Another tab can turn it off.
          await useAutomaticRollStore.persist.rehydrate();
          if (!active || useAutomaticRollStore.getState().scopeId !== scopeId) return;
          try {
            const preview = await previewBrowserRoll(`${market.id}-${side}`);
            if (!active || !preview.progress.canContinue) continue;
            const roll = await useRollsStore.getState().run(preview);
            if (roll.status === "done")
              useToastStore
                .getState()
                .addToast({ type: "success", message: t("futures.roll.done") });
          } catch {
            // The wallet has no such position, or no price now. The next read tries again.
          }
        }
    })();
    return () => {
      active = false;
    };
  }, [enabled, markets, scopeId, signer, t]);
}
