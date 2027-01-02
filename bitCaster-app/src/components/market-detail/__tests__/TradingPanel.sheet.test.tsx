import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState, type ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import { TradingPanel } from "../TradingPanel";
import { useOrderUnitStore } from "@/stores/orderUnit";
import type {
  CategoricalMarketDetail,
  FokOrderPreviewState,
  NumericMarketDetail,
  SellHoldingsState,
  TradeFeeFacts,
  TradeSelection,
  YesNoMarketDetail,
} from "@/types/market-detail";
import { makeYesNoMarket } from "./yesNoMarketFixture";

const { wallet } = vi.hoisted(() => ({ wallet: { msat: 0 } }));
// The wallet answers in msat.
vi.mock("@/stores/wallet", async (original) => ({
  ...(await original<typeof import("@/stores/wallet")>()),
  useBalance: () => wallet.msat,
}));
vi.mock("@/components/market-creation/DepositStep", () => ({
  DepositStep: () => <div data-testid="detail-deposit-step" />,
}));

type PanelProps = ComponentProps<typeof TradingPanel>;

const yesNoMarket: YesNoMarketDetail = makeYesNoMarket({
  outcomes: [
    { id: "Yes", label: "Yes", odds: 50 },
    { id: "No", label: "No", odds: 50 },
  ],
});

/** One share pays 1,000 sats. The index stands in the middle of 900 to 1,100. */
function numericMarket(overrides: Record<string, unknown> = {}): NumericMarketDetail {
  return {
    ...yesNoMarket,
    title: "BTC/USD 10x",
    divisibility: 1_000_000,
    type: "numeric" as const,
    facts: { feed: "usd1", slot: "n10", unit: "msats/USD", precision: 0 },
    loBound: 900_000,
    hiBound: 1_100_000,
    stepsPerSat: 1_000,
    index: 1_000_000,
    // msat for one share.
    quote: { hi: 508_000, lo: 250_000 },
    end: null,
    result: null,
    outcomes: ["HI", "LO"].map((label) => ({ id: label, label, odds: null })),
    ...overrides,
  } as unknown as NumericMarketDetail;
}

const categoricalMarket = {
  ...yesNoMarket,
  type: "categorical" as const,
  outcomes: [
    { id: "outcome-0", label: "Alice", odds: null },
    { id: "outcome-1", label: "Bob", odds: null },
    { id: "outcome-2", label: "Carol", odds: null },
  ],
  outcomePriceHistories: {},
  outcomeOrderBooks: {},
} as unknown as CategoricalMarketDetail;

function readyPreview(): FokOrderPreviewState {
  return {
    status: "ready",
    requestKey: "preview-request",
    response: {
      fullFillAvailable: true,
      reason: "fillable",
      previewRevision: "preview-revision",
      quotePaymentSubunits: 15_000,
      averagePrice: 300,
      worstPrice: 320,
      currentLatestTradePrice: 280,
      projectedFinalPrice: 310,
      priceDenominator: 1_000,
      subsidyMayHelp: false,
    },
    retryAfterSeconds: null,
    refresh: vi.fn(),
  };
}

const sats = { kind: "regular", unit: "msat" } as const;
/** The fees of an order: 15 sats. */
const fees: TradeFeeFacts = {
  settlementInputFeeSubunits: "10000",
  sourcePreparationFeeSubunits: "2000",
  consolidationFeeSubunits: "3000",
  settlementAsset: sats,
  sourcePreparationAsset: sats,
  consolidationAsset: sats,
  sourceMode: "wallet-send",
};

/** The engine reviewed the order: the payment bound of its shares, in msat. */
function reviewed(quotePaymentSubunits: number): FokOrderPreviewState {
  const preview = readyPreview();
  return { ...preview, response: { ...preview.response!, quotePaymentSubunits } };
}

/** The engine reviews each share at one price in msat. The fees of the order are 15 sats. */
const reviewAt = (price: number) => ({
  review: (shares: number) => (shares > 0 ? reviewed(shares * price) : null),
  tradeFeeFacts: fees,
  feeConsentCurrent: true,
});

function holdings(sets: Record<string, number>): SellHoldingsState {
  return {
    status: "ready",
    byOutcomeSetId: new Map(
      Object.entries(sets).map(([id, selectableSubunits]) => [
        id,
        { selectableSubunits, reservedSubunits: 0 },
      ]),
    ),
  };
}

type Page = {
  /** Each amount in shares that the form gave its owner. */
  amounts: number[];
  /** The shares that the owner holds now. */
  amount: number;
  /** The owner sets the amount, for example to zero after it sent the order. */
  setAmount: (shares: number) => void;
};

/**
 * The owner of the form, as the page is: it keeps the shares, the side and the tab,
 * and gives the form each change back.
 */
function Form({
  page,
  start = {},
  review,
  scoreFor,
  ...props
}: Partial<PanelProps> & {
  page: Page;
  /** The review of the engine for the shares of the form. */
  review?: (shares: number) => FokOrderPreviewState | null;
  /** The Score cost of the order. The page knows it only for an order with shares. */
  scoreFor?: (shares: number) => PanelProps["participationScore"];
  start?: { amount?: number; selection?: TradeSelection | null; side?: "Buy" | "Sell" };
}) {
  const [amount, setAmount] = useState(start.amount ?? 0);
  const [selection, setSelection] = useState<TradeSelection | null>(
    start.selection === undefined ? { side: "hi" } : start.selection,
  );
  const [side, setSide] = useState<"Buy" | "Sell">(start.side ?? "Buy");
  page.setAmount = setAmount;
  page.amount = amount;
  return (
    <TradingPanel
      sheet
      market={numericMarket()}
      tradeSelection={selection}
      tradeAmount={amount}
      tradePreview={review ? review(amount) : null}
      tradeSide={side}
      onAmountChange={(shares) => {
        page.amounts.push(shares);
        setAmount(shares);
      }}
      onTradeSelect={setSelection}
      onTradeSideChange={setSide}
      {...props}
      {...(scoreFor && { participationScore: scoreFor(amount) })}
    />
  );
}

function renderForm(props: Partial<ComponentProps<typeof Form>> = {}) {
  const page: Page = { amounts: [], amount: 0, setAmount: () => {} };
  const view = render(<Form page={page} {...props} />);
  return {
    page,
    /** The same form with other properties, for example a market with a new price. */
    update: (next: Partial<ComponentProps<typeof Form>>) =>
      view.rerender(<Form page={page} {...props} {...next} />),
  };
}

const press = (...keys: string[]) => {
  for (const key of keys) fireEvent.click(screen.getByTestId(`number-pad-${key}`));
};
const spendInput = () => screen.getByTestId("trade-spend-input") as HTMLInputElement;
const sharesInput = () => screen.getByTestId("trade-amount-input") as HTMLInputElement;
const confirm = () => screen.getByTestId("trade-confirm");

/** A touch screen: the first pointer is coarse. The window is as narrow as a phone. */
function touchScreen() {
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query) =>
      ({
        matches: query === "(pointer: coarse)",
        media: query,
        addEventListener() {},
        removeEventListener() {},
      }) as unknown as MediaQueryList,
  );
}

beforeEach(() => {
  wallet.msat = 0;
  // The person chose to count shares. The purchase in sats has its own tests below.
  useOrderUnitStore.setState({ unit: "shares" });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("TradingPanel as the order sheet of a phone: a Futures purchase", () => {
  it("shows the market, its mark, the index and the choice of Buy or Sell at the top", () => {
    renderForm({ sheetIcon: <span data-testid="asset-icon" /> });

    const heading = screen.getByRole("heading", { level: 3 });
    expect(heading).toHaveTextContent("BTC/USD 10x");
    expect(screen.queryByRole("heading", { name: "Trade" })).not.toBeInTheDocument();
    const top = heading.parentElement!.parentElement!;
    expect(top).toContainElement(screen.getByTestId("asset-icon"));
    expect(top).toHaveTextContent("1,000.00");
    const tabs = within(screen.getByRole("tablist", { name: "Trade" })).getAllByRole("tab");
    expect(tabs.map((tab) => [tab.textContent, tab.getAttribute("aria-selected")])).toEqual([
      ["Buy", "true"],
      ["Sell", "false"],
    ]);
  });

  it("shows each side on one line, with its name and its leverage", () => {
    renderForm();

    // 1% of the index is 5% of the range. A price of 508 of 1,000 sats gives 5 / 0.508.
    const long = screen.getByTestId("trade-outcome-hi");
    const short = screen.getByTestId("trade-outcome-lo");
    expect(long).toHaveTextContent("Long");
    expect(long).toHaveTextContent("9.84x");
    expect(short).toHaveTextContent("Short");
    expect(short).toHaveTextContent("20.00x");
    expect(long).toHaveAttribute("aria-pressed", "true");
    expect(short).toHaveAttribute("aria-pressed", "false");
    // The price of one share has no line of its own.
    expect(within(long).getByText("508").closest(".hidden")).not.toBeNull();
    expect(within(short).getByText("250").closest(".hidden")).not.toBeNull();
  });

  it("states the amount in sats in a field that keeps the phone's keyboard closed", () => {
    renderForm();

    const input = screen.getByRole("textbox", { name: "Amount" });
    expect(input).toBe(spendInput());
    expect(input).toHaveAttribute("type", "text");
    expect(input).toHaveAttribute("inputmode", "none");
    expect(input).toHaveValue("");
    expect(input).toHaveAttribute("placeholder", "0");
    expect(screen.getByTestId("number-pad")).toBeInTheDocument();
    // The sheet counts no shares and has no quick amounts.
    expect(screen.queryByTestId("trade-amount-input")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "+1,000" })).not.toBeInTheDocument();
    expect(confirm()).toHaveTextContent("Enter an amount");
    expect(confirm()).toBeDisabled();
  });

  it("orders the whole shares that the sats of the keypad buy", () => {
    const { page } = renderForm();

    press("5");
    expect(spendInput()).toHaveValue("5");
    press("0", "0");
    expect(spendInput()).toHaveValue("500");
    // One share costs 508 sats, and 513 at most: 500 sats buy none.
    expect(page.amounts).toEqual([]);

    press("0");
    expect(spendInput()).toHaveValue("5,000");
    // floor(5,000 / 513) shares.
    expect(page.amount).toBe(9);

    press("00");
    expect(spendInput()).toHaveValue("500,000");
    expect(page.amount).toBe(974);

    press("back", "back", "back");
    expect(spendInput()).toHaveValue("500");
    expect(page.amount).toBe(0);

    press("back", "back", "back");
    expect(spendInput()).toHaveValue("");
    expect(page.amount).toBe(0);
    // One more on an empty amount changes nothing.
    press("back");
    expect(spendInput()).toHaveValue("");
  });

  it("starts no amount with a zero and stops at nine digits", () => {
    const { page } = renderForm();

    press("0");
    expect(spendInput()).toHaveValue("");
    press("00");
    expect(spendInput()).toHaveValue("");
    expect(page.amounts).toEqual([]);

    press("1", "2", "3", "4", "5", "6", "7", "8", "9");
    expect(spendInput()).toHaveValue("123,456,789");
    const shares = Math.floor(123_456_789_000 / 513_000);
    expect(page.amount).toBe(shares);

    press("1");
    press("00");
    expect(spendInput()).toHaveValue("123,456,789");
    expect(page.amount).toBe(shares);
  });

  it("answers each key at the amount: a pop, and a shake for a key that changes nothing", () => {
    const animate = vi.fn();
    const original = Element.prototype.animate;
    Element.prototype.animate = animate as unknown as Element["animate"];
    onTestFinished(() => {
      Element.prototype.animate = original;
    });
    renderForm();
    const moved = () =>
      animate.mock.calls.map(([frames]) => (frames as Keyframe[]).length).map((n) => n === 3);

    // A zero at the start and a removal of nothing change nothing.
    press("0", "back");
    expect(moved()).toEqual([false, false]);
    expect(animate.mock.contexts.every((node) => node === spendInput().closest("label"))).toBe(
      true,
    );

    press("1", "2", "3", "4", "5", "6", "7", "8", "9");
    expect(moved().slice(2)).toEqual(Array(9).fill(true));

    // The tenth digit is not taken.
    press("1");
    expect(moved().at(-1)).toBe(false);
    press("back");
    expect(moved().at(-1)).toBe(true);
    expect(spendInput()).toHaveValue("12,345,678");
  });

  it("takes typed and pasted text as whole sats", () => {
    const { page } = renderForm();

    fireEvent.change(spendInput(), { target: { value: "2,565" } });
    expect(spendInput()).toHaveValue("2,565");
    // 2,565 sats are five shares at the price limit of 513 sats exactly.
    expect(page.amount).toBe(5);

    fireEvent.change(spendInput(), { target: { value: "2,564" } });
    expect(page.amount).toBe(4);

    fireEvent.change(spendInput(), { target: { value: " 0010,016 " } });
    expect(spendInput()).toHaveValue("10,016");
    expect(page.amount).toBe(19);

    fireEvent.change(spendInput(), { target: { value: "" } });
    expect(spendInput()).toHaveValue("");
    expect(page.amount).toBe(0);
  });

  it("takes one key in the grouped amount", () => {
    renderForm();
    press("5", "1", "3", "0");
    expect(spendInput()).toHaveValue("5,130");

    // A digit at the end of "5,130", and a removal in "51,301".
    fireEvent.change(spendInput(), { target: { value: "5,1301" } });
    expect(spendInput()).toHaveValue("51,301");
    fireEvent.change(spendInput(), { target: { value: "51,31" } });
    expect(spendInput()).toHaveValue("5,131");
  });

  it("does not read 10.50 as 1,050 sats in a browser that groups digits with a point", () => {
    const format = Number.prototype.toLocaleString;
    vi.spyOn(Number.prototype, "toLocaleString").mockImplementation(function (
      this: number,
      _locales?: unknown,
      options?: Intl.NumberFormatOptions,
    ) {
      return format.call(this, "de-DE", options);
    });
    const { page } = renderForm();
    press("5", "1", "3", "0");
    expect(spendInput()).toHaveValue("5.130");

    fireEvent.change(spendInput(), { target: { value: "10.50" } });

    expect(spendInput()).toHaveValue("5.130");
    expect(page.amounts).toEqual([1, 10]);

    // A point before three digits groups them.
    fireEvent.change(spendInput(), { target: { value: "1.050" } });
    expect(spendInput()).toHaveValue("1.050");
  });

  it.each([
    "10.50",
    "10,50",
    ",500",
    "1,0000",
    "1,000,000,000",
    "0123456789",
    "12 sats",
    "-5",
    "1e3",
  ])("keeps the stated sats when the text %s is no whole number of the field", (text) => {
    const { page } = renderForm();
    press("5", "1", "3", "0");
    expect(page.amounts).toEqual([1, 10]);

    fireEvent.change(spendInput(), { target: { value: text } });

    // "10.50" is not 1,050 sats, and ten digits are not the first nine.
    expect(spendInput()).toHaveValue("5,130");
    expect(page.amounts).toEqual([1, 10]);
  });

  it("says the smallest order while the sats buy no whole share", () => {
    const { update } = renderForm();
    expect(screen.queryByTestId("trade-spend-minimum")).not.toBeInTheDocument();

    press("5", "1", "2");
    // The order may pay the price limit: 5 sats above the price of 508 sats.
    expect(screen.getByTestId("trade-spend-minimum")).toHaveTextContent(
      "The smallest order is 513 sats.",
    );
    expect(confirm()).toHaveTextContent("Enter an amount");
    expect(confirm()).toBeDisabled();

    // A price with a part of a sat needs the next whole sat.
    update({ market: numericMarket({ quote: { hi: 508_001, lo: 250_000 } }) });
    expect(screen.getByTestId("trade-spend-minimum")).toHaveTextContent(
      "The smallest order is 514 sats.",
    );

    update({});
    press("back", "3");
    expect(spendInput()).toHaveValue("513");
    expect(screen.queryByTestId("trade-spend-minimum")).not.toBeInTheDocument();
  });

  it("has no smallest order to name while the side has no price", () => {
    const { page } = renderForm({ market: numericMarket({ quote: { hi: null, lo: null } }) });

    press("5", "0", "0", "0");

    expect(spendInput()).toHaveValue("5,000");
    expect(page.amounts).toEqual([]);
    expect(screen.queryByTestId("trade-spend-minimum")).not.toBeInTheDocument();
  });

  it.each([
    [509_000, 9],
    [555_556, 8],
    [600_000, 8],
    [714_286, 6],
    [999_000, 5],
    [1_000_000, 5],
  ])(
    "lowers the shares when the price rises to %i msat, and never pays more than the stated sats",
    (price, shares) => {
      const { page, update } = renderForm();
      press("5", "0", "0", "0");
      expect(page.amount).toBe(9);

      update({ market: numericMarket({ quote: { hi: price, lo: 250_000 } }) });

      expect(page.amount).toBe(shares);
      // The order may pay 5 sats above the price for each share, and less than one share's payout.
      const limit = Math.min(price + 5_000, 999_999);
      expect(Math.ceil((page.amount * limit) / 1_000)).toBeLessThanOrEqual(5_000);
      // One share more could cost more than the stated sats.
      expect(Math.ceil(((shares + 1) * limit) / 1_000)).toBeGreaterThan(5_000);
      // The stated amount stays as the person wrote it.
      expect(spendInput()).toHaveValue("5,000");
    },
  );

  it("names the reviewed payment on the button, which is at most the stated sats", () => {
    const { update } = renderForm(reviewAt(513_000));
    press("5", "0", "0", "0");
    // 9 shares at the price limit of 513 sats, and the fees.
    expect(confirm()).toHaveTextContent("Buy 4,632 sats of Long");
    expect(confirm()).toBeEnabled();

    update({
      market: numericMarket({ quote: { hi: 600_000, lo: 250_000 } }),
      ...reviewAt(605_000),
    });

    // 8 shares at 605 sats, and the fees.
    expect(confirm()).toHaveTextContent("Buy 4,855 sats of Long");
    expect(confirm()).toBeEnabled();
  });

  it("cannot confirm before the review of the order", () => {
    const onTradeConfirm = vi.fn();
    renderForm({ onTradeConfirm });
    press("5", "0", "0", "0");

    expect(confirm()).toBeDisabled();
    fireEvent.click(confirm());
    expect(onTradeConfirm).not.toHaveBeenCalled();
  });

  it("cannot confirm a review that asks for more than the stated sats", () => {
    const onAmountChange = vi.fn();
    const onTradeConfirm = vi.fn();
    // The owner keeps ten shares, whatever the form asks for.
    render(
      <TradingPanel
        sheet
        market={numericMarket()}
        tradeSelection={{ side: "hi" }}
        tradeAmount={10}
        tradePreview={reviewed(10 * 513_000)}
        tradeFeeFacts={fees}
        feeConsentCurrent
        tradeSide="Buy"
        onAmountChange={onAmountChange}
        onTradeConfirm={onTradeConfirm}
      />,
    );
    // 5,130 sats are ten shares at the price limit. The fees of 15 sats come on top.
    press("back", "back", "back", "back", "5", "1", "3", "0");

    expect(spendInput()).toHaveValue("5,130");
    expect(onAmountChange).toHaveBeenLastCalledWith(9);
    expect(confirm()).toBeDisabled();
    expect(confirm()).not.toHaveTextContent("5,145");
    fireEvent.click(confirm());
    expect(onTradeConfirm).not.toHaveBeenCalled();
  });

  it("counts the shares again from the same sats when the side changes", () => {
    const { page } = renderForm();
    press("5", "0", "0", "0");
    expect(page.amount).toBe(9);

    fireEvent.click(screen.getByTestId("trade-outcome-lo"));

    // Short costs 250 sats, and 255 at most.
    expect(page.amount).toBe(19);
    expect(spendInput()).toHaveValue("5,000");

    fireEvent.click(screen.getByTestId("trade-outcome-hi"));

    expect(page.amount).toBe(9);
    expect(spendInput()).toHaveValue("5,000");
  });

  it("keeps sats that buy no share of the new side, and orders them on a cheaper side", () => {
    const { page } = renderForm();
    press("3", "0", "0");
    expect(page.amount).toBe(0);
    expect(screen.getByTestId("trade-spend-minimum")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("trade-outcome-lo"));

    expect(page.amount).toBe(1);
    expect(spendInput()).toHaveValue("300");
    expect(screen.queryByTestId("trade-spend-minimum")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("trade-outcome-hi"));

    expect(page.amount).toBe(0);
    expect(spendInput()).toHaveValue("300");
    expect(screen.getByTestId("trade-spend-minimum")).toHaveTextContent(
      "The smallest order is 513 sats.",
    );
  });

  it("holds the sats of another market's form until the first price, then sets the shares", () => {
    const { page, update } = renderForm({
      initialSpend: 2_500,
      market: numericMarket({ quote: { hi: null, lo: null } }),
    });

    expect(spendInput()).toHaveValue("2,500");
    expect(page.amounts).toEqual([]);

    update({ market: numericMarket() });

    // floor(2,500 / 508) shares.
    expect(page.amounts).toEqual([4]);
    expect(spendInput()).toHaveValue("2,500");
    expect(screen.getByTestId("trade-position")).toHaveTextContent("9.84x");
  });

  it("sets the shares of another market's form at once when the price is there", () => {
    const { page } = renderForm({ initialSpend: 2_500, start: { selection: { side: "lo" } } });

    expect(spendInput()).toHaveValue("2,500");
    // floor(2,500 / 255) shares of Short.
    expect(page.amounts).toEqual([9]);
  });

  it("keeps the sats of another market's form when they buy no share here", () => {
    const { page } = renderForm({ initialSpend: 400 });

    expect(page.amounts).toEqual([]);
    expect(spendInput()).toHaveValue("400");
    expect(screen.getByTestId("trade-spend-minimum")).toBeInTheDocument();
  });

  it("clears the stated sats after its owner set the shares to zero", () => {
    const { page } = renderForm();
    press("5", "0", "0", "0");
    expect(spendInput()).toHaveValue("5,000");

    // The order was sent.
    act(() => page.setAmount(0));

    expect(spendInput()).toHaveValue("");
    expect(confirm()).toHaveTextContent("Enter an amount");
    expect(screen.queryByTestId("trade-spend-minimum")).not.toBeInTheDocument();

    // The next amount starts new.
    press("7");
    expect(spendInput()).toHaveValue("7");
  });

  it("orders sats below one share when a lower price makes them enough", () => {
    const { page, update } = renderForm();
    press("5", "0", "0");
    expect(screen.getByTestId("trade-spend-minimum")).toBeInTheDocument();

    update({ market: numericMarket({ quote: { hi: 495_000, lo: 250_000 } }) });

    expect(spendInput()).toHaveValue("500");
    expect(page.amount).toBe(1);
    expect(screen.queryByTestId("trade-spend-minimum")).not.toBeInTheDocument();
  });

  it("keeps the stated sats when the price rises above them and comes back", () => {
    const { page, update } = renderForm();
    press("5", "1", "5");
    expect(page.amount).toBe(1);

    update({ market: numericMarket({ quote: { hi: 512_000, lo: 250_000 } }) });
    expect(page.amount).toBe(0);
    expect(spendInput()).toHaveValue("515");

    update({ market: numericMarket({ quote: { hi: 509_000, lo: 250_000 } }) });

    expect(spendInput()).toHaveValue("515");
    expect(page.amount).toBe(1);
  });

  it("keeps the shares of an order on its way when the price rises", () => {
    const { page, update } = renderForm();
    press("5", "1", "3", "0");
    expect(page.amount).toBe(10);
    const higher = numericMarket({ quote: { hi: 600_000, lo: 250_000 } });

    update({ isTradeSubmitting: true, market: higher });

    // The order went with ten shares.
    expect(page.amount).toBe(10);
    expect(page.amounts).toEqual([1, 10]);

    // An order that did not go counts again: 5,130 sats buy eight shares at 605 sats.
    update({ market: higher });
    expect(page.amount).toBe(8);
  });

  it("adds no share by itself when the price falls", () => {
    const { page, update } = renderForm();
    press("5", "0", "0", "0");
    expect(page.amount).toBe(9);

    update({ market: numericMarket({ quote: { hi: 400_000, lo: 250_000 } }) });

    // 5,000 sats would buy 12 shares now. The person changes the amount for that.
    expect(page.amount).toBe(9);
    press("back", "0");
    expect(page.amount).toBe(12);
  });

  it("keeps the shares while the price is missing for a moment", () => {
    const { page, update } = renderForm({ tradePreview: readyPreview(), feeConsentCurrent: true });
    press("5", "0", "0", "0");
    expect(page.amount).toBe(9);

    update({ market: numericMarket({ index: null, quote: { hi: null, lo: null } }) });

    expect(page.amount).toBe(9);
    expect(spendInput()).toHaveValue("5,000");
    expect(confirm()).toHaveTextContent("Price unavailable");
    expect(confirm()).toBeDisabled();

    update({ market: numericMarket({ quote: { hi: 600_000, lo: 250_000 } }) });

    expect(spendInput()).toHaveValue("5,000");
    expect(page.amount).toBe(8);
  });

  it("gives up shares until the payment with its fees is at most the stated sats", () => {
    const { page } = renderForm({
      // Each share may pay its price limit of 513 sats.
      review: (shares) => (shares > 0 ? reviewed(shares * 513_000) : null),
      tradeFeeFacts: fees,
      feeConsentCurrent: true,
    });

    // 5,130 sats are ten shares at the price limit. The fees of 15 sats come on top.
    press("5", "1", "3", "0");

    expect(page.amount).toBe(9);
    expect(spendInput()).toHaveValue("5,130");
    // 9 × 513 sats and the fees.
    expect(confirm()).toHaveTextContent("Buy 4,632 sats of Long");
    expect(confirm()).toBeEnabled();
  });

  it("names the smallest order with its fees after the review of one share", () => {
    const { page } = renderForm({
      review: (shares) => (shares > 0 ? reviewed(shares * 513_000) : null),
      tradeFeeFacts: fees,
      feeConsentCurrent: true,
    });

    press("5", "1", "3");

    // One share and its fees cost 528 sats.
    expect(page.amount).toBe(0);
    expect(spendInput()).toHaveValue("513");
    expect(screen.getByTestId("trade-spend-minimum")).toHaveTextContent(
      "The smallest order is 528 sats.",
    );

    press("back", "back", "2", "8");

    expect(page.amount).toBe(1);
    expect(screen.queryByTestId("trade-spend-minimum")).not.toBeInTheDocument();
    expect(confirm()).toHaveTextContent("Buy 528 sats of Long");
  });

  it("takes the smallest order from the review of one share, also below the page's limit", () => {
    // The page shows 508 sats, so its price limit is 513 sats. The engine reviews one share
    // at 510 sats: with the fees of 15 sats the order pays 525 sats at most.
    const { page } = renderForm(reviewAt(510_000));
    press("5", "1", "3");

    expect(page.amount).toBe(0);
    expect(screen.getByTestId("trade-spend-minimum")).toHaveTextContent(
      "The smallest order is 525 sats.",
    );

    press("back", "back", "2", "5");

    expect(page.amount).toBe(1);
    expect(screen.queryByTestId("trade-spend-minimum")).not.toBeInTheDocument();
    expect(confirm()).toBeEnabled();
    expect(confirm()).toHaveTextContent("Buy 525 sats of Long");
  });

  it("asks for no second review of one share that costs more than the stated sats", () => {
    // The engine is 3 sats ahead of the price on the page: one share may pay 516 sats.
    const { page } = renderForm(reviewAt(516_000));

    press("5", "2", "8");

    // One review of one share, and no other.
    expect(page.amounts).toEqual([1, 0]);
    expect(screen.getByTestId("trade-spend-minimum")).toHaveTextContent(
      "The smallest order is 531 sats.",
    );

    press("back", "back", "3", "1");

    expect(page.amount).toBe(1);
    expect(confirm()).toHaveTextContent("Buy 531 sats of Long");
    expect(confirm()).toBeEnabled();
  });

  it("asks for one review when a Score purchase puts one share above the stated sats", () => {
    // One share may pay 513 sats, without fees. The order also buys Score for 10 sats.
    // The page knows this purchase only while the order has shares.
    const { page } = renderForm({
      ...reviewAt(513_000),
      tradeFeeFacts: {
        ...fees,
        settlementInputFeeSubunits: "0",
        sourcePreparationFeeSubunits: "0",
        consolidationFeeSubunits: "0",
      },
      scoreFor: (shares) => (shares > 0 ? { chargeScore: 10, purchaseScore: 10 } : null),
    });

    press("5", "1", "5");

    // 515 sats are below the 523 sats of one share. One review says so, and no other follows.
    expect(page.amounts).toEqual([1, 0]);
    expect(screen.getByTestId("trade-spend-minimum")).toHaveTextContent(
      "The smallest order is 523 sats.",
    );

    press("back", "back", "2", "3");

    expect(page.amount).toBe(1);
    expect(confirm()).toHaveTextContent("Buy 523 sats of Long");
    expect(confirm()).toBeEnabled();
  });

  it("asks for one share again after the price on the page changed", () => {
    const { page, update } = renderForm(reviewAt(516_000));
    press("5", "2", "8");
    expect(page.amounts).toEqual([1, 0]);

    update({
      market: numericMarket({ quote: { hi: 500_000, lo: 250_000 } }),
      ...reviewAt(505_000),
    });

    // 505 sats and the fees of 15 sats are below the stated 528 sats.
    expect(page.amount).toBe(1);
    expect(confirm()).toHaveTextContent("Buy 520 sats of Long");
  });

  it("reviews one share before it says that high fees leave no order", () => {
    const { page } = renderForm({
      ...reviewAt(513_000),
      // The fees of an order: 1,205 sats.
      tradeFeeFacts: { ...fees, settlementInputFeeSubunits: "1200000" },
    });

    press("1", "5", "5", "4");

    // Three shares at the price limit, then one share, then none.
    expect(page.amounts).toEqual([3, 1, 0]);
    expect(screen.getByTestId("trade-spend-minimum")).toHaveTextContent(
      "The smallest order is 1,718 sats.",
    );

    press("0");

    // 27 shares at 513 sats and the fees are 15,056 sats.
    expect(page.amount).toBe(27);
    expect(confirm()).toHaveTextContent("Buy 15,056 sats of Long");
  });

  it("forgets the fees of one share after the order was sent", () => {
    const { page, update } = renderForm(reviewAt(513_000));
    press("5", "1", "3");
    expect(screen.getByTestId("trade-spend-minimum")).toHaveTextContent("528");
    press("back", "back", "2", "8");
    expect(page.amount).toBe(1);

    // The order was sent. The next order has no fees.
    act(() => page.setAmount(0));
    update({
      ...reviewAt(513_000),
      tradeFeeFacts: {
        ...fees,
        settlementInputFeeSubunits: "0",
        sourcePreparationFeeSubunits: "0",
        consolidationFeeSubunits: "0",
      },
    });
    press("5", "1", "3");

    expect(page.amount).toBe(1);
    expect(confirm()).toHaveTextContent("Buy 513 sats of Long");
  });

  it("lets a repeated order take the place of a typed amount, with all its shares", () => {
    const { page, update } = renderForm(reviewAt(513_000));
    press("1", "0", "0", "0");
    expect(page.amount).toBe(1);

    // A repeated order of three shares.
    act(() => page.setAmount(3));

    expect(page.amount).toBe(3);
    expect(spendInput()).toHaveValue("1,554");

    // A higher price takes no share from it. The amount follows.
    update({
      market: numericMarket({ quote: { hi: 600_000, lo: 250_000 } }),
      ...reviewAt(605_000),
    });

    expect(page.amount).toBe(3);
    expect(spendInput()).toHaveValue("1,830");
    expect(confirm()).toHaveTextContent("Buy 1,830 sats of Long");
    expect(confirm()).toBeEnabled();

    // A typed amount ends this: the sats count again.
    press("back", "back", "back", "back", "7", "0", "0");
    expect(page.amount).toBe(1);
  });

  it("says that the price is missing when only the selected side has none", () => {
    const { page } = renderForm({
      market: numericMarket({ quote: { hi: null, lo: 250_000 } }),
    });

    press("5", "0", "0", "0");

    expect(page.amounts).toEqual([]);
    expect(confirm()).toHaveTextContent("Price unavailable");
    expect(confirm()).toBeDisabled();
    expect(screen.queryByTestId("trade-spend-minimum")).not.toBeInTheDocument();
  });

  it("confirms no order of a side without a price", () => {
    renderForm({
      market: numericMarket({ quote: { hi: null, lo: 250_000 } }),
      start: { amount: 3 },
      ...reviewAt(513_000),
    });

    expect(confirm()).toHaveTextContent("Price unavailable");
    expect(confirm()).toBeDisabled();
  });

  it("raises the sats of another part's order to its payment with the fees", () => {
    const { page } = renderForm({
      review: (shares) => (shares > 0 ? reviewed(shares * 513_000) : null),
      tradeFeeFacts: fees,
      feeConsentCurrent: true,
    });

    // A repeated order of three shares keeps its shares.
    act(() => page.setAmount(3));

    expect(page.amount).toBe(3);
    expect(spendInput()).toHaveValue("1,554");
    expect(confirm()).toHaveTextContent("Buy 1,554 sats of Long");
  });

  it("starts a sale and the next purchase without the shares of the other", () => {
    const { page } = renderForm({ sellHoldings: holdings({ HI: 20_000_000 }) });
    press("5", "0", "0", "0");
    expect(page.amount).toBe(9);

    fireEvent.click(screen.getByTestId("trade-tab-sell"));

    // Nine shares of a purchase are not nine shares to sell.
    expect(page.amount).toBe(0);
    expect(screen.getByTestId("trade-sell-part")).toHaveTextContent("0 / 20");

    fireEvent.change(screen.getByTestId("trade-sell-slider"), { target: { value: "7" } });
    expect(page.amount).toBe(7);

    fireEvent.click(screen.getByTestId("trade-tab-buy"));

    expect(page.amount).toBe(0);
    expect(spendInput()).toHaveValue("");
    expect(confirm()).toHaveTextContent("Enter an amount");
  });

  it("says why the market refuses the amount next to the amount, above the keypad", () => {
    const refused = readyPreview();
    const tradePreview = {
      ...refused,
      response: {
        ...refused.response!,
        fullFillAvailable: false,
        reason: "insufficient_liquidity",
      },
    } as FokOrderPreviewState;
    const tradeRefusal = "At most 3,591 sats can be ordered now (beta limit).";
    const { update } = renderForm({ tradePreview, tradeRefusal });
    // No amount, no refusal.
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    press("5", "0", "0", "0");

    const note = screen.getByRole("status");
    expect(note).toBe(screen.getByTestId("trade-sheet-refusal"));
    expect(note).toHaveTextContent(tradeRefusal);
    expect(
      note.compareDocumentPosition(screen.getByTestId("number-pad")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // The box below the keypad does not say it a second time.
    expect(screen.queryByTestId("fok-preview-nonfillable")).not.toBeInTheDocument();
    expect(confirm()).toBeDisabled();
    // The action for a new price stays next to it.
    fireEvent.click(screen.getByTestId("trade-sheet-refusal-retry"));
    expect(tradePreview.refresh).toHaveBeenCalledTimes(1);

    // A wide window has no keypad: the box of the review says it.
    update({ sheet: false });
    expect(screen.queryByTestId("trade-sheet-refusal")).not.toBeInTheDocument();
    expect(screen.getByTestId("fok-preview-nonfillable")).toHaveTextContent(tradeRefusal);
  });

  it("shows the sats of shares that another part of the app set", () => {
    const { page } = renderForm();

    // A repeated order of three shares.
    act(() => page.setAmount(3));

    // Three shares at the price limit of 513 sats.
    expect(spendInput()).toHaveValue("1,539");
  });

  it.each([
    ["Long", "hi", "900.00", "45,000 sats", "9.84x"],
    ["Short", "lo", "1,100.00", "95,000 sats", "20.00x"],
  ] as const)(
    "shows for %s the index where the position is worth nothing, and the size of the position",
    (_name, side, zeroAt, position, leverage) => {
      renderForm({ start: { selection: { side } } });
      const facts = screen.getByTestId("trade-position");
      expect(within(facts).getByText("Worth 0 at")).toBeInTheDocument();
      expect(within(facts).getByText("Position")).toBeInTheDocument();
      expect(screen.getByTestId("trade-zero-at")).toHaveTextContent(zeroAt);
      // No amount: the leverage of the price alone.
      expect(facts).toHaveTextContent(`—${leverage}`);

      // Long: 9 shares of 508 sats. Short: 19 shares of 250 sats.
      press("5", "0", "0", "0");

      expect(screen.getByTestId("trade-zero-at")).toHaveTextContent(zeroAt);
      expect(facts).toHaveTextContent(`${position}${leverage}`);
    },
  );

  it("rounds the size of the position once, from the exact price of its shares", () => {
    // One share of 500.5 sats at an index of 1,000 in a range of 200: 5,000 sats of position.
    renderForm({ market: numericMarket({ quote: { hi: 500_500, lo: 250_000 } }) });

    press("5", "0", "6");

    // 501 whole sats times the leverage would say 5,005 sats.
    expect(screen.getByTestId("trade-position")).toHaveTextContent("5,000 sats9.99x");
  });

  it("moves the bound of a worthless position with the side", () => {
    renderForm();
    expect(screen.getByTestId("trade-zero-at")).toHaveTextContent(/^900\.00$/);

    fireEvent.click(screen.getByTestId("trade-outcome-lo"));

    expect(screen.getByTestId("trade-zero-at")).toHaveTextContent(/^1,100\.00$/);
  });

  it("names the facts of the position in Japanese", async () => {
    await act(() => i18n.changeLanguage("ja"));
    onTestFinished(() => void i18n.changeLanguage("en"));
    renderForm({ tradePreview: readyPreview(), feeConsentCurrent: true });
    press("5", "0", "0", "0");

    const facts = within(screen.getByTestId("trade-position"));
    expect(facts.getByText("0 になる価格")).toBeInTheDocument();
    expect(facts.getByText("ポジション")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "金額" })).toHaveValue("5,000");
    expect(screen.getByText("利用可能額")).toBeInTheDocument();
    expect(confirm()).toHaveTextContent("Long を 4,572 sats 分買う");
    expect(screen.getByTestId("trade-outcome-hi")).toHaveTextContent("Long");
  });

  it("sets a part of the wallet's sats with the slider, and shows the shares of the amount", () => {
    wallet.msat = 20_000_999;
    const { page } = renderForm();
    expect(screen.getByTestId("trade-available")).toHaveTextContent("20,000 sats");
    const slider = screen.getByTestId("trade-spend-slider") as HTMLInputElement;
    expect(slider).toBeEnabled();
    expect(slider.value).toBe("0");

    fireEvent.change(slider, { target: { value: "50" } });

    expect(spendInput()).toHaveValue("10,000");
    expect(page.amount).toBe(19);
    expect(slider.value).toBe("50");
    expect(screen.getByText("19 shares")).toBeInTheDocument();

    // The keypad moves the slider too.
    press("back");
    expect(spendInput()).toHaveValue("1,000");
    expect(slider.value).toBe("5");
    expect(screen.getByText("1 share")).toBeInTheDocument();
  });

  it("has no slider to move in an empty wallet, and the keypad still works", () => {
    renderForm();

    expect(screen.getByTestId("trade-spend-slider")).toBeDisabled();
    expect(screen.getByTestId("trade-available")).toHaveTextContent("0 sats");
    press("9");
    expect(spendInput()).toHaveValue("9");
  });

  it("gives the extra choices of the page the stated sats", () => {
    const sheetExtra = vi.fn((sats: number) => <output data-testid="extra">{sats}</output>);
    renderForm({ sheetExtra });
    expect(screen.getByTestId("extra")).toHaveTextContent(/^0$/);

    press("2", "5", "0", "0");

    expect(screen.getByTestId("extra")).toHaveTextContent(/^2500$/);
    expect(sheetExtra).toHaveBeenLastCalledWith(2_500);
    // The choices stand between the amount and the facts of the position.
    const extra = screen.getByTestId("extra");
    expect(
      spendInput().compareDocumentPosition(extra) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      extra.compareDocumentPosition(screen.getByTestId("trade-position")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("confirms with one press of the ordinary button where the pointer is fine", () => {
    const onTradeConfirm = vi.fn();
    renderForm({ ...reviewAt(513_000), onTradeConfirm });
    press("5", "0", "0", "0");

    expect(confirm()).not.toHaveAttribute("data-slide");
    fireEvent.click(confirm());

    expect(onTradeConfirm).toHaveBeenCalledTimes(1);
  });

  it("asks for a slide on a touch screen: a tap sends no order", () => {
    touchScreen();
    const onTradeConfirm = vi.fn();
    renderForm({ ...reviewAt(513_000), onTradeConfirm });
    press("5", "0", "0", "0");

    expect(confirm()).toHaveAttribute("data-slide", "true");
    expect(confirm()).toHaveTextContent("Buy 4,632 sats of Long");
    expect(confirm()).toBeEnabled();
    // A touch at one place reports one click.
    fireEvent.click(confirm(), { detail: 1 });
    expect(onTradeConfirm).not.toHaveBeenCalled();

    // A keyboard or an assistive tool reports none.
    fireEvent.click(confirm(), { detail: 0 });
    expect(onTradeConfirm).toHaveBeenCalledTimes(1);
  });

  it("keeps the slide disabled without an amount", () => {
    touchScreen();
    renderForm({ tradePreview: readyPreview(), feeConsentCurrent: true });

    expect(confirm()).toHaveAttribute("data-slide", "true");
    expect(confirm()).toBeDisabled();
    expect(confirm()).toHaveTextContent("Enter an amount");
  });

  it.each([
    [
      "the wallet set-up",
      { walletReady: false, onWalletRequired: vi.fn() },
      "Start Trading",
      "onWalletRequired",
    ],
    [
      "a top-up",
      { tradeFeasibility: { canBack: false, reason: "funds" }, onTopUpRequired: vi.fn() },
      "Top up",
      "onTopUpRequired",
    ],
  ] as const)(
    "keeps an ordinary button for %s on a touch screen",
    (_case, props, label, handler) => {
      touchScreen();
      renderForm({
        tradePreview: readyPreview(),
        feeConsentCurrent: true,
        ...(props as Partial<PanelProps>),
      });
      press("5", "0", "0", "0");

      expect(confirm()).not.toHaveAttribute("data-slide");
      expect(confirm()).toHaveTextContent(label);
      fireEvent.click(confirm(), { detail: 1 });

      expect((props as Record<string, unknown>)[handler]).toHaveBeenCalledTimes(1);
    },
  );
});

describe("TradingPanel as the order sheet of a phone: a purchase counted in shares", () => {
  const cases = [
    ["a Yes/No market", yesNoMarket, { side: "yes" }],
    ["a categorical market", categoricalMarket, { side: "yes", outcomeId: "outcome-0" }],
  ] as const;

  it.each(cases)("counts shares with the keypad in %s", (_name, market, selection) => {
    const { page } = renderForm({ market, start: { selection } });

    const input = screen.getByRole("textbox", { name: "Shares" });
    expect(input).toBe(sharesInput());
    expect(input).toHaveAttribute("type", "text");
    expect(input).toHaveAttribute("inputmode", "none");
    expect(input).toHaveValue("");
    expect(input).toHaveAttribute("placeholder", "0");
    // The empty field is as wide as its "0".
    expect(input.style.width).toBe("calc(1ch + 0em)");
    expect(input.parentElement).toHaveTextContent(/^shares$/);
    expect(screen.queryByTestId("trade-spend-input")).not.toBeInTheDocument();
    expect(screen.queryByTestId("trade-position")).not.toBeInTheDocument();
    expect(screen.queryByTestId("trade-spend-slider")).not.toBeInTheDocument();

    press("1", "2", "3", "4");

    expect(page.amounts).toEqual([1, 12, 123, 1_234]);
    expect(input).toHaveValue("1,234");

    press("back");
    expect(page.amount).toBe(123);
    expect(input).toHaveValue("123");

    press("back", "back", "back");
    expect(page.amount).toBe(0);
    expect(input).toHaveValue("");
  });

  it.each(cases)(
    "starts no count with a zero and stops at nine digits in %s",
    (_name, market, selection) => {
      const { page } = renderForm({ market, start: { selection } });

      press("0", "00");
      expect(page.amounts).toEqual([0, 0]);
      expect(sharesInput()).toHaveValue("");

      press("9", "00", "00", "00", "00");
      expect(sharesInput()).toHaveValue("900,000,000");
      expect(page.amount).toBe(900_000_000);

      press("1");
      expect(sharesInput()).toHaveValue("900,000,000");
      expect(page.amount).toBe(900_000_000);
    },
  );

  it("takes typed and pasted text as whole shares", () => {
    const { page } = renderForm({ market: yesNoMarket, start: { selection: { side: "no" } } });

    fireEvent.change(sharesInput(), { target: { value: "2,500" } });
    expect(page.amount).toBe(2_500);
    expect(sharesInput()).toHaveValue("2,500");

    fireEvent.change(sharesInput(), { target: { value: "007" } });
    expect(page.amount).toBe(7);
    expect(sharesInput()).toHaveValue("7");

    // Text that is no whole number of shares changes nothing.
    for (const text of ["1.5", "1,5", "abc", "7 shares", "1,000,000,000"]) {
      fireEvent.change(sharesInput(), { target: { value: text } });
      expect(page.amount).toBe(7);
      expect(sharesInput()).toHaveValue("7");
    }

    fireEvent.change(sharesInput(), { target: { value: "" } });
    expect(page.amount).toBe(0);
    expect(sharesInput()).toHaveValue("");
  });

  it("shows the shares that its owner set, and says what one share pays", () => {
    renderForm({ market: yesNoMarket, start: { selection: { side: "yes" }, amount: 12_000 } });

    expect(sharesInput()).toHaveValue("12,000");
    expect(screen.getByText(/^1 share = .+ if it wins$/)).toBeInTheDocument();
    // The keypad goes on from that count.
    press("back");
    expect(sharesInput()).toHaveValue("1,200");
  });

  it("keeps the ordinary head of the form, with the Liquidity tab", () => {
    renderForm({ market: yesNoMarket, start: { selection: { side: "yes" } } });

    expect(screen.getByRole("heading", { level: 3 })).toHaveTextContent("Trade");
    expect(
      within(screen.getByRole("tablist", { name: "Trade" }))
        .getAllByRole("tab")
        .map((tab) => tab.getAttribute("data-testid")),
    ).toEqual(["trade-tab-buy", "trade-tab-sell", "trade-tab-liquidity"]);
  });

  it("keeps the progress of an order on its way: no Liquidity tab, and the Stop stays", () => {
    const onCancelQuoteRefresh = vi.fn();
    renderForm({
      market: yesNoMarket,
      start: { selection: { side: "yes" }, amount: 5 },
      isTradeSubmitting: true,
      quoteRefreshWait: "waiting",
      onCancelQuoteRefresh,
    });

    expect(screen.getByTestId("trade-tab-liquidity")).toBeDisabled();
    fireEvent.click(screen.getByTestId("trade-tab-liquidity"));
    expect(screen.queryByTestId("detail-deposit-step")).not.toBeInTheDocument();
    // Buy and Sell stay open for the next order, and the Stop stays with them.
    expect(screen.getByTestId("trade-tab-buy")).toBeEnabled();
    fireEvent.click(screen.getByTestId("trade-tab-sell"));
    expect(screen.getByTestId("trade-tab-sell")).toHaveAttribute("aria-selected", "true");
    fireEvent.click(
      within(screen.getByTestId("trade-quotes-refreshing")).getByRole("button", {
        name: "Stop waiting",
      }),
    );
    expect(onCancelQuoteRefresh).toHaveBeenCalledOnce();
  });

  it("says that the market has nothing to trade against, when YES opens its sheet", () => {
    const refresh = vi.fn();
    const { update } = renderForm({
      market: yesNoMarket,
      isFullyEmptyBook: true,
      // The action of the page opens the sheet with its side.
      start: { selection: { side: "yes" } },
      onTradeMarketRefresh: refresh,
    });

    expect(screen.getByTestId("empty-trade-liquidity")).toHaveTextContent(
      "no executable liquidity",
    );
    expect(screen.queryByTestId("trade-amount-input")).not.toBeInTheDocument();
    expect(screen.queryByTestId("number-pad")).not.toBeInTheDocument();
    expect(screen.queryByTestId("trade-confirm")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("empty-book-refresh"));
    expect(refresh).toHaveBeenCalledOnce();

    // The funding of the market arrives: the sheet shows the form of the chosen side.
    update({ isFullyEmptyBook: false });
    expect(screen.queryByTestId("empty-trade-liquidity")).not.toBeInTheDocument();
    expect(sharesInput()).toBeInTheDocument();
    expect(screen.getByTestId("number-pad")).toBeInTheDocument();
  });

  it("keeps a started order in the sheet when the book becomes empty", () => {
    const { update } = renderForm({
      market: yesNoMarket,
      start: { selection: { side: "yes" }, amount: 5 },
    });
    const amount = sharesInput();
    update({ isFullyEmptyBook: true });
    expect(sharesInput()).toBe(amount);
    expect(amount).toHaveValue("5");
    expect(screen.queryByTestId("empty-trade-liquidity")).not.toBeInTheDocument();
  });

  it("keeps the result of an order in the sheet when the book becomes empty", () => {
    renderForm({
      market: yesNoMarket,
      isFullyEmptyBook: true,
      start: { selection: { side: "yes" } },
      tradeSubmitStatus: { kind: "info", message: "Order sent." },
    });
    expect(screen.getByTestId("trade-submit-status")).toHaveTextContent("Order sent.");
    expect(screen.queryByTestId("empty-trade-liquidity")).not.toBeInTheDocument();
  });

  it("shows no keypad before a side is selected", () => {
    renderForm({ market: yesNoMarket, start: { selection: null } });

    expect(screen.queryByTestId("number-pad")).not.toBeInTheDocument();
    expect(screen.queryByTestId("trade-amount-input")).not.toBeInTheDocument();
    expect(screen.queryByTestId("trade-confirm")).not.toBeInTheDocument();
  });

  it("names the shares on the button", () => {
    renderForm({
      market: yesNoMarket,
      start: { selection: { side: "yes" } },
      tradePreview: readyPreview(),
      feeConsentCurrent: true,
    });
    expect(confirm()).toHaveTextContent("Enter shares");

    press("1", "5");

    expect(confirm()).toHaveTextContent("Buy 15 YES shares");
  });
});

describe("TradingPanel as the order sheet of a phone: a purchase in a prediction market in sats", () => {
  /** The book sells the first share at this price, in thousandths of its face of one sat. */
  const book = (
    referencePrice: number | null,
    /** The most that the book gives one order, in shares. */
    shares = 1_000,
  ): PanelProps["tradeCapacityPreview"] => ({
    status: "ready",
    requestKey: "capacity-request",
    response: {
      status: "ready",
      referencePrice,
      effectiveLimitPrice: referencePrice,
      maxFaceAmountSubunits: shares * 1_000,
      quotePaymentSubunits: 0,
      worstPrice: referencePrice,
      priceDenominator: 1_000,
      previewRevision: "capacity-revision",
    },
    retryAfterSeconds: null,
    refresh: vi.fn(),
  });
  const yes = { market: yesNoMarket, start: { selection: { side: "yes" } as const } };
  /** A wallet that pays no fees for its orders. */
  const free = {
    tradeFeeFacts: {
      ...fees,
      settlementInputFeeSubunits: "0",
      sourcePreparationFeeSubunits: "0",
      consolidationFeeSubunits: "0",
    },
    feeConsentCurrent: true,
  };
  const unitSwitch = () => screen.getByTestId("trade-unit-switch");

  beforeEach(() => useOrderUnitStore.setState({ unit: "sats" }));

  it("states sats until the person chooses shares", () => {
    expect(useOrderUnitStore.getInitialState().unit).toBe("sats");
  });

  it("asks for the shares that the typed sats buy at the best price of the book", () => {
    const { page } = renderForm({ ...yes, tradeCapacityPreview: book(400) });

    const input = screen.getByRole("textbox", { name: "Amount" });
    expect(input).toBe(spendInput());
    expect(input).toHaveAttribute("inputmode", "none");
    expect(screen.queryByTestId("trade-amount-input")).not.toBeInTheDocument();
    // The lines of a Futures position belong to a numeric market.
    expect(screen.queryByTestId("trade-position")).not.toBeInTheDocument();
    expect(screen.queryByTestId("trade-spend-slider")).not.toBeInTheDocument();

    press("1", "0", "0");

    // 100 sats at 0.4 sats a share.
    expect(page.amount).toBe(250);
    expect(input).toHaveValue("100");
    expect(unitSwitch()).toHaveTextContent("250 shares");
  });

  it("gives up shares until the price of the whole order fits the typed sats", () => {
    // A larger order takes worse prices of the book: 0.42 sats a share on average.
    const { page } = renderForm({
      ...yes,
      ...free,
      tradeCapacityPreview: book(400),
      review: (shares) => (shares > 0 ? reviewed(shares * 420) : null),
    });

    press("1", "0", "0");

    expect(page.amount).toBe(238);
    expect(spendInput()).toHaveValue("100");
  });

  it.each([
    ["a person without a wallet", { walletReady: false }],
    [
      "a wallet that cannot pay the order",
      { tradeFeasibility: { canBack: false, reason: "funds" } as const },
    ],
  ])("counts the price of the shares alone for %s", (_, props) => {
    const { page } = renderForm({
      ...yes,
      ...props,
      tradeCapacityPreview: book(400),
      review: (shares) => (shares > 0 ? reviewed(shares * 420) : null),
    });

    press("1", "0", "0");

    expect(page.amount).toBe(238);
  });

  it("counts an order once, with the fees that the wallet states after the review of the engine", () => {
    const { page, update } = renderForm({
      ...yes,
      tradeCapacityPreview: book(400),
      review: (shares) => (shares > 0 ? reviewed(shares * 400) : null),
    });

    press("1", "0", "0");

    // The engine reviewed 250 shares at 100 sats. The wallet has not stated its fees yet.
    expect(page.amount).toBe(250);

    update({ tradeFeeFacts: fees, feeConsentCurrent: true });

    // 15 sats of fees: 85 sats pay 212 shares.
    expect(page.amount).toBe(212);
    const asked = page.amounts.length;

    // The wallet reads the fees of the smaller order. Its price alone is below the typed sats.
    update({});
    update({ tradeFeeFacts: fees, feeConsentCurrent: true });

    expect(page.amounts.length).toBe(asked);
    expect(page.amount).toBe(212);
    expect(confirm()).toHaveTextContent("Buy 100 sats of YES");
  });

  it("finds the largest order that the typed sats pay when each share costs more than the last", () => {
    // The first share costs 0.4 sats, and each share 0.002 sats more than the one before.
    const cost = (shares: number) => shares * 400 + shares * shares;
    const { page } = renderForm({
      ...yes,
      ...free,
      tradeCapacityPreview: book(400),
      review: (shares) => (shares > 0 ? reviewed(cost(shares)) : null),
    });
    press("1", "0");
    const before = page.amounts.length;

    press("0");

    expect(cost(page.amount)).toBeLessThanOrEqual(100_000);
    expect(cost(page.amount + 1)).toBeGreaterThan(100_000);
    // The shares at the best price, one step down, and three steps up.
    expect(page.amounts.slice(before)).toEqual([250, 153, 172, 173, 174]);
    expect(spendInput()).toHaveValue("100");
  });

  it("orders no more than the book gives, and names the payment of that order on the button", () => {
    const { page } = renderForm({
      ...yes,
      tradeCapacityPreview: book(400, 100),
      ...reviewAt(400),
    });

    press("1", "0", "0", "0");

    // 100 shares at 0.4 sats and 15 sats of fees.
    expect(page.amount).toBe(100);
    expect(spendInput()).toHaveValue("1,000");
    expect(confirm()).toHaveTextContent("Buy 55 sats of YES");
    expect(confirm()).toBeEnabled();
  });

  it("counts the typed sats again for the other side when the book states its price", () => {
    const no = { side: "no" } as const;
    const { page, update } = renderForm({ ...yes, tradeCapacityPreview: book(800) });
    press("1", "0", "0");
    expect(page.amount).toBe(125);

    // The price of NO comes a moment after the choice.
    update({ tradeSelection: no, tradeCapacityPreview: null });
    expect(page.amount).toBe(125);

    update({ tradeSelection: no, tradeCapacityPreview: book(200) });
    expect(page.amount).toBe(500);
    expect(spendInput()).toHaveValue("100");
  });

  it("counts the typed sats again for another outcome of the same market", () => {
    const of = (outcomeId: string) => ({ side: "yes", outcomeId }) as const;
    const { page, update } = renderForm({
      market: categoricalMarket,
      start: { selection: of("outcome-0") },
      tradeCapacityPreview: book(500),
    });
    press("1", "0", "0");
    expect(page.amount).toBe(200);

    update({ tradeSelection: of("outcome-1"), tradeCapacityPreview: book(250) });

    expect(page.amount).toBe(400);
  });

  it("ends at no share when the one share of the typed sats costs more than them", () => {
    const { page } = renderForm({
      market: { ...yesNoMarket, divisibility: 1_000_000 },
      start: yes.start,
      // Without a wallet the review has no fees. One share of 1,000 sats costs 401 sats.
      walletReady: false,
      tradeCapacityPreview: book(400),
      review: (shares) => (shares > 0 ? reviewed(shares * 401_000) : null),
    });

    press("4", "0", "0");

    expect(page.amounts).toEqual([1, 0]);
    expect(screen.getByTestId("trade-spend-minimum")).toHaveTextContent(
      "The smallest order is 401 sats.",
    );
  });

  it("says that the price is unavailable when the book did not answer, and reads it again", () => {
    const refresh = vi.fn();
    renderForm({
      ...yes,
      tradeCapacityPreview: {
        status: "error",
        requestKey: "capacity-request",
        response: null,
        retryAfterSeconds: null,
        refresh,
      },
    });

    press("5", "0");

    expect(confirm()).toHaveTextContent("Price unavailable");
    fireEvent.click(screen.getByTestId("fok-preview-retry"));
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("states the sats of the review after a switch from shares while the book has no price", () => {
    useOrderUnitStore.setState({ unit: "shares" });
    const { page } = renderForm({ ...yes, tradeCapacityPreview: null, ...reviewAt(400) });
    press("2", "5", "0");

    fireEvent.click(unitSwitch());

    // 250 shares at 0.4 sats and 15 sats of fees.
    expect(spendInput()).toHaveValue("115");
    expect(page.amount).toBe(250);
  });

  it("follows a lower review of the shares that the person kept at the switch", () => {
    useOrderUnitStore.setState({ unit: "shares" });
    const { page, update } = renderForm({ ...yes, tradeCapacityPreview: null, ...reviewAt(400) });
    press("2", "5", "0");
    fireEvent.click(unitSwitch());
    expect(spendInput()).toHaveValue("115");

    update({ ...reviewAt(380) });

    // 250 shares at 0.38 sats and 15 sats of fees.
    expect(spendInput()).toHaveValue("110");
    expect(page.amount).toBe(250);
    expect(confirm()).toHaveTextContent("Buy 110 sats of YES");
  });

  it("starts a purchase in sats empty after a sale in a wide window", () => {
    const { page } = renderForm({
      sheet: false,
      market: yesNoMarket,
      start: { side: "Sell", selection: { side: "yes" }, amount: 50 },
      sellHoldings: holdings({ Yes: 100_000 }),
      tradeCapacityPreview: book(400),
    });

    fireEvent.click(screen.getByTestId("trade-tab-buy"));

    expect(page.amount).toBe(0);
    expect(spendInput()).toHaveValue("");
  });

  it("names the other amount of the switch for a screen reader", () => {
    renderForm({ ...yes, tradeCapacityPreview: book(400) });
    press("1", "0", "0");

    expect(unitSwitch()).toHaveAccessibleName("250 shares. Switch between sats and shares");
  });

  it("counts the fees of the wallet against the typed sats, and names the payment on the button", () => {
    const { page } = renderForm({ ...yes, tradeCapacityPreview: book(400), ...reviewAt(400) });

    press("1", "0", "0");

    // 212 shares at 0.4 sats and 15 sats of fees: 99.8 sats.
    expect(page.amount).toBe(212);
    expect(confirm()).toHaveTextContent("Buy 100 sats of YES");
    expect(confirm()).toBeEnabled();
  });

  it("says that the amount waits for the price, and that a book without an offer has none", () => {
    const { update } = renderForm({ ...yes, tradeCapacityPreview: null });
    press("5", "0");
    expect(confirm()).toHaveTextContent("Checking the current market preview...");

    update({ tradeCapacityPreview: book(null) });
    expect(confirm()).toHaveTextContent("Price unavailable");

    update({ tradeCapacityPreview: book(500) });
    expect(unitSwitch()).toHaveTextContent("100 shares");
  });

  it("says the smallest order when the typed sats buy no share", () => {
    const { page } = renderForm({ ...yes, tradeCapacityPreview: book(999) });
    fireEvent.change(spendInput(), { target: { value: "0" } });
    expect(page.amount).toBe(0);

    const { page: other } = renderForm({
      market: { ...yesNoMarket, divisibility: 1_000_000 },
      start: yes.start,
      tradeCapacityPreview: book(400),
    });
    fireEvent.change(screen.getAllByTestId("trade-spend-input")[1], { target: { value: "300" } });
    // One share of 1,000 sats costs 400 sats.
    expect(other.amount).toBe(0);
    expect(screen.getByTestId("trade-spend-minimum")).toHaveTextContent(
      "The smallest order is 400 sats.",
    );
  });

  it("switches to shares with the shares of the order, and back with their price", () => {
    const { page } = renderForm({ ...yes, tradeCapacityPreview: book(400) });
    press("1", "0", "0");

    fireEvent.click(unitSwitch());

    expect(useOrderUnitStore.getState().unit).toBe("shares");
    expect(sharesInput()).toHaveValue("250");
    expect(screen.queryByTestId("trade-spend-input")).not.toBeInTheDocument();
    expect(unitSwitch()).toHaveTextContent("100 sats");

    press("0");
    expect(page.amount).toBe(2_500);
    expect(unitSwitch()).toHaveTextContent("1,000 sats");

    fireEvent.click(unitSwitch());

    expect(useOrderUnitStore.getState().unit).toBe("sats");
    expect(page.amount).toBe(2_500);
    expect(spendInput()).toHaveValue("1,000");
    expect(unitSwitch()).toHaveTextContent("2,500 shares");
  });

  it("offers no other unit for a Futures purchase and for a sale", () => {
    renderForm();
    expect(screen.queryByTestId("trade-unit-switch")).not.toBeInTheDocument();
    expect(spendInput()).toBeInTheDocument();
    cleanup();

    renderForm({
      market: yesNoMarket,
      start: { selection: { side: "yes" }, side: "Sell" },
      sellHoldings: holdings({ Yes: 5_000 }),
    });
    expect(screen.getByTestId("trade-sell-slider")).toBeInTheDocument();
    expect(screen.queryByTestId("trade-unit-switch")).not.toBeInTheDocument();
  });
});

describe("TradingPanel as the order sheet of a phone: a sale", () => {
  const slider = () => screen.getByTestId("trade-sell-slider") as HTMLInputElement;
  const slide = (part: number) => fireEvent.change(slider(), { target: { value: String(part) } });
  // A sale of a Futures side is paid at its sale price.
  const sale = { market: numericMarket({ quote: { hi: 496_000, lo: 242_500 } }) };

  it("states a Futures sale as a part of the position and shows what it pays", () => {
    const { page } = renderForm({
      ...sale,
      start: { side: "Sell" },
      sellHoldings: holdings({ HI: 8_000_000 }),
    });

    expect(screen.getByText("You receive")).toBeInTheDocument();
    expect(screen.getByTestId("trade-sell-value")).toHaveTextContent(/^0$/);
    expect(screen.getByTestId("trade-sell-value").parentElement).toHaveTextContent(/^0sats$/);
    expect(screen.getByTestId("trade-sell-part")).toHaveTextContent(
      "0% of your position · 0 / 8 Shares",
    );
    expect(slider()).toBeEnabled();
    expect(slider().value).toBe("0");
    // A sale has no keypad, no typed count and no quick parts.
    expect(screen.queryByTestId("number-pad")).not.toBeInTheDocument();
    expect(screen.queryByTestId("trade-amount-input")).not.toBeInTheDocument();
    expect(screen.queryByTestId("trade-spend-input")).not.toBeInTheDocument();
    expect(screen.queryByTestId("trade-sell-percentage-50")).not.toBeInTheDocument();

    // The slider has one place for each share.
    expect(slider().max).toBe("8");
    expect(slider()).toHaveAccessibleName("Part of your position to sell");
    slide(4);

    expect(page.amounts).toEqual([4]);
    // Four shares at 496 sats.
    expect(screen.getByTestId("trade-sell-value")).toHaveTextContent(/^1,984$/);
    expect(screen.getByTestId("trade-sell-part")).toHaveTextContent(
      "50% of your position · 4 / 8 Shares",
    );
    expect(slider().value).toBe("4");
    expect(slider()).toHaveAttribute("aria-valuetext", "50%");

    slide(8);

    expect(page.amount).toBe(8);
    expect(screen.getByTestId("trade-sell-value")).toHaveTextContent(/^3,968$/);
    expect(screen.getByTestId("trade-sell-part")).toHaveTextContent(
      "100% of your position · 8 / 8 Shares",
    );
  });

  it.each([
    [0, "0"],
    [1, "13"],
    [2, "25"],
    [3, "38"],
    [7, "88"],
    [8, "100"],
  ])("sells %i of eight shares at this place of the slider", (shares, shownPart) => {
    const { page } = renderForm({
      ...sale,
      start: { side: "Sell", amount: 5 },
      sellHoldings: holdings({ HI: 8_000_000 }),
    });

    slide(shares);

    expect(page.amount).toBe(shares);
    expect(slider().value).toBe(String(shares));
    expect(screen.getByTestId("trade-sell-part")).toHaveTextContent(
      `${shownPart}% of your position · ${shares} / 8 Shares`,
    );
  });

  it("moves one share with each step of a keyboard", () => {
    const { page } = renderForm({
      ...sale,
      start: { side: "Sell" },
      sellHoldings: holdings({ HI: 8_000_000 }),
    });
    expect(slider().step).toBe("1");

    for (const shares of [1, 2, 3]) {
      // An arrow key moves the handle by one step.
      slide(Number(slider().value) + 1);
      expect(page.amount).toBe(shares);
    }
  });

  it("has a place for each percent of a position above 100 shares", () => {
    const { page } = renderForm({
      ...sale,
      start: { side: "Sell" },
      sellHoldings: holdings({ HI: 250_000_000 }),
    });
    expect(slider().max).toBe("100");

    slide(50);
    expect(page.amount).toBe(125);
    expect(slider().value).toBe("50");

    slide(100);
    expect(page.amount).toBe(250);
  });

  it("shows what the reviewed sale brings after its fees, and names it on the button", () => {
    renderForm({
      ...sale,
      start: { side: "Sell", amount: 4 },
      sellHoldings: holdings({ HI: 8_000_000 }),
      // The sale accepts 5 sats below the price of 496 sats for each share.
      review: (shares) => reviewed(shares * 491_000),
      tradeFeeFacts: fees,
      feeConsentCurrent: true,
    });

    // 4 × 491 sats, less the fees of 15 sats.
    expect(screen.getByTestId("trade-sell-value")).toHaveTextContent(/^1,949$/);
    expect(screen.getByTestId("trade-sell-value")).not.toHaveClass("text-slate-400");
    expect(confirm()).toHaveTextContent("Sell Long for 1,949 sats");
  });

  it("keeps the sats of the reviewed sale while the order is on its way", () => {
    const sold = {
      ...sale,
      start: { side: "Sell", amount: 4 } as const,
      sellHoldings: holdings({ HI: 8_000_000 }),
    };
    const { update } = renderForm({
      ...sold,
      review: (shares) => reviewed(shares * 491_000),
      tradeFeeFacts: fees,
      feeConsentCurrent: true,
    });
    expect(screen.getByTestId("trade-sell-value")).toHaveTextContent(/^1,949$/);

    // The page reads no review during the submission.
    update({ review: undefined, tradeFeeFacts: null, isTradeSubmitting: true });

    // Not 1,984 sats, the price of the shares without the fees.
    expect(screen.getByTestId("trade-sell-value")).toHaveTextContent(/^1,949$/);
    expect(screen.getByTestId("trade-sell-value")).not.toHaveClass("text-slate-400");

    // Another amount during the submission is the next order: an estimate again.
    slide(2);
    expect(screen.getByTestId("trade-sell-value")).toHaveTextContent(/^992$/);
    expect(screen.getByTestId("trade-sell-value")).toHaveClass("text-slate-400");
  });

  it("shows an estimate in a weaker colour before the review of the sale", () => {
    renderForm({
      ...sale,
      start: { side: "Sell", amount: 4 },
      sellHoldings: holdings({ HI: 8_000_000 }),
    });

    expect(screen.getByTestId("trade-sell-value")).toHaveTextContent(/^1,984$/);
    expect(screen.getByTestId("trade-sell-value")).toHaveClass("text-slate-400");
  });

  it("rounds the payment of a Futures sale down to whole sats", () => {
    renderForm({
      market: numericMarket({ quote: { hi: 496_000, lo: 242_500 } }),
      start: { side: "Sell", selection: { side: "lo" }, amount: 3 },
      sellHoldings: holdings({ LO: 3_000_000 }),
    });

    // 3 × 242.5 sats.
    expect(screen.getByTestId("trade-sell-value")).toHaveTextContent(/^727$/);
    expect(slider().value).toBe("3");
  });

  it("shows no payment of a Futures sale while the side has no price", () => {
    renderForm({
      market: numericMarket({ quote: { hi: null, lo: null } }),
      start: { side: "Sell", amount: 2 },
      sellHoldings: holdings({ HI: 8_000_000 }),
    });

    expect(screen.getByTestId("trade-sell-value")).toHaveTextContent(/^—$/);
    expect(screen.getByTestId("trade-sell-part")).toHaveTextContent("2 / 8");
  });

  it("follows a new price with the payment and keeps the shares", () => {
    const { page, update } = renderForm({
      ...sale,
      start: { side: "Sell", amount: 4 },
      sellHoldings: holdings({ HI: 8_000_000 }),
    });
    expect(screen.getByTestId("trade-sell-value")).toHaveTextContent(/^1,984$/);

    update({ market: numericMarket({ quote: { hi: 400_000, lo: 242_500 } }) });

    expect(screen.getByTestId("trade-sell-value")).toHaveTextContent(/^1,600$/);
    expect(page.amounts).toEqual([]);
  });

  it.each([
    ["a Yes/No market", yesNoMarket, { side: "yes" }, { Yes: 10_000 }],
    [
      "a categorical market",
      categoricalMarket,
      { side: "yes", outcomeId: "outcome-0" },
      { Alice: 10_000 },
    ],
  ] as const)("counts the sale of %s in shares", (_name, market, selection, held) => {
    const { page } = renderForm({
      market,
      start: { side: "Sell", selection },
      sellHoldings: holdings(held),
    });

    expect(screen.queryByText("You receive")).not.toBeInTheDocument();
    expect(screen.getByTestId("trade-sell-value").parentElement).toHaveTextContent(/^0shares$/);
    expect(screen.queryByTestId("number-pad")).not.toBeInTheDocument();
    expect(screen.queryByTestId("trade-amount-input")).not.toBeInTheDocument();

    slide(2);

    expect(page.amounts).toEqual([2]);
    expect(screen.getByTestId("trade-sell-value").parentElement).toHaveTextContent(/^2shares$/);
    expect(screen.getByTestId("trade-sell-part")).toHaveTextContent(
      "20% of your position · 2 / 10 Shares",
    );

    slide(10);

    expect(page.amount).toBe(10);
    expect(screen.getByTestId("trade-sell-value")).toHaveTextContent(/^10$/);
  });

  it.each<[string, SellHoldingsState, string]>([
    ["are loading", { status: "loading" }, "Checking selectable shares..."],
    ["are unavailable", { status: "unavailable" }, "Wallet holdings are unavailable"],
    ["have no share of the side", holdings({ LO: 3_000_000 }), "No selectable shares"],
    [
      "are reserved by an open order",
      {
        status: "ready",
        byOutcomeSetId: new Map([["HI", { selectableSubunits: 0, reservedSubunits: 2_000_000 }]]),
      },
      "Available shares are reserved",
    ],
  ])("says that the holdings %s, and locks the slider", (_case, sellHoldings, message) => {
    const { page } = renderForm({ ...sale, start: { side: "Sell" }, sellHoldings });

    const status = screen.getByRole("status");
    expect(status).toBe(screen.getByTestId("sell-holding-status"));
    expect(status).toHaveTextContent(message);
    expect(slider()).toBeDisabled();
    expect(slider().value).toBe("0");
    expect(screen.queryByTestId("trade-sell-part")).not.toBeInTheDocument();
    expect(screen.getByTestId("trade-sell-value")).toHaveTextContent(/^0$/);
    expect(page.amounts).toEqual([]);
  });

  it("has no status message while the wallet can sell the stated shares", () => {
    renderForm({
      ...sale,
      start: { side: "Sell", amount: 8 },
      sellHoldings: holdings({ HI: 8_000_000 }),
    });

    expect(screen.queryByTestId("sell-holding-status")).not.toBeInTheDocument();
  });

  it("says that shares above the holding cannot be sold, and shows the whole position", () => {
    renderForm({
      ...sale,
      start: { side: "Sell", amount: 9 },
      sellHoldings: holdings({ HI: 8_000_000 }),
      tradePreview: readyPreview(),
      feeConsentCurrent: true,
    });

    expect(screen.getByTestId("sell-holding-status")).toHaveTextContent(
      "The selected amount exceeds the shares available to sell. Reduce the amount to continue.",
    );
    expect(screen.getByTestId("trade-sell-part")).toHaveTextContent(
      "100% of your position · 9 / 8 Shares",
    );
    expect(slider().value).toBe("8");
    expect(confirm()).toBeDisabled();
  });

  it("confirms the reviewed sale of the slider's shares", () => {
    const onTradeConfirm = vi.fn();
    renderForm({
      ...sale,
      start: { side: "Sell", selection: { side: "lo" } },
      sellHoldings: holdings({ LO: 4_000_000 }),
      // The sale accepts 5 sats below the price of 242.5 sats for each share.
      ...reviewAt(237_500),
      onTradeConfirm,
    });
    expect(confirm()).toBeDisabled();

    slide(3);

    // 3 × 237.5 sats, less the fees of 15 sats, in whole sats.
    expect(confirm()).toHaveTextContent("Sell Short for 697 sats");
    fireEvent.click(confirm());
    expect(onTradeConfirm).toHaveBeenCalledTimes(1);
  });

  it("confirms no sale before its review", () => {
    const onTradeConfirm = vi.fn();
    renderForm({
      ...sale,
      start: { side: "Sell", selection: { side: "lo" }, amount: 3 },
      sellHoldings: holdings({ LO: 4_000_000 }),
      onTradeConfirm,
    });

    expect(confirm()).toBeDisabled();
    fireEvent.click(confirm());
    expect(onTradeConfirm).not.toHaveBeenCalled();
  });

  it("names sats on the button of a Futures sale that the market refuses, and no shares", () => {
    const refused = readyPreview();
    renderForm({
      ...sale,
      start: { side: "Sell", selection: { side: "lo" }, amount: 3 },
      sellHoldings: holdings({ LO: 4_000_000 }),
      tradePreview: {
        ...refused,
        response: { ...refused.response!, fullFillAvailable: false, reason: "price_limit" },
      },
      feeConsentCurrent: true,
    });

    // Three shares at the sale price of 242.5 sats, in whole sats.
    expect(confirm()).toHaveTextContent("Sell Short for 727 sats");
    expect(confirm()).toBeDisabled();
  });

  it("keeps the leverage of each side in a sale", () => {
    renderForm({ ...sale, start: { side: "Sell" }, sellHoldings: holdings({ HI: 8_000_000 }) });

    // 1% of the index is 5% of the range. A sale price of 496 of 1,000 sats gives 5 / 0.496.
    expect(screen.getByTestId("trade-outcome-hi")).toHaveTextContent("Sell Long");
    expect(screen.getByTestId("trade-outcome-hi")).toHaveTextContent("10.08x");
  });

  it("confirms no sale whose fees are above its price", () => {
    const onTradeConfirm = vi.fn();
    renderForm({
      ...sale,
      start: { side: "Sell", amount: 1 },
      sellHoldings: holdings({ HI: 8_000_000 }),
      // The sale of one share brings 10 sats. Its fees are 15 sats.
      ...reviewAt(10_000),
      onTradeConfirm,
    });

    // The number and the button say the same.
    expect(screen.getByTestId("trade-sell-value")).toHaveTextContent(/^0$/);
    expect(confirm()).toHaveTextContent("Sell Long for 0 sats");
    expect(confirm()).toBeDisabled();
    fireEvent.click(confirm());
    expect(onTradeConfirm).not.toHaveBeenCalled();
  });

  it("starts a purchase empty after a sale, also by way of the Liquidity tab", () => {
    const { page } = renderForm({
      market: yesNoMarket,
      start: { side: "Sell", selection: { side: "yes" }, amount: 7 },
    });

    fireEvent.click(screen.getByTestId("trade-tab-liquidity"));
    expect(page.amount).toBe(7);
    fireEvent.click(screen.getByTestId("trade-tab-buy"));

    // Seven shares of a sale are not seven shares to buy.
    expect(page.amount).toBe(0);
  });

  it("names the sale in Japanese", async () => {
    await act(() => i18n.changeLanguage("ja"));
    onTestFinished(() => void i18n.changeLanguage("en"));
    renderForm({
      ...sale,
      start: { side: "Sell", amount: 4 },
      sellHoldings: holdings({ HI: 8_000_000 }),
    });

    expect(screen.getByText("受け取る金額")).toBeInTheDocument();
    expect(screen.getByTestId("trade-sell-part")).toHaveTextContent("ポジションの50% · 4 / 8 枚数");
  });

  it("changes from the keypad to the slider with the tab", () => {
    renderForm({ ...sale, sellHoldings: holdings({ HI: 8_000_000 }) });
    expect(screen.getByTestId("number-pad")).toBeInTheDocument();
    expect(screen.queryByTestId("trade-sell-slider")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("trade-tab-sell"));

    expect(screen.queryByTestId("number-pad")).not.toBeInTheDocument();
    expect(slider()).toBeInTheDocument();
    expect(screen.getByTestId("trade-tab-sell")).toHaveAttribute("aria-selected", "true");
  });
});

describe("TradingPanel outside the sheet", () => {
  it("keeps the fields of a wide window: no keypad and no slider", () => {
    renderForm({ sheet: false });

    expect(screen.queryByTestId("number-pad")).not.toBeInTheDocument();
    expect(screen.queryByTestId("trade-spend-slider")).not.toBeInTheDocument();
    expect(screen.getByTestId("trade-spend-input")).toHaveAttribute("inputmode", "numeric");
    expect(screen.getByRole("heading", { level: 3 })).toHaveTextContent("Trade");
  });

  it("keeps the number field of a sale in a wide window", () => {
    renderForm({
      sheet: false,
      market: yesNoMarket,
      start: { side: "Sell", selection: { side: "yes" }, amount: 2 },
      sellHoldings: holdings({ Yes: 10_000 }),
    });

    expect(screen.queryByTestId("trade-sell-slider")).not.toBeInTheDocument();
    expect(screen.getByTestId("trade-amount-input")).toHaveAttribute("type", "number");
    expect(screen.getByTestId("trade-amount-input")).toHaveValue(2);
  });
});
