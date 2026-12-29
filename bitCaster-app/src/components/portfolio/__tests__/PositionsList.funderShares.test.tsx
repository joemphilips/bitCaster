import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { WalletRecoveryStatus } from "@bitcaster/client-sdk/walletRecoveryStatus";
import type { FunderShare, Position, RefusedFunding } from "@/types/portfolio";
import { PositionsList } from "../PositionsList";

const TAG = { activation: { scopeId: "scope", epoch: 1 }, mintSetTag: "[]" };
const COMPLETED: WalletRecoveryStatus = {
  kind: "completed",
  tag: TAG,
  passSeq: 1,
  coverage: "full",
};
const RUNNING = { kind: "running", tag: TAG, passSeq: 1 } as unknown as WalletRecoveryStatus;

function share(conditionId: string, overrides: Partial<FunderShare> = {}): FunderShare {
  return {
    id: `funder-share:${conditionId}`,
    conditionId,
    marketTitle: `Market ${conditionId}`,
    marketLoading: false,
    marketImageUrl: "",
    amountMsat: 12_345_000,
    status: "closed",
    cashOutPending: false,
    ...overrides,
  };
}

function refused(conditionId: string, mintFeeMsat = 3_000): RefusedFunding {
  return {
    id: `refused-funding:${conditionId}`,
    transferId: conditionId,
    conditionId,
    marketTitle: `Market ${conditionId}`,
    marketLoading: false,
    marketImageUrl: "",
    amountMsat: 12_345_000,
    mintFeeMsat,
  };
}

function position(id: string, status: "active" | "closed"): Position {
  return {
    id,
    marketId: `${id}-Yes`,
    marketTitle: `Position ${id}`,
    marketImageUrl: "",
    baseAsset: "sat",
    mintUrl: "https://mint.example",
    side: "Outcome",
    outcomeId: "Yes",
    outcomeLabel: "Yes",
    currentValueMsat: 0,
    status,
    isWinner: false,
    isLoser: status === "closed",
    isPending: false,
    acquiredDate: "2026-12-01T00:00:00Z",
  };
}

type ListProps = Parameters<typeof PositionsList>[0];
function renderList(props: Partial<ListProps>, language = "en") {
  const handlers = {
    onSellPosition: vi.fn(),
    onClaimPayout: vi.fn(),
    onDiscardLostPosition: vi.fn(),
    onViewPosition: vi.fn(),
    onCashOutFunderShare: vi.fn(),
    onTakeBackFunding: vi.fn(),
    onViewMarket: vi.fn(),
  };
  const positions = props.positions ?? [];
  render(
    <I18nextProvider i18n={i18n.cloneInstance({ lng: language })}>
      <PositionsList
        positions={positions}
        positionsTab="closed"
        recoveryStatus={COMPLETED}
        read={{ kind: "ok", tag: TAG, afterPassSeq: 1, value: positions }}
        {...handlers}
        {...props}
      />
    </I18nextProvider>,
  );
  return handlers;
}
const rowOf = (title: string) =>
  screen.getByRole("button", { name: title }).closest<HTMLElement>("[aria-busy]")!;
const titles = () =>
  screen
    .getAllByRole("button")
    .map((button) => button.textContent ?? "")
    .filter((text) => /^(Market|Position) /.test(text));

describe("PositionsList funder shares", () => {
  it.each([
    ["en", "Liquidity", "Cash out"],
    ["ja", "流動性提供", "換金する"],
  ])("shows only a title, a badge, an amount and one action in %s", (language, badge, action) => {
    renderList({ funderShares: [share("a")] }, language);

    const row = rowOf("Market a");
    expect(within(row).getByText(badge)).toBeInTheDocument();
    expect(row.textContent).toContain("12,345");
    expect(
      within(row)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["Market a", action]);
    expect(within(row).queryByTestId("outcome-color-swatch")).not.toBeInTheDocument();
    expect(within(row).queryByRole("status")).not.toBeInTheDocument();
    // The visible text of the row is complete: no rate, rule, warning or help.
    expect(row.textContent!.replace(/[₿\s]|sats?/g, "")).toBe(
      `Market a${badge}12,345${action}`.replace(/\s/g, ""),
    );
  });

  it("sends the share to its own action and opens its market", async () => {
    const handlers = renderList({ funderShares: [share("a"), share("b")] });

    await userEvent.click(screen.getByRole("button", { name: "Cash out Market b (Liquidity)" }));
    expect(handlers.onCashOutFunderShare.mock.calls).toEqual([["funder-share:b"]]);
    expect(handlers.onViewMarket).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "Market a" }));
    expect(handlers.onViewMarket.mock.calls).toEqual([["a"]]);
    expect(handlers.onViewPosition).not.toHaveBeenCalled();
    expect(handlers.onClaimPayout).not.toHaveBeenCalled();
  });

  it.each([
    ["en", ["Cash out Market a (Liquidity)", "Cash out Market a"]],
    ["ja", ["Market a（流動性提供）を換金する", "Market a を換金する"]],
  ])("names the two cash-outs of one market differently in %s", (language, names) => {
    const won = { ...position("a", "closed"), marketTitle: "Market a", isWinner: true };
    renderList({ positions: [{ ...won, isLoser: false }], funderShares: [share("a")] }, language);
    expect(
      screen
        .getAllByRole("button", { name: /Cash out|換金する/ })
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual(names);
  });

  it("gives a growing share no action", () => {
    renderList({ positionsTab: "active", funderShares: [share("a", { status: "active" })] });
    expect(within(rowOf("Market a")).getAllByRole("button")).toHaveLength(1);
  });

  it("shows the present message of an unfinished claim and keeps the action", () => {
    renderList({ funderShares: [share("a", { cashOutPending: true })] });
    const row = rowOf("Market a");
    expect(within(row).getByRole("status")).toHaveTextContent("The claim is not finished.");
    expect(
      within(row).getByRole("button", { name: "Cash out Market a (Liquidity)" }),
    ).toBeEnabled();
  });

  it("shows no unfinished claim while the claim runs", () => {
    const funderShares = [share("a", { cashOutPending: true })];
    renderList({ funderShares, positionAction: { positionId: funderShares[0].id, kind: "claim" } });
    expect(within(rowOf("Market a")).queryByText(/The claim is not finished/)).toBeNull();
  });

  it("counts shares in both tabs, first when the user can act and last when not", () => {
    const positions = [position("x", "active"), position("y", "closed")];
    const funderShares = [share("a", { status: "active" }), share("b"), share("c")];
    renderList({ positions, funderShares });

    expect(screen.getByRole("tab", { name: "Active (2)" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Closed (3)" })).toBeInTheDocument();
    expect(titles()).toEqual(["Market b", "Market c", "Position y"]);
  });

  it("puts growing shares after the active positions", () => {
    renderList({
      positionsTab: "active",
      positions: [position("x", "active")],
      funderShares: [share("a", { status: "active" })],
    });
    expect(titles()).toEqual(["Position x", "Market a"]);
  });

  it("keeps the empty state and the unknown state of the positions", () => {
    renderList({
      funderShares: [share("a")],
      recoveryStatus: RUNNING,
      read: { kind: "unhydrated" },
    });
    // The recovery still runs, so the other tab has no final count. The share is known.
    expect(screen.getByRole("tab", { name: "Active" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Closed (1)" })).toBeInTheDocument();
    expect(screen.queryByText("No closed positions")).not.toBeInTheDocument();
  });

  it("disables each action while one runs", () => {
    renderList({
      funderShares: [share("a"), share("b")],
      positionAction: { positionId: "funder-share:a", kind: "claim" },
    });
    for (const button of screen.getAllByRole("button", { name: /^Cash out/ }))
      expect(button).toBeDisabled();
    expect(rowOf("Market a")).toHaveAttribute("aria-busy", "true");
    expect(rowOf("Market b")).toHaveAttribute("aria-busy", "false");
  });
});

describe("PositionsList refused payments", () => {
  it.each([
    ["en", 3_000, "Refused funding", "Mint fee: 3 sats", "Take back"],
    ["ja", 3_000, "不成立の資金提供", "ミント手数料: 3 sats", "残高に戻す"],
    ["en", 0, "Refused funding", "", "Take back"],
    ["en", 5, "Refused funding", "Mint fee: 0.005 sats", "Take back"],
  ])("shows a title, a badge, an amount, a fee and one action (%s, %i)", (...texts) => {
    const [language, feeMsat, badge, fee, action] = texts;
    renderList({ refusedFundings: [refused("a", feeMsat)] }, language);

    const row = rowOf("Market a");
    expect(row.textContent!.replace(/[₿\s]|sats?/g, "")).toBe(
      `Market a${badge}${fee}12,345${action}`.replace(/\s|sats?/g, ""),
    );
    expect(within(row).getAllByRole("button").at(-1)).toHaveAccessibleName(
      language === "ja" ? `Market a（${badge}）を残高に戻す` : `Take back Market a (${badge})`,
    );
  });

  it("is first in the closed tab only, and sends the payment to its own action", async () => {
    const refusedFundings = [refused("a"), refused("b")];
    const positions = [position("x", "active"), position("y", "closed")];
    const handlers = renderList({ refusedFundings, positions, funderShares: [share("c")] });

    expect(screen.getByRole("tab", { name: "Active (1)" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Closed (4)" })).toBeInTheDocument();
    expect(titles()).toEqual(["Market a", "Market b", "Market c", "Position y"]);
    await userEvent.click(
      screen.getByRole("button", { name: "Take back Market b (Refused funding)" }),
    );
    expect(handlers.onTakeBackFunding.mock.calls).toEqual([["refused-funding:b"]]);
    expect(handlers.onCashOutFunderShare).not.toHaveBeenCalled();
    expect(handlers.onViewMarket).not.toHaveBeenCalled();
  });
});
