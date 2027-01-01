import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MintOperationError, type MeltQuoteOnchainResponse } from "@cashu/cashu-ts";
import {
  DurableWalletMeltForeignQuoteError,
  DurableWalletMeltUnsettledError,
} from "@bitcaster/client-sdk/durableWalletMelt";
import type {
  MintPaymentLimits,
  MintPaymentSelection,
} from "@bitcaster/client-sdk/mintPaymentLimits";
import i18n from "@/i18n";
import { WalletInputFeeChangedError, WalletUserError } from "@/lib/walletOperationError";
import type { BrowserDurableWalletOnchainMeltResult } from "@/lib/browserDurableWalletMelt";
import type { OnchainDepositClock } from "@/hooks/useOnchainDeposit";
import {
  useOnchainWithdrawal,
  type OnchainWithdrawalController,
} from "@/hooks/useOnchainWithdrawal";
import { PayLightning } from "../PayLightning";
import { MeltConfirmation } from "../MeltConfirmation";
import { OnchainMeltConfirmation } from "../OnchainMeltConfirmation";

const limitReads = vi.hoisted(() => ({
  onchain: null as unknown,
  forget: [] as string[],
}));

vi.mock("@/lib/mintPaymentLimits", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/mintPaymentLimits")>()),
  readBrowserMintPaymentLimits: vi.fn(async (_mintUrl: string, selection: MintPaymentSelection) =>
    selection.method === "onchain" ? limitReads.onchain : null,
  ),
  forgetBrowserMintPaymentLimits: (mintUrl: string) => limitReads.forget.push(mintUrl),
}));

const { readBrowserMintPaymentLimits } = await import("@/lib/mintPaymentLimits");

const MINT = {
  id: "https://mint.example",
  name: "Mint A",
  url: "https://mint.example",
  balanceMsat: 0,
};
const START_MS = 1_800_000_000_000;
const POLL_MS = 30_000;
const LIMITS: MintPaymentLimits = { state: "enabled", minSat: 10_000, maxSat: 5_000_000 };
const ADDRESS = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
const OTHER_ADDRESS = "1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2";
const TXID = "ab".repeat(32);
const AMOUNT_MSAT = 20_000_000;

beforeEach(() => {
  limitReads.onchain = LIMITS;
  limitReads.forget = [];
  vi.mocked(readBrowserMintPaymentLimits).mockClear();
});

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage("en");
});

describe("on-chain withdrawal view", () => {
  it.each([null, { state: "disabled" }, { state: "unsupported" }] as const)(
    "is the Lightning view alone when the mint has no enabled on-chain withdrawal: %o",
    async (limits) => {
      const h = harness({ limits });
      await h.settle();

      expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent("Pay Lightning");
      expect(screen.queryByRole("tablist")).toBeNull();
      expect(readBrowserMintPaymentLimits).toHaveBeenCalledWith(MINT.url, {
        direction: "withdrawal",
        method: "onchain",
        unit: "msat",
      });
    },
  );

  it("checks the address as the user types", async () => {
    const h = harness();
    await h.selectOnchain();
    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent("Withdraw on-chain");
    expect(screen.queryByRole("tablist")).toBeNull();

    h.typeAddress("tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx");
    expect(h.addressError()).toBe("This address is for another Bitcoin network.");
    h.typeAddress("bc1zw508d6qejxtdg4y5r3zarvaryvaxxpcs");
    expect(h.addressError()).toBe("This address type is not supported.");
    h.typeAddress(`bitcoin:${ADDRESS}?req-x=1`);
    expect(h.addressError()).toBe(
      "This payment request needs a feature that the wallet does not support.",
    );

    for (const invalid of [
      "xyz",
      "bc1qi",
      "10",
      `bitcoin:${ADDRESS}?amount=x`,
      "bc1qkrhs6ar4upgx44ktsxul7c7patalwrztetfwgv2t706aq3ehum8qkvr4q",
    ]) {
      h.typeAddress(invalid);
      expect(h.addressError()).toBe("This is not a valid Bitcoin address.");
    }
    // A bad short checksum may still be a longer address in progress.
    for (const partial of [ADDRESS.slice(0, -1), ADDRESS.slice(0, -1) + "5"]) {
      h.typeAddress(partial);
      expect(h.addressError()).toBeNull();
      fireEvent.blur(h.addressField());
      expect(h.addressError()).toBe("This is not a valid Bitcoin address.");
      expect(h.addressField()).toHaveAttribute("aria-invalid", "true");
    }

    h.typeAddress(ADDRESS);
    expect(h.addressError()).toBeNull();
  });

  it("defers a typed BIP21 amount mismatch until blur and keeps Continue disabled", async () => {
    const h = harness();
    await h.selectOnchain();
    h.press("20001");
    const address = h.addressField();
    const partial = `bitcoin:${ADDRESS}?amount=0.0002000`;
    for (const uri of [partial + "1", partial + "%31"]) {
      for (let i = 1; i <= uri.length; i++) {
        fireEvent.change(address, { target: { value: uri.slice(0, i) } });
        expect(h.addressError()).toBeNull();
        expect(h.amountError()).toBeNull();
      }
      expect(h.continueButton()).toBeEnabled();
    }
    h.typeAddress(partial);
    expect(h.continueButton()).toBeDisabled();
    fireEvent.blur(h.addressField());
    expect(h.amountError()).toBe("The amount differs from the amount in the payment request.");
  });

  it("takes whole sats within the on-chain limits", async () => {
    const h = harness();
    await h.selectOnchain();
    h.typeAddress(ADDRESS);
    expect(screen.queryByRole("button", { name: "." })).toBeNull();

    h.press("5000");
    expect(h.amountError()).toBe("This mint accepts 10,000 to 5,000,000 sats for each withdrawal.");
    expect(h.continueButton()).toBeDisabled();

    h.press("0");
    expect(h.amountError()).toBeNull();
    expect(screen.getByText("50,000 sats")).toBeInTheDocument();
    expect(h.continueButton()).toBeEnabled();
  });

  it("fills the amount of a pasted BIP21 request and refuses another amount", async () => {
    const h = harness();
    await h.selectOnchain();
    h.clipboard(`bitcoin:${ADDRESS}?amount=0.0002`);

    fireEvent.click(screen.getByRole("button", { name: "Paste" }));
    await h.settle();

    expect(h.addressField()).toHaveValue(`bitcoin:${ADDRESS}?amount=0.0002`);
    expect(screen.getByText("20,000 sats")).toBeInTheDocument();
    expect(h.amountError()).toBeNull();

    h.press("0");
    expect(h.amountError()).toBe("The amount differs from the amount in the payment request.");
    expect(h.continueButton()).toBeDisabled();
  });

  it("shows the fee and the total before the withdrawal is stored", async () => {
    const h = harness();
    await h.enterWithdrawal();

    fireEvent.click(h.continueButton());
    await h.settle();
    expect(h.calls.quote).toEqual([
      { mintUrl: MINT.url, address: ADDRESS, amountMsat: AMOUNT_MSAT },
    ]);
    const quote = onchainQuote();
    await h.resolveQuote(quote);

    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent("Confirm Payment");
    expect(screen.getByTestId("onchain-melt-address")).toHaveTextContent(ADDRESS);
    expect(screen.getByText("20,000 sats")).toBeInTheDocument();
    expect(screen.getByText("up to 1,500 sats")).toBeInTheDocument();
    expect(screen.getByText("Mint fee").parentElement).toHaveTextContent("0.001 sats");
    expect(h.total()).toBe("up to 21,500.001 sats");
    const [amount, network, mint, total] = screen
      .getAllByText(/ sats$/)
      .map((row) => Number(row.textContent!.replace(/[^\d.]/g, "")));
    expect(amount + network + mint).toBeCloseTo(total, 3);
    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(h.calls.withdraw).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Pay" }));
    await h.settle();

    expect(h.calls.withdraw).toEqual([
      {
        mintUrl: MINT.url,
        quote,
        address: ADDRESS,
        amountMsat: AMOUNT_MSAT,
        feeIndex: 0,
        shownFeeReserveMsat: 1_500_000,
        shownInputFeeMsat: 1,
      },
    ]);
    expect(screen.getByRole("button", { name: "Paying..." })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Close" })).toBeDisabled();
  });

  it("offers a choice when the quote has more than one fee option", async () => {
    const h = harness();
    await h.enterWithdrawal();
    fireEvent.click(h.continueButton());
    await h.settle();
    const quote = onchainQuote({
      fee_options: [
        { fee_index: 0, fee_reserve: 1_500_000, estimated_blocks: 6 },
        { fee_index: 1, fee_reserve: 3_000_000, estimated_blocks: 1 },
      ],
    });
    await h.resolveQuote(quote);

    const choice = screen.getByRole("radiogroup", { name: "Network fee" });
    const [slow, fast] = within(choice).getAllByRole("radio");
    expect(slow).toBeChecked();
    expect(slow).toHaveAccessibleName("About 6 blocks up to 1,500 sats");
    expect(h.total()).toBe("up to 21,500.001 sats");

    fireEvent.click(fast!);
    expect(fast).toBeChecked();
    expect(screen.getByText("Mint fee").parentElement).toHaveTextContent("0.002 sats");
    expect(h.total()).toBe("up to 23,000.002 sats");

    fireEvent.click(screen.getByRole("button", { name: "Pay" }));
    await h.settle();
    expect(h.calls.withdraw).toEqual([
      expect.objectContaining({ feeIndex: 1, shownFeeReserveMsat: 3_000_000 }),
    ]);
  });

  it("shows a higher mint fee and pays after a new confirmation", async () => {
    const h = harness();
    await h.enterWithdrawal();
    fireEvent.click(h.continueButton());
    await h.settle();
    await h.resolveQuote(onchainQuote());
    fireEvent.click(screen.getByRole("button", { name: "Pay" }));
    await h.settle();
    await h.rejectWithdraw(new WalletInputFeeChangedError(11));

    expect(screen.getByRole("alert")).toHaveTextContent("The mint fee changed.");
    expect(screen.getByText("Mint fee").parentElement).toHaveTextContent("0.011 sats");
    expect(h.total()).toBe("up to 21,500.011 sats");

    fireEvent.click(screen.getByRole("button", { name: "Pay" }));
    await h.settle();
    expect(h.calls.withdraw.at(-1)).toMatchObject({ shownInputFeeMsat: 11 });
  });

  it("states that a stored withdrawal keeps its fee when the user picks another", async () => {
    const h = harness();
    await h.enterWithdrawal();
    fireEvent.click(h.continueButton());
    await h.settle();
    await h.resolveQuote(
      onchainQuote({
        fee_options: [
          { fee_index: 0, fee_reserve: 1_500_000, estimated_blocks: 6 },
          { fee_index: 1, fee_reserve: 3_000_000, estimated_blocks: 1 },
        ],
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Pay" }));
    await h.settle();
    await h.rejectWithdraw(new DurableWalletMeltForeignQuoteError("foreign answer"));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The mint answered for a different payment.",
    );

    fireEvent.click(within(screen.getByRole("radiogroup")).getAllByRole("radio")[1]!);
    fireEvent.click(screen.getByRole("button", { name: "Pay" }));
    await h.settle();
    await h.rejectWithdraw(new WalletUserError("deposit.onchainWithdrawal.feeChanged"));

    expect(h.calls.withdraw).toEqual([
      expect.objectContaining({ feeIndex: 0 }),
      expect.objectContaining({ feeIndex: 1 }),
    ]);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "This withdrawal already uses another network fee. Nothing new was sent. Select that fee to continue.",
    );
    expect(screen.getByRole("button", { name: "Pay" })).toBeEnabled();
  });

  it("shows a refused quote and no fee: the wallet uses no other fee rate", async () => {
    const h = harness();
    await h.enterWithdrawal();
    fireEvent.click(h.continueButton());
    await h.settle();

    await h.rejectQuote(new MintOperationError(20000, "fee estimate unavailable"));

    expect(screen.getByTestId("onchain-withdrawal-message")).toHaveTextContent(
      "The mint cannot send this withdrawal now. Nothing was sent. Try again later.",
    );
    expect(screen.queryByRole("button", { name: "Pay" })).toBeNull();
    expect(screen.queryByText(/up to/)).toBeNull();
    expect(h.calls.withdraw).toEqual([]);
  });

  it("refuses a quote for another withdrawal before any fee shows", async () => {
    const h = harness();
    await h.enterWithdrawal();
    fireEvent.click(h.continueButton());
    await h.settle();

    await h.resolveQuote(onchainQuote({ request: OTHER_ADDRESS }));

    expect(screen.getByTestId("onchain-withdrawal-message")).toHaveTextContent(
      "The mint answered for a different withdrawal. Nothing was sent.",
    );
    expect(screen.queryByRole("button", { name: "Pay" })).toBeNull();
    expect(h.calls.withdraw).toEqual([]);
  });

  it("shows a mint limit refusal of the quote at the amount and reads the limits again", async () => {
    const h = harness();
    await h.enterWithdrawal();
    fireEvent.click(h.continueButton());
    await h.settle();

    await h.rejectQuote(new MintOperationError(11006, "Amount out of range"));

    expect(limitReads.forget).toEqual([MINT.url]);
    expect(h.amountError()).toBe("This mint does not accept this withdrawal amount.");
    expect(h.continueButton()).toBeDisabled();
    expect(screen.queryByTestId("onchain-withdrawal-message")).toBeNull();
  });

  it("shows a pending withdrawal with its transaction and reads it every 30 seconds", async () => {
    const h = harness();
    await h.confirm();

    await h.resolveWithdraw({ state: "pending", outpoint: `${TXID}:1` });

    expect(screen.getByRole("heading", { name: "Payment pending" })).toBeVisible();
    expect(screen.getByTestId("onchain-melt-pending")).toHaveTextContent(
      "The wallet is checking the payment status.",
    );
    expect(screen.getByTestId("onchain-melt-transaction")).toHaveTextContent(TXID);
    expect(screen.queryByRole("button", { name: "Pay" })).toBeNull();

    await h.advance(POLL_MS - 1);
    expect(h.calls.check).toEqual([]);
    await h.advance(1);
    expect(h.calls.check).toEqual([{ mintUrl: MINT.url, quote: h.quote }]);
    await h.resolveCheck({ state: "pending", outpoint: null });
    expect(screen.getByTestId("onchain-melt-transaction")).toHaveTextContent(TXID);

    await h.advance(POLL_MS);
    expect(h.calls.check).toHaveLength(2);
    await h.rejectCheck(new Error("offline"));
    expect(screen.getByTestId("onchain-melt-pending")).toBeInTheDocument();

    await h.advance(POLL_MS);
    expect(h.calls.check).toHaveLength(3);
    await h.resolveCheck({ state: "paid", change: [] });
    expect(h.onPaid).toHaveBeenCalledWith(AMOUNT_MSAT);
  });

  it("shows a pending withdrawal without a transaction after an unanswered request", async () => {
    const h = harness();
    await h.confirm();

    await h.rejectWithdraw(new DurableWalletMeltUnsettledError("no answer"));

    expect(screen.getByTestId("onchain-melt-pending")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Payment pending" })).toBeVisible();
    expect(screen.queryByTestId("onchain-melt-transaction")).toBeNull();
    expect(screen.getByRole("button", { name: "Close" })).toBeEnabled();

    await h.advance(POLL_MS);
    await h.resolveCheck({ state: "pending", outpoint: `${TXID}:0` });
    expect(screen.getByTestId("onchain-melt-transaction")).toHaveTextContent(TXID);
  });

  it("states that a failed withdrawal leaves the funds in the wallet", async () => {
    const h = harness();
    await h.confirm();
    await h.resolveWithdraw({ state: "pending", outpoint: null });
    await h.advance(POLL_MS);

    await h.resolveCheck({ state: "unpaid", unpaidReason: "payment-failed" });

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Payment failed. The funds stay in your wallet.",
    );
    expect(screen.queryByTestId("onchain-melt-pending")).toBeNull();
    expect(screen.queryByRole("button", { name: "Pay" })).toBeNull();
    await h.advance(POLL_MS);
    expect(h.calls.check).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(h.addressField()).toHaveValue(ADDRESS);
    expect(screen.getByText("20,000 sats")).toBeInTheDocument();
  });

  it("finishes a paid withdrawal", async () => {
    const h = harness();
    await h.confirm();

    await h.resolveWithdraw({ state: "paid", change: [] });

    expect(h.onPaid).toHaveBeenCalledWith(AMOUNT_MSAT);
  });

  it("shows tab contention without retrying the payment", async () => {
    const h = harness();
    await h.confirm();
    await h.rejectWithdraw(new Error("custody scope is already owned"));
    expect(screen.getByRole("status")).toHaveTextContent("Another tab");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(h.calls.withdraw).toHaveLength(1);
  });

  it("keeps the confirmation and states the error when the withdrawal does not start", async () => {
    const h = harness();
    await h.confirm();

    await h.rejectWithdraw(new Error("browser wallet melt fee reserve differs from the shown fee"));

    expect(screen.getByRole("alert")).toHaveTextContent(
      "We could not confirm that this finished. Check your balance before you try again.",
    );
    expect(screen.getByRole("button", { name: "Pay" })).toBeEnabled();
  });
});

describe("Lightning withdrawal confirmation", () => {
  it("offers on-chain only when the caller gives the offer", () => {
    const onUseOnchain = vi.fn();
    const { rerender } = render(
      <MeltConfirmation amountSats={20_000} feeSats={20} invoice="lnbc1" isPaying={false} />,
    );
    expect(screen.queryByRole("button", { name: "Withdraw on-chain" })).toBeNull();

    rerender(
      <MeltConfirmation
        amountSats={20_000}
        feeSats={20}
        invoice="lnbc1"
        isPaying={false}
        onUseOnchain={onUseOnchain}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Withdraw on-chain" }));
    expect(onUseOnchain).toHaveBeenCalledOnce();
  });
});

interface Deferred<T> {
  resolve(value: T): void;
  reject(error: unknown): void;
}

function harness(input: { limits?: unknown } = {}) {
  if (input.limits !== undefined) limitReads.onchain = input.limits;
  const clock = manualClock(START_MS);
  const calls = {
    quote: [] as unknown[],
    withdraw: [] as unknown[],
    check: [] as unknown[],
  };
  const waiting = {
    quote: [] as Deferred<MeltQuoteOnchainResponse>[],
    withdraw: [] as Deferred<BrowserDurableWalletOnchainMeltResult>[],
    check: [] as Deferred<BrowserDurableWalletOnchainMeltResult>[],
  };
  const controller: OnchainWithdrawalController = {
    quote: (request) => {
      calls.quote.push(request);
      return deferred(waiting.quote).then((quote) => ({
        quote,
        inputFees: new Map(quote.fee_options.map(({ fee_index }) => [fee_index, fee_index + 1])),
      }));
    },
    withdraw: (request) => {
      calls.withdraw.push(request);
      return deferred(waiting.withdraw);
    },
    check: (request) => {
      calls.check.push(request);
      return deferred(waiting.check);
    },
  };
  const onPaid = vi.fn();
  let selectOnchain: () => void;
  function Harness() {
    const onchain = useOnchainWithdrawal({ mintUrl: MINT.url, onPaid, controller, clock });
    selectOnchain = () => onchain!.onMethodChange("onchain");
    if (onchain?.confirmation) {
      return <OnchainMeltConfirmation confirmation={onchain.confirmation} />;
    }
    return (
      <PayLightning mints={[MINT]} selectedMintId={MINT.id} lightningInput="" onchain={onchain} />
    );
  }
  render(<Harness />);
  const settle = () => act(async () => {});
  const take = <T,>(queue: Deferred<T>[]) => {
    const next = queue.shift();
    if (next === undefined) throw new Error("no call waits for an answer");
    return next;
  };
  const errorText = (testId: string) => screen.queryByTestId(testId)?.textContent ?? null;
  const h = {
    clock,
    calls,
    onPaid,
    settle,
    quote: onchainQuote(),
    advance: (ms: number) =>
      act(async () => {
        clock.advance(ms);
      }),
    selectOnchain: async () => {
      await settle();
      act(selectOnchain);
    },
    addressField: () => screen.getByRole("textbox", { name: "Bitcoin address" }),
    typeAddress: (value: string) => fireEvent.change(h.addressField(), { target: { value } }),
    addressError: () => errorText("onchain-address-error"),
    amountError: () => errorText("onchain-amount-error"),
    continueButton: () => screen.getByRole("button", { name: "Continue" }),
    total: () => screen.getByTestId("onchain-melt-total").textContent,
    press: (keys: string) => {
      for (const key of keys) fireEvent.click(screen.getByRole("button", { name: key }));
    },
    clipboard: (text: string) =>
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { readText: async () => text },
      }),
    enterWithdrawal: async () => {
      await h.selectOnchain();
      h.typeAddress(ADDRESS);
      h.press("20000");
    },
    confirm: async () => {
      await h.enterWithdrawal();
      fireEvent.click(h.continueButton());
      await h.settle();
      await h.resolveQuote(h.quote);
      fireEvent.click(screen.getByRole("button", { name: "Pay" }));
      await h.settle();
    },
    resolveQuote: (quote: MeltQuoteOnchainResponse) =>
      act(async () => take(waiting.quote).resolve(quote)),
    rejectQuote: (error: unknown) => act(async () => take(waiting.quote).reject(error)),
    resolveWithdraw: (result: BrowserDurableWalletOnchainMeltResult) =>
      act(async () => take(waiting.withdraw).resolve(result)),
    rejectWithdraw: (error: unknown) => act(async () => take(waiting.withdraw).reject(error)),
    resolveCheck: (result: BrowserDurableWalletOnchainMeltResult) =>
      act(async () => take(waiting.check).resolve(result)),
    rejectCheck: (error: unknown) => act(async () => take(waiting.check).reject(error)),
  };
  return h;
}

function onchainQuote(overrides: Partial<Record<string, unknown>> = {}): MeltQuoteOnchainResponse {
  return {
    quote: "melt-quote-1",
    amount: AMOUNT_MSAT,
    unit: "msat",
    state: "UNPAID",
    expiry: START_MS / 1_000 + 600,
    request: ADDRESS,
    fee_options: [{ fee_index: 0, fee_reserve: 1_500_000, estimated_blocks: 6 }],
    selected_fee_index: null,
    outpoint: null,
    ...overrides,
  } as unknown as MeltQuoteOnchainResponse;
}

function deferred<T>(queue: Deferred<T>[]): Promise<T> {
  return new Promise<T>((resolve, reject) => queue.push({ resolve, reject }));
}

/** A clock whose timers fire only when the test moves the time. */
function manualClock(startMs: number): OnchainDepositClock & { advance(ms: number): void } {
  let nowMs = startMs;
  let sequence = 0;
  const timers = new Map<number, { atMs: number; callback: () => void }>();
  return {
    now: () => nowMs,
    setTimeout: (callback, delayMs) => {
      sequence += 1;
      timers.set(sequence, { atMs: nowMs + delayMs, callback });
      return sequence;
    },
    clearTimeout: (handle) => {
      timers.delete(handle as number);
    },
    advance(ms) {
      const targetMs = nowMs + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.atMs <= targetMs)
          .sort(([, a], [, b]) => a.atMs - b.atMs)[0];
        if (due === undefined) break;
        timers.delete(due[0]);
        nowMs = due[1].atMs;
        due[1].callback();
      }
      nowMs = targetMs;
    },
  };
}
