import { useRef, useState, useEffect } from "react";
import { ChevronUp, ChevronDown } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { Comment } from "@/types/market-detail";
import { formatTimeAgo } from "@/lib/format";
import { CommentAuthor } from "./CommentAuthor";
import type { SuperChatOutcomes } from "./commentTradePresentation";
import { SuperChatBadge, superChatLook, toMarketComment } from "./SuperChat";

interface CommentSectionProps {
  /** Top comments, the largest amount first. */
  comments: Comment[];
  /** The last comment read failed. An empty list is then not "no comments". */
  unavailable?: boolean;
  /** Colors each super chat side icon. */
  outcomes?: SuperChatOutcomes;
  onLoadMoreComments?: () => void;
}

const NO_OUTCOMES: SuperChatOutcomes = { categorical: false, outcomes: [] };

function CommentRow({ comment, outcomes }: { comment: Comment; outcomes: SuperChatOutcomes }) {
  return (
    <div className="py-4 border-b border-slate-100 dark:border-slate-700/50 last:border-0">
      <CommentAuthor
        userId={comment.userId}
        fallbackName={comment.userDisplayName}
        fallbackAvatarUrl={comment.userAvatarUrl}
        badge={<SuperChatBadge look={superChatLook(toMarketComment(comment), outcomes)} />}
        className="mb-2"
      >
        <span className="text-xs text-slate-400 dark:text-slate-500">
          {formatTimeAgo(comment.timestamp)}
        </span>
      </CommentAuthor>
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
  outcomes = NO_OUTCOMES,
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
                <CommentRow key={comment.id} comment={comment} outcomes={outcomes} />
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
