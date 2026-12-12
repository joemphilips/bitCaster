import { safeNostrProfilePictureUrl } from "@bitcaster/client-sdk/nostrProfilePage";
import { useMemo } from "react";
import { nostrDefaultProfileIconSvg } from "@bitcaster/client-sdk/nostrDefaultProfileIcon";

/** The generated icon of a Nostr key without a usable profile picture. */
export function DefaultProfileIcon({
  pubkey,
  picture,
  alt,
  className,
}: {
  pubkey: string;
  picture?: string;
  alt: string;
  className: string;
}) {
  const src = useMemo(
    () => `data:image/svg+xml,${encodeURIComponent(nostrDefaultProfileIconSvg(pubkey))}`,
    [pubkey],
  );
  const url = useMemo(() => {
    const prefix = `/api/v1/nostr-profiles/${pubkey}/picture?v=`;
    return typeof picture === "string" &&
      picture.startsWith(prefix) &&
      /^[\w-]{1,64}$/.test(picture.slice(prefix.length))
      ? picture
      : safeNostrProfilePictureUrl(picture);
  }, [picture, pubkey]);
  if (url)
    return (
      <span className={`relative block overflow-hidden ${className}`}>
        <img
          key={url}
          src={url}
          alt={alt}
          data-testid="profile-picture"
          referrerPolicy="no-referrer"
          className="absolute inset-0 h-full w-full object-cover opacity-0"
          onLoad={(event) => (event.currentTarget.style.opacity = "1")}
          onError={(event) => (event.currentTarget.style.opacity = "0")}
        />
        <img src={src} alt="" data-testid="default-profile-icon" className="h-full w-full" />
      </span>
    );
  return <img src={src} alt={alt} data-testid="default-profile-icon" className={className} />;
}
