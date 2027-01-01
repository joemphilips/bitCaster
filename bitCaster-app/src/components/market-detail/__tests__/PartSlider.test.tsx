import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PartSlider } from "../PartSlider";

function renderSlider(props: Partial<Parameters<typeof PartSlider>[0]> = {}) {
  const onChange = vi.fn();
  const view = render(
    <PartSlider
      part={40}
      tone="rgb(16 185 129)"
      label="Available"
      testId="part"
      onChange={onChange}
      {...props}
    />,
  );
  return { ...view, onChange, slider: screen.getByTestId("part") as HTMLInputElement };
}

describe("PartSlider", () => {
  it("is a named slider from 0 to 100 percent in steps of one", () => {
    const { slider } = renderSlider();

    expect(screen.getByRole("slider", { name: "Available" })).toBe(slider);
    expect(slider).toHaveAttribute("min", "0");
    expect(slider).toHaveAttribute("max", "100");
    expect(slider).toHaveAttribute("step", "1");
    expect(slider).toHaveValue("40");
  });

  it("reports the chosen part as a number", () => {
    const { slider, onChange } = renderSlider();

    fireEvent.change(slider, { target: { value: "75" } });
    fireEvent.change(slider, { target: { value: "0" } });

    expect(onChange.mock.calls).toEqual([[75], [0]]);
  });

  // jsdom drops the gradient of the track and the place of each mark: a layout test checks them.
  it("has three marks that take no pointer and are hidden from a screen reader", () => {
    const { container, slider } = renderSlider();

    const marks = [...container.querySelectorAll<HTMLElement>("span")];
    expect(marks).toHaveLength(3);
    for (const mark of marks) {
      expect(mark).toHaveClass("pointer-events-none");
      expect(mark).toHaveAttribute("aria-hidden", "true");
    }
    expect(slider).toHaveClass("trade-slider");
  });

  it("follows the part of its owner", () => {
    const { slider, rerender } = renderSlider({ part: 0 });
    expect(slider).toHaveValue("0");

    rerender(
      <PartSlider part={100} tone="red" label="Available" testId="part" onChange={vi.fn()} />,
    );
    expect(slider).toHaveValue("100");
  });

  it("cannot move while it is disabled", () => {
    const { slider } = renderSlider({ disabled: true });

    expect(slider).toBeDisabled();
  });
});
