import { useMemo } from "react";
import { nostrDefaultProfileIconSvg } from "@bitcaster/client-sdk/nostrDefaultProfileIcon";

/** The generated icon of a Nostr key without a usable profile picture. */
export function DefaultProfileIcon({
  pubkey,
  alt,
  className,
}: {
  pubkey: string;
  alt: string;
  className: string;
}) {
  const src = useMemo(
    () => `data:image/svg+xml,${encodeURIComponent(nostrDefaultProfileIconSvg(pubkey))}`,
    [pubkey],
  );
  return <img src={src} alt={alt} data-testid="default-profile-icon" className={className} />;
}
