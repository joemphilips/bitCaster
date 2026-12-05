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

// The tint alpha of tiers 1 to 5 (8% to 60%). A larger amount gives a stronger tint.
const TIER_TINT_ALPHA = ["14", "29", "47", "6B", "99"] as const;

export interface SuperChatLook {
  /** The outcome color of the traded token. */
  color: string;
  direction: SuperChatDirection | null;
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
    tier,
    amountSubunits: tier === null ? null : (comment.tradeValueSubunits as number),
  };
}

/** A left bar in the outcome color and a tint that grows with the tier. */
export function superChatStyle({ color, tier }: SuperChatLook): CSSProperties {
  return {
    borderLeftColor: color,
    backgroundColor: tier === null ? undefined : `${color}${TIER_TINT_ALPHA[tier - 1]}`,
  };
}

/** The trend icon of the order side and the amount, when each is known. */
export function SuperChatBadge({ look }: { look: SuperChatLook }) {
  const { t } = useTranslation();
  const Icon = look.direction === "down" ? TrendingDown : TrendingUp;
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-xs font-semibold text-slate-900 dark:text-white">
      {look.direction !== null && (
        <Icon
          data-testid="super-chat-direction"
          data-direction={look.direction}
          role="img"
          aria-label={t(look.direction === "up" ? "common.buy" : "common.sell")}
          color={look.color}
          className="h-3.5 w-3.5"
        />
      )}
      {look.amountSubunits !== null && (
        <span data-testid="super-chat-amount">
          {formatMarketSubunits(look.amountSubunits, "sat")}
        </span>
      )}
    </span>
  );
}
