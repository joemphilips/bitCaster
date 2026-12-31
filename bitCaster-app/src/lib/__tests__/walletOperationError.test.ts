import { describe, expect, it, vi } from "vitest";
import { MintOperationError, NetworkError } from "@cashu/cashu-ts";
import { TokenImportValidationError } from "@bitcaster/client-sdk/tokenImportValidation";
import { WalletOperationTooLargeError } from "@bitcaster/client-sdk/walletOperationSize";
import i18n from "@/i18n";
import {
  readClipboardText,
  walletOperationErrorMessage,
  WalletUserError,
} from "../walletOperationError";

const en = i18n.getFixedT("en");
const ja = i18n.getFixedT("ja");

describe("walletOperationErrorMessage", () => {
  it("translates the custody owner refusal without reporting an operation failure", () => {
    const refusal = new Error("custody scope is already owned");
    expect(walletOperationErrorMessage(refusal, en)).toContain("Another tab");
    expect(walletOperationErrorMessage(refusal, ja)).toContain("別のタブ");
  });

  it("never shows the raw text of an internal error", () => {
    const internal = new Error("Withdrawal balance is insufficient in the active V2 msat keyset");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(walletOperationErrorMessage(internal, en)).toBe(
      "We could not confirm that this finished. Check your balance before you try again.",
    );
  });

  it("translates a fixed wallet refusal in English and Japanese", () => {
    const error = new WalletUserError("wallet.withdrawalBalanceInsufficient");
    expect(walletOperationErrorMessage(error, en)).toBe(
      "The balance on this mint is too low for this amount and the mint fee. Use a smaller amount or deposit more.",
    );
    expect(walletOperationErrorMessage(error, ja)).toBe(
      "このミントの残高が、この金額とミント手数料に足りません。金額を減らすか、入金してください。",
    );
  });

  it("points a second token of the same mint to Show token and Reclaim", () => {
    const error = new WalletUserError("wallet.previousTokenPending");
    expect(walletOperationErrorMessage(error, en)).toBe(
      "An earlier token is not redeemed yet. Show or reclaim it before you send another.",
    );
    expect(walletOperationErrorMessage(error, ja)).toBe(
      "以前のトークンがまだ受け取られていません。表示または回収してから、新しいトークンを送ってください。",
    );
  });

  it("maps a token that cannot be decoded to the top-up decode message", () => {
    const error = new TokenImportValidationError("invalid_token", "cashu token decoding failed");
    expect(walletOperationErrorMessage(error, en)).toBe("Could not decode this Cashu token.");
  });

  it("tells the holder of a locked token what to ask for", () => {
    const error = new TokenImportValidationError("locked_token", "This token is locked.");
    expect(walletOperationErrorMessage(error, en)).toBe(
      "This token is locked. Ask the sender for a token without a lock.",
    );
    expect(walletOperationErrorMessage(error, ja)).toBe(
      "このトークンはロックされています。ロックのないトークンを送信者に依頼してください。",
    );
  });

  it("maps a spent token and another mint refusal without the mint detail", () => {
    expect(
      walletOperationErrorMessage(new MintOperationError(11001, "Token already spent"), en),
    ).toBe("This token was already redeemed.");
    expect(walletOperationErrorMessage(new MintOperationError(20001, "internal detail"), en)).toBe(
      "The mint refused this operation.",
    );
  });

  it("maps a transport failure to the mint-unavailable message", () => {
    expect(walletOperationErrorMessage(new NetworkError("fetch failed: ECONNRESET"), en)).toBe(
      "The mint did not respond. Try again.",
    );
  });

  it("keeps the translated too-many-proofs refusal", () => {
    const error = new WalletOperationTooLargeError("Use a smaller amount.");
    expect(walletOperationErrorMessage(error, en)).toBe("Use a smaller amount.");
  });

  // The save-time check refuses with the SDK text, for example for a long mint
  // origin that the earlier size check allowed.
  it("translates the save-time too-many-proofs refusal", () => {
    const error = new WalletOperationTooLargeError();
    expect(walletOperationErrorMessage(error, en)).toBe(
      "This operation needs too many of your proofs. Nothing was sent.",
    );
    expect(walletOperationErrorMessage(error, ja)).toBe(
      "この操作には多すぎるプルーフが必要です。何も送信していません。",
    );
  });
});

describe("readClipboardText", () => {
  it("turns a denied clipboard read into the translated paste-by-hand message", async () => {
    const readText = vi
      .fn()
      .mockRejectedValue(new DOMException("Read permission denied", "NotAllowedError"));
    vi.stubGlobal("navigator", { clipboard: { readText } });
    try {
      const error = await readClipboardText().catch((reason: unknown) => reason);
      expect(walletOperationErrorMessage(error, en)).toBe(
        "The browser blocked clipboard access. Paste into the field instead.",
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
