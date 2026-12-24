import {
  editExternalIdentities,
  ExternalIdentityError,
  type ExternalIdentityClaim,
} from "@bitcaster/client-sdk/nostrExternalIdentity";
import { getEventHash, type EventTemplate } from "nostr-tools/pure";
import {
  BrowserProfileError,
  captureBrowserNostrProfileSelection,
  contactTransport,
  type BrowserProfileSelection,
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

export type ExternalIdentitySaveStatus =
  | "saved"
  | "not-found"
  | "incomplete-read"
  | "not-acknowledged";

export interface ExternalIdentitySaveOptions {
  readonly remove?: boolean;
  /** The user accepts that the new list replaces a list on a relay that did not answer. */
  readonly confirmIncompleteRead?: boolean;
}

/**
 * Check the post, then sign and publish the list of linked accounts. A failed
 * check asks for no signature. An abort, or a change of the signer or the
 * relays, stops each step and rejects. Only an event that was sent before can
 * arrive.
 */
export async function saveExternalIdentity(
  pubkey: string,
  claim: ExternalIdentityClaim,
  options: ExternalIdentitySaveOptions,
  signal?: AbortSignal,
): Promise<ExternalIdentitySaveStatus> {
  const selection = await captureBrowserNostrProfileSelection({}, signal);
  try {
    if (selection.publicKey !== pubkey) throw new BrowserProfileError("selection-changed");
    if (!options.remove && !(await checkExternalIdentity(claim, pubkey, selection.signal)))
      return "not-found";
    const { event, incompleteRead } = await navigator.locks.request(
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
          { claim, ...options, sign: (template) => signList(selection, template) },
        ),
    );
    // Without an event and with a complete read, the account was not in the list.
    return event || !incompleteRead ? "saved" : "incomplete-read";
  } catch (error) {
    selection.requireCurrent();
    if (!(error instanceof ExternalIdentityError)) throw error;
    switch (error.code) {
      case "unconfirmed":
        return "not-acknowledged";
      case "noAnswer":
        throw new BrowserProfileError("read-failed");
      case "invalid":
        throw new BrowserProfileError("base-unavailable");
      case "signature":
        throw new BrowserProfileError("signing-failed");
      case "invalidClaim":
        throw new BrowserProfileError("invalid-input");
    }
  } finally {
    selection.dispose();
  }
}

async function signList(selection: BrowserProfileSelection, template: EventTemplate) {
  const unsigned = { ...template, pubkey: selection.publicKey };
  try {
    const sig = await selection.signer.sign(unsigned);
    return { ...unsigned, id: getEventHash(unsigned), sig };
  } catch {
    throw new BrowserProfileError("signing-failed");
  }
}
