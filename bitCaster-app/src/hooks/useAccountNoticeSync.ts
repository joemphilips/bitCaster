import { useEffect } from "react";
import type { NDKSigner } from "@nostr-dev-kit/ndk";
import type { AccountNotice } from "@bitcaster/client-sdk/accountData";
import { BitcasterEngineClient } from "@bitcaster/client-sdk/engineClient";
import { marketCatalogueIdBatches } from "@bitcaster/client-sdk/marketCatalogueBatches";
import { useConnectedSignerPubkey } from "@/hooks/useConnectedSignerPubkey";
import { assertNever } from "@/lib/enumDiscipline";
import { createAuthenticatedBrowserEngineClient } from "@/lib/markets";
import { fetchPublicNostrProfile, getNdk } from "@/lib/nostr";
import {
  newAccountNoticeIds,
  useNotificationsStore,
  type Notification,
  type NotificationKind,
} from "@/stores/notifications";

function notificationKind({ kind, reason }: AccountNotice): NotificationKind {
  switch (kind) {
    case "resolved":
      return "market_resolved";
    case "created":
      return "market_created";
    case "ended":
      return reason === "knock-out" ? "futures_ended_early" : "futures_ended";
    case "successor":
      return "futures_next";
    default:
      return assertNever(kind);
  }
}

/** The titles of the markets of new notices. A failed read gives no title; the bell then shows plain text. */
async function marketTitles(
  conditionIds: readonly string[],
  signal?: AbortSignal,
): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  const engine = new BitcasterEngineClient({ baseUrl: window.location.origin });
  try {
    for (const ids of marketCatalogueIdBatches(conditionIds)) {
      const page = await engine.queryMarkets(
        { ids, numeric: "include", state: "All", pageSize: ids.length },
        signal,
      );
      // The catalogue entries are untrusted JSON. An entry without a string title gives no title.
      for (const market of page.markets as Array<{ conditionId?: unknown; title?: unknown } | null>)
        if (typeof market?.conditionId === "string" && typeof market.title === "string")
          titles.set(market.conditionId, market.title);
    }
  } catch {
    // The notices show without titles.
  }
  return titles;
}

/** The shown names of the creators of new notices, from the cached public profile read. An unknown name gives none. */
async function creatorNames(
  pubkeys: readonly string[],
  signal?: AbortSignal,
): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  await Promise.all(
    [...new Set(pubkeys)].map(async (pubkey) => {
      const name = (await fetchPublicNostrProfile(pubkey, signal))?.displayName.trim();
      if (name) names.set(pubkey, name);
    }),
  );
  return names;
}

/**
 * The catch-up read of the account of `signer` (ADR-059 decision 7). It adds a bell notice for each notice identity
 * that the bell did not show before. It never rejects: a failed read changes nothing, and the next start or
 * visibility change reads again. A signer that leaves during the read adds nothing.
 */
export async function readAccountNotices(signer: NDKSigner, signal?: AbortSignal): Promise<void> {
  try {
    const subject = signer.pubkey;
    const notices = await createAuthenticatedBrowserEngineClient(signer).getAccountNotices(signal);
    const fresh = new Set(
      newAccountNoticeIds(
        useNotificationsStore.getState(),
        subject,
        notices.map(({ noticeId }) => noticeId),
      ),
    );
    const added = notices.filter(({ noticeId }) => fresh.has(noticeId));
    const [titles, names] = await Promise.all([
      marketTitles(
        // The name of a Futures market comes from its asset and its range.
        added.filter(({ feed }) => !feed).map(({ conditionId }) => conditionId),
        signal,
      ),
      creatorNames(
        added.flatMap(({ creatorPubkey }) => (creatorPubkey ? [creatorPubkey] : [])),
        signal,
      ),
    ]);
    if (getNdk().signer !== signer || signal?.aborted) return;
    useNotificationsStore.getState().addAccountNotices(
      subject,
      notices.map(
        (notice): Notification => ({
          id: notice.noticeId,
          kind: notificationKind(notice),
          orderId: "",
          marketId: notice.conditionId,
          conditionId: notice.conditionId,
          marketTitle: titles.get(notice.conditionId),
          creatorName: notice.creatorPubkey ? names.get(notice.creatorPubkey) : undefined,
          futures:
            notice.feed && notice.slot
              ? {
                  feed: notice.feed,
                  slot: notice.slot,
                  previousEndsAt: notice.previousEndsAt,
                }
              : undefined,
          filledAmountSubunits: 0,
          remainingAmountSubunits: 0,
          unit: "sat",
          occurredAt: Date.parse(notice.occurredAt),
          read: false,
        }),
      ),
    );
  } catch {
    // Best effort: the next read shows the notices.
  }
}

/**
 * Reads the notices of the logged-in account at start and when the tab becomes visible again. Mount this once at the
 * application root.
 */
export function useAccountNoticeSync(read = readAccountNotices): void {
  const subject = useConnectedSignerPubkey();
  useEffect(() => {
    const signer = getNdk().signer;
    if (subject === null || !signer) return;
    const controller = new AbortController();
    const onVisible = () => {
      if (document.visibilityState === "visible") void read(signer, controller.signal);
    };
    onVisible();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      controller.abort();
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [subject, read]);
}
