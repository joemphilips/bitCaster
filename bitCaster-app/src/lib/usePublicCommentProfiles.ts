import { useEffect, useState } from "react";
import { fetchPublicNostrProfile, type PublicNostrProfile } from "./nostr";

const listeners = new Set<(author: string, profile: PublicNostrProfile | null) => void>();

/** Optional enrichment starts after rendering. Failures leave the public-key fallback. */
export function usePublicCommentProfiles(authors: readonly string[]) {
  const key = JSON.stringify(
    [...new Set(authors)].filter((author) => /^[0-9a-f]{64}$/.test(author)),
  );
  const [state, setState] = useState<{
    key: string;
    profiles: Map<string, PublicNostrProfile | null>;
  }>();
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const profiles = new Map<string, PublicNostrProfile | null>();
    const selected = new Set(JSON.parse(key) as string[]);
    const receive = (author: string, profile: PublicNostrProfile | null) => {
      if (!active || !selected.has(author)) return;
      profiles.set(author, profile);
      setState({ key, profiles: new Map(profiles) });
    };
    listeners.add(receive);
    for (const author of selected) {
      void fetchPublicNostrProfile(author, controller.signal)
        .catch(() => null)
        .then((profile) => {
          if (!active) return;
          for (const listener of listeners) listener(author, profile);
        });
    }
    return () => {
      active = false;
      listeners.delete(receive);
      controller.abort();
    };
  }, [key]);
  return state?.key === key ? state.profiles : new Map<string, PublicNostrProfile | null>();
}
