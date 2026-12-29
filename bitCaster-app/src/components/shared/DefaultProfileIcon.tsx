import { safeNostrProfilePictureUrl } from "@bitcaster/client-sdk/nostrProfilePage";
import { useMemo, useState } from "react";
import { nostrDefaultProfileIconSvg } from "@bitcaster/client-sdk/nostrDefaultProfileIcon";

/** The generated icon of a Nostr key without a usable profile picture. */
export function DefaultProfileIcon({
  pubkey,
  picture,
  loading,
  alt,
  className,
}: {
  pubkey: string;
  picture?: string;
  loading?: boolean;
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
  const [failed, setFailed] = useState<string>();
  if (loading)
    return (
      <span
        aria-hidden="true"
        data-testid="profile-placeholder"
        className={`block bg-slate-200 dark:bg-slate-700 ${className}`}
      />
    );
  if (url && failed !== url)
    return (
      <img
        key={url}
        src={url}
        alt={alt}
        data-testid="profile-picture"
        // A long list of users asks only for the pictures that are on the screen.
        loading="lazy"
        referrerPolicy="no-referrer"
        className={`object-cover bg-slate-200 dark:bg-slate-700 ${className}`}
        onError={() => setFailed(url)}
      />
    );
  return <img src={src} alt={alt} data-testid="default-profile-icon" className={className} />;
}
