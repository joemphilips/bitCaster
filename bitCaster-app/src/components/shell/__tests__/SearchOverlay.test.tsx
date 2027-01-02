import "@/i18n";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SearchOverlay } from "../SearchOverlay";

afterEach(cleanup);

function overlay(change: Partial<Parameters<typeof SearchOverlay>[0]> = {}) {
  const handlers = { onQueryChange: vi.fn(), onClose: vi.fn(), onShowList: vi.fn() };
  const view = (next: typeof change = change) => (
    <SearchOverlay query="" listShown {...handlers} {...next} />
  );
  return { ...handlers, view, ...render(view()) };
}

describe("SearchOverlay", () => {
  it("puts the cursor into the box and reports each typed text", () => {
    const { onQueryChange, onShowList } = overlay({ query: "do" });
    const box = screen.getByPlaceholderText("Search markets...");

    expect(screen.getByRole("search")).toContainElement(box);
    expect(box).toHaveAccessibleName("Search");
    expect(box).toHaveFocus();
    expect(box).toHaveValue("do");
    fireEvent.change(box, { target: { value: "dol" } });
    expect(onQueryChange).toHaveBeenCalledWith("dol");
    expect(onShowList).not.toHaveBeenCalled();
  });

  it("closes with Cancel", () => {
    const { onClose, onQueryChange } = overlay();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    // Without a search, the page below stays as it is.
    expect(onQueryChange).not.toHaveBeenCalled();
  });

  it("ends the search with Cancel, so the list below shows all markets again", () => {
    const { onClose, onQueryChange } = overlay({ query: "usd" });

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onQueryChange).toHaveBeenCalledExactlyOnceWith("");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("opens the list of the markets once when another page is shown", () => {
    const { onShowList, onClose, rerender, view } = overlay({ listShown: false });

    expect(onShowList).toHaveBeenCalledTimes(1);
    rerender(view({ listShown: false }));
    expect(onShowList).toHaveBeenCalledTimes(1);
    rerender(view({ listShown: true }));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("closes when the user leaves the list for a page without results", () => {
    const { onClose, onShowList, onQueryChange, rerender, view } = overlay({ query: "usd" });

    rerender(view({ query: "usd", listShown: false }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onShowList).not.toHaveBeenCalled();
    // A change of the search would open the list again.
    expect(onQueryChange).not.toHaveBeenCalled();
  });

  it("waits behind the page of one market, with the typed text", () => {
    const { onClose, rerender, view } = overlay({ query: "usd" });

    rerender(view({ query: "usd", hidden: true }));
    expect(screen.getByRole("search", { hidden: true })).toHaveClass("hidden");
    expect(onClose).not.toHaveBeenCalled();
    rerender(view({ query: "usd" }));
    expect(screen.getByRole("search")).not.toHaveClass("hidden");
    expect(screen.getByPlaceholderText("Search markets...")).toHaveValue("usd");
  });
});
