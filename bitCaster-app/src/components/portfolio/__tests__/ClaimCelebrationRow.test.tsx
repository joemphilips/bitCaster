import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nextProvider } from "react-i18next";
import i18n from "@/i18n";
import type { ClaimCelebration, Position } from "@/types/portfolio";
import { ClaimCelebrationRow } from "../ClaimCelebrationRow";

const celebration: ClaimCelebration = {
  id: "completed-claim",
  expiresAtMs: 3000,
  creditedAmountSubunits: 1234,
  position: {
    id: "position",
    marketTitle: "Will Bitcoin reach the forecast price?",
    baseAsset: "sat",
  },
};

afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  await i18n.changeLanguage("en");
});

describe("ClaimCelebrationRow", () => {
  it.each([
    ["en", "You received "],
    ["ja", "を受け取りました。"],
  ])("only names the amount for a price market in %s", async (locale, text) => {
    await i18n.changeLanguage(locale);
    const position = { ...celebration.position, futures: {} as Position["futures"] };
    render(
      <I18nextProvider i18n={i18n}>
        <ClaimCelebrationRow celebration={{ ...celebration, position }} />
      </I18nextProvider>,
    );
    expect(screen.getByRole("status")).toHaveTextContent(text);
    expect(screen.getByRole("status")).not.toHaveTextContent(/Congratulations|おめでとう/);
    expect(screen.queryByTestId("claim-confetti")).not.toBeInTheDocument();
  });

  it.each(["en", "ja"])(
    "keeps exact payout and a non-actionable countdown in %s",
    async (locale) => {
      await i18n.changeLanguage(locale);
      vi.useFakeTimers();
      vi.setSystemTime(0);
      render(
        <I18nextProvider i18n={i18n}>
          <ClaimCelebrationRow celebration={celebration} />
        </I18nextProvider>,
      );
      expect(screen.getByRole("group", { name: "1.234 sats" })).toBeInTheDocument();
      expect(screen.getByRole("status")).toHaveTextContent(
        locale === "en" ? "Congratulations! You've earned" : "おめでとうございます！",
      );
      expect(screen.queryByRole("button")).not.toBeInTheDocument();
      expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "100");
      act(() => vi.advanceTimersByTime(1500));
      expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "50");
      act(() => vi.advanceTimersByTime(1500));
      expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "0");
      // Only the page can expire the snapshot. The countdown cannot change custody.
      expect(screen.getByTestId("claim-celebration")).toBeInTheDocument();
    },
  );
});
