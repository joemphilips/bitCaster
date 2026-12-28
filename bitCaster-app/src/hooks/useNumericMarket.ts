import { useEffect, useMemo, useState } from "react";
import { mergeNumericMarket } from "@bitcaster/client-sdk/numericMarket";
import { requireNumericRegistrationOfMint } from "@bitcaster/client-sdk/ctfNumericCondition";
import { fetchNumericMarket, MarketDetailUnavailableError } from "@/lib/markets";
import * as hub from "@/lib/marketHub";
import {
  loadCachedMintMetadata,
  previewBrowserNumericOrder,
} from "@/lib/browserCtfRangeOrderSubmission";

type Market = NonNullable<Awaited<ReturnType<typeof fetchNumericMarket>>>;
/** A price that is older than this is not shown. The engine sends one each second. */
const TICK_LIFE_MS = 10_000;
const NO_PRICE = { index: null, hiBuy: null, hiSell: null, loBuy: null, loSell: null };

export function useNumericMarket(conditionId: string, mintUrl: string) {
  const [market, setMarket] = useState<(Market & { mintUrl: string }) | null>();
  const [live, setLive] = useState<ReturnType<typeof mergeNumericMarket>>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    let leave: (() => void) | undefined;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    setMarket(undefined);
    setLive(undefined);
    setFailed(false);
    void fetchNumericMarket(conditionId)
      .then(async (value) => {
        if (!active) return;
        if (!value) return setMarket(null);
        const { numeric } = await loadCachedMintMetadata({ mintUrl, conditionId });
        if (!active) return;
        if (!numeric) throw new MarketDetailUnavailableError();
        requireNumericRegistrationOfMint({ ...value, conditionId }, numeric);
        setMarket({ ...value, mintUrl });
        const merge = (message: Parameters<typeof mergeNumericMarket>[1]) => {
          setFailed(false);
          setLive((previous) => mergeNumericMarket(previous, message));
          if ("numericStatus" in message) return;
          clearTimeout(expiry);
          expiry = setTimeout(
            () =>
              setLive(
                (previous) =>
                  previous?.tick && { ...previous, tick: { ...previous.tick, ...NO_PRICE } },
              ),
            TICK_LIFE_MS,
          );
        };
        const tick = hub.onNumericMarketTick(conditionId, merge);
        const status = hub.onNumericMarketStatusChanged(conditionId, merge);
        leave = () => {
          tick();
          status();
          void hub.leaveNumericMarket(conditionId);
        };
        await hub.joinNumericMarket(conditionId);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
      clearTimeout(expiry);
      leave?.();
    };
  }, [conditionId, mintUrl]);

  const current =
    market && (market.id !== conditionId || market.mintUrl !== mintUrl) ? undefined : market;
  const preview = useMemo(
    () => (current ? previewBrowserNumericOrder.bind(null, current) : null),
    [current],
  );
  return {
    market: current,
    live: live?.conditionId === conditionId ? live : undefined,
    failed,
    preview,
  };
}
