import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { NDKSigner } from "@nostr-dev-kit/ndk";
import { useTranslation } from "react-i18next";
import { useLiveQuery } from "dexie-react-hooks";
import type { components } from "@/generated/api";
import { useConnectedSignerPubkey } from "@/hooks/useConnectedSignerPubkey";
import { cashOutBrowserFunderShare, readBrowserFunderShares } from "@/lib/browserFunderShare";
import {
  activeBrowserWalletActivation,
  subscribeBrowserWalletActivation,
} from "@/lib/browserWalletProfile";
import { assertNever } from "@/lib/enumDiscipline";
import { loadMarketCatalogue } from "@/lib/marketCatalogueBatches";
import { createAuthenticatedBrowserEngineClient, type MarketCatalogueEntry } from "@/lib/markets";
import { getNdk } from "@/lib/nostr";
import { useWalletStore } from "@/stores/wallet";
import type { FunderShare } from "@/types/portfolio";

type OwnFunderShare = components["schemas"]["OwnFunderShare"];
type ShareRow = Pick<FunderShare, "conditionId" | "amountMsat" | "status" | "cashOutPending">;

async function readOwnFunderShares(
  signer: NDKSigner,
  signal: AbortSignal,
): Promise<OwnFunderShare[]> {
  const engine = createAuthenticatedBrowserEngineClient(signer);
  const shares: OwnFunderShare[] = [];
  let cursor: string | undefined;
  do {
    const page = await engine.getOwnFunderShares({ pageSize: 200, cursor }, signal);
    shares.push(...page.shares);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return shares;
}

function shareRow({ conditionId, state, amountMsat }: OwnFunderShare): ShareRow | null {
  switch (state) {
    case "accruing":
      return { conditionId, amountMsat, status: "active", cashOutPending: false };
    case "payable":
      return { conditionId, amountMsat, status: "closed", cashOutPending: false };
    case "paid":
    case "none":
      return null;
    default:
      return assertNever(state);
  }
}

/**
 * The funder shares of the wallet account, for the Positions tab.
 *
 * It reads the engine at start, when the tab becomes visible, and after a
 * cash-out. It does not poll and starts no cash-out itself.
 */
export function useFunderShares(): {
  shares: FunderShare[];
  cashOut: (share: FunderShare) => ReturnType<typeof cashOutBrowserFunderShare>;
} {
  const account = useWalletStore((state) => state.pairedPubkey);
  const signerPubkey = useConnectedSignerPubkey();
  const owner = signerPubkey !== null && signerPubkey === account ? account : null;
  const activation = useSyncExternalStore(
    subscribeBrowserWalletActivation,
    activeBrowserWalletActivation,
    activeBrowserWalletActivation,
  );
  const stored = useLiveQuery(
    // A browser without a wallet account has no cash-out.
    () => readBrowserFunderShares().catch(() => undefined),
    [account, activation],
  );
  // The query keeps its last result until the read of another wallet or account ends.
  const local =
    stored?.accountSubject === account && stored?.activation === activation ? stored : undefined;

  const [own, setOwn] = useState<{ owner: string; shares: OwnFunderShare[] } | null>(null);
  const [reads, setReads] = useState(0);
  const refresh = useCallback(() => setReads((count) => count + 1), []);
  useEffect(() => {
    document.addEventListener("visibilitychange", refresh);
    return () => document.removeEventListener("visibilitychange", refresh);
  }, [refresh]);
  useEffect(() => {
    const signer = getNdk().signer;
    if (owner === null || !signer || document.visibilityState !== "visible") return;
    const read = new AbortController();
    readOwnFunderShares(signer, read.signal).then(
      (shares) => {
        if (!read.signal.aborted) setOwn({ owner, shares });
      },
      // A failed read keeps the shown rows. The next read replaces them.
      () => {},
    );
    return () => read.abort();
  }, [owner, reads]);

  const rows = useMemo(() => {
    const byCondition = new Map<string, ShareRow>();
    for (const share of own !== null && own.owner === owner ? own.shares : []) {
      const row = shareRow(share);
      if (row !== null) byCondition.set(row.conditionId, row);
    }
    for (const conditionId of local?.settled ?? []) byCondition.delete(conditionId);
    // After a lost reply the engine says `paid`, but this wallet does not have the ecash yet.
    for (const share of local?.unfinished ?? [])
      byCondition.set(share.conditionId, { ...share, status: "closed", cashOutPending: true });
    return [...byCondition].map(([id, row]) => ({ ...row, id: `funder-share:${id}` }));
  }, [local, own, owner]);

  const cashOut = useCallback(
    ({ conditionId, amountMsat }: FunderShare) =>
      cashOutBrowserFunderShare(conditionId, amountMsat).finally(refresh),
    [refresh],
  );

  return { shares: useMarketRows(rows), cashOut };
}

/** Add the market title and image to each row. The rows show before the catalogue read ends. */
export function useMarketRows<Row extends { conditionId: string }>(rows: readonly Row[]) {
  const { t } = useTranslation();
  // A null entry is a finished read without a market. The next change of the rows reads it again.
  const [markets, setMarkets] = useState<ReadonlyMap<string, MarketCatalogueEntry | null>>(
    new Map(),
  );
  const knownMarkets = useRef(markets);
  knownMarkets.current = markets;
  useEffect(() => {
    const missing = rows
      .map(({ conditionId }) => conditionId)
      .filter((conditionId) => !knownMarkets.current.get(conditionId));
    if (missing.length === 0) return;
    const read = new AbortController();
    void loadMarketCatalogue(missing, { signal: read.signal }).then((found) => {
      if (read.signal.aborted) return;
      setMarkets(
        (current) =>
          new Map([...current, ...missing.map((id) => [id, found.get(id) ?? null] as const)]),
      );
    });
    return () => read.abort();
  }, [rows]);

  return useMemo(
    () =>
      rows.map((row) => ({
        ...row,
        marketTitle:
          markets.get(row.conditionId)?.title ??
          t("activityTrade.marketReference", { id: row.conditionId.slice(0, 12) }),
        marketLoading: !markets.has(row.conditionId),
        marketImageUrl: markets.get(row.conditionId)?.thumbnailUrl ?? "",
      })),
    [markets, rows, t],
  );
}
