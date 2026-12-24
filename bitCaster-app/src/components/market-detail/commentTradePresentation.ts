import type { Comment } from "@/types/market-detail";
import { NEUTRAL_OUTCOME_COLOR, normalizeOutcomeColor } from "@/components/shared/OutcomeLabel";

/** The outcomes that name and color a traded token. */
export interface SuperChatOutcomes {
  categorical: boolean;
  outcomes: readonly { id: string; label: string; color?: string }[];
}

export function superChatOutcomes(market: {
  type: string;
  outcomes?: readonly { id: string; label: string; color?: string }[];
}): SuperChatOutcomes {
  return market.type === "categorical"
    ? { categorical: true, outcomes: market.outcomes ?? [] }
    : { categorical: false, outcomes: [] };
}

// The YES and NO colors of the trade panel (Tailwind emerald-500 and red-500).
const YES_COLOR = "#10B981";
const NO_COLOR = "#EF4444";

/**
 * The traded token: a categorical outcome or its complement, or YES or NO.
 * A categorical complement has no outcome color of its own.
 */
export function commentTradeOutcome(
  author: { outcomeId: string; tokenSide: string },
  { categorical, outcomes }: SuperChatOutcomes,
): { outcome: string; complement: boolean; color: string } | null {
  if (author.tokenSide !== "Outcome" && author.tokenSide !== "Complement") return null;
  const complement = author.tokenSide === "Complement";
  if (categorical) {
    const found = outcomes.find((item) => item.id === author.outcomeId);
    if (!found) return null;
    const color = complement ? NEUTRAL_OUTCOME_COLOR : normalizeOutcomeColor(found.color);
    return { outcome: found.label, complement, color };
  }
  const outcome = binaryTradeOutcome(author.outcomeId, complement);
  if (outcome === null) return null;
  return { outcome, complement: false, color: outcome === "YES" ? YES_COLOR : NO_COLOR };
}

export function binaryTradeOutcome(outcomeId: string, complement: boolean): "YES" | "NO" | null {
  const primitive = outcomeId.toLowerCase();
  if (primitive !== "yes" && primitive !== "no") return null;
  return (primitive === "yes") !== complement ? "YES" : "NO";
}

/** Format the linked fill's exact share ratio, without rounding unsafe decimal totals. */
export function exactCommentShares(
  amount: number,
  denominator: number,
  locale: string,
): string | null {
  if (
    !Number.isSafeInteger(amount) ||
    amount <= 0 ||
    !Number.isSafeInteger(denominator) ||
    denominator <= 0
  )
    return null;
  const numerator = BigInt(amount),
    divisor = BigInt(denominator);
  let rest = divisor,
    twos = 0,
    fives = 0;
  while (rest % 2n === 0n) {
    rest /= 2n;
    twos++;
  }
  while (rest % 5n === 0n) {
    rest /= 5n;
    fives++;
  }
  if (rest !== 1n) return `${numerator}/${divisor}`;
  const places = Math.max(twos, fives);
  const scale = 10n ** BigInt(places);
  const exact = (numerator * scale) / divisor;
  const whole = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(exact / scale);
  const fraction = (exact % scale).toString().padStart(places, "0").replace(/0+$/, "");
  const separator =
    new Intl.NumberFormat(locale).formatToParts(1.1).find((part) => part.type === "decimal")
      ?.value ?? ".";
  return fraction ? `${whole}${separator}${fraction}` : whole;
}

export function commentTradePresentation(
  comment: Comment,
  labels: readonly { id: string; label: string }[],
  categorical: boolean,
  locale: string,
) {
  const trade = comment.trade,
    author = trade?.authorTrade;
  if (!trade || !author || !Number.isFinite(Date.parse(trade.executedAt))) return null;
  if (author.side !== "Buy" && author.side !== "Sell") return null;
  const shares = exactCommentShares(trade.faceAmountSubunits ?? 0, trade.priceDenominator, locale);
  if (shares === null) return null;
  const token = commentTradeOutcome(author, { categorical, outcomes: labels });
  if (!token) return null;
  const { outcome, complement } = token;
  return { side: author.side, shares, outcome, complement, executedAt: trade.executedAt };
}
