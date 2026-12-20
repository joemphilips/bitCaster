import { useEffect, useState } from "react";
import { BitcasterEngineClient, type MarketTagsParams } from "@bitcaster/client-sdk/engineClient";
import type { CategoryTag } from "@/types/market";

// An empty prefix loads the top tags. Null disables suggestions.
export function useMarketTags(prefix: string | null) {
  return useMarketTagQuery(prefix).tags;
}

export function useMarketTagQuery(prefix: string | null, state?: MarketTagsParams["state"]) {
  const [result, setResult] = useState<{
    prefix: string;
    state: MarketTagsParams["state"];
    tags: CategoryTag[];
    failed: boolean;
  }>();
  useEffect(() => {
    if (prefix === null) return;
    const controller = new AbortController();
    const load = async () => {
      const client = new BitcasterEngineClient({ baseUrl: window.location.origin });
      try {
        const rows = await client.getMarketTags({ prefix, state }, controller.signal);
        if (!controller.signal.aborted)
          setResult({
            prefix,
            state,
            failed: false,
            tags: rows.map(({ tag, marketCount }) => ({ id: tag, label: tag, marketCount })),
          });
      } catch {
        if (!controller.signal.aborted) setResult({ prefix, state, tags: [], failed: true });
      }
    };
    const timer = prefix ? window.setTimeout(load, 250) : undefined;
    if (!prefix) void load();
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [prefix, state]);
  return result?.prefix === prefix && result.state === state ? result : { tags: [], failed: false };
}
