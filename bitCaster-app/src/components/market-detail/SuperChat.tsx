import type { CSSProperties } from "react";
import { TrendingDown, TrendingUp } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { MarketComment } from "@bitcaster/client-sdk/engineClient";
import {
  superChatPresentation,
  superChatTier,
  type SuperChatDirection,
  type SuperChatTier,
} from "@bitcaster/client-sdk/marketChat";
import { formatMarketSubunits } from "@bitcaster/client-sdk/marketUnits";
import { NEUTRAL_OUTCOME_COLOR } from "@/components/shared/OutcomeLabel";
import type { Comment } from "@/types/market-detail";
import { commentTradeOutcome, type SuperChatOutcomes } from "./commentTradePresentation";

// On slate-800, cap the tint at 35% so white text stays readable even on a white outcome.
const TIER_TINT_ALPHA = ["14", "29", "47", "6B", "99"] as const;
const DARK_TIER_TINT_ALPHA = ["14", "24", "33", "45", "59"] as const;

export const SUPER_CHAT_ROW =
  "rounded-lg border-l-4 bg-[color:var(--chat-tint)] dark:bg-[color:var(--chat-tint-dark)]";

export interface SuperChatLook {
  /** The outcome color of the traded token. */
  color: string;
  direction: SuperChatDirection | null;
  /** The traded token, when the market lists its outcome. */
  outcome: { label: string; complement: boolean } | null;
  tier: SuperChatTier | null;
  amountSubunits: number | null;
}

export function toMarketComment(comment: Comment): MarketComment {
  return {
    commentId: comment.id,
    authorPubkey: comment.userId,
    content: comment.content,
    createdAt: comment.timestamp,
    trade: comment.trade,
    tradeValueSubunits: comment.tradeValueSubunits ?? null,
  };
}

export function superChatLook(comment: MarketComment, outcomes: SuperChatOutcomes): SuperChatLook {
  let presentation: ReturnType<typeof superChatPresentation> = null;
  try {
    presentation = superChatPresentation(comment);
  } catch {
    // The wire body is not validated. An unknown order side shows no side.
  }
  const token = presentation ? commentTradeOutcome(presentation.outcome, outcomes) : null;
  const tier = superChatTier(comment.tradeValueSubunits);
  return {
    color: token?.color ?? NEUTRAL_OUTCOME_COLOR,
    direction: presentation?.direction ?? null,
    outcome: token ? { label: token.outcome, complement: token.complement } : null,
    tier,
    amountSubunits: tier === null ? null : (comment.tradeValueSubunits as number),
  };
}

/** A left bar in the outcome color and a tint that grows with the tier. */
export function superChatStyle({ color, tier }: SuperChatLook): CSSProperties {
  return {
    borderLeftColor: color,
    ["--chat-tint" as string]: tier === null ? undefined : `${color}${TIER_TINT_ALPHA[tier - 1]}`,
    ["--chat-tint-dark" as string]:
      tier === null ? undefined : `${color}${DARK_TIER_TINT_ALPHA[tier - 1]}`,
  };
}

/** The amount of the order, when it is known. */
export function SuperChatAmount({ look }: { look: SuperChatLook }) {
  if (look.amountSubunits === null) return null;
  return (
    <span
      data-testid="super-chat-amount"
      className="shrink-0 text-xs font-semibold text-slate-900 dark:text-white"
    >
      {formatMarketSubunits(look.amountSubunits, "sat")}
    </span>
  );
}

// Each order side has its own badge colors, so Buy and Sell do not look alike.
const DIRECTION_BADGE: Record<SuperChatDirection, { icon: typeof TrendingUp; className: string }> =
  {
    up: { icon: TrendingUp, className: "bg-blue-600 text-white" },
    down: { icon: TrendingDown, className: "bg-amber-400 text-slate-950" },
  };

/**
 * "Bought" or "Sold" and the traded token, at the right end of the author line.
 * A comment with no known order side shows no badge.
 */
export function SuperChatDirectionBadge({ look }: { look: SuperChatLook }) {
  const { t } = useTranslation();
  if (look.direction === null) return null;
  const { icon: Icon, className } = DIRECTION_BADGE[look.direction];
  const bought = look.direction === "up";
  const outcome =
    look.outcome === null
      ? null
      : look.outcome.complement
        ? t("market.chartCommentComplement", { outcome: look.outcome.label })
        : look.outcome.label;
  const text =
    outcome === null
      ? t(bought ? "chat.bought" : "chat.sold")
      : t(bought ? "chat.boughtOutcome" : "chat.soldOutcome", { outcome });
  return (
    <span
      data-testid="super-chat-direction"
      data-direction={look.direction}
      // The author name truncates first. A long outcome name truncates at 60% of the line.
      className={`ml-auto inline-flex max-w-[60%] shrink-0 items-center gap-1 rounded-full px-2 text-[11px] font-semibold leading-5 ${className}`}
    >
      <Icon aria-hidden="true" className="h-3 w-3 shrink-0" />
      <span className="min-w-0 truncate">{text}</span>
    </span>
  );
}
