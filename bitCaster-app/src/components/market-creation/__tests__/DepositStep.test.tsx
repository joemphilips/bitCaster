import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import userEvent from "@testing-library/user-event";
import i18n from "@/i18n";
import type { OrderHubCallbacks } from "@/hooks/useOrderHub";
import { DepositStep } from "../DepositStep";
import { MarketFundingCapError } from "@bitcaster/client-sdk/marketFundingDelivery";

let hub: OrderHubCallbacks | undefined;
vi.mock("@/hooks/useOrderHub", () => ({
  useOrderHub: (enabled: boolean, callbacks: OrderHubCallbacks) => {
    hub = enabled ? callbacks : undefined;
  },
}));

const executeBrowserMarketFundingDelivery = vi.fn();
const readBrowserMarketFundingHeadId = vi.fn();
const readBrowserFundingRefusal = vi.fn();
let storeChanged = async () => {};
const CONDITION_ID = "a".repeat(64);
const mockWalletState = { activeMintUrl: "https://mint.example", mnemonic: "test mnemonic" };

vi.mock("@/lib/browserMarketFundingDelivery", () => ({
  BrowserMarketFundingInsufficientBalanceError: class extends Error {},
  executeBrowserMarketFundingDelivery: (...args: unknown[]) =>
    executeBrowserMarketFundingDelivery(...args),
  readBrowserMarketFundingHeadId: (...args: unknown[]) => readBrowserMarketFundingHeadId(...args),
  readBrowserFundingRefusal: (...args: unknown[]) => readBrowserFundingRefusal(...args),
}));
vi.mock("dexie-react-hooks", async () => {
  const { useEffect, useState } = await import("react");
  return {
    // Reads again when the test calls `storeChanged`, as Dexie does after a write of another tab.
    useLiveQuery: (query: () => unknown, deps: unknown[]) => {
      const [value, setValue] = useState<unknown>();
      useEffect(() => {
        storeChanged = async () => setValue(await query());
        void storeChanged();
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, deps);
      return value;
    },
  };
});

const getMarketFunderShare = vi.fn();
vi.mock("@bitcaster/client-sdk/engineClient", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  BitcasterEngineClient: class {
    getMarketFunderShare = getMarketFunderShare;
  },
}));

vi.mock("@/lib/identityOps", () => ({ resolveCreatorPubkey: () => "subject-1" }));

vi.mock("@/stores/wallet", () => ({
  useBalance: () => 200_000_000,
  useWalletStore: Object.assign(
    (selector: (state: typeof mockWalletState) => unknown) => selector(mockWalletState),
    { getState: () => mockWalletState },
  ),
}));

type DepositStepOptions = {
  conditionId?: string;
  presentation?: "creation" | "detail";
  divisibility?: 1_000 | 1_000_000;
  onRequireWallet?: () => void;
  onCredited?: () => void;
};

function MarketDestination() {
  const location = useLocation();
  return <div data-testid="market-detail-page">{JSON.stringify(location.state)}</div>;
}

function stepTree(options: DepositStepOptions = {}) {
  return (
    <MemoryRouter initialEntries={["/creator/new"]}>
      <Routes>
        <Route
          path="/creator/new"
          element={
            <DepositStep
              conditionId={CONDITION_ID}
              defaultAmountSats={1000}
              outcomeCount={2}
              baseAsset="sat"
              divisibility={1_000}
              {...options}
            />
          }
        />
        <Route path="/markets/:id" element={<MarketDestination />} />
      </Routes>
    </MemoryRouter>
  );
}

function renderStep(options: DepositStepOptions = {}) {
  return render(stepTree(options));
}

async function openFunding() {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Attract Traders" }));
  return user;
}

async function enterFundingAmount(user: ReturnType<typeof userEvent.setup>, amount = "100") {
  const input = screen.getByTestId("amm-funding-custom-budget");
  await waitFor(() => expect(input).toBeEnabled());
  await user.type(input, amount);
}

describe("DepositStep", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  beforeEach(async () => {
    await i18n.changeLanguage("en");
    mockWalletState.mnemonic = "test mnemonic";
    executeBrowserMarketFundingDelivery.mockReset();
    readBrowserMarketFundingHeadId.mockReset();
    getMarketFunderShare.mockReset().mockRejectedValue(new Error("unavailable"));
    readBrowserMarketFundingHeadId.mockResolvedValue(null);
    readBrowserFundingRefusal.mockReset().mockResolvedValue(null);
    executeBrowserMarketFundingDelivery.mockResolvedValue({
      progress: "received",
      transfer: { transferId: "payment-1", requestedAmount: "100000000" },
    });
  });

  it("keeps the creation handoff in the created stage before its five-second transition", () => {
    const timeoutSpy = vi.spyOn(window, "setTimeout");
    const view = renderStep();

    expect(screen.getByText("Market created!")).toBeInTheDocument();
    // The wizard shows no helper subtitle under the heading.
    expect(
      screen.queryByText("You can optionally fund the market maker after creation."),
    ).toBeNull();
    const transition = timeoutSpy.mock.calls.find(([, delay]) => delay === 5_000);
    expect(transition).toBeDefined();

    act(() => (transition?.[0] as () => void)());
    expect(screen.getByText("Fund the market maker")).toBeInTheDocument();

    view.unmount();
    timeoutSpy.mockRestore();
  });

  it("shows the funding cap in sats and clears the refusal on correction", async () => {
    executeBrowserMarketFundingDelivery.mockRejectedValueOnce(new MarketFundingCapError(99000));
    renderStep({ presentation: "detail" });
    const user = userEvent.setup();
    await enterFundingAmount(user);
    const button = screen.getByTestId("confirm-amm-funding");
    await user.click(button);
    expect(await screen.findByRole("alert")).toHaveTextContent(/99 sats/);
    expect(button).toBeDisabled();
    await act(() => i18n.changeLanguage("ja"));
    expect(screen.getByRole("alert")).toHaveTextContent(/上限/);
    const field = screen.getByTestId("amm-funding-custom-budget");
    await user.type(field, "0");
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(button).toBeDisabled();
    await user.clear(field);
    await user.type(field, "99");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(button).toBeEnabled();
  });

  it("reload resumes a received payment and offers only its resume", async () => {
    readBrowserMarketFundingHeadId.mockResolvedValue("payment-1");
    executeBrowserMarketFundingDelivery.mockResolvedValue({
      progress: "received",
      transfer: { transferId: "payment-1", requestedAmount: "100000" },
    });
    renderStep({ presentation: "detail" });
    await waitFor(() => expect(screen.getByTestId("confirm-amm-funding")).toBeEnabled());
    expect(executeBrowserMarketFundingDelivery.mock.calls[0]![0].attempt).toEqual({
      kind: "resume",
      transferId: "payment-1",
    });
    expect(screen.getByTestId("amm-funding-custom-budget")).toHaveValue("100");
    expect(screen.getByTestId("amm-funding-custom-budget")).toBeDisabled();
    expect(screen.getByText("Payment received. Funding the market maker…")).toBeInTheDocument();

    await userEvent.setup().click(screen.getByTestId("confirm-amm-funding"));
    await waitFor(() => expect(executeBrowserMarketFundingDelivery).toHaveBeenCalledTimes(2));
    expect(executeBrowserMarketFundingDelivery.mock.calls[1]![0].attempt).toEqual({
      kind: "resume",
      transferId: "payment-1",
    });
  });

  it("reload of the LIQUIDITY tab offers another funding without an old completion notice", async () => {
    const onCredited = vi.fn();
    readBrowserMarketFundingHeadId.mockResolvedValue("payment-1");
    executeBrowserMarketFundingDelivery.mockResolvedValue({
      progress: "credited",
      transfer: { transferId: "payment-1", requestedAmount: "100000" },
    });
    renderStep({ presentation: "detail", onCredited });
    const input = screen.getByTestId("amm-funding-custom-budget");
    await waitFor(() => expect(input).toBeEnabled());

    // Funding stays open to later makers, so an earlier credit is not announced again.
    expect(screen.queryByText("Market maker funding is complete.")).not.toBeInTheDocument();
    expect(input).toHaveValue("");
    expect(screen.getByTestId("confirm-amm-funding")).toBeDisabled();
    expect(onCredited).toHaveBeenCalledOnce();

    const user = userEvent.setup();
    await user.type(input, "50");
    expect(screen.getByTestId("confirm-amm-funding")).toHaveTextContent("Fund with 50 sats");
    await user.click(screen.getByTestId("confirm-amm-funding"));
    await waitFor(() => expect(executeBrowserMarketFundingDelivery).toHaveBeenCalledTimes(2));
    expect(executeBrowserMarketFundingDelivery.mock.calls[1]![0].attempt).toEqual({
      kind: "begin",
      expectedPreviousTransferId: "payment-1",
      newAttemptId: expect.any(String),
      requestedAmount: "50000",
    });
  });

  const openPayment = (refusal: { closed: boolean } | null) => {
    const transfer = { transferId: "payment-1", requestedAmount: "100000" };
    const progress = refusal === null ? "pending" : "rejected";
    readBrowserMarketFundingHeadId.mockResolvedValue(transfer.transferId);
    readBrowserFundingRefusal.mockResolvedValue(refusal && { ...transfer, ...refusal });
    executeBrowserMarketFundingDelivery.mockResolvedValue({ progress, transfer });
  };

  it.each([
    ["creation", "en", "This payment was refused.", "Portfolio"],
    ["detail", "ja", "この支払いは受け付けられませんでした。", "ポートフォリオ"],
  ] as const)("shows one line and one link for a refused payment (%s, %s)", async (...texts) => {
    const [presentation, language, line, link] = texts;
    await i18n.changeLanguage(language);
    openPayment({ closed: false });
    renderStep({ presentation });
    if (presentation === "creation")
      await userEvent.click(screen.getByRole("button", { name: "Attract Traders" }));

    expect(await screen.findByRole("status")).toHaveTextContent(line);
    const portfolio = screen.getByRole("link", { name: link });
    expect(portfolio).toHaveAttribute("href", "/portfolio?tab=closed");
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.queryAllByRole("button")).toHaveLength(presentation === "creation" ? 1 : 0);
  });

  it.each([
    { name: "at start", isMounted: false },
    { name: "while another tab changes the payment", isMounted: true },
  ])("offers a new payment when the ecash is back $name", async ({ isMounted }) => {
    openPayment(isMounted ? null : { closed: true });
    const view = renderStep({ presentation: "detail" });
    if (isMounted) {
      await screen.findByText("Awaiting payment…");
      openPayment({ closed: false });
      await act(storeChanged);
      expect(screen.getByRole("status")).toHaveTextContent("This payment was refused.");
      openPayment({ closed: true });
      await act(storeChanged);
    }
    const input = screen.getByTestId("amm-funding-custom-budget");
    await waitFor(() => expect(input).toBeEnabled());
    expect(input).toHaveValue("");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.queryByText("Awaiting payment…")).not.toBeInTheDocument();

    await userEvent.type(input, "50");
    await userEvent.click(screen.getByTestId("confirm-amm-funding"));
    await waitFor(() => expect(executeBrowserMarketFundingDelivery).toHaveBeenCalledTimes(2));
    const { attempt } = executeBrowserMarketFundingDelivery.mock.calls[1]![0];
    expect(attempt).toMatchObject({ kind: "begin", expectedPreviousTransferId: "payment-1" });

    // The payment of another market is not complete because this one was.
    readBrowserMarketFundingHeadId.mockResolvedValue("payment-2");
    executeBrowserMarketFundingDelivery.mockRejectedValue(new Error("offline"));
    view.rerender(stepTree({ presentation: "detail", conditionId: "b".repeat(64) }));
    expect(await screen.findByText(/payment is not confirmed yet/)).toBeInTheDocument();
    expect(input).toBeDisabled();
  });

  it("keeps a returned payment closed when an old pending answer arrives", async () => {
    openPayment(null);
    renderStep({ presentation: "detail" });
    await screen.findByText("Awaiting payment…");
    let arrive!: (result: unknown) => void;
    const late = new Promise((resolve) => (arrive = resolve));
    executeBrowserMarketFundingDelivery.mockReturnValueOnce(late);
    await act(async () => hub!.onConnected!());

    // Another tab stores the refusal and takes the ecash back. Only then the answer arrives.
    readBrowserFundingRefusal.mockResolvedValue({ transferId: "payment-1", closed: true });
    await act(storeChanged);
    const transfer = { transferId: "payment-1", requestedAmount: "100000" };
    await act(async () => arrive({ progress: "pending", transfer }));
    expect(screen.getByTestId("amm-funding-custom-budget")).toBeEnabled();
    expect(screen.getByTestId("amm-funding-custom-budget")).toHaveValue("");
    const button = screen.getByTestId("confirm-amm-funding");
    expect(button).toHaveTextContent("Fund with 0 sats");
    expect(hub).toBeUndefined();
    await userEvent.click(button);
    expect(executeBrowserMarketFundingDelivery).toHaveBeenCalledTimes(2);
  });

  it("clears the funded amount after a credit so the same payment is not offered again", async () => {
    executeBrowserMarketFundingDelivery.mockResolvedValueOnce({
      progress: "credited",
      transfer: { transferId: "payment-1", requestedAmount: "500000" },
    });
    renderStep({ presentation: "detail" });
    const user = userEvent.setup();
    await enterFundingAmount(user, "500");

    await user.click(screen.getByTestId("confirm-amm-funding"));

    await screen.findByText("Market maker funding is complete.");
    expect(screen.getByTestId("amm-funding-custom-budget")).toHaveValue("");
    expect(screen.getByTestId("confirm-amm-funding")).toBeDisabled();
    expect(screen.queryByText("Fund with 500 sats")).not.toBeInTheDocument();
  });

  it("labels the funding head read as loading, not as a payment", async () => {
    let resolveHead!: (value: string | null) => void;
    readBrowserMarketFundingHeadId.mockReturnValueOnce(
      new Promise<string | null>((resolve) => {
        resolveHead = resolve;
      }),
    );
    renderStep({ presentation: "detail" });

    const confirm = screen.getByTestId("confirm-amm-funding");
    expect(confirm).toBeDisabled();
    expect(confirm).toHaveTextContent("Loading…");
    expect(confirm).not.toHaveTextContent("Paying from wallet…");

    await act(async () => resolveHead(null));
    expect(confirm).not.toHaveTextContent("Loading…");
  });

  it("refreshes after credited receipt recovery without replaying success presentation", async () => {
    readBrowserMarketFundingHeadId.mockResolvedValue("payment-1");
    const transfer = { transferId: "payment-1", requestedAmount: "100000" };
    let resolveResume!: (value: { progress: "credited"; transfer: typeof transfer }) => void;
    executeBrowserMarketFundingDelivery.mockReturnValueOnce(
      new Promise<{ progress: "credited"; transfer: typeof transfer }>((resolve) => {
        resolveResume = resolve;
      }),
    );
    const outdatedRefresh = vi.fn();
    const currentRefresh = vi.fn();
    const timeoutSpy = vi.spyOn(window, "setTimeout");
    const view = renderStep({ onCredited: outdatedRefresh });

    await waitFor(() => expect(executeBrowserMarketFundingDelivery).toHaveBeenCalledTimes(1));
    const navigationTimerCount = timeoutSpy.mock.calls.filter(
      ([, delay]) => delay === 5_000,
    ).length;
    expect(navigationTimerCount).toBe(1);
    view.rerender(stepTree({ onCredited: currentRefresh }));
    expect(executeBrowserMarketFundingDelivery).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveResume({ progress: "credited", transfer });
    });

    await waitFor(() => expect(currentRefresh).toHaveBeenCalledTimes(1));
    expect(outdatedRefresh).not.toHaveBeenCalled();
    expect(executeBrowserMarketFundingDelivery).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Market maker funding is complete.")).not.toBeInTheDocument();
    expect(screen.queryByTestId("market-detail-page")).not.toBeInTheDocument();
    expect(timeoutSpy.mock.calls.filter(([, delay]) => delay === 5_000)).toHaveLength(
      navigationTimerCount,
    );
    timeoutSpy.mockRestore();
  });

  it("restores a credited payment in the creation wizard as the funded state", async () => {
    readBrowserMarketFundingHeadId.mockResolvedValue("payment-1");
    executeBrowserMarketFundingDelivery.mockResolvedValue({
      progress: "credited",
      transfer: { transferId: "payment-1", requestedAmount: "100000" },
    });
    renderStep();
    await waitFor(() => expect(executeBrowserMarketFundingDelivery).toHaveBeenCalledOnce());
    await openFunding();

    await waitFor(() => expect(screen.getByTestId("amm-funding-custom-budget")).toBeEnabled());
    expect(screen.getByText("Market maker funding is complete.")).toBeInTheDocument();
    expect(screen.getByTestId("amm-funding-custom-budget")).toHaveValue("");
    expect(screen.getByTestId("confirm-amm-funding")).toBeDisabled();
    expect(screen.queryByTestId("amm-funding-success")).not.toBeInTheDocument();
  });

  it("announces a LIQUIDITY credit only in the visit that made it", async () => {
    readBrowserMarketFundingHeadId.mockResolvedValue("payment-1");
    const transfer = { transferId: "payment-1", requestedAmount: "100000" };
    executeBrowserMarketFundingDelivery
      .mockResolvedValueOnce({ progress: "received", transfer })
      .mockResolvedValue({ progress: "credited", transfer });
    const view = renderStep({ presentation: "detail" });
    await screen.findByText("Payment received. Funding the market maker…");
    await userEvent.setup().click(screen.getByTestId("confirm-amm-funding"));
    await screen.findByText("Market maker funding is complete.");

    view.unmount();
    renderStep({ presentation: "detail" });
    await waitFor(() => expect(screen.getByTestId("amm-funding-custom-budget")).toBeEnabled());
    // A later visit does not offer the same amount again and does not repeat the notice.
    expect(screen.getByTestId("amm-funding-custom-budget")).toHaveValue("");
    expect(screen.queryByText("Market maker funding is complete.")).not.toBeInTheDocument();
    expect(screen.getByTestId("confirm-amm-funding")).toBeDisabled();
    expect(executeBrowserMarketFundingDelivery).toHaveBeenCalledTimes(3);
    expect(executeBrowserMarketFundingDelivery.mock.calls[2]![0].attempt).toEqual({
      kind: "resume",
      transferId: "payment-1",
    });
  });

  it("retries a failed head read without creating a payment", async () => {
    readBrowserMarketFundingHeadId.mockRejectedValueOnce(new Error("wallet read unavailable"));
    renderStep({ presentation: "detail" });
    expect(await screen.findByRole("alert")).toBe(screen.getByTestId("amm-funding-error"));
    expect(screen.getByTestId("confirm-amm-funding")).toBeDisabled();
    await userEvent.setup().click(screen.getByRole("button", { name: "Retry wallet payment" }));
    await waitFor(() => expect(readBrowserMarketFundingHeadId).toHaveBeenCalledTimes(2));
    expect(executeBrowserMarketFundingDelivery).not.toHaveBeenCalled();
  });

  it("ignores a late funding head from the previous condition", async () => {
    let resolvePrevious!: (value: string) => void;
    readBrowserMarketFundingHeadId.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        resolvePrevious = resolve;
      }),
    );
    const step = (conditionId: string) => (
      <MemoryRouter>
        <DepositStep
          conditionId={conditionId}
          presentation="detail"
          defaultAmountSats={1000}
          outcomeCount={2}
          baseAsset="sat"
          divisibility={1_000}
        />
      </MemoryRouter>
    );
    const view = render(step(CONDITION_ID));
    expect(screen.getByTestId("amm-funding-custom-budget")).toBeDisabled();
    view.rerender(step("b".repeat(64)));
    await waitFor(() => expect(screen.getByTestId("amm-funding-custom-budget")).toBeEnabled());

    await act(async () => resolvePrevious("previous-condition-payment"));

    expect(executeBrowserMarketFundingDelivery).not.toHaveBeenCalled();
    expect(screen.getByTestId("amm-funding-custom-budget")).toHaveValue("");
  });

  it("starts directly in funding presentation for market detail", () => {
    const timeoutSpy = vi.spyOn(window, "setTimeout");
    renderStep({ presentation: "detail" });

    expect(screen.getByText("Fund the market maker")).toBeInTheDocument();
    expect(screen.queryByTestId("skip-amm-funding")).not.toBeInTheDocument();
    expect(
      screen.queryByText("Use up to three decimal places. The exact amount you enter is funded."),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("amm-funding-custom-budget")).not.toHaveAttribute("aria-describedby");
    expect(screen.queryByText("Market created!")).not.toBeInTheDocument();
    expect(timeoutSpy.mock.calls.some(([, delay]) => delay === 5_000)).toBe(false);
    timeoutSpy.mockRestore();
  });

  it.each([
    ["en", "These funds become the market's initial liquidity and are not returned."],
    ["ja", "この資金はマーケットの初期流動性となり、返還されません。"],
  ])("states that funding is not returned in %s", async (language, disclosure) => {
    await i18n.changeLanguage(language);
    renderStep({ presentation: "detail" });

    expect(screen.getByText(disclosure)).toBeInTheDocument();
  });

  it.each([
    ["creation", "en", "You can cash out a share of the bot's fees after the market ends."],
    ["detail", "ja", "マーケット終了後、ボットの手数料の一部を受け取れます。"],
  ] as const)(
    "adds one line about the share to %s funding in %s when the market has a rate",
    async (presentation, language, line) => {
      getMarketFunderShare.mockResolvedValue({ conditionId: CONDITION_ID, rateBps: 5_000 });
      renderStep({ presentation });
      if (presentation === "creation") await openFunding();
      await act(async () => {
        await i18n.changeLanguage(language);
      });

      expect(await screen.findByText(line)).toBeInTheDocument();
      expect(getMarketFunderShare.mock.calls.map(([conditionId]) => conditionId)).toEqual([
        CONDITION_ID,
      ]);
      expect(document.body.textContent).not.toMatch(/50\s*%|5[,.]?000/);
    },
  );

  it.each([
    ["a zero rate", async () => ({ rateBps: 0 })],
    ["no rate", async () => ({ rateBps: null })],
    ["a failed read", async () => Promise.reject(new Error("unavailable"))],
  ])("promises no share with %s", async (_case, answer) => {
    getMarketFunderShare.mockImplementation(answer);
    renderStep({ presentation: "detail" });
    await waitFor(() => expect(getMarketFunderShare).toHaveBeenCalledOnce());
    await act(async () => {});

    expect(screen.queryByText(/share of the bot's fees/)).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it.each([
    [
      "creation",
      "en",
      "What is this?",
      "https://bitcasterdoc.com/user-guide/core-concepts/funding-bot-liquidity/",
    ],
    [
      "detail",
      "ja",
      "これは何？",
      "https://bitcasterdoc.com/ja/user-guide/core-concepts/funding-bot-liquidity/",
    ],
  ] as const)(
    "links %s funding to the user guide in %s",
    async (presentation, language, label, href) => {
      renderStep({ presentation });
      if (presentation === "creation") await openFunding();
      await act(async () => {
        await i18n.changeLanguage(language);
      });

      const link = screen.getByRole("link", { name: label });
      expect(link).toHaveAttribute("href", href);
      expect(link).toHaveAttribute("target", "_blank");
      expect(link).toHaveAttribute("rel", "noopener noreferrer");
    },
  );

  it.each(["creation", "detail"] as const)(
    "reports completed %s funding in Japanese without a credited label",
    async (presentation) => {
      await i18n.changeLanguage("ja");
      executeBrowserMarketFundingDelivery.mockResolvedValueOnce({
        progress: "credited",
        transfer: { transferId: "payment-1", requestedAmount: "100000" },
      });
      renderStep({ presentation });
      const user = userEvent.setup();
      if (presentation === "creation") {
        await user.click(screen.getByRole("button", { name: "トレーダーを集める" }));
      }
      await enterFundingAmount(user);

      await user.click(screen.getByTestId("confirm-amm-funding"));

      expect(
        await screen.findByText("マーケットメイカーへの資金提供が完了しました。"),
      ).toBeInTheDocument();
      expect(screen.queryByText(/クレジット済み/)).not.toBeInTheDocument();
    },
  );

  it.each([
    ["pending", "Awaiting payment…"],
    ["received", "Payment received. Funding the market maker…"],
    ["credited", "Market maker funding is complete."],
  ] as const)("renders %s funding progress honestly", async (progress, message) => {
    const onCredited = vi.fn();
    executeBrowserMarketFundingDelivery.mockResolvedValueOnce({
      progress,
      transfer: { transferId: "payment-1", requestedAmount: "100000" },
    });
    renderStep({ presentation: "detail", onCredited });
    const user = userEvent.setup();
    await enterFundingAmount(user);

    await user.click(screen.getByTestId("confirm-amm-funding"));

    await screen.findByText(message);
    expect(onCredited).toHaveBeenCalledTimes(progress === "credited" ? 1 : 0);
  });

  it("uses the durable market-funding adapter without a legacy deposit request", async () => {
    renderStep();
    const user = await openFunding();
    await enterFundingAmount(user);

    await user.click(screen.getByTestId("confirm-amm-funding"));

    await waitFor(() => {
      expect(executeBrowserMarketFundingDelivery).toHaveBeenCalledWith(
        expect.objectContaining({
          accountSubject: "subject-1",
          mintUrl: "https://mint.example",
          unit: "msat",
          divisibility: 1_000,
          attempt: expect.objectContaining({
            kind: "begin",
            expectedPreviousTransferId: null,
            requestedAmount: "100000",
          }),
        }),
      );
    });
    expect(screen.getByText("Payment received. Funding the market maker…")).toBeInTheDocument();
  });

  it("checks the exact pending payment on an owner notice and only announces verified credit", async () => {
    const transfer = { transferId: "payment-1", requestedAmount: "100000" };
    executeBrowserMarketFundingDelivery
      .mockResolvedValueOnce({ progress: "pending", transfer })
      .mockResolvedValueOnce({ progress: "received", transfer })
      .mockResolvedValueOnce({ progress: "credited", transfer });
    const onCredited = vi.fn();
    renderStep({ presentation: "detail", onCredited });
    const user = userEvent.setup();
    await enterFundingAmount(user);
    await user.click(screen.getByTestId("confirm-amm-funding"));
    expect(screen.getByText("Awaiting payment…")).toBeInTheDocument();

    await act(async () => hub!.onResyncRequired!("a".repeat(32)));
    expect(executeBrowserMarketFundingDelivery.mock.calls[1]![0].attempt).toEqual({
      kind: "refresh",
      transferId: "payment-1",
    });
    expect(screen.getByText("Payment received. Funding the market maker…")).toBeInTheDocument();
    expect(onCredited).not.toHaveBeenCalled();
    await act(async () => hub!.onResyncRequired!("a".repeat(32)));
    expect(executeBrowserMarketFundingDelivery).toHaveBeenCalledTimes(2);
    await act(async () => hub!.onResyncRequired!("b".repeat(32)));
    expect(screen.getByText("Market maker funding is complete.")).toBeInTheDocument();
    expect(onCredited).toHaveBeenCalledOnce();
    expect(hub).toBeUndefined();
  });

  it("checks once on connect and reconnect, without polling or losing explicit retry", async () => {
    const transfer = { transferId: "payment-1", requestedAmount: "100000" };
    readBrowserMarketFundingHeadId.mockResolvedValue("payment-1");
    executeBrowserMarketFundingDelivery.mockResolvedValue({ progress: "pending", transfer });
    vi.useFakeTimers();
    renderStep({ presentation: "detail" });
    await act(async () => vi.advanceTimersByTimeAsync(600_000));
    expect(executeBrowserMarketFundingDelivery).toHaveBeenCalledOnce();
    await act(async () => hub!.onConnected!());
    expect(executeBrowserMarketFundingDelivery).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(600_000));
    expect(executeBrowserMarketFundingDelivery).toHaveBeenCalledTimes(2);
    await act(async () =>
      fireEvent.click(screen.getByRole("button", { name: "Retry wallet payment" })),
    );
    expect(executeBrowserMarketFundingDelivery.mock.calls[2]![0].attempt).toEqual({
      kind: "resume",
      transferId: "payment-1",
    });
    executeBrowserMarketFundingDelivery.mockResolvedValueOnce({ progress: "credited", transfer });
    await act(async () => hub!.onReconnected!());
    expect(executeBrowserMarketFundingDelivery).toHaveBeenCalledTimes(4);
    expect(screen.getByText("Market maker funding is complete.")).toBeInTheDocument();
  });

  it("keeps a failed submission visible through a pending refresh and offers retry", async () => {
    const transfer = { transferId: "payment-1", requestedAmount: "100000" };
    readBrowserMarketFundingHeadId.mockResolvedValue(transfer.transferId);
    executeBrowserMarketFundingDelivery
      .mockResolvedValueOnce({ progress: "pending", transfer, submissionFailed: true })
      .mockResolvedValueOnce({ progress: "pending", transfer });
    renderStep({ presentation: "detail" });
    await screen.findByText("Awaiting payment…");
    await act(async () => hub!.onConnected!());
    expect(screen.getByRole("alert")).toHaveTextContent("The payment is not confirmed yet.");
    expect(screen.getByRole("button", { name: "Retry wallet payment" })).toBeEnabled();
  });

  it("retries a failed status read once without reporting a payment error", async () => {
    readBrowserMarketFundingHeadId.mockResolvedValue("payment-1");
    renderStep({ presentation: "detail" });
    await screen.findByText("Payment received. Funding the market maker…");
    executeBrowserMarketFundingDelivery.mockRejectedValue(new Error("429"));
    await act(async () => hub!.onResyncRequired!("c".repeat(32)));
    expect(executeBrowserMarketFundingDelivery).toHaveBeenCalledTimes(3);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps a completion notice that arrives during a pending status read", async () => {
    const transfer = { transferId: "payment-1", requestedAmount: "100000" };
    let finish!: () => void;
    readBrowserMarketFundingHeadId.mockResolvedValue(transfer.transferId);
    executeBrowserMarketFundingDelivery
      .mockResolvedValueOnce({ progress: "pending", transfer })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve({ progress: "pending", transfer });
          }),
      )
      .mockResolvedValueOnce({ progress: "credited", transfer });
    renderStep();
    await openFunding();
    await act(async () => hub!.onConnected!());
    await act(async () => hub!.onResyncRequired!("d".repeat(32)));
    expect(executeBrowserMarketFundingDelivery).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId("amm-funding-success")).toBeNull();
    await act(async () => finish());
    expect(screen.getByTestId("amm-funding-success")).toBeInTheDocument();
    expect(executeBrowserMarketFundingDelivery).toHaveBeenCalledTimes(3);
  });

  it("navigates only after credited status", async () => {
    const timeoutSpy = vi.spyOn(window, "setTimeout");
    executeBrowserMarketFundingDelivery.mockResolvedValueOnce({
      progress: "credited",
      transfer: { transferId: "payment-1", requestedAmount: "100000000" },
    });
    renderStep();
    const user = await openFunding();
    await enterFundingAmount(user);
    timeoutSpy.mockClear();

    await user.click(screen.getByTestId("confirm-amm-funding"));
    await screen.findByText("Market maker funding is complete.");
    const call = timeoutSpy.mock.calls.find(([, delay]) => delay === 5_000);
    expect(call).toBeDefined();
    act(() => (call?.[0] as () => void)());
    expect(JSON.parse(screen.getByTestId("market-detail-page").textContent!)).toEqual({
      createdMarket: { conditionId: CONDITION_ID, acknowledgedAt: expect.any(Number) },
    });
    timeoutSpy.mockRestore();
  });

  it("does not schedule timers or navigate after credited in detail presentation", async () => {
    const timeoutSpy = vi.spyOn(window, "setTimeout");
    executeBrowserMarketFundingDelivery.mockResolvedValueOnce({
      progress: "credited",
      transfer: { transferId: "payment-1", requestedAmount: "100000" },
    });
    renderStep({ presentation: "detail" });
    const user = userEvent.setup();
    await enterFundingAmount(user);

    expect(timeoutSpy.mock.calls.some(([, delay]) => delay === 5_000)).toBe(false);
    await user.click(screen.getByTestId("confirm-amm-funding"));
    await screen.findByText("Market maker funding is complete.");
    expect(timeoutSpy.mock.calls.some(([, delay]) => delay === 5_000)).toBe(false);
    expect(screen.queryByTestId("market-detail-page")).not.toBeInTheDocument();
    timeoutSpy.mockRestore();
  });

  it("shows the five-second success countdown without restarting it on callback changes", async () => {
    executeBrowserMarketFundingDelivery.mockResolvedValueOnce({
      progress: "credited",
      transfer: { transferId: "payment-1", requestedAmount: "100000" },
    });
    const onCredited = vi.fn();
    vi.useFakeTimers();
    const view = renderStep({ onCredited });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Attract Traders" })));
    fireEvent.change(screen.getByTestId("amm-funding-custom-budget"), { target: { value: "100" } });
    const submit = screen.getByTestId("confirm-amm-funding");
    await act(async () => {
      fireEvent.click(submit);
      fireEvent.click(submit);
    });
    expect(executeBrowserMarketFundingDelivery).toHaveBeenCalledTimes(1);
    expect(onCredited).toHaveBeenCalledOnce();
    expect(screen.getByTestId("amm-funding-success")).toBeInTheDocument();
    expect(screen.queryByTestId("amm-funding-custom-budget")).not.toBeInTheDocument();
    expect(
      screen.getByRole("progressbar", { name: "Market navigation countdown" }),
    ).toHaveAttribute("aria-valuenow", "100");
    act(() => vi.advanceTimersByTime(2_500));
    expect(screen.getByTestId("amm-funding-success-progress")).toHaveStyle({ width: "50%" });
    view.rerender(stepTree({ onCredited: vi.fn() }));
    act(() => vi.advanceTimersByTime(2_499));
    expect(screen.queryByTestId("market-detail-page")).not.toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByTestId("market-detail-page")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(5_000));
    expect(onCredited).toHaveBeenCalledOnce();
  });

  it("keeps the success screen and its countdown through a language change", async () => {
    executeBrowserMarketFundingDelivery.mockResolvedValueOnce({
      progress: "credited",
      transfer: { transferId: "payment-1", requestedAmount: "100000" },
    });
    vi.useFakeTimers();
    renderStep();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Attract Traders" })));
    fireEvent.change(screen.getByTestId("amm-funding-custom-budget"), { target: { value: "100" } });
    await act(async () => fireEvent.click(screen.getByTestId("confirm-amm-funding")));
    expect(screen.getByTestId("amm-funding-success")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(2_000));

    await act(async () => {
      await i18n.changeLanguage("ja");
    });

    // A language change must not reread the funding head or offer a second payment.
    expect(screen.getByTestId("amm-funding-success")).toHaveTextContent(
      "マーケットメイカーへの資金提供が完了しました。",
    );
    expect(screen.queryByTestId("confirm-amm-funding")).not.toBeInTheDocument();
    expect(readBrowserMarketFundingHeadId).toHaveBeenCalledOnce();
    expect(executeBrowserMarketFundingDelivery).toHaveBeenCalledOnce();
    act(() => vi.advanceTimersByTime(2_999));
    expect(screen.queryByTestId("market-detail-page")).not.toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByTestId("market-detail-page")).toBeInTheDocument();
  });

  it("keeps a pending detail payment and its completion subscription through a language change", async () => {
    const transfer = { transferId: "payment-1", requestedAmount: "100000" };
    executeBrowserMarketFundingDelivery
      .mockResolvedValueOnce({ progress: "pending", transfer })
      .mockResolvedValueOnce({ progress: "credited", transfer });
    vi.useFakeTimers();
    renderStep({ presentation: "detail" });
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    fireEvent.change(screen.getByTestId("amm-funding-custom-budget"), { target: { value: "100" } });
    await act(async () => fireEvent.click(screen.getByTestId("confirm-amm-funding")));
    expect(screen.getByText("Awaiting payment…")).toBeInTheDocument();

    await act(async () => {
      await i18n.changeLanguage("ja");
    });

    expect(readBrowserMarketFundingHeadId).toHaveBeenCalledOnce();
    expect(screen.getByTestId("amm-funding-custom-budget")).toBeDisabled();
    await act(async () => hub!.onResyncRequired!("c".repeat(32)));
    expect(screen.getByText("マーケットメイカーへの資金提供が完了しました。")).toBeInTheDocument();
  });

  it.each(["unmount", "wallet change"])("cleans up the success countdown on %s", async (change) => {
    executeBrowserMarketFundingDelivery.mockResolvedValueOnce({
      progress: "credited",
      transfer: { transferId: "payment-1", requestedAmount: "100000" },
    });
    vi.useFakeTimers();
    const view = renderStep();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Attract Traders" })));
    fireEvent.change(screen.getByTestId("amm-funding-custom-budget"), { target: { value: "100" } });
    await act(async () => fireEvent.click(screen.getByTestId("confirm-amm-funding")));
    expect(screen.getByTestId("amm-funding-success")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(2_000));
    if (change === "unmount") view.unmount();
    else {
      mockWalletState.mnemonic = "replacement test mnemonic";
      await act(async () => view.rerender(stepTree()));
      expect(screen.queryByTestId("amm-funding-success")).not.toBeInTheDocument();
    }
    act(() => vi.advanceTimersByTime(5_000));
    expect(screen.queryByTestId("market-detail-page")).not.toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("forwards the supplied market divisibility to the funding adapter", async () => {
    renderStep({ presentation: "detail", divisibility: 1_000_000 });
    const user = userEvent.setup();
    await enterFundingAmount(user, "100000");

    await user.click(screen.getByTestId("confirm-amm-funding"));

    await waitFor(() => {
      expect(executeBrowserMarketFundingDelivery).toHaveBeenCalledWith(
        expect.objectContaining({
          divisibility: 1_000_000,
          attempt: expect.objectContaining({ requestedAmount: "100000000" }),
        }),
      );
    });
  });

  it("rejects an inexact custom amount before invoking the funding adapter", async () => {
    renderStep({ presentation: "detail", divisibility: 1_000_000 });
    const user = userEvent.setup();

    await enterFundingAmount(user, "1");
    await user.tab();

    const message = "Enter an amount divisible by 1000000 market subunits.";
    const input = screen.getByTestId("amm-funding-custom-budget");
    expect(screen.getByTestId("amm-funding-amount-error")).toHaveTextContent(message);
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveAccessibleDescription(message);
    expect(screen.getByTestId("confirm-amm-funding")).toBeDisabled();
    await user.click(screen.getByTestId("confirm-amm-funding"));
    expect(executeBrowserMarketFundingDelivery).not.toHaveBeenCalled();
  });

  it("shows the funding amount rule next to the field after the user leaves it", async () => {
    renderStep({ presentation: "detail" });
    const user = userEvent.setup();
    const input = screen.getByTestId("amm-funding-custom-budget");

    // "1." is a partial entry of "1.0". It is not an error while the user types.
    await enterFundingAmount(user, "1.");
    expect(screen.queryByTestId("amm-funding-amount-error")).not.toBeInTheDocument();
    expect(input).toHaveAttribute("aria-invalid", "false");
    expect(screen.getByTestId("confirm-amm-funding")).toBeDisabled();

    await user.tab();
    const message = "Enter a positive sats amount with up to three decimal places.";
    const error = screen.getByTestId("amm-funding-amount-error");
    expect(error).toHaveAttribute("role", "alert");
    expect(error).toHaveTextContent(message);
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveAccessibleDescription(message);

    await user.type(input, "0");
    expect(input).toHaveValue("1.0");
    expect(screen.queryByTestId("amm-funding-amount-error")).not.toBeInTheDocument();
    expect(input).toHaveAttribute("aria-invalid", "false");
    expect(input).not.toHaveAttribute("aria-describedby");
    expect(screen.getByTestId("confirm-amm-funding")).toBeEnabled();
  });

  it.each(["0", "0.000"])(
    "states only the positive amount rule for %s after the user leaves the field",
    async (amount) => {
      renderStep({ presentation: "detail" });
      const user = userEvent.setup();
      await enterFundingAmount(user, amount);
      await user.tab();
      const error = screen.getByTestId("amm-funding-amount-error");
      expect(error).toHaveTextContent("Enter an amount greater than 0 sats.");
      expect(error).not.toHaveTextContent(/decimal/);
      expect(screen.getByTestId("confirm-amm-funding")).toBeDisabled();
    },
  );

  it("converts the exact sats field through the SDK parser", async () => {
    renderStep({ presentation: "detail" });
    const user = userEvent.setup();

    await enterFundingAmount(user, "1.000");
    await user.click(screen.getByTestId("confirm-amm-funding"));

    await waitFor(() => {
      expect(executeBrowserMarketFundingDelivery).toHaveBeenCalledWith(
        expect.objectContaining({ attempt: expect.objectContaining({ requestedAmount: "1000" }) }),
      );
    });
  });

  it("reflects the immutable resumed transfer amount in the exact sats field", async () => {
    executeBrowserMarketFundingDelivery.mockResolvedValueOnce({
      progress: "received",
      transfer: { transferId: "payment-1", requestedAmount: "200000" },
    });
    renderStep({ presentation: "detail" });
    const user = userEvent.setup();

    await enterFundingAmount(user, "100");
    await user.click(screen.getByTestId("confirm-amm-funding"));

    await screen.findByText("Payment received. Funding the market maker…");
    expect(screen.getByTestId("amm-funding-custom-budget")).toHaveValue("200");
  });

  it("skips funding without invoking the wallet delivery adapter", async () => {
    renderStep();
    const user = await openFunding();

    await user.click(screen.getByTestId("skip-amm-funding"));

    expect(screen.getByTestId("market-detail-page")).toBeInTheDocument();
    expect(executeBrowserMarketFundingDelivery).not.toHaveBeenCalled();
  });

  it("invokes the caller wallet chooser before detail funding when no wallet exists", async () => {
    mockWalletState.mnemonic = "";
    const onRequireWallet = vi.fn();
    renderStep({ presentation: "detail", onRequireWallet });
    const user = userEvent.setup();

    await enterFundingAmount(user);
    await user.click(screen.getByTestId("confirm-amm-funding"));

    expect(onRequireWallet).toHaveBeenCalledOnce();
    expect(executeBrowserMarketFundingDelivery).not.toHaveBeenCalled();
  });

  it("surfaces wallet absence when detail funding has no chooser caller", async () => {
    mockWalletState.mnemonic = "";
    renderStep({ presentation: "detail" });
    const user = userEvent.setup();

    await enterFundingAmount(user);
    await user.click(screen.getByTestId("confirm-amm-funding"));

    expect(
      screen.getByText("Set up a wallet before funding the market maker."),
    ).toBeInTheDocument();
    expect(executeBrowserMarketFundingDelivery).not.toHaveBeenCalled();
  });
});
