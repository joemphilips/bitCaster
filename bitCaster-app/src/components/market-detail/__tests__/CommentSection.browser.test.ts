import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import "@/index.css";
import i18n from "@/i18n";
import { formatTimeAgo } from "@/lib/format";
import { CATEGORICAL_OUTCOME_PALETTE } from "@/components/shared/OutcomeLabel";
import type { Comment } from "@/types/market-detail";
import { CommentSection } from "../CommentSection";
import { MarketChatPanel } from "../MarketChatPanel";
import type { SuperChatOutcomes } from "../commentTradePresentation";

// The chat room read and the profile reads are external I/O.
vi.mock("@/lib/marketChatRoom", () => ({
  useMarketChatRoom: () => ({
    view: { messages: [], pins: [], hiddenMessageIds: new Set(), operatorSubjects: [] },
    unavailable: false,
  }),
}));
vi.mock("@/lib/usePublicCommentProfiles", () => ({ usePublicCommentProfiles: () => new Map() }));

let root: Root | undefined;
let host: HTMLDivElement | undefined;
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

afterEach(() => {
  root?.unmount();
  root = undefined;
  host?.remove();
  host = undefined;
  document.documentElement.classList.remove("dark");
});

const TIMESTAMP = "2026-05-25T10:00:00Z";
// 10,000 sats is the floor of tier 5, the strongest tint.
const TIER_5_SUBUNITS = 10_000_000;

function comment(id: string, outcomeId: string, tokenSide: "Outcome" | "Complement"): Comment {
  return {
    id,
    userId: "3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d",
    userDisplayName: "Trader",
    timestamp: TIMESTAMP,
    content: `comment ${id}`,
    trade: {
      fillId: "22222222-0000-4000-8000-000000000001",
      outcomeId,
      executedAt: TIMESTAMP,
      price: 600,
      priceDenominator: 1000,
      faceAmountSubunits: 1000,
      authorTrade: { side: "Buy", outcomeId, tokenSide },
    } as Comment["trade"],
    tradeValueSubunits: TIER_5_SUBUNITS,
    likeCount: 0,
    isLiked: false,
  };
}

type Rgba = [number, number, number, number];

function parseColor(value: string): Rgba {
  const [r, g, b, a = 1] = value.match(/[\d.]+/g)!.map(Number);
  return [r, g, b, a];
}

/** The color behind the element: the backgrounds of the element and its ancestors, composited. */
function backdrop(element: HTMLElement): Rgba {
  const layers: Rgba[] = [];
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    const color = parseColor(getComputedStyle(node).backgroundColor);
    if (color[3] > 0) layers.unshift(color);
    if (color[3] === 1) break;
  }
  return layers.reduce<Rgba>(
    (under, [r, g, b, a]) => [
      r * a + under[0] * (1 - a),
      g * a + under[1] * (1 - a),
      b * a + under[2] * (1 - a),
      1,
    ],
    [255, 255, 255, 1],
  );
}

/** WCAG 2 relative luminance. */
function luminance([r, g, b]: Rgba): number {
  const channel = (value: number) => {
    const c = value / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrast(text: HTMLElement): number {
  const [lighter, darker] = [
    luminance(parseColor(getComputedStyle(text).color)),
    luminance(backdrop(text)),
  ].sort((a, b) => b - a);
  return (lighter + 0.05) / (darker + 0.05);
}

async function renderComments(comments: Comment[], outcomes: SuperChatOutcomes, theme: string) {
  await i18n.changeLanguage("en");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  root.render(
    createElement(
      MemoryRouter,
      null,
      createElement(CommentSection, { comments, outcomes }),
      createElement(MarketChatPanel, {
        conditionId: "c".repeat(64),
        superChats: comments,
        outcomes,
        walletReady: () => true,
        onWalletRequired: () => {},
      }),
    ),
  );
  await expect
    .poll(() => host!.querySelectorAll('[data-testid="top-comment"]').length)
    .toBe(comments.length);
  // The settings store applies its stored theme after it loads.
  document.documentElement.classList.toggle("dark", theme === "dark");
  await frame();
  return host;
}

const timeOf = (row: HTMLElement) =>
  [...row.querySelectorAll<HTMLElement>("span")].find(
    (span) => span.textContent === formatTimeAgo(TIMESTAMP),
  )!;

const BINARY = { categorical: false, outcomes: [] } satisfies SuperChatOutcomes;
const CATEGORICAL = {
  categorical: true,
  // A creator can also choose pure white, the lightest possible tint on a dark page.
  outcomes: [...CATEGORICAL_OUTCOME_PALETTE, "#FFFFFF"].map((color, index) => ({
    id: `outcome-${index}`,
    label: `Outcome ${index}`,
    color,
  })),
} satisfies SuperChatOutcomes;

// Measure the rendered theme colors on the strongest tint of each outcome color.
it.each([
  { theme: "light", market: "binary" },
  { theme: "light", market: "categorical" },
  { theme: "dark", market: "binary" },
  { theme: "dark", market: "categorical" },
])("keeps Chat and Top comments readable at tier 5: $theme $market", async ({ theme, market }) => {
  const [comments, outcomes] =
    market === "binary"
      ? [[comment("yes", "Yes", "Outcome"), comment("no", "No", "Outcome")], BINARY]
      : [
          [
            ...CATEGORICAL.outcomes.map((outcome) => comment(outcome.id, outcome.id, "Outcome")),
            // A complement has the neutral color.
            comment("complement", "outcome-0", "Complement"),
          ],
          CATEGORICAL,
        ];
  const panel = await renderComments(comments, outcomes, theme);
  for (const testId of ["top-comment", "market-chat-super-chat"]) {
    const rows = panel.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`);
    expect(rows).toHaveLength(comments.length);
    for (const row of rows) {
      expect(row).toHaveAttribute("data-super-chat-tier", "5");
      const style = getComputedStyle(row);
      const [r, g, b, alpha] = parseColor(style.backgroundColor);
      expect([r, g, b]).toEqual(parseColor(style.borderLeftColor).slice(0, 3));
      expect(alpha).toBeGreaterThan(0);
      const text = row.querySelector<HTMLElement>("[data-user-content]")!;
      expect.soft(contrast(text), `${testId} ${text.textContent}`).toBeGreaterThanOrEqual(4.5);
      if (testId === "top-comment")
        expect.soft(contrast(timeOf(row)), text.textContent ?? "").toBeGreaterThanOrEqual(4.5);
    }
  }
});
