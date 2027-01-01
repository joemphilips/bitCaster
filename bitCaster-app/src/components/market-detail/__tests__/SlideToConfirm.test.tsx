import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SlideToConfirm } from "../SlideToConfirm";

// The handle has 48 px and a gap of 4 px at each side: 244 px of room in 300 px.
const WIDTH = 300;
const ROOM = 244;

describe("SlideToConfirm", () => {
  const capture = vi.fn();
  const original = Object.getOwnPropertyDescriptor(Element.prototype, "setPointerCapture");

  beforeEach(() => {
    capture.mockClear();
    // jsdom has no layout and no pointer capture.
    Object.defineProperty(Element.prototype, "setPointerCapture", {
      configurable: true,
      value: capture,
    });
  });

  afterEach(() => {
    if (original) Object.defineProperty(Element.prototype, "setPointerCapture", original);
    else delete (Element.prototype as { setPointerCapture?: unknown }).setPointerCapture;
  });

  function renderSlide(props: Partial<Parameters<typeof SlideToConfirm>[0]> = {}) {
    const onConfirm = vi.fn();
    render(
      <SlideToConfirm
        label="Buy Long"
        tone="bg-emerald-500"
        testId="slide"
        onConfirm={onConfirm}
        {...props}
      />,
    );
    const control = screen.getByTestId("slide");
    Object.defineProperty(control, "clientWidth", { configurable: true, value: WIDTH });
    return { control, onConfirm };
  }

  const handle = (control: HTMLElement) => control.lastElementChild as HTMLElement;

  function drag(control: HTMLElement, distance: number, pointerId = 1) {
    fireEvent.pointerDown(control, { pointerId, clientX: 20 });
    fireEvent.pointerMove(control, { pointerId, clientX: 20 + distance });
    fireEvent.pointerUp(control, { pointerId, clientX: 20 + distance });
  }

  it("shows its text and marks itself as a slide control", () => {
    const { control } = renderSlide({ title: "Why it waits" });

    expect(control).toHaveAccessibleName("Buy Long");
    expect(control).toHaveAttribute("data-slide", "true");
    expect(control).toHaveAttribute("title", "Why it waits");
    expect(control).toHaveClass("bg-emerald-500");
  });

  it("does nothing on a tap at one place", async () => {
    const user = userEvent.setup();
    const { control, onConfirm } = renderSlide();

    await user.click(control);
    fireEvent.pointerDown(control, { pointerId: 1, clientX: 20 });
    fireEvent.pointerUp(control, { pointerId: 1, clientX: 20 });
    fireEvent.click(control, { detail: 1 });

    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("confirms once when the handle reaches nine tenths of its way", () => {
    const { control, onConfirm } = renderSlide();

    drag(control, Math.ceil(ROOM * 0.9));

    expect(capture).toHaveBeenCalledWith(1);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(handle(control).style.transform).toBe("translateX(0px)");
  });

  it("does not confirm a shorter move, and puts the handle back", () => {
    const { control, onConfirm } = renderSlide();

    fireEvent.pointerDown(control, { pointerId: 1, clientX: 20 });
    fireEvent.pointerMove(control, { pointerId: 1, clientX: 20 + 100 });
    expect(handle(control).style.transform).toBe("translateX(100px)");
    fireEvent.pointerUp(control, { pointerId: 1, clientX: 20 + Math.floor(ROOM * 0.9) - 1 });

    expect(onConfirm).not.toHaveBeenCalled();
    expect(handle(control).style.transform).toBe("translateX(0px)");
  });

  it("keeps the handle inside its way", () => {
    const { control } = renderSlide();

    fireEvent.pointerDown(control, { pointerId: 1, clientX: 20 });
    fireEvent.pointerMove(control, { pointerId: 1, clientX: 20 + 900 });
    expect(handle(control).style.transform).toBe(`translateX(${ROOM}px)`);
    fireEvent.pointerMove(control, { pointerId: 1, clientX: -500 });
    expect(handle(control).style.transform).toBe("translateX(0px)");
  });

  it("ignores another pointer during a move, and a cancelled move", () => {
    const { control, onConfirm } = renderSlide();

    fireEvent.pointerDown(control, { pointerId: 1, clientX: 20 });
    fireEvent.pointerDown(control, { pointerId: 2, clientX: 0 });
    fireEvent.pointerMove(control, { pointerId: 2, clientX: 300 });
    fireEvent.pointerUp(control, { pointerId: 2, clientX: 300 });
    expect(onConfirm).not.toHaveBeenCalled();
    expect(handle(control).style.transform).toBe("translateX(0px)");

    fireEvent.pointerMove(control, { pointerId: 1, clientX: 20 + ROOM });
    fireEvent.pointerCancel(control, { pointerId: 1 });
    fireEvent.pointerUp(control, { pointerId: 1, clientX: 20 + ROOM });
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("does not confirm when the control has no room for a move", () => {
    const { control, onConfirm } = renderSlide();
    Object.defineProperty(control, "clientWidth", { configurable: true, value: 0 });

    drag(control, 400);

    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("confirms from the keyboard without a move", async () => {
    const user = userEvent.setup();
    const { control, onConfirm } = renderSlide();

    control.focus();
    await user.keyboard("{Enter}");
    expect(onConfirm).toHaveBeenCalledTimes(1);
    await user.keyboard(" ");
    expect(onConfirm).toHaveBeenCalledTimes(2);
  });

  it("does nothing while it is disabled", async () => {
    const user = userEvent.setup();
    const { control, onConfirm } = renderSlide({ disabled: true });

    expect(control).toBeDisabled();
    expect(control).not.toHaveClass("bg-emerald-500");
    drag(control, ROOM);
    control.focus();
    await user.keyboard("{Enter}");
    fireEvent.click(control, { detail: 0 });

    expect(capture).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("sends nothing when the order stops being ready during the move", () => {
    const onConfirm = vi.fn();
    const slide = (disabled: boolean) => (
      <SlideToConfirm
        label="Buy Long"
        tone="bg-emerald-500"
        testId="slide"
        disabled={disabled}
        onConfirm={onConfirm}
      />
    );
    const view = render(slide(false));
    const control = screen.getByTestId("slide");
    Object.defineProperty(control, "clientWidth", { configurable: true, value: WIDTH });
    fireEvent.pointerDown(control, { pointerId: 1, clientX: 20 });
    fireEvent.pointerMove(control, { pointerId: 1, clientX: 20 + ROOM });

    // A new price starts a new review of the order.
    view.rerender(slide(true));
    expect(handle(control).style.transform).toBe("translateX(0px)");
    view.rerender(slide(false));
    fireEvent.pointerUp(control, { pointerId: 1, clientX: 20 + ROOM });

    expect(onConfirm).not.toHaveBeenCalled();
    // The next move confirms the order that the control names now.
    drag(control, ROOM);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("sends nothing when the control names another order at the end of the move", () => {
    const onConfirm = vi.fn();
    const slide = (label: string) => (
      <SlideToConfirm label={label} tone="bg-emerald-500" testId="slide" onConfirm={onConfirm} />
    );
    const view = render(slide("Buy 4,632 sats of Long"));
    const control = screen.getByTestId("slide");
    Object.defineProperty(control, "clientWidth", { configurable: true, value: WIDTH });
    fireEvent.pointerDown(control, { pointerId: 1, clientX: 20 });
    fireEvent.pointerMove(control, { pointerId: 1, clientX: 20 + ROOM });

    view.rerender(slide("Buy 4,840 sats of Long"));
    fireEvent.pointerUp(control, { pointerId: 1, clientX: 20 + ROOM });

    expect(onConfirm).not.toHaveBeenCalled();
    expect(handle(control).style.transform).toBe("translateX(0px)");
  });

  it("shows that it works while the order is sent", () => {
    const { control } = renderSlide({ busy: true, disabled: true, label: "Submitting order" });

    expect(control).toHaveTextContent("Submitting order");
    expect(control.querySelector(".animate-spin")).not.toBeNull();
    expect(control).toBeDisabled();
  });
});
