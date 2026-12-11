import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { MeltConfirmation } from "../MeltConfirmation";
import { PayLightning } from "../PayLightning";
import { PayLightningAmount } from "../PayLightningAmount";

beforeEach(async () => {
  await i18n.changeLanguage("en");
});

describe("PayLightning address entry", () => {
  it("offers Continue for typed text and disables it while a destination error shows", () => {
    const onContinueLightning = vi.fn();
    const { rerender } = render(<PayLightning mints={[]} selectedMintId="" lightningInput="  " />);
    expect(screen.queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();

    // The error of text that may be incomplete shows only after the user leaves or taps
    // Continue, so Continue stays available until then.
    rerender(
      <PayLightning
        mints={[]}
        selectedMintId=""
        lightningInput="alice@pay"
        onContinueLightning={onContinueLightning}
      />,
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(onContinueLightning).toHaveBeenCalledOnce();

    rerender(
      <PayLightning
        mints={[]}
        selectedMintId=""
        lightningInput="alice@pay"
        destinationError="This is not a valid Lightning address."
        onContinueLightning={onContinueLightning}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("This is not a valid Lightning address.");
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
  });

  it("shows one destination error next to the field before a limit error", () => {
    render(
      <PayLightning
        mints={[]}
        selectedMintId=""
        lightningInput="lntbs100n1..."
        destinationError="This invoice is for another Bitcoin network."
        invoiceError="This mint accepts 1 to 150,000 sats for each withdrawal. Withdraw in parts."
      />,
    );
    const alert = screen.getByRole("alert");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(alert).toHaveTextContent("This invoice is for another Bitcoin network.");
    const field = screen.getByPlaceholderText("Lightning address or invoice");
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(field).toHaveAttribute("aria-describedby", alert.id);
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
  });

  it("reports when the user leaves the field", () => {
    const onLightningInputBlur = vi.fn();
    render(
      <PayLightning
        mints={[]}
        selectedMintId=""
        lightningInput="alice@pay"
        onLightningInputBlur={onLightningInputBlur}
      />,
    );
    const field = screen.getByPlaceholderText("Lightning address or invoice");
    expect(field).toHaveAttribute("aria-invalid", "false");
    fireEvent.blur(field);
    expect(onLightningInputBlur).toHaveBeenCalledOnce();
  });
});

describe("PayLightningAmount", () => {
  it("shows the address and enables Continue for an accepted amount", () => {
    const onContinue = vi.fn();
    render(
      <PayLightningAmount
        mints={[]}
        selectedMintId=""
        address="alice@pay.example"
        amountSats={2_000}
        onContinue={onContinue}
      />,
    );
    expect(screen.getByTestId("lightning-address")).toHaveTextContent("alice@pay.example");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(onContinue).toHaveBeenCalledOnce();
  });

  it("shows the range error next to the amount and disables Continue", () => {
    const onContinue = vi.fn();
    render(
      <PayLightningAmount
        mints={[]}
        selectedMintId=""
        address="alice@pay.example"
        amountSats={2_000}
        amountError="Enter 10,000 to 20,000 sats."
        onContinue={onContinue}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Enter 10,000 to 20,000 sats.");
    const button = screen.getByRole("button", { name: "Continue" });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-describedby", "lightning-address-amount-error");
    fireEvent.click(button);
    expect(onContinue).not.toHaveBeenCalled();
  });
});

describe("MeltConfirmation pending payment", () => {
  it("states that the funds stay reserved and blocks a second payment", () => {
    const onConfirm = vi.fn();
    render(
      <MeltConfirmation
        amountSats={2_000}
        feeSats={2}
        invoice="alice@pay.example"
        isPaying={false}
        pending
        onConfirm={onConfirm}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "Payment in progress. The funds stay reserved until the mint confirms the result.",
    );
    const pay = screen.getByRole("button", { name: "Pay" });
    expect(pay).toBeDisabled();
    fireEvent.click(pay);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("shows no pending notice for a new payment", () => {
    render(<MeltConfirmation amountSats={2_000} feeSats={2} invoice="lnbc" isPaying={false} />);
    expect(screen.queryByTestId("melt-pending")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Pay" })).toBeEnabled();
  });
});
