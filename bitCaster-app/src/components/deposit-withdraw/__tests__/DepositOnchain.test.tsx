import { useState } from "react";
import * as profile from "@/lib/browserWalletProfile";
import { SuccessView } from "../SuccessView";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { BrowserWalletCounterError } from "@/stores/browser-wallet-counter-db";
import type {
  BrowserOnchainDepositAddress,
  BrowserOnchainMintResult,
  OnchainDepositController,
  OnchainQuoteProgress,
} from "@/lib/browserOnchainDeposit";
import type { BrowserOnchainDepositSettings } from "@/lib/mintPaymentLimits";
import { useOnchainDeposit, type OnchainDepositClock } from "@/hooks/useOnchainDeposit";
import { endDepositWait } from "@/lib/onchainDepositMarks";
import { createOnchainDepositReads } from "@/lib/onchainDepositReads";
import { DepositLightning } from "../DepositLightning";

vi.mock("@/lib/walletOps", () => ({ userAddAndSelectMint: vi.fn() }));
vi.mock("qrcode.react", () => ({
  QRCodeSVG: ({ value }: { value: string }) => <svg data-testid="onchain-qr" data-value={value} />,
}));

const MINT = {
  id: "https://mint.example",
  name: "Mint A",
  url: "https://mint.example",
  balanceMsat: 0,
};
const START_MS = 1_800_000_000_000;
const HOUR_MS = 60 * 60 * 1_000;
const POLL_MS = 5_000;
const SETTINGS: BrowserOnchainDepositSettings = {
  limits: { state: "enabled", minSat: 1_000, maxSat: null },
  confirmations: 3,
  batchSize: 100,
};
const ADDRESS: BrowserOnchainDepositAddress = {
  issuedAtOpen: "0",
  quoteRecordId: "record-1",
  quoteId: "quote-1",
  address: "bcrt1qfakeaddress1",
  expiryUnixSeconds: (START_MS + 24 * HOUR_MS) / 1_000,
};

let progress: OnchainQuoteProgress;
let publish: ((value: OnchainQuoteProgress) => void) | undefined;
beforeEach(() => {
  progress = { amountIssued: "0", amountPaid: "0", active: false };
  vi.spyOn(profile, "activeBrowserWalletScopeId").mockReturnValue(crypto.randomUUID());
  localStorage.clear();
});

async function saveQuote(amountIssued: string, amountPaid = amountIssued, active = false) {
  progress = { amountIssued, amountPaid, active };
  await act(async () => publish?.(progress));
}

afterEach(async () => {
  vi.restoreAllMocks();
  cleanup();
  await i18n.changeLanguage("en");
});

describe("on-chain deposit view", () => {
  it("offers to try again when another tab owns the wallet", async () => {
    const h = harness();
    await h.settle();
    await h.selectOnchain();
    await h.rejectOpen(new Error("custody scope is already owned"));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(h.calls.open).toEqual([MINT.url, MINT.url]);
  });

  it("shows the wallet recovery status without requesting another address", async () => {
    const h = harness();
    await h.settle();
    await h.selectOnchain();
    await h.rejectOpen(new BrowserWalletCounterError("recovery_incomplete", "counter not ready"));
    expect(screen.getByRole("status")).toHaveTextContent(
      "Wallet recovery for this mint is not finished",
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(h.calls.open).toEqual([MINT.url]);
  });

  it("is the Lightning view alone when the mint has no on-chain deposit", async () => {
    const h = harness({ settings: null });
    await h.settle();

    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent("Deposit Lightning");
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(screen.getByRole("button", { name: "Create Invoice" })).toBeInTheDocument();
    expect(h.calls.open).toEqual([]);
  });

  it("shows the address, its QR code, and the short facts only after the quote record is stored", async () => {
    const h = harness();
    await h.settle();
    await h.selectOnchain();

    expect(screen.getByRole("alert")).toHaveTextContent("Send at least 1,000 sats in one payment.");
    expect(screen.queryByRole("button", { name: "Recover a deposit" })).toBeNull();
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(h.calls.open).toEqual([MINT.url]);
    expect(screen.queryByTestId("onchain-address")).toBeNull();
    expect(screen.queryByTestId("onchain-qr")).toBeNull();
    expect(screen.queryByRole("button", { name: "Create Invoice" })).toBeNull();

    await h.resolveOpen(ADDRESS);

    expect(screen.getByTestId("onchain-address")).toHaveTextContent(ADDRESS.address);
    expect(screen.getByTestId("onchain-qr")).toHaveAttribute(
      "data-value",
      `bitcoin:${ADDRESS.address}`,
    );
    expect(screen.getByRole("heading")).toHaveTextContent("Deposit on-chain");
    expect(screen.getByRole("alert")).toHaveTextContent("Smaller payments are not credited.");
    expect(screen.getByText("3 confirmations needed")).toBeInTheDocument();
    expect(screen.getByText("Expires in 24h 0m")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy to Clipboard" })).toBeInTheDocument();
  });

  it("reads the quote every 5 seconds and reports the minted amount", async () => {
    const h = harness();
    await h.showAddress();

    await h.advance(POLL_MS - 1);
    expect(h.calls.mint).toEqual([]);
    await h.advance(1);
    expect(h.calls.mint).toEqual([ADDRESS.quoteRecordId]);
    await h.resolveMint(outcome("settled", "0"));
    expect(h.onMinted).not.toHaveBeenCalled();
    expect(screen.getByTestId("onchain-address")).toBeInTheDocument();

    await h.advance(POLL_MS);
    expect(h.calls.mint).toHaveLength(2);
    await h.resolveMint(outcome("settled", "3000"));
    await saveQuote("3000");
    expect(await screen.findByText("3 sats")).toBeVisible();
    expect(h.onMinted).toHaveBeenCalledWith(3_000);
  });

  it("pauses when hidden, never overlaps reads and slows down when closed", async () => {
    const h = harness();
    await h.showAddress();
    const visibility = vi.spyOn(document, "visibilityState", "get");
    const change = (state: DocumentVisibilityState) => {
      visibility.mockReturnValue(state);
      fireEvent(document, new Event("visibilitychange"));
    };
    change("hidden");
    await h.advance(3 * POLL_MS);
    expect(h.calls.mint).toHaveLength(0);
    change("visible");
    await h.advance(POLL_MS);
    change("hidden");
    change("visible");
    await h.advance(3 * POLL_MS);
    expect(h.calls.mint).toHaveLength(1);
    await h.resolveMint(outcome("settled", "0"));
    cleanup();
    await h.advance(6 * POLL_MS - 1);
    expect(h.calls.mint).toHaveLength(1);
    await h.advance(1);
    expect(h.calls.mint).toHaveLength(2);
  });

  it("shows each payment and removes evicted payments without credit", async () => {
    const h = harness({ settings: { ...SETTINGS, confirmations: 6 } });
    const payment = {
      outpoint: "a".repeat(64) + ":0",
      amountMsat: 20_000_000,
      confirmations: 0,
      eligible: true,
    };
    await h.showAddress({ ...ADDRESS, payments: [payment] });
    expect(screen.getByText("Payment detected: 20,000 sats · 0 of 6 confirmations")).toBeVisible();
    expect(screen.queryByText("Waiting for payment...")).toBeNull();
    await h.advance(POLL_MS);
    const { outcome: result } = outcome("settled", "0");
    await h.resolveMint({
      kind: "outcome",
      outcome: {
        ...result,
        payments: [
          { ...payment, confirmations: 2 },
          { ...payment, outpoint: "b".repeat(64) + ":1", amountMsat: 500_000, eligible: false },
        ],
      },
    });
    expect(screen.getByText("Payment detected: 20,000 sats · 2 of 6 confirmations")).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("Credited after 6 confirmations");
    expect(screen.getByRole("status")).toHaveClass("bg-emerald-500/20");
    const small = screen.getByText(/Payment detected: 500 sats/);
    expect(small.parentElement).toHaveClass("bg-amber-400/10");
    expect(screen.getByText(/Below the minimum/)).toHaveTextContent("will not be credited");
    await act(async () => {
      await i18n.changeLanguage("ja");
    });
    expect(screen.getByText(/承認 2\/6/)).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("6承認後に残高に反映されます");
    expect(screen.getByText(/最低金額未満/)).toBeVisible();
    await h.advance(POLL_MS);
    await h.resolveMint(outcome("settled", "0"));
    expect(screen.queryByText(/送金を検出/)).toBeNull();
    expect(h.onMinted).not.toHaveBeenCalled();
  });

  it.each([
    { eligible: false, required: 3, expected: "4 confirmations" },
    { eligible: true, required: 3, expected: "3 of 3 confirmations" },
    { eligible: true, required: null, expected: "4 confirmations" },
  ])(
    "shows $expected when eligible=$eligible and target=$required",
    async ({ eligible, required, expected }) => {
      const h = harness({ settings: { ...SETTINGS, confirmations: required } });
      const payment = {
        outpoint: "a".repeat(64) + ":0",
        amountMsat: eligible ? 20_000_000 : 500_000,
        confirmations: 4,
        eligible,
      };
      await h.showAddress({ ...ADDRESS, payments: [payment] });
      expect(screen.getByText(/Payment detected:/).textContent).toBe(
        `Payment detected: ${eligible ? "20,000" : "500"} sats · ${expected}`,
      );
      // At or past the required count, the panel no longer promises a later credit.
      expect(screen.queryByText(/Credited after/)).toBeNull();
    },
  );

  it("offers a new address while a paid amount waits for issuance", async () => {
    const h = harness();
    await h.showAddress();
    await saveQuote("0", "5000", true);
    expect(screen.queryByTestId("onchain-address")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent(
      "Payment received, adding to your balance",
    );
    await saveQuote("3000", "5000");
    fireEvent.click(screen.getByRole("button", { name: "New address" }));
    expect(h.calls.open).toHaveLength(2);
    expect(h.onMinted).not.toHaveBeenCalled();
  });

  it("waits for both parts and reports only the increase since opening", async () => {
    const h = harness();
    await saveQuote("5000");
    await h.showAddress({ ...ADDRESS, issuedAtOpen: "5000" });
    await h.advance(POLL_MS);
    await saveQuote("3000005000", "6000005000");
    expect(screen.getByText("Credited so far: 3,000,000 sats")).toBeVisible();
    expect(h.onMinted).not.toHaveBeenCalled();
    await saveQuote("6000005000", "6000005000", true);
    expect(h.onMinted).not.toHaveBeenCalled();
    await saveQuote("6000005000");
    await h.resolveMint(outcome("settled", "6000000000"));
    expect(h.onMinted).toHaveBeenCalledExactlyOnceWith(6_000_000_000);
    expect(screen.getByText("6,000,000 sats")).toBeVisible();
  });

  it.each(["settled", "blocked"] as const)("keeps checking a %s remainder", async (kind) => {
    const h = harness();
    await h.showAddress();
    await h.advance(POLL_MS);
    await saveQuote("3000", "5000");
    await h.resolveMint(outcome(kind, "3000"));
    expect(
      screen.getByText(
        kind === "blocked"
          ? "The mint does not accept this amount now."
          : "Payment received, adding to your balance",
      ),
    ).toBeVisible();
    expect(h.onMinted).not.toHaveBeenCalled();
    await h.advance(POLL_MS);
    expect(h.calls.mint).toHaveLength(2);
    await h.resolveMint(outcome("settled", "2000"));
    await saveQuote("5000");
    expect(h.onMinted).toHaveBeenCalledExactlyOnceWith(5000);
  });

  it("shows recovery in progress, waits for the refusal backoff, and retries after an error", async () => {
    const h = harness();
    await h.showAddress();

    await h.advance(POLL_MS);
    await h.resolveMint(outcome("pending", "0"));
    expect(screen.getByRole("status")).toHaveTextContent(
      "Payment received, adding to your balance",
    );

    await h.advance(POLL_MS);
    const retryAtMs = h.clock.now() + 5 * 60 * 1_000;
    await h.resolveMint({ kind: "refused", retryAtMs });
    expect(screen.getByRole("status")).toHaveTextContent(
      "The mint refused the deposit. The wallet tries again later.",
    );
    await h.advance(retryAtMs - h.clock.now() - 1);
    expect(h.calls.mint).toHaveLength(2);
    await h.advance(1);
    expect(h.calls.mint).toHaveLength(3);

    await h.rejectMint(new Error("offline"));
    expect(screen.getByRole("status")).toHaveTextContent(
      "Cannot reach the mint to check the payment. Retrying…",
    );
    expect(screen.getByTestId("onchain-address")).toBeInTheDocument();
    await h.advance(2 * POLL_MS - 1);
    expect(h.calls.mint).toHaveLength(3);
    await h.advance(1);
    expect(h.calls.mint).toHaveLength(4);
    await h.resolveMint(outcome("settled", "0"));
    await h.advance(POLL_MS);
    expect(h.calls.mint).toHaveLength(5);
  });

  it("hides the address at expiry and keeps reading the quote", async () => {
    const h = harness();
    await h.showAddress({ ...ADDRESS, expiryUnixSeconds: (START_MS + HOUR_MS) / 1_000 });
    expect(screen.getByText("Expires in 1h 0m")).toBeInTheDocument();

    await h.advance(HOUR_MS);

    expect(screen.queryByTestId("onchain-address")).toBeNull();
    expect(screen.queryByTestId("onchain-qr")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("This address expired.");
    // The mint credits a late payment, so the expired quote is still read.
    await h.resolveMint(outcome("settled", "0"));
    await h.advance(POLL_MS);
    await h.resolveMint(outcome("settled", "2000"));
    await saveQuote("2000");
    expect(await screen.findByText("2 sats")).toBeVisible();
  });

  it("opens another address after expiry", async () => {
    const h = harness();
    await h.showAddress({ ...ADDRESS, expiryUnixSeconds: START_MS / 1_000 });
    await h.advance(POLL_MS);
    fireEvent.click(screen.getByRole("button", { name: "New address" }));
    await vi.waitFor(() => expect(h.calls.open).toEqual([MINT.url, MINT.url]));
    await h.resolveOpen({ ...ADDRESS, quoteRecordId: "record-2" });
    // The late answer belongs to the old address.
    await h.resolveMint(outcome("unknown-at-mint", "0"));
    expect(screen.getByTestId("onchain-address")).toBeVisible();
  });

  it("hides the address and stops reading when the mint does not know the quote", async () => {
    const h = harness();
    await h.showAddress();

    await h.advance(POLL_MS);
    // The wallet read ends the wait of a quote that the mint does not know.
    endDepositWait(ADDRESS.quoteRecordId);
    await h.resolveMint(outcome("unknown-at-mint", "0"));

    expect(screen.queryByTestId("onchain-address")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("The mint does not know this address.");
    await h.advance(10 * POLL_MS);
    expect(h.calls.mint).toHaveLength(1);
  });

  it("replaces a detected payment and its address when another path credits it", async () => {
    const h = harness();
    const payment = {
      outpoint: "a".repeat(64) + ":0",
      amountMsat: 20_000_000,
      confirmations: 3,
      eligible: true,
    };
    await h.showAddress({ ...ADDRESS, payments: [payment] });
    expect(screen.getByTestId("onchain-address")).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("3 of 3 confirmations");
    await saveQuote("20000000");
    expect(screen.getByText("20,000 sats")).toBeVisible();
    expect(screen.queryByTestId("deposit-onchain")).toBeNull();
    expect(h.onMinted).toHaveBeenCalledExactlyOnceWith(20_000_000);
  });

  it("shows a credit from another path even after a settled zero poll", async () => {
    const h = harness();
    await h.showAddress();
    await h.advance(POLL_MS);
    await h.resolveMint(outcome("settled", "0"));
    await saveQuote("20000000");
    expect(await screen.findByText("20,000 sats")).toBeVisible();
    expect(screen.queryByText("Waiting for payment...")).toBeNull();
  });

  it("resumes a dismissed quote credited while closed without opening a fresh address", async () => {
    await harness().showAddress();
    cleanup();
    await saveQuote("5000");
    const reopened = harness();
    await reopened.settle();
    await reopened.selectOnchain();
    expect(await screen.findByText("5 sats")).toBeVisible();
    expect(reopened.calls.open).toEqual([]);
  });

  it("shows the minimum warning and address controls in Japanese", async () => {
    await i18n.changeLanguage("ja");
    const h = harness();
    await h.showAddress();
    expect(screen.getByRole("heading")).toHaveTextContent("オンチェーンで入金");
    expect(screen.getByRole("alert")).toHaveTextContent("1回に1,000 sats以上");
    expect(screen.getByText("3承認が必要です")).toBeInTheDocument();
    expect(screen.getByText("期限まで24時間0分")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "入金を復旧" })).toBeNull();
    for (const button of screen.getAllByRole("button")) expect(button).toHaveAccessibleName();
  });
});

interface Deferred<T> {
  resolve(value: T): void;
  reject(error: unknown): void;
}

function harness(input: { settings?: BrowserOnchainDepositSettings | null } = {}) {
  const clock = manualClock(START_MS);
  const calls = {
    open: [] as string[],
    mint: [] as string[],
  };
  const waiting = {
    open: [] as Deferred<BrowserOnchainDepositAddress>[],
    mint: [] as Deferred<BrowserOnchainMintResult>[],
  };
  const settings = input.settings === undefined ? SETTINGS : input.settings;
  const controller: OnchainDepositController = {
    readSettings: async () => settings,
    resume: async () => (progress.amountPaid === "0" ? null : ADDRESS),
    watchQuote: (_, __, notify) => {
      publish = notify;
      notify(progress);
      return () => {
        publish = undefined;
      };
    },
    open: (mintUrl) => {
      calls.open.push(mintUrl);
      return deferred(waiting.open);
    },
    mint: (quoteRecordId) => {
      calls.mint.push(quoteRecordId);
      return deferred(waiting.mint);
    },
  };
  const onMinted = vi.fn();
  const reads = createOnchainDepositReads({ mint: controller.mint, onCredit: vi.fn(), clock });
  let selectOnchain: () => void;
  function Harness() {
    const [amount, setAmount] = useState(0);
    const onchain = useOnchainDeposit({
      mintUrl: MINT.url,
      controller,
      reads,
      clock,
      onMinted: (value) => {
        onMinted(value);
        setAmount(value);
      },
    });
    selectOnchain = () => onchain!.onMethodChange("onchain");
    if (amount) return <SuccessView amountMsat={amount} baseAsset="sat" onClose={vi.fn()} />;
    return (
      <DepositLightning mints={[MINT]} selectedMintId={MINT.id} amountSats={0} onchain={onchain} />
    );
  }
  render(<Harness />);
  const settle = () => act(async () => {});
  const take = <T,>(queue: Deferred<T>[]) => {
    const next = queue.shift();
    if (next === undefined) throw new Error("no call waits for an answer");
    return next;
  };
  const h = {
    clock,
    calls,
    onMinted,
    settle,
    advance: (ms: number) =>
      act(async () => {
        clock.advance(ms);
      }),
    selectOnchain: async () => {
      act(selectOnchain);
      await settle();
    },
    resolveOpen: (address: BrowserOnchainDepositAddress) =>
      act(async () => take(waiting.open).resolve(address)),
    rejectOpen: (error: unknown) => act(async () => take(waiting.open).reject(error)),
    resolveMint: (result: BrowserOnchainMintResult) =>
      act(async () => take(waiting.mint).resolve(result)),
    rejectMint: (error: unknown) => act(async () => take(waiting.mint).reject(error)),
    showAddress: async (address: BrowserOnchainDepositAddress = ADDRESS) => {
      await settle();
      await h.selectOnchain();
      await h.resolveOpen(address);
    },
  };
  return h;
}

function deferred<T>(queue: Deferred<T>[]): Promise<T> {
  return new Promise<T>((resolve, reject) => queue.push({ resolve, reject }));
}

function outcome(
  kind: "settled" | "pending" | "blocked" | "unknown-at-mint",
  mintedMsat: string,
): Extract<BrowserOnchainMintResult, { kind: "outcome" }> {
  const quote = {} as never;
  const result =
    kind === "blocked"
      ? { kind, mintedMsat, quote, reason: "outside-limits" as const }
      : { kind, mintedMsat, quote };
  return { kind: "outcome", outcome: result };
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
