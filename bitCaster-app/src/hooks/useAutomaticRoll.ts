import { useEffect, useRef, useSyncExternalStore } from "react";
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

/** The positions that this tab tried to move. After a stop, only the user continues. */
const tried = new Set<string>();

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
  const off = useRef<AbortController>(null);
  useEffect(() => {
    if (!enabled) return;
    const controller = (off.current = new AbortController());
    // The move that runs now starts no other order.
    return () => controller.abort();
  }, [enabled, scopeId]);
  useEffect(() => {
    if (!enabled || signer === null || markets === null) return;
    let active = true;
    void (async () => {
      for (const market of markets.filter((m) => hasNextMarket(m.id, m.facts, m)))
        for (const side of NUMERIC_OUTCOMES) {
          const marketId = `${market.id}-${side}`;
          const key = `${scopeId} ${marketId}`;
          if (tried.has(key)) continue;
          try {
            const preview = await previewBrowserRoll(marketId);
            // Another tab can turn it off.
            await useAutomaticRollStore.persist.rehydrate();
            if (!active || useAutomaticRollStore.getState().scopeId !== scopeId) return;
            const { canContinue, orders } = preview.progress;
            if (!canContinue || orders.length > 0 || tried.has(key)) continue;
            tried.add(key);
            const roll = await useRollsStore.getState().run(preview, off.current?.signal);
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
