import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Navigate, useNavigate, useParams, useSearchParams } from "react-router";
import { FuturesListState } from "@/components/futures/FuturesListState";
import { PageTopBar } from "@/components/shell/PageTopBar";
import { RangePicker } from "@/components/futures/RangePicker";
import { MarketDetail } from "@/components/market-detail";
import { TopUpOverlay } from "@/components/market-detail/TopUpOverlay";
import { useShareMarket } from "@/components/market-detail/useShareMarket";
import { useIndexHistory } from "@/hooks/useIndexHistory";
import { useNumericMarket } from "@/hooks/useNumericMarket";
import { useNumericTrade } from "@/hooks/useNumericTrade";
import { fetchFuturesMarket } from "@/lib/markets";
import {
  FUTURES_ASSETS,
  futuresAsset,
  futuresPath,
  marketsOfAsset,
  numericMarketNow,
  futuresTitle,
  rangeLeverage,
  termsFields,
  type FuturesAsset,
} from "@/lib/numericMarket";
import { useFuturesStore } from "@/stores/futures";
import { DEFAULT_MINT_URL } from "@/stores/wallet";
import type { ChartTimeframe, NumericMarketDetail } from "@/types/market-detail";

const MARKS: Record<FuturesAsset, { mark: string; tone: string }> = {
  usd: { mark: "$", tone: "bg-emerald-600" },
  eth: { mark: "Ξ", tone: "bg-indigo-600" },
  gold: { mark: "Au", tone: "bg-amber-600" },
};

/** The order form of one range, carried to another range of the asset. */
type CarriedOrder = { to: string; side: "hi" | "lo"; sats: number };

/** One range of the asset, with its chart and its order form. */
function FuturesMarket({
  asset,
  market,
  open,
  timeframe,
  onTimeframeChange,
  carried,
}: {
  asset: FuturesAsset;
  market: NumericMarketDetail;
  open: readonly NumericMarketDetail[];
  timeframe: ChartTimeframe;
  onTimeframeChange: (timeframe: ChartTimeframe) => void;
  carried: RefObject<CarriedOrder | null>;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const load = useFuturesStore((s) => s.load);
  const name = t(`futures.assets.${asset}`);
  const verified = useNumericMarket(market.id, DEFAULT_MINT_URL);
  const { live } = verified;
  const terms = verified.market?.numeric;
  const history = useIndexHistory(asset, market.id, timeframe, live?.tick);
  // A change of the leverage in the order form opens this range with the same form.
  const [start] = useState(() => (carried.current?.to === market.id ? carried.current : null));
  useEffect(() => {
    carried.current = null;
  }, [carried]);
  const trade = useNumericTrade({
    conditionId: market.id,
    title: futuresTitle(market.facts, t) ?? name,
    verified,
    mintUrl: DEFAULT_MINT_URL,
    initialOutcome: start && (start.side === "hi" ? "HI" : "LO"),
  });
  const now = useMemo(
    () => ({
      ...numericMarketNow(
        {
          ...market,
          ...(terms && termsFields(terms)),
          resolution: { ...market.resolution, criteria: t(`futures.criteria.${asset}`) },
        },
        { live, points: history.points, timeframe, side: trade.side },
      ),
      title: name,
      priceHistoryStatus: history.status,
    }),
    [asset, history, live, market, name, t, terms, timeframe, trade.side],
  );
  const onShare = useShareMarket({ title: name });

  // The end of a market and the start of its successor change the list.
  const { end, currentConditionId } = now;
  const ended = end !== null;
  useEffect(() => void load(), [currentConditionId, ended, load]);

  // An order on its way keeps its form: another market would take its progress away.
  const sending = trade.view.isTradeSubmitting === true;
  const show = (conditionId: string) => {
    if (!sending) navigate(futuresPath(asset, conditionId), { replace: true });
  };
  return (
    <>
      <MarketDetail
        {...trade.view}
        market={now}
        chartTimeframe={timeframe}
        onTimeframeChange={onTimeframeChange}
        onShare={onShare}
        headerIcon={
          <span
            aria-hidden="true"
            className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-lg font-bold text-white ${MARKS[asset].tone}`}
          >
            {MARKS[asset].mark}
          </span>
        }
        headerExtra={
          open.length > 0 && (
            <RangePicker markets={open} selectedId={market.id} disabled={sending} onSelect={show} />
          )
        }
        orderStart={start}
        orderExtra={(sats) =>
          open.length > 1 && (
            <RangePicker
              markets={open}
              selectedId={market.id}
              idPrefix="order-range"
              disabled={sending}
              onSelect={(conditionId) => {
                if (conditionId === market.id || sending) return;
                const side = trade.view.tradeSelection?.side;
                if (side === "hi" || side === "lo")
                  carried.current = { to: conditionId, side, sats };
                show(conditionId);
              }}
            />
          )
        }
        successorAction={
          currentConditionId !== null &&
          currentConditionId !== market.id && (
            <button
              type="button"
              className="mt-2 font-medium underline"
              onClick={() => show(currentConditionId)}
            >
              {t("futures.openCurrent", { leverage: rangeLeverage(market.facts) })}
            </button>
          )
        }
      />
      {trade.topUp && (
        <TopUpOverlay
          deficit={trade.topUp.deficit}
          baseAsset="sat"
          onSuccess={trade.closeTopUp}
          onCancel={trade.closeTopUp}
        />
      )}
    </>
  );
}

/** The markets of one asset. `?market=` names one of them, also after its end. */
export function FuturesAssetPage() {
  const { t } = useTranslation();
  const params = useParams();
  const asset = FUTURES_ASSETS.find((known) => known === params.asset);
  const requested = useSearchParams()[0].get("market");
  const { markets, failed, load } = useFuturesStore();
  const [timeframe, setTimeframe] = useState<ChartTimeframe>("7d");
  // Null: no numeric market has the requested ID.
  const [shown, setShown] = useState<{ id: string; market: NumericMarketDetail | null } | null>(
    null,
  );
  // An older list can name a market that is no longer the current one of its range.
  const [fresh, setFresh] = useState(false);
  useEffect(() => void load().then(() => setFresh(true)), [load]);
  const carried = useRef<CarriedOrder | null>(null);

  const open = useMemo(
    () => (markets && asset ? marketsOfAsset(markets, asset) : null),
    [asset, markets],
  );
  // An older market of a range stays open for its holders.
  const listed = markets?.find(({ id }) => id === requested);
  if (listed && listed !== shown?.market) setShown({ id: listed.id, market: listed });
  // An ended market is not in the list. A market that ends on this page stays.
  const missing =
    requested !== null && markets !== null && !listed && shown?.id !== requested ? requested : null;
  useEffect(() => {
    if (missing === null) return;
    let cancelled = false;
    void fetchFuturesMarket(missing)
      .catch(() => null)
      .then((market) => {
        if (!cancelled) setShown({ id: missing, market });
      });
    return () => {
      cancelled = true;
    };
  }, [missing]);

  if (!asset) return <Navigate replace to="/futures" />;
  if (requested === null && fresh && !failed && open?.length)
    return <Navigate replace to={futuresPath(asset, open[0]!.id)} />;
  const market = listed ?? (shown?.id === requested ? shown?.market : undefined);
  const itsAsset = market && futuresAsset(market.facts);
  if (market && itsAsset && itsAsset !== asset)
    return <Navigate replace to={futuresPath(itsAsset, market.id)} />;
  if (market && itsAsset)
    return (
      <FuturesMarket
        key={market.id}
        asset={asset}
        market={market}
        open={open ?? []}
        timeframe={timeframe}
        onTimeframeChange={setTimeframe}
        carried={carried}
      />
    );
  return (
    <>
      <PageTopBar fallback="/futures" />
      {market !== undefined ? (
        <p role="status" className="p-12 text-center text-slate-500 dark:text-slate-400">
          {t("futures.notFound")}
        </p>
      ) : (
        <FuturesListState loading={requested !== null || !fresh} />
      )}
    </>
  );
}
