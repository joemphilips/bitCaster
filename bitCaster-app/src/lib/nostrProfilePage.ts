import {
  readNostrProfilePage,
  type NostrBoundedRelayQuery,
} from "@bitcaster/client-sdk/nostrProfilePage";
import {
  readPrimalProfileStats,
  readPrimalRecentNotes,
  type NostrProfileIndexerStats,
} from "@bitcaster/client-sdk/primalProfileIndexer";
import {
  verifyExternalIdentity,
  type ExternalIdentityClaim,
} from "@bitcaster/client-sdk/nostrExternalIdentity";
import { npubEncode } from "nostr-tools/nip19";
import { verifyNip05Address } from "@bitcaster/client-sdk/nip05Verification";
import { queryBrowserProfileRelayFilters } from "./browserProfileRelay";
import { effectiveRelayUrls } from "./relayDefaults";
import type { RelayConfig } from "@/types/settings";

// The same per-relay time bound as the public profile cache.
const PROFILE_PAGE_RELAY_TIMEOUT_MS = 5_000;

function relayQuery(signal: AbortSignal): NostrBoundedRelayQuery {
  return (url, filters, onEvent, bounds) =>
    queryBrowserProfileRelayFilters(url, filters, onEvent, {
      requireCurrent: () => {},
      signal,
      timeoutMs: PROFILE_PAGE_RELAY_TIMEOUT_MS,
      maxFrameBytes: bounds.maxFrameBytes,
      maxFrames: bounds.maxFrames,
      maxTotalBytes: bounds.maxTotalBytes,
    });
}

/**
 * The profile page reads every selected relay, as the signer profile read does.
 * The public profile cache reads fewer relays because it reads many authors.
 */
export function profilePageRelayUrls(relays: RelayConfig[]): string[] {
  return effectiveRelayUrls(relays);
}

/** One request to each relay reads the profile, the follow list and the notes. */
export function loadProfilePage(pubkey: string, relays: string[], signal: AbortSignal) {
  return readNostrProfilePage(pubkey, relays, relayQuery(signal), Math.floor(Date.now() / 1000));
}

/**
 * The setting turns the indexer off. A disabled indexer makes no request. A development build
 * reaches no public service, as with its relays, so it asks no indexer either.
 */
export function loadProfileIndexerStats(
  pubkey: string,
  enabled: boolean,
  signal: AbortSignal,
): Promise<NostrProfileIndexerStats | null> {
  return enabled && import.meta.env.PROD
    ? readPrimalProfileStats(pubkey, { signal })
    : Promise.resolve(null);
}

/** The notes for a profile whose notes the selected relays do not have. */
export async function loadIndexedNotes(pubkey: string, signal: AbortSignal) {
  if (!import.meta.env.PROD) return [];
  const notes = await readPrimalRecentNotes(pubkey, { signal });
  if (!notes) throw new Error("The profile indexer gave no answer.");
  return notes;
}

const passedChecks = new Set<string>();

/**
 * Ask the platform if the post names this key. Null means that the platform
 * gave no answer. For the display, a pass stays for the life of the tab, because
 * GitHub permits 60 requests in an hour. A failure does not, so the person can
 * correct the post. A fresh check always asks.
 */
export async function checkExternalIdentity(
  claim: ExternalIdentityClaim,
  pubkey: string,
  signal: AbortSignal,
  fresh = false,
): Promise<boolean | null> {
  const key = JSON.stringify([claim.platform, claim.identity, claim.proof, pubkey]);
  if (!fresh && passedChecks.has(key)) return true;
  const passed = await verifyExternalIdentity(claim, npubEncode(pubkey), { signal });
  if (passed) passedChecks.add(key);
  return passed;
}

/**
 * True only when the reads show that the key has no note and no linked account
 * that passes its check. One note on a relay or in the indexer is enough for
 * false, and so is a link that cannot be checked. The read rejects when no
 * relay answers.
 *
 * An answer without a note is weak evidence, because some relays keep only
 * profiles. So the indexer must also count no note. It is asked only when no
 * relay returns a note. When it is off, each relay must answer. A development
 * build reads only the selected relays, as the signer profile read does.
 */
export async function loadAccountWithoutNotes(
  pubkey: string,
  relays: string[],
  indexerEnabled: boolean,
  signal: AbortSignal,
): Promise<boolean> {
  const query = relayQuery(signal);
  let unanswered = relays.length;
  const page = await readNostrProfilePage(
    pubkey,
    relays,
    async (...read) => {
      await query(...read);
      unanswered -= 1;
    },
    Math.floor(Date.now() / 1000),
  );
  if (page.notes.length > 0) return false;
  if (!indexerEnabled || !import.meta.env.PROD) {
    if (unanswered > 0) return false;
  } else {
    const stats = await loadProfileIndexerStats(pubkey, true, signal);
    if (stats?.noteCount !== 0 || stats.replyCount !== 0) return false;
  }
  const checks = await Promise.all(
    page.externalIdentities.map((claim) => checkExternalIdentity(claim, pubkey, signal)),
  );
  return checks.every((passed) => passed === false);
}

/** The address domain sees the visitor's IP address, as an image host does. */
export function loadNip05Verification(address: string, pubkey: string, signal: AbortSignal) {
  return verifyNip05Address(address, pubkey, { signal });
}
