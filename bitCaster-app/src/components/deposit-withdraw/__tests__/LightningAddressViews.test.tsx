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
  it("offers Continue only for a Lightning address", () => {
    const onContinueAddress = vi.fn();
    const { rerender } = render(
      <PayLightning mints={[]} selectedMintId="" lightningInput="alice" lightningAddress={null} />,
    );
    expect(screen.queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();

    rerender(
      <PayLightning
        mints={[]}
        selectedMintId=""
        lightningInput="alice@pay.example"
        lightningAddress="alice@pay.example"
        onContinueAddress={onContinueAddress}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(onContinueAddress).toHaveBeenCalledOnce();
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
