import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { NumberPad } from "../NumberPad";

describe("NumberPad", () => {
  it("has the keys of a whole amount in the order of a phone", () => {
    render(<NumberPad value="" onChange={vi.fn()} />);

    const keys = within(screen.getByTestId("number-pad")).getAllByRole("button");
    expect(keys.map((key) => key.getAttribute("data-testid"))).toEqual(
      ["1", "2", "3", "4", "5", "6", "7", "8", "9", "00", "0", "back"].map(
        (key) => `number-pad-${key}`,
      ),
    );
    expect(keys.slice(0, 11).map((key) => key.textContent)).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
      "7",
      "8",
      "9",
      "00",
      "0",
    ]);
    expect(screen.queryByText(".")).toBeNull();
  });

  it("adds the digits of a key to the end of the value", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<NumberPad value="12" onChange={onChange} />);

    await user.click(screen.getByTestId("number-pad-7"));
    await user.click(screen.getByTestId("number-pad-00"));
    await user.click(screen.getByTestId("number-pad-0"));

    expect(onChange.mock.calls).toEqual([["127"], ["1200"], ["120"]]);
  });

  it("removes the last digit, and leaves an empty value empty", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const { rerender } = render(<NumberPad value="120" onChange={onChange} />);

    await user.click(screen.getByRole("button", { name: "Remove" }));
    rerender(<NumberPad value="" onChange={onChange} />);
    await user.click(screen.getByRole("button", { name: "Remove" }));

    expect(onChange.mock.calls).toEqual([["12"], [""]]);
  });

  it("names the remove key in Japanese", () => {
    render(
      <I18nextProvider i18n={i18n.cloneInstance({ lng: "ja" })}>
        <NumberPad value="" onChange={vi.fn()} />
      </I18nextProvider>,
    );

    expect(screen.getByTestId("number-pad-back")).toHaveAccessibleName("削除");
  });

  it("gives no key to a closed form", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<NumberPad value="1" onChange={onChange} disabled />);

    for (const key of within(screen.getByTestId("number-pad")).getAllByRole("button")) {
      expect(key).toBeDisabled();
      await user.click(key);
    }

    expect(onChange).not.toHaveBeenCalled();
  });

  it("does not submit a form around it", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn((event: React.FormEvent) => event.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <NumberPad value="" onChange={vi.fn()} />
      </form>,
    );

    await user.click(screen.getByTestId("number-pad-1"));

    expect(onSubmit).not.toHaveBeenCalled();
  });
});
