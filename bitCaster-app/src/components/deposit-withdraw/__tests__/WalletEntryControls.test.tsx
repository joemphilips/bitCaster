import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { Numpad } from "../Numpad";
import { SendEcash } from "../SendEcash";
import { DepositEcash } from "../DepositEcash";

afterEach(cleanup);

describe("Numpad keyboard input", () => {
  it("types digits, the decimal point and Backspace, and ignores other keys", () => {
    const onPress = vi.fn();
    render(<Numpad onPress={onPress} />);
    for (const key of ["1", ".", "5", "Backspace", "a", "Enter"]) {
      fireEvent.keyDown(window, { key });
    }
    expect(onPress.mock.calls.map(([key]) => key)).toEqual(["1", ".", "5", "backspace"]);
  });

  it("pastes an amount with thousands separators digit by digit", () => {
    const onPress = vi.fn();
    render(<Numpad onPress={onPress} />);
    const paste = (text: string) => {
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.assign(event, { clipboardData: { getData: () => text } });
      window.dispatchEvent(event);
    };
    paste("1,000.5");
    paste("not an amount");
    expect(onPress.mock.calls.map(([key]) => key).join("")).toBe("1000.5");
  });

  it("leaves keys in a text field to the field", () => {
    const onPress = vi.fn();
    render(
      <>
        <input aria-label="other" />
        <Numpad onPress={onPress} />
      </>,
    );
    fireEvent.keyDown(screen.getByLabelText("other"), { key: "1" });
    expect(onPress).not.toHaveBeenCalled();
  });
});

describe("SendEcash", () => {
  it("disables Send while a send runs and translates its label", async () => {
    const { rerender } = render(
      <SendEcash mints={[]} selectedMintId="" amountSats={5} isLoading />,
    );
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    rerender(<SendEcash mints={[]} selectedMintId="" amountSats={5} />);
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();

    await i18n.changeLanguage("ja");
    try {
      rerender(<SendEcash mints={[]} selectedMintId="" amountSats={5} />);
      expect(screen.getByRole("button", { name: "送信" })).toBeInTheDocument();
    } finally {
      await i18n.changeLanguage("en");
    }
  });

  it("offers the unredeemed token and its reclaim next to the amount pad", () => {
    const onShowPendingToken = vi.fn();
    render(
      <SendEcash
        mints={[]}
        selectedMintId=""
        amountSats={0}
        hasPendingBearerReclaim
        pendingTokenAmountMsat={50_000}
        onShowPendingToken={onShowPendingToken}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Unredeemed token: 50 sats/ }));
    expect(onShowPendingToken).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "Reclaim" })).toBeInTheDocument();
  });
});

describe("DepositEcash", () => {
  it("receives a token pasted into the field by hand", () => {
    const onReceiveEcashText = vi.fn();
    render(<DepositEcash onReceiveEcashText={onReceiveEcashText} />);
    const receive = screen.getByRole("button", { name: "Receive" });
    expect(receive).toBeDisabled();

    fireEvent.change(screen.getByLabelText("Cashu ecash token"), {
      target: { value: "cashuBtoken" },
    });
    fireEvent.click(receive);

    expect(onReceiveEcashText).toHaveBeenCalledExactlyOnceWith("cashuBtoken");
  });
});
