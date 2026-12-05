import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { safeNostrProfilePictureUrl } from "@bitcaster/client-sdk/nostrProfilePage";
import { usePublicCommentProfiles } from "@/lib/usePublicCommentProfiles";
import { CopyNpubButton } from "@/components/shared/CopyNpubButton";
import { DefaultProfileIcon } from "@/components/shared/DefaultProfileIcon";
import { commentAuthorNpub } from "./commentAuthor";

interface CommentAuthorProps {
  userId: string;
  fallbackName: string;
  fallbackAvatarUrl?: string;
  /** A smaller avatar and no copy control, for a live chat line. */
  compact?: boolean;
  /** Shown after the name, for example a badge or an amount. */
  badge?: ReactNode;
  /** Shown below the name. */
  children?: ReactNode;
  className?: string;
}

/**
 * The author's avatar and name, linked to the author's profile. The profile
 * name and picture load only while the author is on screen.
 */
export function CommentAuthor({
  userId,
  fallbackName,
  fallbackAvatarUrl,
  compact = false,
  badge,
  children,
  className = "",
}: CommentAuthorProps) {
  const { t } = useTranslation();
  const row = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!row.current) return;
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting));
    observer.observe(row.current);
    return () => observer.disconnect();
  }, []);
  const profile = usePublicCommentProfiles(visible ? [userId] : []).get(userId);
  const name = profile?.displayName.trim() || fallbackName;
  const rawAvatar = profile?.avatar || fallbackAvatarUrl;
  // A data image can be 64 KiB, so check it only when the raw value changes.
  const safeAvatar = useMemo(() => safeNostrProfilePictureUrl(rawAvatar) ?? undefined, [rawAvatar]);
  const [failedAvatar, setFailedAvatar] = useState<string>();
  const npub = useMemo(() => commentAuthorNpub(userId), [userId]);
  const size = compact ? "w-6 h-6" : "w-8 h-8";
  const avatar =
    safeAvatar && failedAvatar !== safeAvatar ? (
      <img
        src={safeAvatar}
        referrerPolicy="no-referrer"
        onError={() => setFailedAvatar(safeAvatar)}
        alt={name}
        className={`${size} shrink-0 rounded-full`}
      />
    ) : npub ? (
      <DefaultProfileIcon pubkey={userId} alt={name} className={`${size} shrink-0 rounded-full`} />
    ) : (
      <div
        className={`${size} shrink-0 rounded-full bg-gradient-to-br from-blue-500 to-blue-600 flex items-center justify-center text-white text-xs font-bold`}
      >
        {name.charAt(0).toUpperCase()}
      </div>
    );
  const nameLabel = (
    <span
      className={`block truncate font-medium text-slate-900 dark:text-white ${compact ? "text-xs" : "text-sm"}`}
      title={name}
    >
      {name}
    </span>
  );
  return (
    <div
      ref={row}
      className={`flex ${compact ? "gap-2 items-start" : "gap-3 items-center"} ${className}`}
    >
      {npub ? (
        // The name link is the accessible link. The avatar repeats it for pointer users.
        <Link
          to={`/user/${npub}`}
          tabIndex={-1}
          aria-hidden="true"
          className="shrink-0 rounded-full transition-opacity hover:opacity-80"
        >
          {avatar}
        </Link>
      ) : (
        avatar
      )}
      <div className="flex-1 min-w-0">
        <div className="flex min-w-0 items-center gap-1">
          {npub ? (
            <Link to={`/user/${npub}`} className="min-w-0 hover:underline">
              {nameLabel}
            </Link>
          ) : (
            <div className="min-w-0">{nameLabel}</div>
          )}
          {npub && !compact && (
            // The negative margin keeps the name line height.
            <CopyNpubButton
              npub={npub}
              label={t("comment.copyAuthorNpub", { name })}
              copiedMessage={t("userProfile.npubCopied")}
              failedMessage={t("userProfile.npubCopyFailed")}
              className="-my-1.5 p-2 text-slate-500 hover:bg-slate-200 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-700 dark:hover:text-white"
            />
          )}
          {badge}
        </div>
        {children}
      </div>
    </div>
  );
}
