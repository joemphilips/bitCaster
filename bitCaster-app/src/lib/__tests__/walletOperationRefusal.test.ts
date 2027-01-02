import { expect, it } from "vitest";
import en from "@/i18n/locales/en.json";
import i18n from "@/i18n";
import { walletOperationErrorMessage } from "@/lib/walletOperationError";
import { localizedWalletOperationRefusal } from "@/lib/walletOperationRefusal";

it("names the mint fee when the balance covers the amount but not the fee", () => {
  const refusal = localizedWalletOperationRefusal(
    new Error("Not enough funds available to send"),
    "smaller-amount",
  );
  expect(walletOperationErrorMessage(refusal, (key) => i18n.t(key))).toBe(
    en.wallet.withdrawalBalanceInsufficient,
  );
});
