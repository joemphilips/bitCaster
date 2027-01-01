import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { RangePicker } from "../RangePicker";
import type { NumericMarketDetail } from "@/types/market-detail";

function market(id: string, slot: string, lower: number, upper: number): NumericMarketDetail {
  return {
    id,
    stepsPerSat: 100,
    facts: { slot, lower, upper, endsAt: "2027-01-08T11:10:00Z" },
  } as unknown as NumericMarketDetail;
}

const MARKETS = [
  market("ten", "n10", 181_600, 222_000),
  market("five", "n20", 161_400, 242_200),
  market("one", "w20270108", 0, 403_600),
];

function renderPicker(props: Partial<Parameters<typeof RangePicker>[0]> = {}) {
  const onSelect = vi.fn();
  const view = render(
    <RangePicker markets={MARKETS} selectedId="ten" onSelect={onSelect} {...props} />,
  );
  return { ...view, onSelect };
}

describe("RangePicker", () => {
  it("names each market by the leverage of its range, in the given order", () => {
    renderPicker();

    const group = screen.getByRole("group", { name: "Leverage" });
    expect(
      within(group)
        .getAllByRole("button")
        .map((chip) => chip.textContent),
    ).toEqual(["10x", "5x", "1x"]);
  });

  it("marks only the selected market as pressed", () => {
    renderPicker({ selectedId: "five" });

    expect(screen.getByTestId("futures-range-n10")).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByTestId("futures-range-n20")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("futures-range-w20270108")).toHaveAttribute("aria-pressed", "false");
  });

  it("reports no market while it is disabled", async () => {
    const user = userEvent.setup();
    const { onSelect } = renderPicker({ disabled: true });

    for (const chip of screen.getAllByRole("button")) expect(chip).toBeDisabled();
    await user.click(screen.getByTestId("futures-range-w20270108"));

    expect(onSelect).not.toHaveBeenCalled();
  });

  it("reports the market of a chip, also of the selected one", async () => {
    const user = userEvent.setup();
    const { onSelect } = renderPicker();

    await user.click(screen.getByTestId("futures-range-w20270108"));
    await user.click(screen.getByTestId("futures-range-n10"));

    expect(onSelect.mock.calls).toEqual([["one"], ["ten"]]);
  });

  it("shows the range and the end date of the selected market", () => {
    const { container } = renderPicker({ selectedId: "five" });

    const summary = container.querySelector("span.font-mono")!;
    expect(summary).toHaveTextContent("1,614–2,422");
    expect(summary).toHaveTextContent(
      new Date("2027-01-08T11:10:00Z").toLocaleDateString("en", {
        month: "short",
        day: "numeric",
      }),
    );
  });

  it("writes the end date in the language of the app", () => {
    const { container } = render(
      <I18nextProvider i18n={i18n.cloneInstance({ lng: "ja" })}>
        <RangePicker markets={MARKETS} selectedId="ten" onSelect={vi.fn()} />
      </I18nextProvider>,
    );

    expect(screen.getByRole("group", { name: "レバレッジ" })).toBeInTheDocument();
    expect(container.querySelector("span.font-mono")).toHaveTextContent(
      new Date("2027-01-08T11:10:00Z").toLocaleDateString("ja", {
        month: "short",
        day: "numeric",
      }),
    );
  });

  it("shows no range when the selected market is not in the list", () => {
    const { container } = renderPicker({ selectedId: "ended" });

    expect(container.querySelector("span.font-mono")).toBeNull();
    for (const chip of screen.getAllByRole("button"))
      expect(chip).toHaveAttribute("aria-pressed", "false");
  });

  it("gives its chips other test IDs when a page shows the choice twice", async () => {
    const user = userEvent.setup();
    const page = vi.fn();
    const sheet = vi.fn();
    render(
      <>
        <RangePicker markets={MARKETS} selectedId="ten" onSelect={page} />
        <RangePicker markets={MARKETS} selectedId="ten" onSelect={sheet} idPrefix="order-range" />
      </>,
    );

    expect(screen.getAllByTestId("futures-range-n20")).toHaveLength(1);
    await user.click(screen.getByTestId("order-range-n20"));
    await user.click(screen.getByTestId("futures-range-w20270108"));

    expect(sheet.mock.calls).toEqual([["five"]]);
    expect(page.mock.calls).toEqual([["one"]]);
  });
});
