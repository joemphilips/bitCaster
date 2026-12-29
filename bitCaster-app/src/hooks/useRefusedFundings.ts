import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { useConnectedSignerPubkey } from "@/hooks/useConnectedSignerPubkey";
import { useMarketRows } from "@/hooks/useFunderShares";
import {
  checkOpenBrowserFundings,
  readBrowserRefusedFundings,
  takeBackBrowserRefusedFunding,
  type RefusedFundingQuote,
  type TakeBackResult,
} from "@/lib/browserRefusedFunding";
import {
  activeBrowserWalletActivation,
  subscribeBrowserWalletActivation,
} from "@/lib/browserWalletProfile";
import { getNdk } from "@/lib/nostr";
import { useWalletStore } from "@/stores/wallet";
import type { RefusedFunding } from "@/types/portfolio";

/** A quote is right only for one revision of the stored payment. */
const quoteKey = ({ transferId, revision }: { transferId: string; revision: number }) =>
  `${transferId}:${revision}`;

/**
 * The refused market payments that are not back yet, for the Positions tab. It asks the engine
 * about the open payments at start and when the tab becomes visible, and does not poll.
 */
export function useRefusedFundings(): {
  fundings: RefusedFunding[];
  takeBack: (funding: RefusedFunding) => Promise<TakeBackResult>;
} {
  const account = useWalletStore((state) => state.pairedPubkey);
  const signerPubkey = useConnectedSignerPubkey();
  const owner = signerPubkey === account ? account : null;
  const activation = useSyncExternalStore(
    subscribeBrowserWalletActivation,
    activeBrowserWalletActivation,
    activeBrowserWalletActivation,
  );
  const stored = useLiveQuery(
    () =>
      readBrowserRefusedFundings().then(
        (fundings) => ({ activation, fundings }),
        () => undefined,
      ),
    [activation],
  );

  useEffect(() => {
    const signer = getNdk().signer;
    if (!owner || !signer) return;
    let read: AbortController | undefined;
    const check = () => {
      read?.abort();
      if (document.visibilityState !== "visible") return;
      read = new AbortController();
      // A failed read keeps the shown rows. The next read asks again.
      checkOpenBrowserFundings(signer, owner, read.signal).catch(() => {});
    };
    check();
    document.addEventListener("visibilitychange", check);
    return () => {
      document.removeEventListener("visibilitychange", check);
      read?.abort();
    };
  }, [owner, activation]);

  const [changed, setChanged] = useState<ReadonlyMap<string, RefusedFundingQuote>>(new Map());
  const rows = useMemo(
    () =>
      // The query keeps its last result until the read of another wallet ends.
      (stored?.activation === activation ? stored.fundings : []).map((funding) => ({
        ...funding,
        ...changed.get(quoteKey(funding)),
        id: `refused-funding:${funding.transferId}`,
      })),
    [stored, activation, changed],
  );
  const takeBack = useCallback(async (funding: RefusedFunding) => {
    const result = await takeBackBrowserRefusedFunding(funding);
    if (result.state === "changed") {
      const { state: _state, revision, ...shown } = result;
      const key = quoteKey({ transferId: funding.transferId, revision });
      setChanged((current) => new Map(current).set(key, shown));
    }
    return result;
  }, []);

  return { fundings: useMarketRows(rows), takeBack };
}
