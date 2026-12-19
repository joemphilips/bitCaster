import { Link } from "react-router";
import { nip19 } from "nostr-tools";
import { useEffect, useState } from "react";
import { ChevronRight, Loader2, UserCircle, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import type { NostrProfileFetchStatus } from "@/types/settings";
import {
  MAX_NOSTR_PROFILE_ABOUT_CHARACTERS,
  MAX_NOSTR_PROFILE_NAME_CHARACTERS,
  sanitizeNostrDisplayText,
} from "@bitcaster/client-sdk/nostrProfilePage";
import { ownProfileImageUrl, useOwnAvatarLoading } from "@/lib/ownProfileImageUrl";
import { useConnectedSignerPubkey } from "@/hooks/useConnectedSignerPubkey";
import { DefaultProfileIcon } from "./DefaultProfileIcon";

export interface IdentityProfileData {
  displayName: string;
  avatarUrl: string | null;
  bio?: string;
}

/** The same public identity presentation is used in the Settings and Portfolio. */
export function IdentityProfile({
  profile,
  compact,
  status,
}: {
  profile: IdentityProfileData;
  compact?: boolean;
  status?: NostrProfileFetchStatus;
}) {
  const { t } = useTranslation();
  const [failedAvatar, setFailedAvatar] = useState<string | null>(null);
  // Kind 0 text is untrusted relay text, as on the profile page.
  const name =
    sanitizeNostrDisplayText(profile.displayName, MAX_NOSTR_PROFILE_NAME_CHARACTERS, {
      singleLine: true,
    }) || t(compact ? "nav.myPage" : "settings.profileAnonymous");
  const bio = sanitizeNostrDisplayText(profile.bio, MAX_NOSTR_PROFILE_ABOUT_CHARACTERS);
  // This component shows only the user's own profile.
  const avatarUrl = ownProfileImageUrl(profile.avatarUrl);
  const pubkey = useConnectedSignerPubkey();
  const [dismissedReadError, setDismissedReadError] = useState(false);
  useEffect(() => {
    if (status !== "unavailable") setDismissedReadError(false);
  }, [status]);
  const loading = status === "fetching" || (status === "idle" && !profile.displayName);
  const avatarLoading = useOwnAvatarLoading(pubkey, loading);
  const unavailable = status === "unavailable" && !dismissedReadError;
  const absent = status === "not-found";
  const url = pubkey && `/user/${nip19.npubEncode(pubkey)}`;
  const row = (
    <>
      <div
        className={`relative ${compact ? "size-10" : "size-16"} shrink-0 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700`}
      >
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
    <div
      data-testid="identity-profile"
      className={
        compact
          ? "flex items-center gap-3 pt-4"
          : "rounded-xl border border-slate-200 bg-slate-50 p-4 dark:border-slate-700 dark:bg-slate-900/30"
      }
    >
      {url ? (
        <Link
          to={url}
          aria-label={compact ? t("nav.myPage") : undefined}
          className="flex min-w-0 items-center gap-3"
        >
          {row}
          {compact && (
            <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-slate-500" />
          )}
        </Link>
      ) : (
        <div className="flex min-w-0 items-center gap-3">{row}</div>
      )}
      <div className="min-w-0">
        {bio && (
          <p
            data-user-content
            className="mt-1 whitespace-pre-wrap break-words text-sm leading-relaxed text-slate-600 dark:text-slate-300 [overflow-wrap:anywhere]"
          >
            {bio}
          </p>
        )}
        {(loading || (!compact && (unavailable || absent))) && (
          <div
            role={unavailable ? "alert" : "status"}
            className="mt-2 flex items-start gap-2 text-sm text-slate-500 dark:text-slate-400"
          >
            {loading && (
              <Loader2 aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 animate-spin" />
            )}
            <p className="min-w-0 flex-1 select-text">
              {t(
                loading
                  ? "settings.profileFetching"
                  : unavailable
                    ? "settings.profileReadUnavailable"
                    : "settings.profileAbsent",
              )}
            </p>
            {unavailable && (
              <button
                type="button"
                aria-label={t("settings.profileEditDismiss")}
                onClick={() => setDismissedReadError(true)}
                className="relative shrink-0 rounded p-1"
              >
                <X aria-hidden="true" className="h-4 w-4" />
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
