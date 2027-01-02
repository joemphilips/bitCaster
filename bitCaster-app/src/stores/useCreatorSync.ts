import { useEffect, useRef, useState } from "react";
import {
  creatorMarketsOf,
  fetchNip78CreatorMarkets,
  publishNip78CreatorMarkets,
  publicCreatorMarketsEqual,
} from "@/lib/nip78CreatorMarkets";
import { resolveNsecIdentity } from "@/lib/identityOps";
import { useCreatorMarketsStore, type StoredCreatorMarket } from "./creatorMarkets";
import { useSettingsStore } from "./settings";
import { effectiveRelayUrls } from "@/lib/relayDefaults";
import { createRelaySyncRetry } from "@/lib/relaySyncRetry";

const PUBLISH_DEBOUNCE_MS = 800;

/**
 * Keep the local creator-markets store in sync with the user's NIP-78
 * `creator-markets` event on Nostr relays. Only active while an nsec-backed
 * Nostr identity is configured.
 *
 * Merge and publish only markets announced by this identity. Replace mixed
 * relay lists on initial sync and debounce subsequent public changes.
 *
 * Mount this once at the application root, alongside `useBookmarkSync`.
 */
export function useCreatorSync(): void {
  const nostrSignerMode = useSettingsStore((s) => s.nostrSignerMode);
  const nsecSecret = useSettingsStore((s) => s.nsecSecret);
  const relaySelectionKey = useSettingsStore((s) => JSON.stringify(s.relays.map(({ url }) => url)));
  const relays = effectiveRelayUrls(useSettingsStore.getState().relays);
  const markets = useCreatorMarketsStore((s) => s.markets);
  const mergeRemoteMarkets = useCreatorMarketsStore((s) => s.mergeRemoteMarkets);
  const [initialSyncDone, setInitialSyncDone] = useState(false);
  const lastPublished = useRef<StoredCreatorMarket[] | null>(null);
  const keysRef = useRef<{ privateKeyHex: string; publicKey: string } | null>(null);

  // Initial fetch + merge whenever the active nsec identity changes.
  useEffect(() => {
    setInitialSyncDone(false);
    lastPublished.current = null;
    keysRef.current = null;
    if (nostrSignerMode !== "nsec" || relays.length === 0) return;

    const keys = resolveNsecIdentity(nsecSecret);
    if (!keys) return;
    keysRef.current = keys;

    let cancelled = false;
    const controller = new AbortController();
    const options = { relays, signal: controller.signal };
    const retry = createRelaySyncRetry();
    const sync = async () => {
      let remote: StoredCreatorMarket[] | null;
      try {
        remote = await fetchNip78CreatorMarkets(keys.publicKey, options);
      } catch {
        // A failed or partial read cannot prove that no remote set exists.
        // Seeding now could replace a newer set on a slow relay.
        if (!cancelled) retry.schedule(() => void sync().catch(stopSync));
        return;
      }
      if (cancelled) return;

      const local = creatorMarketsOf(await mergeRemoteMarkets([]), keys.publicKey);
      if (cancelled) return;
      if (remote === null) {
        lastPublished.current = local;
        setInitialSyncDone(true);
        if (local.length > 0) {
          await publishNip78CreatorMarkets(keys.privateKeyHex, local, options).catch(() => {});
        }
        return;
      }

      const ownRemote = creatorMarketsOf(remote, keys.publicKey);
      const merged = creatorMarketsOf(await mergeRemoteMarkets(ownRemote), keys.publicKey);
      if (cancelled) return;
      lastPublished.current = merged;
      setInitialSyncDone(true);

      const remoteIds = new Set(ownRemote.map((m) => m.conditionId));
      const remoteHasAll = local.every((m) => remoteIds.has(m.conditionId));
      if (
        ownRemote.length !== remote.length ||
        !remoteHasAll ||
        !publicCreatorMarketsEqual(ownRemote, merged)
      ) {
        await publishNip78CreatorMarkets(keys.privateKeyHex, merged, options).catch(() => {});
      }
    };
    const stopSync = () => {
      if (!cancelled) setInitialSyncDone(false);
    };
    void sync().catch(stopSync);

    return () => {
      cancelled = true;
      retry.cancel();
      controller.abort();
    };
  }, [nostrSignerMode, nsecSecret, mergeRemoteMarkets, relaySelectionKey]);

  // Publish to relays whenever the local set changes after the initial sync.
  useEffect(() => {
    if (nostrSignerMode !== "nsec" || !initialSyncDone || relays.length === 0) return;
    const keys = keysRef.current;
    if (!keys) return;
    const snapshot = creatorMarketsOf(markets, keys.publicKey);
    if (lastPublished.current && publicCreatorMarketsEqual(lastPublished.current, snapshot)) return;

    const controller = new AbortController();
    const handle = setTimeout(() => {
      lastPublished.current = snapshot;
      publishNip78CreatorMarkets(keys.privateKeyHex, snapshot, {
        relays,
        signal: controller.signal,
      }).catch(() => {});
    }, PUBLISH_DEBOUNCE_MS);
    return () => {
      clearTimeout(handle);
      controller.abort();
    };
  }, [nostrSignerMode, markets, initialSyncDone, relaySelectionKey]);
}
