import { nostrDefaultProfileIconSvg } from "@bitcaster/client-sdk/nostrDefaultProfileIcon";

/** The image source of the SDK default icon. Every view shows the same icon for one key. */
export function defaultProfileIconSource(pubkey: string): string {
  return `data:image/svg+xml,${encodeURIComponent(nostrDefaultProfileIconSvg(pubkey))}`;
}
