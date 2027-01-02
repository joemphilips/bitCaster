import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, it, expect, vi } from "vitest";
import { TagBar } from "../TagBar";
import type { CategoryTag } from "@/types/market";

const categoryTags: CategoryTag[] = [
  { id: "sports", label: "Sports", marketCount: 42 },
  { id: "crypto", label: "Crypto", marketCount: 100 },
];

describe("TagBar", () => {
  it("renders category tag chips", () => {
    render(
      <TagBar
        categoryTags={categoryTags}
        selectedTags={[]}
        filtersVisible={false}
        activeFilterCount={0}
      />,
    );

    expect(screen.getByText("Sports")).toBeInTheDocument();
    expect(screen.getByText("Crypto")).toBeInTheDocument();
  });

  it("puts the lead chips before the categories in the same scroll lane", () => {
    render(
      <TagBar
        lead={<button type="button">Trending</button>}
        categoryTags={categoryTags}
        selectedTags={[]}
        filtersVisible={false}
        activeFilterCount={0}
      />,
    );

    const lane = screen.getByTestId("market-tag-scroller");
    const lead = screen.getByText("Trending");
    const first = screen.getByText("Sports");
    expect(lane).toContainElement(lead);
    expect(lead.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The switch stays in view while the chips scroll.
    expect(lane).not.toContainElement(screen.getByTitle("Show filters"));
  });

  it("calls onTagSelect when a tag is clicked", async () => {
    const user = userEvent.setup();
    const onTagSelect = vi.fn();

    render(
      <TagBar
        categoryTags={categoryTags}
        selectedTags={[]}
        filtersVisible={false}
        activeFilterCount={0}
        onTagSelect={onTagSelect}
      />,
    );

    await user.click(screen.getByText("Sports"));
    expect(onTagSelect).toHaveBeenCalledWith("sports");
  });

  it("calls onToggleFilters when filter button is clicked", async () => {
    const user = userEvent.setup();
    const onToggleFilters = vi.fn();

    render(
      <TagBar
        categoryTags={categoryTags}
        selectedTags={[]}
        filtersVisible={false}
        activeFilterCount={0}
        onToggleFilters={onToggleFilters}
      />,
    );

    await user.click(screen.getByTitle("Show filters"));
    expect(onToggleFilters).toHaveBeenCalled();
  });

  it("shows active filter count badge", () => {
    render(
      <TagBar
        categoryTags={categoryTags}
        selectedTags={[]}
        filtersVisible={false}
        activeFilterCount={2}
      />,
    );

    expect(screen.getByText("2")).toBeInTheDocument();
  });

  it("renders aria-pressed=true on every selected chip (multi-select)", () => {
    render(
      <TagBar
        categoryTags={categoryTags}
        selectedTags={["sports", "crypto"]}
        filtersVisible={false}
        activeFilterCount={0}
      />,
    );
    const sports = screen.getByText("Sports").closest("button")!;
    const crypto = screen.getByText("Crypto").closest("button")!;
    expect(sports.getAttribute("aria-pressed")).toBe("true");
    expect(crypto.getAttribute("aria-pressed")).toBe("true");
  });

  it("keeps active filters removable at the catalogue query limit", () => {
    const selectedTags = ["sports", ...Array.from({ length: 15 }, (_, i) => String(i))];
    render(
      <TagBar
        categoryTags={categoryTags}
        selectedTags={selectedTags}
        filtersVisible={false}
        activeFilterCount={0}
      />,
    );
    expect(screen.getByText("Crypto").closest("button")).toBeDisabled();
    expect(screen.getByText("Sports").closest("button")).toBeEnabled();
  });

  it("hides the Clear-all chip when no tags are selected", () => {
    render(
      <TagBar
        categoryTags={categoryTags}
        selectedTags={[]}
        filtersVisible={false}
        activeFilterCount={0}
      />,
    );
    expect(screen.queryByTestId("market-tag-clear")).toBeNull();
  });

  it("shows the Clear-all chip when at least one tag is selected and fires onClearTags", async () => {
    const user = userEvent.setup();
    const onClearTags = vi.fn();
    render(
      <TagBar
        categoryTags={categoryTags}
        selectedTags={["sports"]}
        filtersVisible={false}
        activeFilterCount={0}
        onClearTags={onClearTags}
      />,
    );
    const clear = screen.getByTestId("market-tag-clear");
    expect(clear).toBeInTheDocument();
    await user.click(clear);
    expect(onClearTags).toHaveBeenCalledOnce();
  });
});
