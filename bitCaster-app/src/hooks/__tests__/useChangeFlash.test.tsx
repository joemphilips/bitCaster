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

function Value({ value }: { value: number | null }) {
  const element = useChangeFlash<HTMLSpanElement>(value);
  return <span ref={element}>{value}</span>;
}

const colours = () => animate.mock.calls.map(([frames]) => (frames as Keyframe[])[0].color);

describe("useChangeFlash", () => {
  it("does not flash the first number", () => {
    render(<Value value={100} />);

    expect(animate).not.toHaveBeenCalled();
  });

  it("flashes green for a rise and red for a fall", () => {
    const view = render(<Value value={100} />);

    view.rerender(<Value value={101} />);
    view.rerender(<Value value={99} />);

    expect(colours()).toEqual(["rgb(16 185 129)", "rgb(239 68 68)"]);
  });

  it("does not flash for the same number, for a missing number or for the number after it", () => {
    const view = render(<Value value={100} />);

    view.rerender(<Value value={100} />);
    view.rerender(<Value value={null} />);
    view.rerender(<Value value={120} />);

    expect(animate).not.toHaveBeenCalled();
  });
});
