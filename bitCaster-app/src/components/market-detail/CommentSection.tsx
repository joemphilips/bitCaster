import { usePublicCommentProfiles } from "@/lib/usePublicCommentProfiles";
import { useMemo, useRef, useState, useEffect } from "react";
import { ChevronUp, ChevronDown } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import type { Comment } from "@/types/market-detail";
import { formatTimeAgo } from "@/lib/format";
import { safeNostrProfilePictureUrl } from "@bitcaster/client-sdk/nostrProfilePage";
import { CopyNpubButton } from "@/components/shared/CopyNpubButton";
import { DefaultProfileIcon } from "@/components/shared/DefaultProfileIcon";
import { commentAuthorNpub } from "./commentAuthor";

interface CommentSectionProps {
  comments: Comment[];
  /** The last comment read failed. An empty list is then not "no comments". */
  unavailable?: boolean;
  onLoadMoreComments?: () => void;
}

function CommentRow({ comment }: { comment: Comment }) {
  const { t } = useTranslation();
  const row = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!row.current) return;
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting));
    observer.observe(row.current);
    return () => observer.disconnect();
  }, []);
  const profile = usePublicCommentProfiles(visible ? [comment.userId] : []).get(comment.userId);
  const name = profile?.displayName.trim() || comment.userDisplayName;
  const rawAvatar = profile?.avatar || comment.userAvatarUrl;
  // A data image can be 64 KiB, so check it only when the raw value changes.
  const safeAvatar = useMemo(() => safeNostrProfilePictureUrl(rawAvatar) ?? undefined, [rawAvatar]);
  const [failedAvatar, setFailedAvatar] = useState<string>();
  const npub = useMemo(() => commentAuthorNpub(comment.userId), [comment.userId]);
  const avatar =
    safeAvatar && failedAvatar !== safeAvatar ? (
      <img
        src={safeAvatar}
        referrerPolicy="no-referrer"
        onError={() => setFailedAvatar(safeAvatar)}
        alt={name}
        className="w-8 h-8 shrink-0 rounded-full"
      />
    ) : npub ? (
      <DefaultProfileIcon
        pubkey={comment.userId}
        alt={name}
        className="w-8 h-8 shrink-0 rounded-full"
      />
    ) : (
      <div className="w-8 h-8 shrink-0 rounded-full bg-gradient-to-br from-blue-500 to-blue-600 flex items-center justify-center text-white text-xs font-bold">
        {name.charAt(0).toUpperCase()}
      </div>
    );
  const nameLabel = (
    <span
      className="block truncate text-sm font-medium text-slate-900 dark:text-white"
      title={name}
    >
      {name}
    </span>
  );
  return (
    <div
      ref={row}
      className="py-4 border-b border-slate-100 dark:border-slate-700/50 last:border-0"
    >
      {/* Header */}
      <div className="flex items-center gap-3 mb-2">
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
          {npub ? (
            <div className="flex min-w-0 items-center gap-1">
              <Link to={`/user/${npub}`} className="min-w-0 hover:underline">
                {nameLabel}
              </Link>
              {/* The negative margin keeps the name line height. */}
              <CopyNpubButton
                npub={npub}
                label={t("comment.copyAuthorNpub", { name })}
                copiedMessage={t("userProfile.npubCopied")}
                failedMessage={t("userProfile.npubCopyFailed")}
                className="-my-1.5 p-2 text-slate-500 hover:bg-slate-200 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-700 dark:hover:text-white"
              />
            </div>
          ) : (
            nameLabel
          )}
          <span className="text-xs text-slate-400 dark:text-slate-500">
            {formatTimeAgo(comment.timestamp)}
          </span>
        </div>
      </div>

      {/* Content */}
      <p
        data-user-content
        className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed mb-2 pl-11"
      >
        {comment.content}
      </p>
    </div>
  );
}

export function CommentSection({
  comments,
  unavailable = false,
  onLoadMoreComments,
}: CommentSectionProps) {
  const { t } = useTranslation();
  const showUnavailable = unavailable && comments.length === 0;
  const scrollRef = useRef<HTMLDivElement>(null);
  const [canScrollUp, setCanScrollUp] = useState(false);
  const [canScrollDown, setCanScrollDown] = useState(false);

  const checkScroll = () => {
    if (scrollRef.current) {
      const { scrollTop, scrollHeight, clientHeight } = scrollRef.current;
      setCanScrollUp(scrollTop > 2);
      setCanScrollDown(scrollTop < scrollHeight - clientHeight - 2);
    }
  };

  useEffect(() => {
    checkScroll();
    const resizeObserver = new ResizeObserver(checkScroll);
    if (scrollRef.current) {
      resizeObserver.observe(scrollRef.current);
    }
    return () => resizeObserver.disconnect();
  }, [comments]);

  const scroll = (direction: "up" | "down") => {
    if (scrollRef.current) {
      scrollRef.current.scrollBy({
        top: direction === "up" ? -100 : 100,
        behavior: "smooth",
      });
    }
  };

  return (
    <div className="bg-white dark:bg-slate-800 rounded-2xl border border-slate-200 dark:border-slate-700">
      {/* Header */}
      <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-700">
        <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
          {t("comment.title")}
          {!showUnavailable && (
            <span className="ml-1.5 text-xs text-slate-400 dark:text-slate-500 font-normal">
              ({comments.length})
            </span>
          )}
        </h3>
      </div>

      {/* Content */}
      <div className="relative group/comments">
        {canScrollUp && (
          <button
            onClick={() => scroll("up")}
            className="absolute left-1/2 -translate-x-1/2 top-1 z-10 w-7 h-7 bg-white dark:bg-slate-800 shadow-lg rounded-full flex items-center justify-center text-slate-600 dark:text-slate-300 opacity-0 group-hover/comments:opacity-100 transition-opacity border border-slate-200 dark:border-slate-700"
          >
            <ChevronUp className="w-4 h-4" />
          </button>
        )}

        <div
          ref={scrollRef}
          onScroll={checkScroll}
          className="p-4 max-h-96 overflow-y-auto scrollbar-hide"
          style={{ scrollbarWidth: "none", msOverflowStyle: "none" }}
        >
          {comments.length === 0 ? (
            <p className="text-center text-sm text-slate-400 dark:text-slate-500 py-8">
              {showUnavailable ? t("comment.unavailable") : t("comment.noComments")}
            </p>
          ) : (
            <>
              {comments.map((comment) => (
                <CommentRow key={comment.id} comment={comment} />
              ))}
              {comments.length >= 3 && (
                <button
                  onClick={onLoadMoreComments}
                  className="w-full py-3 text-sm text-blue-600 dark:text-blue-400 hover:text-blue-700 dark:hover:text-blue-300 font-medium"
                >
                  {t("comment.loadMore")}
                </button>
              )}
            </>
          )}
        </div>

        {canScrollDown && (
          <button
            onClick={() => scroll("down")}
            className="absolute left-1/2 -translate-x-1/2 bottom-1 z-10 w-7 h-7 bg-white dark:bg-slate-800 shadow-lg rounded-full flex items-center justify-center text-slate-600 dark:text-slate-300 opacity-0 group-hover/comments:opacity-100 transition-opacity border border-slate-200 dark:border-slate-700"
          >
            <ChevronDown className="w-4 h-4" />
          </button>
        )}
      </div>
    </div>
  );
}
