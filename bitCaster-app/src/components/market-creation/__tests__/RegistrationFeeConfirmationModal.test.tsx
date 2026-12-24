import { fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { RegistrationFeeConfirmationModal } from "../RegistrationFeeConfirmationModal";

function renderModal(
  props: Partial<Parameters<typeof RegistrationFeeConfirmationModal>[0]> = {},
  language = "en",
) {
  return render(
    <I18nextProvider i18n={language === "en" ? i18n : i18n.cloneInstance({ lng: language })}>
      <RegistrationFeeConfirmationModal
        feeSubunits={2_500}
        balanceSubunits={1_000}
        baseAsset="sat"
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
        {...props}
      />
    </I18nextProvider>,
  );
}

describe("RegistrationFeeConfirmationModal", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });

  it("states only that a fee is needed, the fee, and the balance", () => {
    renderModal();

    const dialog = screen.getByRole("dialog", { name: "Market creation needs a fee" });
    // The actual fee, not the balance deficit (1.5 sats).
    expect(within(dialog).getByRole("definition", { name: "Fee" })).toHaveTextContent("2.5 sats");
    expect(within(dialog).getByRole("definition", { name: "Balance" })).toHaveTextContent("1 sats");
    expect(dialog).toHaveTextContent(
      /^Market creation needs a feeFee2\.5 satsBalance1 satsCancelPay fee$/,
    );
  });

  it("states the fee and the balance in Japanese", () => {
    renderModal({}, "ja");

    const dialog = screen.getByRole("dialog", { name: "マーケットの作成には手数料が必要です" });
    expect(within(dialog).getByRole("definition", { name: "手数料" })).toHaveTextContent(
      "2.5 sats",
    );
    expect(within(dialog).getByRole("definition", { name: "残高" })).toHaveTextContent("1 sats");
  });

  it("routes native cancel to the owner without confirming the fee", () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    renderModal({ onCancel, onConfirm });

    fireEvent(
      screen.getByRole("dialog", { name: "Market creation needs a fee" }),
      new Event("cancel", { cancelable: true }),
    );

    expect(onCancel).toHaveBeenCalledOnce();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("dismisses only when its layout backdrop is clicked", () => {
    const onCancel = vi.fn();
    renderModal({ onCancel });

    fireEvent.click(screen.getByRole("heading", { name: "Market creation needs a fee" }));

    expect(onCancel).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("registration-fee-dialog-backdrop"));

    expect(onCancel).toHaveBeenCalledOnce();
  });
});
