import { fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { PositionsList } from "../PositionsList";
import type { Position } from "@/types/portfolio";
import type { WalletRecoveryStatus } from "@bitcaster/client-sdk/walletRecoveryStatus";

// A completed recovery and a current read, so the list shows its rows (#161).
const TAG = { activation: { scopeId: "scope", epoch: 1 }, mintSetTag: "[]" };
const COMPLETED: WalletRecoveryStatus = {
  kind: "completed",
  tag: TAG,
  passSeq: 1,
  coverage: "full",
};

// A deadline closed the market, and the oracle has not answered.
const pastDeadline: Position = {
  id: "pos-pending",
  marketId: "mkt-pending-Yes",
  marketTitle: "Will the oracle answer?",
  marketImageUrl: "",
  baseAsset: "sat",
  divisibility: 1_000,
  mintUrl: "https://mint.example",
  side: "Outcome",
  outcomeId: "Yes",
  outcomeLabel: "Yes",
  shares: 5,
  currentValueMsat: 0,
  valueKnown: false,
  status: "closed",
  isWinner: false,
  isLoser: false,
  isPending: true,
  finalOutcome: null,
  closedDate: "2026-01-01T00:00:00Z",
  acquiredDate: "2025-12-01T00:00:00Z",
};

describe("PositionsList resolution state", () => {
  it.each([
    ["en", "Awaiting resolution", /resolved|won|lost/i],
    ["ja", "結果判定待ち", /結果判定済み|当たり|ハズレ/],
  ] as const)(
    "shows a past-deadline position without an outcome as awaiting resolution in %s",
    (language, label, resolvedPattern) => {
      render(
        <I18nextProvider i18n={i18n.cloneInstance({ lng: language })}>
          <PositionsList
            positions={[pastDeadline]}
            positionsTab="closed"
            recoveryStatus={COMPLETED}
            read={{ kind: "ok", tag: TAG, afterPassSeq: 1, value: [pastDeadline] }}
            onViewPosition={() => {}}
            onClaimPayout={() => {}}
            onDiscardLostPosition={() => {}}
          />
        </I18nextProvider>,
      );

      const title = screen.getByRole("button", { name: /Will the oracle answer\?/ });
      const row = title.closest<HTMLElement>("[aria-busy]")!;
      expect(within(row).getByText(label)).toBeInTheDocument();
      expect(row.textContent).not.toMatch(resolvedPattern);
      // The title is the only control: no Cash out and no Remove.
      expect(within(row).getAllByRole("button")).toEqual([title]);
    },
  );

  it.each([
    ["en", "HI", null, "Long", null],
    ["ja", "LO", null, "Short", null],
    ["en", "LO", "early", "Short", "Early end"],
    ["ja", "HI", "on-time", "Long", "終了"],
  ] as const)(
    "names the direction and the end of a numeric position in %s (%s, %s)",
    (language, outcomeId, ended, direction, end) => {
      const isWinner = ended !== null;
      const onMove = vi.fn();
      const position: Position = {
        ...pastDeadline,
        marketTitle: "US dollar 1x",
        outcomeId,
        outcomeLabel: outcomeId,
        futures: {
          facts: {
            feed: "usd1",
            unit: "msats/USD",
            slot: "w202703261500",
            endsAt: "2027-03-26T12:00:00Z",
          },
          ended,
          next: !end,
        },
        currentValueMsat: 2_500_000,
        valueKnown: true,
        status: isWinner ? "closed" : "active",
        isWinner,
        isPending: false,
      };
      render(
        <I18nextProvider i18n={i18n.cloneInstance({ lng: language })}>
          <PositionsList
            positions={[position]}
            positionsTab={isWinner ? "closed" : "active"}
            recoveryStatus={COMPLETED}
            read={{ kind: "ok", tag: TAG, afterPassSeq: 1, value: [position] }}
            onViewPosition={() => {}}
            onClaimPayout={() => {}}
            onDiscardLostPosition={() => {}}
            onMovePosition={onMove}
          />
        </I18nextProvider>,
      );
      const row = screen
        .getByRole("button", { name: "US dollar 1x" })
        .closest<HTMLElement>("[aria-busy]")!;
      expect(within(row).getByText(direction)).toBeInTheDocument();
      if (end) expect(within(row).getByText(end)).toBeInTheDocument();
      // Two markets of one range can be open at the same time.
      const day = { en: "Mar 26, 2027", ja: "2027/03/26" }[language];
      expect(within(row).queryAllByText(day)).toHaveLength(ended === "early" ? 0 : 1);
      const move = within(row).queryByRole("button", {
        name: /Extend position|ポジションを継続する/,
      });
      if (end) expect(move).toBeNull();
      else {
        fireEvent.click(move!);
        expect(onMove).toHaveBeenCalledWith(position.id);
      }
      // A number is the result: no win, no loss, and no registered name.
      expect(row.textContent).not.toMatch(/won|lost|当たり|ハズレ|HI|LO|Early end.*Ended/);
      expect(within(row).getAllByRole("button")).toHaveLength(2);
      expect(row).toHaveTextContent("2,500");
    },
  );
});
