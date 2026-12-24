import {
  decodeExternalIdentities,
  editExternalIdentities,
  type ExternalIdentityClaim,
} from "@bitcaster/client-sdk/nostrExternalIdentity";
import { getEventHash } from "nostr-tools/pure";
import {
  BrowserProfileError,
  captureBrowserNostrProfileSelection,
  contactTransport,
} from "./browserNostrProfile";
import { checkExternalIdentity } from "./nostrProfilePage";

const PLATFORM_NAMES = {
  twitter: "X",
  github: "GitHub",
  mastodon: "Mastodon",
  bluesky: "Bluesky",
} as const satisfies Record<ExternalIdentityClaim["platform"], string>;

export function externalPlatformName(platform: ExternalIdentityClaim["platform"]): string {
  return PLATFORM_NAMES[platform];
}

export function externalAccountName({ platform, identity }: ExternalIdentityClaim): string {
  return `${PLATFORM_NAMES[platform]}: ${platform === "twitter" ? "@" : ""}${identity}`;
}

export interface ExternalIdentitySaveOptions {
  readonly remove?: boolean;
  /** The user accepts that the new list replaces a list on a relay that did not answer. */
  readonly confirmIncompleteRead?: boolean;
}

/**
 * Check the post, then sign and publish the list of linked accounts. The result
 * is the list that is now on the relays, or the reason why nothing was signed.
 * Each other failure rejects. An abort, or a change of the signer or the relays,
 * stops each step. Only an event that was sent before can arrive.
 */
export async function saveExternalIdentity(
  pubkey: string,
  claim: ExternalIdentityClaim,
  options: ExternalIdentitySaveOptions,
  signal?: AbortSignal,
): Promise<readonly ExternalIdentityClaim[] | "notFound" | "noAnswer" | "incompleteRead"> {
  const selection = await captureBrowserNostrProfileSelection({}, signal);
  try {
    if (selection.publicKey !== pubkey) throw new BrowserProfileError("selection-changed");
    if (!options.remove) {
      const passed = await checkExternalIdentity(claim, pubkey, selection.signal, true);
      if (!passed) return passed === null ? "noAnswer" : "notFound";
    }
    const { event, unchanged, incompleteRead } = await navigator.locks.request(
      `bitcaster:external-identities:${pubkey}`,
      { signal: selection.signal },
      () =>
        editExternalIdentities(
          pubkey,
          selection.relays,
          {
            ...contactTransport(selection.signal),
            assertCurrent: async () => selection.requireCurrent(),
          },
          {
            claim,
            ...options,
            sign: async (template) => {
              const unsigned = { ...template, pubkey };
              const sig = await selection.signer.sign(unsigned);
              return { ...unsigned, id: getEventHash(unsigned), sig };
            },
          },
        ),
    );
    // After an incomplete read, an account that was not found can still be on another relay.
    if (unchanged ? incompleteRead : !event) return "incompleteRead";
    return decodeExternalIdentities(event, pubkey);
  } finally {
    selection.dispose();
  }
}
