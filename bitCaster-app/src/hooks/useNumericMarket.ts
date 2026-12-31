import { useCallback, useEffect, useMemo, useState } from "react";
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
const TICK_LIFE_MS = 3_000;
const REFRESH_MS = 60_000;

export function useNumericMarket(conditionId: string, mintUrl: string) {
  const [market, setMarket] = useState<Market & { mintUrl: string }>();
  const [live, setLive] = useState<ReturnType<typeof mergeNumericMarket>>();
  const [silent, setSilent] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    let leave: (() => void) | undefined;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    setMarket(undefined);
    setLive(undefined);
    setSilent(false);
    setFailed(false);
    const wait = (ms = TICK_LIFE_MS) => {
      clearTimeout(expiry);
      expiry = setTimeout(() => {
        setSilent(true);
        // An ended market sends no price, and the message of its end can get lost.
        void hub.refreshMarketSnapshot(conditionId).catch(() => undefined);
        wait(REFRESH_MS);
      }, ms);
    };
    void fetchNumericMarket(conditionId)
      .then(async (value) => {
        if (!active) return;
        if (!value) throw new MarketDetailUnavailableError();
        const { numeric } = await loadCachedMintMetadata({ mintUrl, conditionId });
        if (!active) return;
        if (!numeric) throw new MarketDetailUnavailableError();
        requireNumericRegistrationOfMint({ ...value, conditionId }, numeric);
        setMarket({ ...value, mintUrl });
        const merge = (message: Parameters<typeof mergeNumericMarket>[1]) => {
          setFailed(false);
          setLive((previous) => mergeNumericMarket(previous, message));
          if ("numericStatus" in message) {
            if (message.numericStatus.resultValue !== null) clearTimeout(expiry);
            return;
          }
          setSilent(false);
          wait();
        };
        wait();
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
  }, [attempt, conditionId, mintUrl]);

  const current =
    market && (market.id !== conditionId || market.mintUrl !== mintUrl) ? undefined : market;
  const preview = useMemo(
    () => (current ? previewBrowserNumericOrder.bind(null, current) : null),
    [current],
  );
  // Null: no valid price arrives now. Undefined: the first price did not arrive yet.
  const now = useMemo(() => {
    const own = live?.conditionId === conditionId ? live : undefined;
    return silent ? { ...own, tick: null } : own;
  }, [conditionId, live, silent]);
  return {
    market: current,
    live: now,
    failed,
    retry: useCallback(() => setAttempt((current) => current + 1), []),
    preview,
  };
}
