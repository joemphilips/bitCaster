import { useMemo } from "react";
import { useAbortableLoad } from "@/hooks/useAbortableLoad";
import { loadAccountWithoutNotes, profilePageRelayUrls } from "@/lib/nostrProfilePage";
import { useSettingsStore } from "@/stores/settings";

/**
 * True when the reads show that this key has no Nostr note and no checked link
 * to another account. It is false for a null key, during the read, and when the
 * reads cannot tell. A key change starts a new read, so an answer for another
 * key is never returned.
 */
export function useAccountWithoutNotes(pubkey: string | null): boolean {
  const relayConfigs = useSettingsStore((s) => s.relays);
  const indexerEnabled = useSettingsStore((s) => s.profileIndexerEnabled);
  const relays = useMemo(() => profilePageRelayUrls(relayConfigs), [relayConfigs]);
  const read = useAbortableLoad(
    JSON.stringify([pubkey, relays, indexerEnabled]),
    async (signal) =>
      pubkey !== null && loadAccountWithoutNotes(pubkey, relays, indexerEnabled, signal),
  );
  return read.status === "ready" && read.value;
}
