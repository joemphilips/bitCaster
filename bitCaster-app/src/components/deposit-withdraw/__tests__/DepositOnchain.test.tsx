import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { BrowserWalletCounterError } from "@/stores/browser-wallet-counter-db";
import type {
  BrowserOnchainDepositAddress,
  BrowserOnchainMintResult,
  BrowserOnchainRecoveryResult,
} from "@/lib/browserOnchainDeposit";
import type { BrowserOnchainDepositSettings } from "@/lib/mintPaymentLimits";
import {
  useOnchainDeposit,
  type OnchainDepositClock,
  type OnchainDepositController,
} from "@/hooks/useOnchainDeposit";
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
const POLL_MS = 30_000;
const SETTINGS: BrowserOnchainDepositSettings = {
  limits: { state: "enabled", minSat: 1_000, maxSat: null },
  confirmations: 3,
  batchSize: 100,
};
const ADDRESS: BrowserOnchainDepositAddress = {
  quoteRecordId: "record-1",
  quoteId: "quote-1",
  address: "bcrt1qfakeaddress1",
  expiryUnixSeconds: (START_MS + 24 * HOUR_MS) / 1_000,
};

afterEach(async () => {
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
    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent("Deposit");
    expect(screen.getByRole("tab", { name: "Lightning" })).toHaveAttribute("aria-selected", "true");

    await h.selectOnchain();

    // The record is not stored yet, so no address shows.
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
    expect(screen.getByText("Min 1,000 sats")).toBeInTheDocument();
    expect(screen.getByText("3 confirmations")).toBeInTheDocument();
    expect(screen.getByText("Expires in 24h 0m")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy to Clipboard" })).toBeInTheDocument();
  });

  it("reads the quote every 30 seconds and reports the minted amount", async () => {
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
    expect(h.onMinted).toHaveBeenCalledWith(3_000);
  });

  it("shows recovery in progress, waits for the refusal backoff, and retries after an error", async () => {
    const h = harness();
    await h.showAddress();

    await h.advance(POLL_MS);
    await h.resolveMint(outcome("pending", "0"));
    expect(screen.getByRole("status")).toHaveTextContent(
      "Adding the deposit. The wallet tries again.",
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
    await h.advance(POLL_MS);
    expect(h.calls.mint).toHaveLength(4);
  });

  it("hides the address at its expiry, keeps reading the quote, and opens a new address", async () => {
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
    expect(h.onMinted).toHaveBeenCalledWith(2_000);

    fireEvent.click(screen.getByRole("button", { name: "New address" }));
    expect(h.calls.open).toEqual([MINT.url, MINT.url]);
  });

  it("hides the address and stops reading when the mint does not know the quote", async () => {
    const h = harness();
    await h.showAddress();

    await h.advance(POLL_MS);
    await h.resolveMint(outcome("unknown-at-mint", "0"));

    expect(screen.queryByTestId("onchain-address")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("The mint does not know this address.");
    await h.advance(10 * POLL_MS);
    expect(h.calls.mint).toHaveLength(1);
  });

  it("recovers a deposit by quote ID from a secondary control", async () => {
    const h = harness();
    await h.showAddress();

    expect(screen.queryByRole("textbox", { name: "Quote ID" })).toBeNull();
    const recover = screen.getByRole("button", { name: "Recover a deposit" });
    expect(recover).toHaveClass("text-slate-300", "underline");
    fireEvent.click(recover);
    fireEvent.change(screen.getByRole("textbox", { name: "Quote ID" }), {
      target: { value: " quote-7 " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Recover" }));
    expect(h.calls.recover).toEqual([{ mintUrl: MINT.url, quoteId: " quote-7 " }]);
    await h.resolveRecover({ kind: "key-not-found" });
    expect(screen.getByText("This quote ID is not from this wallet.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Recover" }));
    await h.resolveRecover({ kind: "recovered", outcome: outcome("settled", "5000").outcome });
    expect(h.onMinted).toHaveBeenCalledWith(5_000);
  });

  it("names the method tabs and the address controls in Japanese", async () => {
    await i18n.changeLanguage("ja");
    const h = harness();
    await h.settle();
    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent("入金");
    fireEvent.click(screen.getByRole("tab", { name: "オンチェーン" }));
    await h.resolveOpen(ADDRESS);

    expect(screen.getByText("最小 1,000 sats")).toBeInTheDocument();
    expect(screen.getByText("3承認")).toBeInTheDocument();
    expect(screen.getByText("期限まで24時間0分")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "入金を復旧" })).toBeInTheDocument();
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
    recover: [] as Array<{ mintUrl: string; quoteId: string }>,
  };
  const waiting = {
    open: [] as Deferred<BrowserOnchainDepositAddress>[],
    mint: [] as Deferred<BrowserOnchainMintResult>[],
    recover: [] as Deferred<BrowserOnchainRecoveryResult>[],
  };
  const settings = input.settings === undefined ? SETTINGS : input.settings;
  const controller: OnchainDepositController = {
    readSettings: async () => settings,
    open: (mintUrl) => {
      calls.open.push(mintUrl);
      return deferred(waiting.open);
    },
    mint: (quoteRecordId) => {
      calls.mint.push(quoteRecordId);
      return deferred(waiting.mint);
    },
    recover: (request) => {
      calls.recover.push(request);
      return deferred(waiting.recover);
    },
  };
  const onMinted = vi.fn();
  function Harness() {
    const onchain = useOnchainDeposit({ mintUrl: MINT.url, onMinted, controller, clock });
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
      fireEvent.click(screen.getByRole("tab", { name: "On-chain" }));
      await settle();
    },
    resolveOpen: (address: BrowserOnchainDepositAddress) =>
      act(async () => take(waiting.open).resolve(address)),
    rejectOpen: (error: unknown) => act(async () => take(waiting.open).reject(error)),
    resolveMint: (result: BrowserOnchainMintResult) =>
      act(async () => take(waiting.mint).resolve(result)),
    rejectMint: (error: unknown) => act(async () => take(waiting.mint).reject(error)),
    resolveRecover: (result: BrowserOnchainRecoveryResult) =>
      act(async () => take(waiting.recover).resolve(result)),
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
  kind: "settled" | "pending" | "unknown-at-mint",
  mintedMsat: string,
): Extract<BrowserOnchainMintResult, { kind: "outcome" }> {
  return { kind: "outcome", outcome: { kind, mintedMsat, quote: {} as never } };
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
