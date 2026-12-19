import { useEffect, useState } from "react";
import { BitcasterEngineClient } from "@bitcaster/client-sdk/engineClient";
import type { CategoryTag } from "@/types/market";

// An empty prefix loads the top tags. Null disables suggestions.
export function useMarketTags(prefix: string | null) {
  const [result, setResult] = useState<{ prefix: string; tags: CategoryTag[] }>();
  useEffect(() => {
    if (prefix === null) return;
    const controller = new AbortController();
    const load = async () => {
      const client = new BitcasterEngineClient({ baseUrl: window.location.origin });
      try {
        const rows = await client.getMarketTags(prefix, controller.signal);
        if (!controller.signal.aborted)
          setResult({
            prefix,
            tags: rows.map(({ tag, marketCount }) => ({ id: tag, label: tag, marketCount })),
          });
      } catch {
        if (!controller.signal.aborted) setResult(undefined);
      }
    };
    const timer = prefix ? window.setTimeout(load, 250) : undefined;
    if (!prefix) void load();
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [prefix]);
  return result?.prefix === prefix ? result.tags : [];
}
