import { render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useChangeFlash } from "../useChangeFlash";

const animate = vi.fn();
beforeEach(() => {
  HTMLElement.prototype.animate = animate as unknown as Element["animate"];
});
afterEach(() => {
  animate.mockReset();
  delete (HTMLElement.prototype as { animate?: unknown }).animate;
});

/** A number in steps of a hundredth, shown with two decimals like an index. */
function Value({ value, of }: { value: number | null; of?: string }) {
  const shown = value === null ? "—" : (value / 100).toFixed(2);
  const element = useChangeFlash<HTMLSpanElement>(value, shown, of);
  return <span ref={element}>{shown}</span>;
}

const GREEN = "rgb(16 185 129)";
const RED = "rgb(239 68 68)";
const colours = () => animate.mock.calls.map(([frames]) => (frames as Keyframe[])[0].color);

describe("useChangeFlash", () => {
  it("does not flash the first number, and flashes green for a rise and red for a fall", () => {
    const view = render(<Value value={10_000} />);
    expect(animate).not.toHaveBeenCalled();

    view.rerender(<Value value={10_100} />);
    view.rerender(<Value value={9_900} />);

    expect(colours()).toEqual([GREEN, RED]);
    expect(animate.mock.contexts).toEqual([view.container.firstChild, view.container.firstChild]);
  });

  it("does not flash for the same number, for a missing number or for the number after it", () => {
    const view = render(<Value value={10_000} />);

    view.rerender(<Value value={10_000} />);
    view.rerender(<Value value={null} />);
    view.rerender(<Value value={12_000} />);
    expect(animate).not.toHaveBeenCalled();

    // The next number that the person sees change flashes again.
    view.rerender(<Value value={11_900} />);
    expect(colours()).toEqual([RED]);
  });

  it("does not flash while the shown text stays the same", () => {
    const view = render(<Value value={10_000.1} />);

    // 100.00 on the screen, before and after.
    view.rerender(<Value value={10_000.4} />);
    view.rerender(<Value value={9_999.6} />);
    expect(animate).not.toHaveBeenCalled();

    // 100.01 on the screen.
    view.rerender(<Value value={10_000.6} />);
    expect(colours()).toEqual([GREEN]);
  });

  it("does not flash for the first number of another market", () => {
    const view = render(<Value value={10_000} of="market-a" />);

    view.rerender(<Value value={25_000} of="market-b" />);
    expect(animate).not.toHaveBeenCalled();

    view.rerender(<Value value={24_900} of="market-b" />);
    expect(colours()).toEqual([RED]);
  });
});
