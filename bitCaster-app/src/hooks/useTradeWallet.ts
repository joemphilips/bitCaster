import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import type { ParticipationScoreLike } from "@bitcaster/client-sdk/participationScore";
import { readBrowserAccountState } from "@/lib/browserAccountState";
import {
  activeBrowserWalletScopeId,
  browserWalletScopeIdFromMnemonic,
} from "@/lib/browserWalletProfile";
import {
  canonicalSellHoldingsIdentityKey,
  readCanonicalMarketSellHoldings,
  sellHoldingsForCurrentIdentity,
  type CanonicalSellHoldingsIdentity,
} from "@/lib/canonicalSellHoldings";
import { getParticipationScore } from "@/lib/markets";
import { getNostrSignerRevision, subscribeToNostrSignerRevision } from "@/lib/nostr";
import { settledOrderNotice, type OrderNotice } from "@/lib/tradeOrder";
import { normalizeUrl } from "@/lib/url";
import type { SubmittedTradeOrder } from "@/hooks/useMarketTradeRecovery";
import { accountReady } from "@/stores/loginDialog";
import {
  useOrderSettlementObservations,
  type OrderSettlementObservation,
} from "@/stores/orderSettlementObservations";
import { db } from "@/stores/proof-db";
import { useSettingsStore } from "@/stores/settings";
import { useWalletStore } from "@/stores/wallet";
import type { SellHoldingsState } from "@/types/market-detail";

/** Whether the account of this browser can place an order now. */
export function useTradeAccount() {
  const signerRevision = useSyncExternalStore(
    subscribeToNostrSignerRevision,
    getNostrSignerRevision,
    getNostrSignerRevision,
  );
  const walletMnemonic = useWalletStore((s) => s.mnemonic);
  const connection = useSettingsStore((s) => s.signerConnectionStatus);
  const signerPublicKey = useSettingsStore((s) => s.signerPublicKey);
  const pairedPubkey = useWalletStore((s) => s.pairedPubkey);
  return useMemo(
    () => ({
      walletReady: accountReady(),
      signerConnecting:
        connection === "connecting" && readBrowserAccountState(localStorage).kind === "account",
    }),
    [connection, signerPublicKey, signerRevision, walletMnemonic, pairedPubkey],
  );
}

/**
 * Read Score only while the user drafts a trade, as the signed fee preview
 * does. The displayed purchase limits what the submission can buy.
 * Undefined while the read runs, null when it failed.
 */
export function useParticipationScoreBalance(active: boolean, generation: number) {
  const [score, setScore] = useState<ParticipationScoreLike | null>();
  const signerMode = useSettingsStore((s) => s.nostrSignerMode);
  const pubkey = useSettingsStore((s) => s.nostrProfile?.pubkey ?? null);
  useEffect(() => {
    setScore(undefined);
    if (!active) return;
    let cancelled = false;
    void (async () => {
      try {
        const { enabled, balance } = await getParticipationScore();
        if (!cancelled) setScore({ enabled, balance });
      } catch {
        if (!cancelled) setScore(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [active, signerMode, pubkey, generation]);
  return score;
}

/**
 * Calls `onNotice` with the final notice of an accepted order. The order status
 * reader publishes these observations after each lifecycle or settlement
 * notification. Only an observation of the same order, wallet, and route counts.
 */
export function useSettledOrderNotice(
  order: SubmittedTradeOrder | null,
  t: (key: string) => string,
  onNotice: (order: SubmittedTradeOrder, notice: OrderNotice) => void,
) {
  useEffect(() => {
    if (order === null) return;
    const settle = (observation: OrderSettlementObservation | undefined) => {
      if (observation?.walletId !== order.walletId || observation.marketId !== order.marketId)
        return;
      const notice = settledOrderNotice(observation.status, t);
      if (notice !== null) onNotice(order, notice);
    };
    settle(useOrderSettlementObservations.getState().byOrderId[order.orderId]);
    return useOrderSettlementObservations.subscribe((state) =>
      settle(state.byOrderId[order.orderId]),
    );
  }, [order, onNotice, t]);
}

/** The outcome tokens of one market that the active wallet can sell at the active mint. */
export function useSellHoldings(routeId: string | null, conditionId: string | null) {
  const activeMintUrl = useWalletStore((s) => s.activeMintUrl);
  const walletMnemonic = useWalletStore((s) => s.mnemonic);
  const activeScopeId = activeBrowserWalletScopeId();
  const mnemonicScopeId = browserWalletScopeIdFromMnemonic(walletMnemonic);
  const scopeId = mnemonicScopeId === activeScopeId ? mnemonicScopeId : null;
  const identity: CanonicalSellHoldingsIdentity | null =
    routeId !== null && conditionId !== null && activeMintUrl !== null && scopeId !== null
      ? { routeId, conditionId, scopeId, mintUrl: activeMintUrl }
      : null;
  const identityKey = identity ? canonicalSellHoldingsIdentityKey(identity) : null;
  const result = useLiveQuery(
    async () => {
      if (!identity || identityKey === null) return null;
      try {
        return await readCanonicalMarketSellHoldings(identity);
      } catch {
        return { identityKey, status: "unavailable" as const };
      }
    },
    [identityKey, walletMnemonic, activeScopeId, activeMintUrl],
    null,
  );
  const sellHoldings: SellHoldingsState =
    identityKey === null
      ? { status: "unavailable" }
      : sellHoldingsForCurrentIdentity(result, identityKey);

  const normalizedMint =
    scopeId !== null && activeMintUrl !== null ? normalizeUrl(activeMintUrl) : null;
  const wakeKey = normalizedMint === null ? null : JSON.stringify([scopeId, normalizedMint]);
  const wake = useLiveQuery(
    async () => {
      if (scopeId === null || normalizedMint === null || wakeKey === null) return null;
      try {
        await db.custodyProofs
          .where("[scopeId+normalizedMint+unit+selectability]")
          .equals([scopeId, normalizedMint, "msat", "selectable"])
          .count();
        return { key: wakeKey, wake: {} };
      } catch {
        return null;
      }
    },
    [wakeKey],
    null,
  );
  return {
    sellHoldings,
    /** A new object after each change of the sats that the wallet can spend. */
    inventoryWake: wakeKey !== null && wake?.key === wakeKey ? wake.wake : null,
  };
}
