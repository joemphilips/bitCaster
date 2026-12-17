import { useCallback, useEffect, useMemo, useState } from "react";
import { create } from "zustand";
import { useBookmarkStore } from "@/stores/bookmarks";
import { getMarkets } from "@/lib/markets";
import { marketCatalogueIdBatches } from "@bitcaster/client-sdk/marketCatalogueBatches";
import type { Market } from "@/types/market";

/**
 * The last loaded liked markets. A later visit shows them at once, and a
 * refresh keeps them until the new list arrives.
 */
export const useLikedMarketsCache = create<{ markets: Market[] | null }>(() => ({
  markets: null,
}));

interface UseLikedMarketsResult {
  markets: Market[];
  /** True while a request runs. A cached list stays in `markets`. */
  loading: boolean;
  /** True when the last request failed. */
  error: boolean;
  /** Read the bookmarks and their markets again. */
  refetch: () => void;
}

/**
 * Resolve the user's bookmarked / "liked" markets (P5.1).
 *
 * The heart icon calls `useBookmarkStore.toggle`; the store holds the engine
 * bookmarks of the account, newest first. A mount reads them again, so a
 * market that an accepted order bookmarked shows. This hook joins the list
 * with the engine's market catalogue using the
 * `GET /api/v1/markets/query?ids=` bulk-fetch surface defined in ADR-009 —
 * one round-trip per catalogue page of IDs, intersected client-side, in
 * bookmark order so the most recently liked sits at the leading edge.
 *
 * A bookmark ID with no matching engine entry is silently dropped: the
 * market may have been retracted on the mint side and the engine catalogue
 * is the authoritative join target.
 */
export function useLikedMarkets(): UseLikedMarketsResult {
  const bookmarks = useBookmarkStore((s) => s.markets);
  const bookmarkRead = useBookmarkStore((s) => s.read);
  const allMarkets = useLikedMarketsCache((s) => s.markets);
  const setAllMarkets = useCallback(
    (markets: Market[]) => useLikedMarketsCache.setState({ markets }),
    [],
  );
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refetchNonce, setRefetchNonce] = useState(0);

  const refetch = useCallback(() => {
    void useBookmarkStore.getState().load(useBookmarkStore.getState().subject);
    setRefetchNonce((n) => n + 1);
  }, []);
  useEffect(() => {
    void useBookmarkStore.getState().load(useBookmarkStore.getState().subject);
  }, []);

  const uniqueIds = useMemo(() => Array.from(new Set(bookmarks)), [bookmarks]);

  useEffect(() => {
    if (uniqueIds.length === 0) {
      setAllMarkets([]);
      setError(false);
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    setLoading(true);
    setError(false);
    fetchBookmarkedMarkets(uniqueIds, controller.signal)
      .then((markets) => {
        if (!controller.signal.aborted) setAllMarkets(markets);
      })
      .catch(() => {
        // The previous list stays visible next to the error.
        if (!controller.signal.aborted) setError(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [uniqueIds, refetchNonce, setAllMarkets]);

  const markets = useMemo(() => {
    if (!allMarkets) return [];
    if (uniqueIds.length === 0) return [];
    const byId = new Map(allMarkets.map((m) => [m.id, m]));
    // Preserve the order in which the user bookmarked the markets so the
    // most recently liked sits on the right edge of the horizontal list.
    return uniqueIds.map((id) => byId.get(id)).filter((m): m is Market => m != null);
  }, [allMarkets, uniqueIds]);

  return {
    markets,
    loading: loading || bookmarkRead === "loading",
    error: error || bookmarkRead === "failed",
    refetch,
  };
}

/**
 * Read the given IDs from the engine's bulk-fetch surface, one catalogue page
 * per batch. An account has at most 1,000 bookmarks. This read uses only the
 * first page of each query, so each batch sets `page_size` to its length. A
 * failed batch fails the whole load.
 */
async function fetchBookmarkedMarkets(ids: string[], signal: AbortSignal): Promise<Market[]> {
  const collected: Market[] = [];
  for (const batch of marketCatalogueIdBatches(ids)) {
    const result = await getMarkets({ signal, ids: batch, state: "All", pageSize: batch.length });
    collected.push(...result.markets);
  }
  return collected;
}
