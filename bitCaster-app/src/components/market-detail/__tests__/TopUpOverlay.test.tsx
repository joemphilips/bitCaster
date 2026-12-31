import "fake-indexeddb/auto";
import { db } from "@/stores/proof-db";
import { useLoginDialogStore } from "@/stores/loginDialog";
import { openStoredWallet, useWalletStore } from "@/stores/wallet";
import { incompleteAccounts, storeBrowserAccount } from "@/test/secretWriterTabs";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { TopUpOverlay } from "../TopUpOverlay";
import type { OnchainDepositView } from "@/hooks/useOnchainDeposit";
import { MintOperationError } from "@cashu/cashu-ts";
import type { MintPaymentLimits } from "@bitcaster/client-sdk/mintPaymentLimits";

const createBrowserDurableBolt11MintQuote = vi.fn();
const subscribeActiveBrowserDurableBolt11MintQuote = vi.fn();
const hideBrowserDurableBolt11MintQuote = vi.fn();
const decodeWalletIngressToken = vi.fn();
const ingressReceiveCashuToken = vi.fn();

vi.mock("@/lib/browserDurableBolt11MintQuote", () => ({
  createBrowserDurableBolt11MintQuote: (...args: unknown[]) =>
    createBrowserDurableBolt11MintQuote(...args),
  subscribeActiveBrowserDurableBolt11MintQuote: (...args: unknown[]) =>
    subscribeActiveBrowserDurableBolt11MintQuote(...args),
  hideBrowserDurableBolt11MintQuote: (...args: unknown[]) =>
    hideBrowserDurableBolt11MintQuote(...args),
}));

const readBrowserMintPaymentLimits = vi.fn();
const forgetBrowserMintPaymentLimits = vi.fn();

vi.mock("@/lib/mintPaymentLimits", () => ({
  readBrowserMintPaymentLimits: (...args: unknown[]) => readBrowserMintPaymentLimits(...args),
  forgetBrowserMintPaymentLimits: (...args: unknown[]) => forgetBrowserMintPaymentLimits(...args),
}));

const useOnchainDeposit = vi.fn();

vi.mock("@/hooks/useOnchainDeposit", () => ({
  useOnchainDeposit: (...args: unknown[]) => useOnchainDeposit(...args),
}));

vi.mock("@/lib/walletOps", () => ({
  decodeWalletIngressToken: (...args: unknown[]) => decodeWalletIngressToken(...args),
  ingressReceiveCashuToken: (...args: unknown[]) => ingressReceiveCashuToken(...args),
}));

describe("TopUpOverlay", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    createBrowserDurableBolt11MintQuote.mockReset();
    createBrowserDurableBolt11MintQuote.mockResolvedValue(durableQuote());
    subscribeActiveBrowserDurableBolt11MintQuote.mockReset();
    subscribeActiveBrowserDurableBolt11MintQuote.mockResolvedValue(() => undefined);
    hideBrowserDurableBolt11MintQuote.mockReset();
    hideBrowserDurableBolt11MintQuote.mockResolvedValue(undefined);
    decodeWalletIngressToken.mockReset();
    decodeWalletIngressToken.mockResolvedValue({
      mint: "https://mint.example",
      unit: "msat",
      proofs: [{ id: "keyset-msat", amount: 15_000, secret: "incoming", C: "incoming-c" }],
    });
    ingressReceiveCashuToken.mockReset();
    ingressReceiveCashuToken.mockResolvedValue({
      added: false,
      mintUrl: "https://mint.example",
      source: "paste",
      unit: "msat",
      amountSubunits: 15_000,
      baseAsset: "sat",
      proofs: [{ id: "keyset-msat", amount: 15_000, secret: "received", C: "received-c" }],
    });
    storeBrowserAccount({});
    await useWalletStore.persist.rehydrate();
    await openStoredWallet();
    useLoginDialogStore.getState().closeLogin();
    // Limits that never load leave the mint to enforce them.
    readBrowserMintPaymentLimits.mockReset();
    readBrowserMintPaymentLimits.mockReturnValue(new Promise(() => undefined));
    forgetBrowserMintPaymentLimits.mockReset();
    useOnchainDeposit.mockReset().mockReturnValue(null);
  });

  describe.each(["lightning", "ecash"])("%s top-up", (method) => {
    const states = ["visitor", "signer only", "closed database", "open failure"];
    it.each(states)("stops for %s", async (state) => {
      const unavailable = state === "closed database" || state === "open failure";
      if (state === "closed database") db.close();
      else if (state === "open failure") db.close({ disableAutoOpen: false });
      else {
        storeBrowserAccount(incompleteAccounts[state === "visitor" ? 0 : 2][1]);
        await useWalletStore.persist.rehydrate();
      }
      const before = JSON.stringify(localStorage);
      const writes = vi.spyOn(Storage.prototype, "setItem");
      render(
        <TopUpOverlay deficit={5000} baseAsset="sat" onCancel={vi.fn()} onSuccess={vi.fn()} />,
      );
      if (method === "ecash") {
        fireEvent.click(screen.getByTestId("top-up-method-ecash"));
        fireEvent.change(screen.getByTestId("top-up-ecash-input"), {
          target: { value: "cashuB-token" },
        });
      }
      const submit = screen.getByTestId(
        method === "ecash" ? "top-up-ecash-submit" : "top-up-continue",
      );
      if (state === "open failure")
        vi.spyOn(db, "open").mockRejectedValueOnce(new Error("unavailable"));
      await userEvent.click(submit);
      expect(writes).not.toHaveBeenCalled();
      writes.mockRestore();
      expect(JSON.stringify(localStorage) === before).toBe(true);
      if (state !== "open failure") expect(readBrowserMintPaymentLimits).not.toHaveBeenCalled();
      expect(useLoginDialogStore.getState().isOpen).toBe(!unavailable);
      if (unavailable) expect(screen.getByText(i18n.t("wallet.unavailable"))).toBeVisible();
      else
        await act(async () => {
          storeBrowserAccount(state === "visitor" ? incompleteAccounts[1][1] : {});
          await useWalletStore.persist.rehydrate();
          useLoginDialogStore.getState().closeLogin();
        });
      expect(createBrowserDurableBolt11MintQuote).not.toHaveBeenCalled();
      expect(decodeWalletIngressToken).not.toHaveBeenCalled();
      expect(ingressReceiveCashuToken).not.toHaveBeenCalled();
      if (!unavailable) {
        await userEvent.click(submit);
        expect(
          method === "ecash" ? ingressReceiveCashuToken : createBrowserDurableBolt11MintQuote,
        ).toHaveBeenCalledOnce();
      }
    });
  });

  describe("mint deposit limits", () => {
    const PRODUCTION: MintPaymentLimits = { state: "enabled", minSat: 1, maxSat: 200_000 };
    const LIMIT_ERROR = "This mint accepts 1 to 200,000 sats for each deposit. Deposit in parts.";

    it("prefills at most the mint maximum and lets a larger shortfall be paid in parts", async () => {
      readBrowserMintPaymentLimits.mockResolvedValue(PRODUCTION);
      render(
        <TopUpOverlay
          deficit={300_000_000}
          baseAsset="sat"
          onCancel={vi.fn()}
          onSuccess={vi.fn()}
        />,
      );
      expect(readBrowserMintPaymentLimits).toHaveBeenCalledWith("https://mint.example", {
        direction: "deposit",
        method: "bolt11",
        unit: "msat",
      });
      await waitFor(() => expect(screen.getByTestId("top-up-amount-input")).toHaveValue(200_000));
      expect(screen.queryByTestId("top-up-amount-error")).not.toBeInTheDocument();
      expect(screen.getByTestId("top-up-continue")).toBeEnabled();

      await userEvent.click(screen.getByTestId("top-up-continue"));
      await waitFor(() =>
        expect(createBrowserDurableBolt11MintQuote).toHaveBeenCalledWith({
          amount: 200_000_000,
          mintUrl: "https://mint.example",
          unit: "msat",
        }),
      );
    });

    it("caps a whole-sat prefill for a sat proof unit", async () => {
      readBrowserMintPaymentLimits.mockResolvedValue({
        state: "enabled",
        minSat: null,
        maxSat: 1_000,
      });
      render(
        <TopUpOverlay
          deficit={900}
          baseAsset="sat"
          proofUnit="sat"
          onCancel={vi.fn()}
          onSuccess={vi.fn()}
        />,
      );
      expect(readBrowserMintPaymentLimits).toHaveBeenCalledWith("https://mint.example", {
        direction: "deposit",
        method: "bolt11",
        unit: "sat",
      });
      await waitFor(() => expect(screen.getByTestId("top-up-amount-input")).toHaveValue(1_000));
      expect(screen.queryByTestId("top-up-amount-error")).not.toBeInTheDocument();
      expect(screen.getByTestId("top-up-continue")).toBeEnabled();
    });

    it("shows the limit next to the amount only outside the limits and disables Continue", async () => {
      readBrowserMintPaymentLimits.mockResolvedValue(PRODUCTION);
      render(
        <TopUpOverlay deficit={10_000} baseAsset="sat" onCancel={vi.fn()} onSuccess={vi.fn()} />,
      );
      await waitFor(() => expect(readBrowserMintPaymentLimits).toHaveBeenCalled());
      await act(async () => undefined);
      expect(screen.queryByTestId("top-up-amount-error")).not.toBeInTheDocument();

      fireEvent.change(screen.getByTestId("top-up-amount-input"), {
        target: { value: "200001" },
      });
      expect(screen.getByTestId("top-up-amount-error")).toHaveTextContent(LIMIT_ERROR);
      // The same invalid border as the market funding field.
      expect(screen.getByTestId("top-up-amount-input")).toHaveClass("border-red-400");
      expect(screen.getByTestId("top-up-continue")).toBeDisabled();
      await userEvent.click(screen.getByTestId("top-up-continue"));
      expect(createBrowserDurableBolt11MintQuote).not.toHaveBeenCalled();

      fireEvent.change(screen.getByTestId("top-up-amount-input"), {
        target: { value: "200000" },
      });
      expect(screen.queryByTestId("top-up-amount-error")).not.toBeInTheDocument();
      expect(screen.getByTestId("top-up-amount-input")).not.toHaveClass("border-red-400");
      expect(screen.getByTestId("top-up-continue")).toBeEnabled();
    });

    it("maps a mint refusal to the limit message and reads the limits again", async () => {
      readBrowserMintPaymentLimits
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ state: "enabled", minSat: 1, maxSat: 100_000 });
      createBrowserDurableBolt11MintQuote.mockRejectedValueOnce(
        new MintOperationError(
          11006,
          "Amount must be between `1000` and `100000000` is `150000000`",
        ),
      );
      render(
        <TopUpOverlay deficit={10_000} baseAsset="sat" onCancel={vi.fn()} onSuccess={vi.fn()} />,
      );
      fireEvent.change(screen.getByTestId("top-up-amount-input"), {
        target: { value: "150000" },
      });
      await userEvent.click(screen.getByTestId("top-up-continue"));

      expect(await screen.findByTestId("top-up-amount-error")).toHaveTextContent(
        "This mint accepts 1 to 100,000 sats for each deposit. Deposit in parts.",
      );
      expect(forgetBrowserMintPaymentLimits).toHaveBeenCalledWith("https://mint.example");
      expect(screen.getByTestId("top-up-continue")).toBeDisabled();
      expect(screen.queryByText(/Amount must be between/)).not.toBeInTheDocument();
      expect(screen.queryByTestId("bolt11-display")).not.toBeInTheDocument();
    });
  });

  it("opens a top-up with no seed backup warning", () => {
    render(
      <TopUpOverlay deficit={10_000} baseAsset="sat" onCancel={vi.fn()} onSuccess={vi.fn()} />,
    );

    expect(screen.getByTestId("top-up-continue")).toBeEnabled();
    expect(screen.queryByText(/back up/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Later" })).not.toBeInTheDocument();
  });

  it.each([
    [0, 1_000],
    [10_000, 1_000],
    [2_000_000, 2_400],
  ])("starts a shortfall of %i msat at %i sats", (deficit, sats) => {
    render(
      <TopUpOverlay deficit={deficit} baseAsset="sat" onCancel={vi.fn()} onSuccess={vi.fn()} />,
    );
    expect(screen.getByTestId("top-up-amount-input")).toHaveValue(sats);
    expect(screen.getByTestId("top-up-continue")).toBeEnabled();
  });

  it("explains the top-up only in the help beside the title", async () => {
    render(<TopUpOverlay deficit={0} baseAsset="sat" onCancel={vi.fn()} onSuccess={vi.fn()} />);
    const text = i18n.t("topUp.help");
    expect(screen.getByText(text)).not.toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: i18n.t("topUp.helpLabel") }));
    expect(screen.getByText(text)).toBeVisible();
  });

  it("offers an on-chain deposit only when the mint accepts it", async () => {
    const onMethodChange = vi.fn();
    const props = { deficit: 0, baseAsset: "sat", onCancel: vi.fn() } as const;
    const onSuccess = vi.fn();
    const { unmount } = render(<TopUpOverlay {...props} onSuccess={onSuccess} />);
    expect(screen.queryByTestId("top-up-method-onchain")).not.toBeInTheDocument();
    unmount();

    useOnchainDeposit.mockReturnValue(onchainView({ onMethodChange }));
    render(<TopUpOverlay {...props} onSuccess={onSuccess} />);
    await userEvent.click(screen.getByTestId("top-up-method-onchain"));
    expect(onMethodChange).toHaveBeenLastCalledWith("onchain");
    expect(screen.getByTestId("deposit-onchain")).toHaveTextContent("bc1qexample");
    expect(screen.queryByTestId("top-up-amount-input")).not.toBeInTheDocument();
    act(() => useOnchainDeposit.mock.lastCall![0].onMinted());
    expect(onSuccess).toHaveBeenCalledOnce();

    await userEvent.click(screen.getByTestId("top-up-method-lightning"));
    expect(onMethodChange).toHaveBeenLastCalledWith("lightning");
    expect(screen.getByTestId("top-up-amount-input")).toBeInTheDocument();
  });

  it("shows the trade minimum only in an error after the user leaves an amount below it", () => {
    render(
      <TopUpOverlay deficit={10_000} baseAsset="sat" onCancel={vi.fn()} onSuccess={vi.fn()} />,
    );
    const input = screen.getByTestId("top-up-amount-input");
    expect(screen.queryByText(/minimum|at least/i)).not.toBeInTheDocument();
    expect(input).toHaveAttribute("aria-invalid", "false");

    // A partial amount is not an error while the user still types.
    fireEvent.change(input, { target: { value: "9" } });
    expect(screen.queryByTestId("top-up-amount-error")).not.toBeInTheDocument();
    expect(screen.getByTestId("top-up-continue")).toBeDisabled();

    fireEvent.blur(input);
    const message = "Amount must be at least 10 sats to cover the trade.";
    const error = screen.getByTestId("top-up-amount-error");
    expect(error).toHaveAttribute("role", "alert");
    expect(error).toHaveTextContent(message);
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveAccessibleDescription(message);
    expect(screen.getByTestId("top-up-continue")).toBeDisabled();

    fireEvent.change(input, { target: { value: "10" } });
    expect(screen.queryByTestId("top-up-amount-error")).not.toBeInTheDocument();
    expect(input).toHaveAttribute("aria-invalid", "false");
    expect(input).not.toHaveAttribute("aria-describedby");
    expect(screen.getByTestId("top-up-continue")).toBeEnabled();
  });

  it("shows a caller minimum error and no permanent minimum text for a market creation fee", () => {
    render(
      <TopUpOverlay
        deficit={1_500}
        balanceSubunits={1_000}
        feeSubunits={2_500}
        baseAsset="sat"
        minimumErrorDescription="Amount must be at least 1.5 sats to cover the market creation fee."
        onCancel={vi.fn()}
        onSuccess={vi.fn()}
      />,
    );
    const input = screen.getByTestId("top-up-amount-input");
    expect(screen.queryByText(/at least/)).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: "" } });
    fireEvent.blur(input);

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Amount must be at least 1.5 sats to cover the market creation fee.",
    );
    expect(screen.getByTestId("top-up-continue")).toBeDisabled();
  });

  it("shows the full registration fee separately from the top-up deficit", () => {
    render(
      <TopUpOverlay
        deficit={1_500}
        balanceSubunits={1_000}
        feeSubunits={2_500}
        baseAsset="sat"
        onCancel={vi.fn()}
        onSuccess={vi.fn()}
      />,
    );

    expect(screen.getByText("Registration fee")).toBeInTheDocument();
    expect(screen.getByText("2.5 sats")).toBeInTheDocument();
    expect(screen.getByText("Your balance")).toBeInTheDocument();
    expect(screen.getByText("1 sats")).toBeInTheDocument();
    expect(screen.getByText("Top-up needed")).toBeInTheDocument();
    expect(screen.getByText("1.5 sats")).toBeInTheDocument();
  });

  it("adds the unit-aware top-up buffer and converts sat-market subunits to sats for the invoice", async () => {
    const user = userEvent.setup();

    render(
      <TopUpOverlay deficit={5_000_000} baseAsset="sat" onCancel={vi.fn()} onSuccess={vi.fn()} />,
    );

    expect(screen.queryByText(/minimum|at least/i)).not.toBeInTheDocument();
    expect(screen.getByTestId("top-up-amount-input")).toHaveValue(6_000);

    await user.click(screen.getByTestId("top-up-continue"));

    await waitFor(() => {
      expect(createBrowserDurableBolt11MintQuote).toHaveBeenCalledWith({
        amount: 6_000_000,
        mintUrl: "https://mint.example",
        unit: "msat",
      });
    });
  });

  it("shows the invoice only after durable creation resolves and suppresses rapid double-fire", async () => {
    let resolveQuote: (value: ReturnType<typeof durableQuote>) => void;
    createBrowserDurableBolt11MintQuote.mockImplementationOnce(
      () => new Promise((resolve) => (resolveQuote = resolve)),
    );
    render(
      <TopUpOverlay deficit={10_000} baseAsset="sat" onCancel={vi.fn()} onSuccess={vi.fn()} />,
    );

    await userEvent.click(screen.getByTestId("top-up-continue"));
    await userEvent.click(screen.getByTestId("top-up-continue"));
    await waitFor(() => expect(createBrowserDurableBolt11MintQuote).toHaveBeenCalledOnce());
    expect(screen.queryByTestId("bolt11-display")).not.toBeInTheDocument();

    await act(async () => resolveQuote!(durableQuote()));
    expect(await screen.findByTestId("bolt11-display")).toHaveTextContent("lnbc1example");
  });

  it("rounds a fractional msat prefill up to a whole sat", () => {
    // 50,003.001 sats plus the 20% buffer is 60,003.602 sats.
    render(
      <TopUpOverlay deficit={50_003_001} baseAsset="sat" onCancel={vi.fn()} onSuccess={vi.fn()} />,
    );

    expect(screen.getByTestId("top-up-amount-input")).toHaveValue(60_004);
  });

  it("shows Score amounts in sats and mints the exact msat quote", async () => {
    const user = userEvent.setup();

    render(
      <TopUpOverlay
        deficit={5_000}
        baseAsset="sat"
        proofUnit="msat"
        minimumErrorDescription="Amount must be at least 5 sats to cover the first-trade fee."
        minimumErrorHelp={<button type="button">About the first-trade fee</button>}
        onCancel={vi.fn()}
        onSuccess={vi.fn()}
      />,
    );

    expect(screen.queryByText(/at least/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "About the first-trade fee" })).toBeNull();
    expect(screen.getByTestId("top-up-amount-input")).toHaveValue(1_000);
    await user.clear(screen.getByTestId("top-up-amount-input"));
    await user.type(screen.getByTestId("top-up-amount-input"), "4");
    await user.tab();
    const error = screen.getByTestId("top-up-amount-error");
    expect(error).toHaveTextContent(
      /^Amount must be at least 5 sats to cover the first-trade fee\.$/,
    );
    // The help sits next to the error, outside the alert text.
    const help = screen.getByRole("button", { name: "About the first-trade fee" });
    expect(error).not.toContainElement(help);
    expect(error.parentElement).toContainElement(help);
    await user.clear(screen.getByTestId("top-up-amount-input"));
    await user.type(screen.getByTestId("top-up-amount-input"), "5");
    expect(screen.queryByTestId("top-up-amount-error")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "About the first-trade fee" })).toBeNull();

    await user.click(screen.getByTestId("top-up-continue"));

    await waitFor(() => {
      expect(createBrowserDurableBolt11MintQuote).toHaveBeenCalledWith({
        amount: 5_000,
        mintUrl: "https://mint.example",
        unit: "msat",
      });
    });
    expect(await screen.findByTestId("bolt11-display")).toHaveTextContent("lnbc1example");
    expect(screen.getByText("5 sats")).toBeInTheDocument();
  });

  it("shows contention when a closed tab still holds the wallet lease", async () => {
    const user = userEvent.setup();
    ingressReceiveCashuToken.mockRejectedValueOnce(new Error("custody scope is already owned"));
    render(<TopUpOverlay deficit={0} baseAsset="sat" onCancel={vi.fn()} onSuccess={vi.fn()} />);
    await user.click(screen.getByTestId("top-up-method-ecash"));
    await user.type(screen.getByTestId("top-up-ecash-input"), "cashuB-token");
    await user.click(screen.getByTestId("top-up-ecash-submit"));
    expect(await screen.findByRole("status")).toHaveTextContent("Another tab");
    expect(screen.queryByText(/this did not finish/i)).toBeNull();
    expect(ingressReceiveCashuToken).toHaveBeenCalledOnce();
  });

  it.each([0, 5_000])(
    "accepts valid ecash with a known minimum of %i subunits",
    async (deficit) => {
      const user = userEvent.setup();
      const onSuccess = vi.fn();

      render(
        <TopUpOverlay
          deficit={deficit}
          baseAsset="sat"
          proofUnit="msat"
          onCancel={vi.fn()}
          onSuccess={onSuccess}
        />,
      );

      await user.click(screen.getByTestId("top-up-method-ecash"));
      await user.type(screen.getByTestId("top-up-ecash-input"), "cashuB-token");
      await user.click(screen.getByTestId("top-up-ecash-submit"));

      await waitFor(() => {
        expect(decodeWalletIngressToken).toHaveBeenCalledWith("cashuB-token");
      });
      expect(ingressReceiveCashuToken).toHaveBeenCalledWith("cashuB-token", "paste", {
        mintUrl: "https://mint.example",
      });
      await waitFor(() => {
        expect(onSuccess).toHaveBeenCalledTimes(1);
      });
    },
  );

  it("rejects empty ecash even when the trade shortfall is unknown", async () => {
    decodeWalletIngressToken.mockResolvedValue({
      mint: "https://mint.example",
      unit: "msat",
      proofs: [],
    });
    const onSuccess = vi.fn();
    render(<TopUpOverlay deficit={0} baseAsset="sat" onCancel={vi.fn()} onSuccess={onSuccess} />);
    await userEvent.click(screen.getByTestId("top-up-method-ecash"));
    await userEvent.type(screen.getByTestId("top-up-ecash-input"), "cashuB-empty");
    await userEvent.click(screen.getByTestId("top-up-ecash-submit"));
    await waitFor(() => expect(screen.getByTestId("top-up-ecash-submit")).toBeEnabled());
    expect(decodeWalletIngressToken).toHaveBeenCalledWith("cashuB-empty");
    expect(ingressReceiveCashuToken).not.toHaveBeenCalled();
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it("hides a cancelled quote and ignores its later UI callback", async () => {
    const onSuccess = vi.fn();
    const onCancel = vi.fn();
    render(
      <TopUpOverlay deficit={10_000} baseAsset="sat" onCancel={onCancel} onSuccess={onSuccess} />,
    );
    await userEvent.click(screen.getByTestId("top-up-continue"));
    await screen.findByTestId("bolt11-display");
    const onResult = subscribeActiveBrowserDurableBolt11MintQuote.mock.calls[0][0].onResult;

    await userEvent.click(screen.getAllByRole("button")[0]!);
    await waitFor(() =>
      expect(hideBrowserDurableBolt11MintQuote).toHaveBeenCalledWith("a".repeat(64)),
    );
    onResult({ status: "PAID" });
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("routes native cancel through quote cleanup before the owner callback", async () => {
    const onCancel = vi.fn();
    render(
      <TopUpOverlay deficit={10_000} baseAsset="sat" onCancel={onCancel} onSuccess={vi.fn()} />,
    );
    await userEvent.click(screen.getByTestId("top-up-continue"));
    await screen.findByTestId("bolt11-display");

    fireEvent(
      screen.getByRole("dialog", { name: "Top Up Wallet" }),
      new Event("cancel", { cancelable: true }),
    );

    await waitFor(() =>
      expect(hideBrowserDurableBolt11MintQuote).toHaveBeenCalledWith("a".repeat(64)),
    );
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("keeps the dialog mounted through a slow quote cleanup and ignores repeat cancel", async () => {
    let resolveHide: () => void;
    hideBrowserDurableBolt11MintQuote.mockImplementationOnce(
      () => new Promise<void>((resolve) => (resolveHide = resolve)),
    );
    const onCancel = vi.fn();
    render(
      <TopUpOverlay deficit={10_000} baseAsset="sat" onCancel={onCancel} onSuccess={vi.fn()} />,
    );
    await userEvent.click(screen.getByTestId("top-up-continue"));
    await screen.findByTestId("bolt11-display");
    const dialog = screen.getByRole("dialog", { name: "Top Up Wallet" }) as HTMLDialogElement;

    fireEvent(dialog, new Event("cancel", { cancelable: true }));
    fireEvent(dialog, new Event("cancel", { cancelable: true }));

    expect(hideBrowserDurableBolt11MintQuote).toHaveBeenCalledOnce();
    expect(onCancel).not.toHaveBeenCalled();
    expect(dialog.open).toBe(true);

    await act(async () => resolveHide!());
    await waitFor(() => expect(onCancel).toHaveBeenCalledOnce());
  });

  it("offers no second payment when a paid invoice is not in the balance yet", async () => {
    render(
      <TopUpOverlay deficit={10_000} baseAsset="sat" onCancel={vi.fn()} onSuccess={vi.fn()} />,
    );
    await userEvent.click(screen.getByTestId("top-up-continue"));
    await screen.findByTestId("bolt11-display");
    const onResult = subscribeActiveBrowserDurableBolt11MintQuote.mock.calls[0][0].onResult;
    act(() => onResult({ status: "ERROR" }));

    expect(screen.getByText("Payment received!")).toBeInTheDocument();
    expect(screen.getByText(/Do not pay again/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Re-quote" })).not.toBeInTheDocument();
  });

  it("waits for a regenerating quote cleanup before native cancellation", async () => {
    let resolveHide: () => void;
    hideBrowserDurableBolt11MintQuote.mockImplementationOnce(
      () => new Promise<void>((resolve) => (resolveHide = resolve)),
    );
    const onCancel = vi.fn();
    render(
      <TopUpOverlay deficit={10_000} baseAsset="sat" onCancel={onCancel} onSuccess={vi.fn()} />,
    );
    await userEvent.click(screen.getByTestId("top-up-continue"));
    await screen.findByTestId("bolt11-display");
    const onResult = subscribeActiveBrowserDurableBolt11MintQuote.mock.calls[0][0].onResult;
    act(() => onResult({ status: "EXPIRED" }));

    await userEvent.click(screen.getByRole("button", { name: "Re-quote" }));
    expect(hideBrowserDurableBolt11MintQuote).toHaveBeenCalledOnce();

    const dialog = screen.getByRole("dialog", { name: "Top Up Wallet" }) as HTMLDialogElement;
    fireEvent(dialog, new Event("cancel", { cancelable: true }));

    expect(onCancel).not.toHaveBeenCalled();
    expect(dialog.open).toBe(true);

    await act(async () => resolveHide!());
    await waitFor(() => expect(onCancel).toHaveBeenCalledOnce());
  });

  it("routes an amount-view outside click through the owner cancellation", async () => {
    const onCancel = vi.fn();
    render(
      <TopUpOverlay deficit={10_000} baseAsset="sat" onCancel={onCancel} onSuccess={vi.fn()} />,
    );

    fireEvent.click(screen.getByTestId("top-up-dialog-backdrop"));

    await waitFor(() => expect(onCancel).toHaveBeenCalledOnce());
  });

  it("hides a durable quote that resolves after cancellation before invoice presentation", async () => {
    let resolveQuote: (value: ReturnType<typeof durableQuote>) => void;
    createBrowserDurableBolt11MintQuote.mockImplementationOnce(
      () => new Promise((resolve) => (resolveQuote = resolve)),
    );
    render(
      <TopUpOverlay deficit={10_000} baseAsset="sat" onCancel={vi.fn()} onSuccess={vi.fn()} />,
    );

    await userEvent.click(screen.getByTestId("top-up-continue"));
    await waitFor(() => expect(createBrowserDurableBolt11MintQuote).toHaveBeenCalledOnce());
    await userEvent.click(screen.getByTestId("top-up-close"));
    await act(async () => resolveQuote!(durableQuote()));

    await waitFor(() =>
      expect(hideBrowserDurableBolt11MintQuote).toHaveBeenCalledWith("a".repeat(64)),
    );
    expect(subscribeActiveBrowserDurableBolt11MintQuote).not.toHaveBeenCalled();
    expect(screen.queryByTestId("bolt11-display")).not.toBeInTheDocument();
  });

  it("hides an active durable quote when its parent unmounts the overlay", async () => {
    const { unmount } = render(
      <TopUpOverlay deficit={10_000} baseAsset="sat" onCancel={vi.fn()} onSuccess={vi.fn()} />,
    );

    await userEvent.click(screen.getByTestId("top-up-continue"));
    await screen.findByTestId("bolt11-display");
    unmount();

    await waitFor(() =>
      expect(hideBrowserDurableBolt11MintQuote).toHaveBeenCalledWith("a".repeat(64)),
    );
  });
});

function durableQuote() {
  return {
    invoiceRequest: "lnbc1example",
    quote: {
      quoteRecordId: "a".repeat(64),
      expiryUnixSeconds: 123,
    },
  };
}

function onchainView(overrides: Partial<OnchainDepositView>): OnchainDepositView {
  return {
    method: "onchain",
    onMethodChange: vi.fn(),
    creditedMsat: 0,
    minimumSat: 1_000,
    confirmations: 3,
    status: "waiting",
    address: "bc1qexample",
    expiresAtMs: null,
    nowMs: 0,
    notice: null,
    message: null,
    onNewAddress: vi.fn(),
    ...overrides,
  };
}
