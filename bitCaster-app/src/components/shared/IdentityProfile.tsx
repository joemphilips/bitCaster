import { Link } from "react-router";
import { nip19 } from "nostr-tools";
import { useState } from "react";
import { ChevronRight, Loader2, UserCircle } from "lucide-react";
import { useTranslation } from "react-i18next";

import type { NostrProfileFetchStatus } from "@/types/settings";
import {
  MAX_NOSTR_PROFILE_NAME_CHARACTERS,
  sanitizeNostrDisplayText,
} from "@bitcaster/client-sdk/nostrProfilePage";
import { ownProfileImageUrl, useOwnAvatarLoading } from "@/lib/ownProfileImageUrl";
import { useConnectedSignerPubkey } from "@/hooks/useConnectedSignerPubkey";
import { DefaultProfileIcon } from "./DefaultProfileIcon";

export interface IdentityProfileData {
  displayName: string;
  avatarUrl: string | null;
}

/** The own picture and name in the settings, as a link to My page. */
export function IdentityProfile({
  profile,
  status,
}: {
  profile: IdentityProfileData;
  status?: NostrProfileFetchStatus;
}) {
  const { t } = useTranslation();
  const [failedAvatar, setFailedAvatar] = useState<string | null>(null);
  // Kind 0 text is untrusted relay text, as on the profile page.
  const name =
    sanitizeNostrDisplayText(profile.displayName, MAX_NOSTR_PROFILE_NAME_CHARACTERS, {
      singleLine: true,
    }) || t("nav.myPage");
  // This component shows only the user's own profile.
  const avatarUrl = ownProfileImageUrl(profile.avatarUrl);
  const pubkey = useConnectedSignerPubkey();
  const loading = status === "fetching" || (status === "idle" && !profile.displayName);
  const avatarLoading = useOwnAvatarLoading(pubkey, loading);
  const url = pubkey && `/user/${nip19.npubEncode(pubkey)}`;
  const row = (
    <>
      <div className="relative size-10 shrink-0 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700">
        {!avatarLoading && avatarUrl && avatarUrl !== failedAvatar ? (
          <img
            src={avatarUrl}
            alt={name}
            className="h-full w-full object-cover"
            onError={() => setFailedAvatar(avatarUrl)}
          />
        ) : pubkey ? (
          <DefaultProfileIcon
            loading={avatarLoading}
            pubkey={pubkey}
            alt={name}
            className="h-full w-full"
          />
        ) : (
          <UserCircle
            aria-hidden="true"
            className="h-full w-full text-slate-400 dark:text-slate-500"
          />
        )}
      </div>
      <h3 className="min-w-0 truncate text-lg font-semibold text-slate-900 dark:text-white">
        {name}
      </h3>
    </>
  );
  return (
    <div data-testid="identity-profile" className="flex items-center gap-3 pt-4">
      {url ? (
        <Link to={url} aria-label={t("nav.myPage")} className="flex min-w-0 items-center gap-3">
          {row}
          <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-slate-500" />
        </Link>
      ) : (
        <div className="flex min-w-0 items-center gap-3">{row}</div>
      )}
      {loading && (
        <div
          role="status"
          className="mt-2 flex min-w-0 items-start gap-2 text-sm text-slate-500 dark:text-slate-400"
        >
          <Loader2 aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 animate-spin" />
          <p className="min-w-0 flex-1 select-text">{t("settings.profileFetching")}</p>
        </div>
      )}
    </div>
  );
}
