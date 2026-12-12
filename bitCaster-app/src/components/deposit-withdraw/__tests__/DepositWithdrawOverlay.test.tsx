import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

let currentView = "chooser";
let successAmountMsat = 0;
let successBaseAsset: "sat" = "sat";
let meltIsPaying = false;
let error: string | null = null;
let onchainWithdrawal: unknown = null;

vi.mock("@/pages/useDepositWithdrawState", () => ({
  useDepositWithdrawState: (mode: "deposit" | "withdraw", onClose: () => void) => ({
    mode,
    onClose,
    currentView,
    meltQuote: { amount: 1_000, fee_reserve: 10, inputFeeMsat: 1 },
    meltIsPaying,
    successAmountMsat,
    successBaseAsset,
    onConfirmMelt: vi.fn(),
    error,
    mints: [],
    selectedMintId: "",
    amountSats: 0,
    amountLabel: "0 sats",
    selectedUnit: "sat",
    unitOptions: ["sat"],
    lightningInput: "",
    onchainWithdrawal,
  }),
}));

vi.mock("../DepositWithdraw", () => ({
  DepositWithdraw: ({ statusMessage }: { statusMessage?: ReactNode }) => (
    <div data-testid="deposit-entry-flow">
      {statusMessage}
      <div>deposit chooser</div>
    </div>
  ),
}));

import { DepositWithdrawOverlay } from "../DepositWithdrawOverlay";

describe("DepositWithdrawOverlay", () => {
  beforeEach(() => {
    currentView = "chooser";
    successAmountMsat = 0;
    successBaseAsset = "sat";
    meltIsPaying = false;
    error = null;
    onchainWithdrawal = null;
  });

  it("shows an msat melt quote, its maximum fee and estimated total as sats", () => {
    currentView = "melt-confirm";

    render(<DepositWithdrawOverlay mode="withdraw" onClose={vi.fn()} />);

    expect(screen.getByText("1 sats")).toBeInTheDocument();
    expect(screen.getByText("up to 0.01 sats")).toBeInTheDocument();
    expect(screen.getByText("Mint fee").parentElement).toHaveTextContent("0.001 sats");
    expect(screen.getByText("Estimated total")).toBeInTheDocument();
    expect(screen.getByText("up to 1.011 sats")).toBeInTheDocument();
  });

  it("renders a 1000 msat success amount as 1 sat", () => {
    currentView = "success";
    successAmountMsat = 1_000;

    render(<DepositWithdrawOverlay mode="withdraw" onClose={vi.fn()} />);

    expect(screen.getByRole("heading", { name: "Success!" })).toBeInTheDocument();
    expect(screen.getByText("1 sats")).toBeInTheDocument();
  });

  it("keeps the same msat-to-sats display for deposit success", () => {
    currentView = "success";
    successAmountMsat = 1_000;

    render(<DepositWithdrawOverlay mode="deposit" onClose={vi.fn()} />);

    expect(screen.getByText("1 sats")).toBeInTheDocument();
  });

  it("opens a deposit with no seed backup warning", () => {
    render(<DepositWithdrawOverlay mode="deposit" onClose={vi.fn()} />);

    expect(screen.getByText("deposit chooser")).toBeInTheDocument();
    expect(screen.queryByText(/back up/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Later" })).not.toBeInTheDocument();
  });

  it("passes deposit entry errors into the normal-flow message slot", () => {
    error = "The mint could not prepare a quote.";

    render(<DepositWithdrawOverlay mode="deposit" onClose={vi.fn()} />);

    const statusMessage = screen.getByTestId("deposit-status-message");
    expect(screen.getByTestId("deposit-entry-flow")).toContainElement(statusMessage);
    expect(statusMessage).not.toHaveClass("fixed");
  });

  it("routes native cancel through the deposit owner", () => {
    const onClose = vi.fn();
    render(<DepositWithdrawOverlay mode="deposit" onClose={onClose} />);

    fireEvent(
      screen.getByRole("dialog", { name: "Deposit" }),
      new Event("cancel", { cancelable: true }),
    );

    expect(onClose).toHaveBeenCalledOnce();
  });

  it("blocks native cancel while a melt payment is active", () => {
    currentView = "melt-confirm";
    meltIsPaying = true;
    const onClose = vi.fn();
    render(<DepositWithdrawOverlay mode="withdraw" onClose={onClose} />);

    fireEvent(
      screen.getByRole("dialog", { name: "Withdrawal" }),
      new Event("cancel", { cancelable: true }),
    );

    expect(onClose).not.toHaveBeenCalled();
  });

  it("shows the on-chain confirmation and blocks native cancel while it pays", () => {
    currentView = "pay-lightning";
    onchainWithdrawal = {
      paying: true,
      confirmation: {
        stage: "paying",
        address: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
        amountMsat: 20_000_000,
        feeOptions: [
          { feeIndex: 0, inputFeeMsat: 0, feeReserveMsat: 1_500_000, estimatedBlocks: 6 },
        ],
        feeIndex: 0,
        feeReserveMsat: 1_500_000,
        outpoint: null,
        message: null,
      },
    };
    const onClose = vi.fn();
    render(<DepositWithdrawOverlay mode="withdraw" onClose={onClose} />);

    expect(screen.getByRole("heading", { name: "Confirm Payment" })).toBeInTheDocument();
    expect(screen.getByTestId("onchain-melt-total")).toHaveTextContent("up to 21,500 sats");
    expect(screen.queryByText("Mint fee")).toBeNull();
    fireEvent(
      screen.getByRole("dialog", { name: "Withdrawal" }),
      new Event("cancel", { cancelable: true }),
    );
    expect(onClose).not.toHaveBeenCalled();
  });
});
