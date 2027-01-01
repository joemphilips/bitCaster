import "fake-indexeddb/auto";
import { useLoginDialogStore } from "@/stores/loginDialog";
import { activateBrowserWalletDatabase, db } from "@/stores/proof-db";
import { storeBrowserAccount, legacyWalletOnly, incompleteAccounts } from "@/test/secretWriterTabs";
import { renderHook, act } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { useDepositWithdrawState } from "../useDepositWithdrawState";
import { openStoredWallet, useWalletStore } from "@/stores/wallet";
import { BrowserWalletCounterError } from "@/stores/browser-wallet-counter-db";
import { installTestLockManager } from "@/test/webLocks";
import { useActivityLogStore } from "@/stores/activity-log";
import { usePaymentRequestInbox } from "@/stores/paymentRequestInbox";
import { useToastStore } from "@/stores/toast";
import {
  browserWalletScopeIdFromMnemonic,
  browserWalletIdFromMnemonic,
  setActiveBrowserWalletProfile,
} from "@/lib/browserWalletProfile";
import {
  encodeNip17PaymentRequestNprofile,
  decryptNip17PaymentRequestMessage,
} from "@bitcaster/client-sdk/nip17PaymentRequest";
import {
  createAmountlessCashuPaymentRequest,
  derivePaymentRequestReceiveKeyPair,
} from "@bitcaster/client-sdk/paymentRequest";
import { WalletInputFeeChangedError, WalletUserError } from "@/lib/walletOperationError";
import {
  Amount,
  getEncodedTokenV4,
  PaymentRequest,
  MintOperationError,
  NetworkError,
} from "@cashu/cashu-ts";
import type { MintPaymentLimits } from "@bitcaster/client-sdk/mintPaymentLimits";
import {
  DurableWalletMeltForeignQuoteError,
  DurableWalletMeltUnsettledError,
} from "@bitcaster/client-sdk/durableWalletMelt";

// Mock cashu.ts — we don't want real mint calls
vi.mock("@/lib/cashu", () => ({
  encodeToken: vi.fn().mockReturnValue("cashuAtoken123"),
  sendProofs: vi.fn().mockResolvedValue({ keep: [], send: [{ secret: "s1", amount: 100 }] }),
  createMeltQuote: vi.fn(),
  meltProofs: vi.fn(),
}));

const executeBrowserBearerWithdrawal = vi.fn();
const resumeBrowserBearerWithdrawal = vi.fn();
const reclaimBrowserBearerWithdrawal = vi.fn();
const classifyBrowserBearerWithdrawal = vi.fn();
const browserBearerReclaimFeeDisclosure = vi.fn();

vi.mock("@/lib/browserBearerWithdrawal", () => ({
  executeBrowserBearerWithdrawal: (...args: unknown[]) => executeBrowserBearerWithdrawal(...args),
  resumeBrowserBearerWithdrawal: (...args: unknown[]) => resumeBrowserBearerWithdrawal(...args),
  reclaimBrowserBearerWithdrawal: (...args: unknown[]) => reclaimBrowserBearerWithdrawal(...args),
  classifyBrowserBearerWithdrawal: (...args: unknown[]) => classifyBrowserBearerWithdrawal(...args),
  browserBearerReclaimFeeDisclosure: (...args: unknown[]) =>
    browserBearerReclaimFeeDisclosure(...args),
}));

const createBrowserDurableBolt11MintQuote = vi.fn();
const subscribeActiveBrowserDurableBolt11MintQuote = vi.fn();
const hideBrowserDurableBolt11MintQuote = vi.fn();

vi.mock("@/lib/browserDurableBolt11MintQuote", () => ({
  createBrowserDurableBolt11MintQuote: (...args: unknown[]) =>
    createBrowserDurableBolt11MintQuote(...args),
  subscribeActiveBrowserDurableBolt11MintQuote: (...args: unknown[]) =>
    subscribeActiveBrowserDurableBolt11MintQuote(...args),
  hideBrowserDurableBolt11MintQuote: (...args: unknown[]) =>
    hideBrowserDurableBolt11MintQuote(...args),
}));

vi.mock("@/lib/walletOps", () => ({
  isLocalDevelopmentOrigin: () => true,
  ingressReceiveCashuToken: vi.fn().mockResolvedValue({
    added: false,
    mintUrl: "http://localhost:8085",
    source: "paste",
    unit: "msat",
    amountSubunits: 0,
    baseAsset: "sat",
    proofs: [],
  }),
  userCreatePaymentRequest: vi.fn().mockReturnValue({
    encoded: "creq1test",
    id: "req1",
    request: {},
  }),
}));

const readBrowserMintPaymentLimits = vi.fn();
const forgetBrowserMintPaymentLimits = vi.fn();

vi.mock("@/lib/mintPaymentLimits", () => ({
  readBrowserMintPaymentLimits: (...args: unknown[]) => readBrowserMintPaymentLimits(...args),
  forgetBrowserMintPaymentLimits: (...args: unknown[]) => forgetBrowserMintPaymentLimits(...args),
  // These mints have no on-chain deposit.
  readBrowserOnchainDepositSettings: async () => null,
}));

// The SDK maps a full durable transfer. These tests use a reduced transfer.
vi.mock("@bitcaster/client-sdk/outgoingCashuActivity", () => ({
  mapOutgoingCashuWithdrawalActivity: (input: {
    walletId: string;
    transfer: { transferId: string; requestedAmount: string; deliveryState: string };
  }) => ({
    id: `cashu-withdrawal:${input.transfer.transferId}`,
    walletId: input.walletId,
    type: "withdrawal",
    amountSubunits: Number(input.transfer.requestedAmount),
    baseAsset: "sat",
    date: new Date().toISOString(),
    status: input.transfer.deliveryState === "bearer-spent" ? "completed" : "pending",
    txId: input.transfer.transferId,
    lightningInvoice: null,
  }),
}));

// Mock dexie-react-hooks — useLiveQuery returns balances keyed by mint URL
vi.mock("dexie-react-hooks", () => ({
  useLiveQuery: vi.fn().mockReturnValue({ "http://localhost:8085": 5000 }),
}));

// Mock nip17 — we don't want real Nostr calls
vi.mock("@/lib/nip17", () => ({
  deriveNostrKeyPair: vi.fn().mockReturnValue({
    privateKey: new Uint8Array(32),
    privateKeyHex: "0".repeat(64),
    publicKey: "1".repeat(64),
  }),
  getNostrNprofile: vi.fn().mockReturnValue("nprofile1test"),
  subscribeNip17DMs: vi.fn().mockReturnValue(() => {}),
}));

let locks: ReturnType<typeof installTestLockManager>;

beforeEach(async () => {
  useLoginDialogStore.getState().closeLogin();
  locks = installTestLockManager();
  // Limits that never load leave the mint to enforce them, as in production.
  readBrowserMintPaymentLimits.mockReset();
  readBrowserMintPaymentLimits.mockReturnValue(new Promise(() => undefined));
  forgetBrowserMintPaymentLimits.mockReset();
  classifyBrowserBearerWithdrawal.mockReset();
  classifyBrowserBearerWithdrawal.mockImplementation(({ transfer }) => Promise.resolve(transfer));
  browserBearerReclaimFeeDisclosure.mockReset();
  createBrowserDurableBolt11MintQuote.mockReset();
  createBrowserDurableBolt11MintQuote.mockResolvedValue(durableQuote());
  subscribeActiveBrowserDurableBolt11MintQuote.mockReset();
  subscribeActiveBrowserDurableBolt11MintQuote.mockResolvedValue(() => undefined);
  hideBrowserDurableBolt11MintQuote.mockReset();
  hideBrowserDurableBolt11MintQuote.mockResolvedValue(undefined);
  executeBrowserBearerWithdrawal.mockReset();
  executeBrowserBearerWithdrawal.mockResolvedValue(bearerTransfer());
  resumeBrowserBearerWithdrawal.mockReset();
  resumeBrowserBearerWithdrawal.mockResolvedValue(null);
  reclaimBrowserBearerWithdrawal.mockReset();
  useActivityLogStore.getState().clear();
  const mnemonic = "abandon ".repeat(11) + "about";
  activateBrowserWalletDatabase(browserWalletScopeIdFromMnemonic(mnemonic)!);
  storeBrowserAccount(legacyWalletOnly(mnemonic));
  useWalletStore.setState({
    mnemonic,
    setupComplete: true,
    mints: [{ url: "http://localhost:8085", info: { name: "Test Mint" } }],
    activeMintUrl: "http://localhost:8085",
    mintConnectionStatuses: {},
  });
  setActiveBrowserWalletProfile(useWalletStore.getState().mnemonic);
  await openStoredWallet();
  useToastStore.setState({ toasts: [] });
});

afterEach(() => {
  locks.restore();
});

describe("useDepositWithdrawState", () => {
  const onDismiss = vi.fn();

  it.each(["visitor", "signer only"])("opens login and stops deposit for %s", async (state) => {
    await locks.manager.request("bitcaster-secret-writer", async () => {});
    storeBrowserAccount(incompleteAccounts[state === "visitor" ? 0 : 2][1]);
    await useWalletStore.persist.rehydrate();
    const { ingressReceiveCashuToken } = await import("@/lib/walletOps");
    vi.mocked(ingressReceiveCashuToken).mockClear();
    const before = JSON.stringify(localStorage);
    const writes = vi.spyOn(Storage.prototype, "setItem");
    const { result } = renderHook(() => useDepositWithdrawState("deposit", onDismiss));
    act(() => result.current.onNumpadPress("1"));
    await act(async () => result.current.onCreateInvoice());
    expect(useLoginDialogStore.getState().isOpen).toBe(true);
    useLoginDialogStore.getState().closeLogin();
    await act(async () => result.current.onReceiveEcashText("cashuB-token"));
    expect(useLoginDialogStore.getState().isOpen).toBe(true);
    expect(writes).not.toHaveBeenCalled();
    writes.mockRestore();
    expect(JSON.stringify(localStorage) === before).toBe(true);
    expect(readBrowserMintPaymentLimits).not.toHaveBeenCalled();
    await act(async () => {
      storeBrowserAccount({});
      await useWalletStore.persist.rehydrate();
      useLoginDialogStore.getState().closeLogin();
    });
    expect(createBrowserDurableBolt11MintQuote).not.toHaveBeenCalled();
    expect(ingressReceiveCashuToken).not.toHaveBeenCalled();
    await act(async () => result.current.onCreateInvoice());
    expect(createBrowserDurableBolt11MintQuote).toHaveBeenCalledOnce();
  });

  it.each(["bad seed", "inactive profile", "closed database", "changed seed"])(
    "refuses deposit before mint I/O for %s",
    async (state) => {
      if (state === "bad seed") {
        storeBrowserAccount(legacyWalletOnly("abandon ".repeat(12).trim()));
        await useWalletStore.persist.rehydrate();
      }
      if (state === "inactive profile") setActiveBrowserWalletProfile("");
      if (state === "closed database") db.close();
      if (state === "changed seed")
        storeBrowserAccount(
          legacyWalletOnly(
            "legal winner thank year wave sausage worth useful legal winner thank yellow",
          ),
        );
      const { result } = renderHook(() => useDepositWithdrawState("deposit", onDismiss));
      act(() => result.current.onNumpadPress("1"));
      await act(async () => result.current.onCreateInvoice());
      expect(result.current.error).toBe("The active wallet is unavailable.");
      expect(useLoginDialogStore.getState().isOpen).toBe(false);
      expect(readBrowserMintPaymentLimits).not.toHaveBeenCalled();
      expect(createBrowserDurableBolt11MintQuote).not.toHaveBeenCalled();
    },
  );

  it.each(["visitor", "signer only", "closed database"])(
    "blocks withdrawal for %s",
    async (state) => {
      if (state === "closed database") db.close();
      else storeBrowserAccount(incompleteAccounts[state === "visitor" ? 0 : 2][1]);
      const cashu = await import("@/lib/cashu");
      vi.mocked(cashu.createMeltQuote).mockClear();
      const { result } = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
      act(() => result.current.onSelectMethod("lightning"));
      await act(async () => result.current.onLightningInputChange(INVOICE_10_SAT));
      await act(async () => result.current.onContinueLightning());
      expect(result.current.error).toBe("The active wallet is unavailable.");
      expect(readBrowserMintPaymentLimits).not.toHaveBeenCalled();
      expect(cashu.createMeltQuote).not.toHaveBeenCalled();
      expect(useLoginDialogStore.getState().isOpen).toBe(false);
    },
  );

  it.each(["fresh", "auto-closed"])(
    "opens a %s database before requesting a quote",
    async (state) => {
      if (state === "fresh") {
        storeBrowserAccount(legacyWalletOnly("zoo ".repeat(11) + "wrong"));
        await useWalletStore.persist.rehydrate();
      } else db.close({ disableAutoOpen: false });
      const { result } = renderHook(() => useDepositWithdrawState("deposit", onDismiss));
      act(() => result.current.onNumpadPress("1"));
      expect(db.isOpen()).toBe(false);
      expect(readBrowserMintPaymentLimits).toHaveBeenCalled();
      createBrowserDurableBolt11MintQuote.mockImplementationOnce(() => {
        expect(db.isOpen()).toBe(true);
        return durableQuote();
      });
      await act(async () => result.current.onCreateInvoice());
      expect(result.current.currentView).toBe("invoice-display");
    },
  );

  describe("initial state", () => {
    it("starts with chooser view for deposit mode", () => {
      const { result } = renderHook(() => useDepositWithdrawState("deposit", onDismiss));
      expect(result.current.mode).toBe("deposit");
      expect(result.current.currentView).toBe("chooser");
      expect(result.current.amountSats).toBe(0);
    });

    it("starts with chooser view for withdraw mode", () => {
      const { result } = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
      expect(result.current.mode).toBe("withdraw");
      expect(result.current.currentView).toBe("chooser");
    });

    it("populates mints from wallet store", () => {
      const { result } = renderHook(() => useDepositWithdrawState("deposit", onDismiss));
      expect(result.current.mints).toHaveLength(1);
      expect(result.current.mints[0].url).toBe("http://localhost:8085");
    });
  });

  describe("onSelectMethod", () => {
    it("navigates to deposit-lightning when selecting lightning in deposit mode", () => {
      const { result } = renderHook(() => useDepositWithdrawState("deposit", onDismiss));
      act(() => result.current.onSelectMethod("lightning"));
      expect(result.current.currentView).toBe("deposit-lightning");
    });

    it("navigates to deposit-ecash when selecting ecash in deposit mode", () => {
      const { result } = renderHook(() => useDepositWithdrawState("deposit", onDismiss));
      act(() => result.current.onSelectMethod("ecash"));
      expect(result.current.currentView).toBe("deposit-ecash");
    });

    it("navigates to send-ecash when selecting ecash in withdraw mode", () => {
      const { result } = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
      act(() => result.current.onSelectMethod("ecash"));
      expect(result.current.currentView).toBe("send-ecash");
    });

    it("navigates to pay-lightning when selecting lightning in withdraw mode", () => {
      const { result } = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
      act(() => result.current.onSelectMethod("lightning"));
      expect(result.current.currentView).toBe("pay-lightning");
    });
  });

  describe("onNumpadPress", () => {
    it("builds amount from digit presses", () => {
      const { result } = renderHook(() => useDepositWithdrawState("deposit", onDismiss));
      act(() => result.current.onNumpadPress("1"));
      act(() => result.current.onNumpadPress("0"));
      act(() => result.current.onNumpadPress("0"));
      expect(result.current.amountSats).toBe(100);
    });

    it("removes last digit on backspace", () => {
      const { result } = renderHook(() => useDepositWithdrawState("deposit", onDismiss));
      act(() => result.current.onNumpadPress("1"));
      act(() => result.current.onNumpadPress("2"));
      act(() => result.current.onNumpadPress("3"));
      act(() => result.current.onNumpadPress("backspace"));
      expect(result.current.amountSats).toBe(12);
    });

    it("stays at 0 when backspacing from 0", () => {
      const { result } = renderHook(() => useDepositWithdrawState("deposit", onDismiss));
      act(() => result.current.onNumpadPress("backspace"));
      expect(result.current.amountSats).toBe(0);
    });

    it("backspace on single digit returns to 0", () => {
      const { result } = renderHook(() => useDepositWithdrawState("deposit", onDismiss));
      act(() => result.current.onNumpadPress("5"));
      act(() => result.current.onNumpadPress("backspace"));
      expect(result.current.amountSats).toBe(0);
    });

    it("prevents leading zeros", () => {
      const { result } = renderHook(() => useDepositWithdrawState("deposit", onDismiss));
      act(() => result.current.onNumpadPress("0"));
      expect(result.current.amountSats).toBe(0);
      act(() => result.current.onNumpadPress("0"));
      expect(result.current.amountSats).toBe(0);
    });

    it("accepts up to three fractional sat digits and ignores further digits", () => {
      const { result } = renderHook(() => useDepositWithdrawState("deposit", onDismiss));
      for (const key of ["1", ".", "0", "0", "1", "9"]) {
        act(() => result.current.onNumpadPress(key));
      }
      expect(result.current.amountSats).toBe(1.001);
    });

    it("accepts a leading decimal as zero point zero zero one sat", () => {
      const { result } = renderHook(() => useDepositWithdrawState("deposit", onDismiss));
      for (const key of [".", "0", "0", "1"]) {
        act(() => result.current.onNumpadPress(key));
      }
      expect(result.current.amountSats).toBe(0.001);
    });

    it("ignores a repeated decimal key", () => {
      const { result } = renderHook(() => useDepositWithdrawState("deposit", onDismiss));
      for (const key of ["1", ".", ".", "0"]) {
        act(() => result.current.onNumpadPress(key));
      }
      expect(result.current.amountSats).toBe(1);
    });

    it("does not expose an incomplete decimal as a sendable amount", () => {
      const { result } = renderHook(() => useDepositWithdrawState("deposit", onDismiss));
      for (const key of ["1", "."]) {
        act(() => result.current.onNumpadPress(key));
      }
      expect(result.current.amountSats).toBe(0);
    });
  });

  describe("onBack", () => {
    it("returns to chooser view", () => {
      const { result } = renderHook(() => useDepositWithdrawState("deposit", onDismiss));
      act(() => result.current.onSelectMethod("lightning"));
      expect(result.current.currentView).toBe("deposit-lightning");
      act(() => result.current.onBack());
      expect(result.current.currentView).toBe("chooser");
    });

    it("returns from scanner to the previous view", () => {
      const { result } = renderHook(() => useDepositWithdrawState("deposit", onDismiss));
      act(() => result.current.onSelectMethod("ecash"));
      expect(result.current.currentView).toBe("deposit-ecash");
      act(() => result.current.onScan());
      expect(result.current.currentView).toBe("scanner");
      act(() => result.current.onBack());
      expect(result.current.currentView).toBe("deposit-ecash");
    });

    it("returns from payment request to deposit-ecash", async () => {
      const { result } = renderHook(() => useDepositWithdrawState("deposit", onDismiss));
      act(() => result.current.onSelectMethod("ecash"));
      await act(async () => {
        await result.current.onRequest();
      });
      expect(result.current.currentView).toBe("payment-request-display");
      act(() => result.current.onBack());
      expect(result.current.currentView).toBe("deposit-ecash");
    });
  });

  describe("onClose", () => {
    it("calls onDismiss", async () => {
      const dismiss = vi.fn();
      const { result } = renderHook(() => useDepositWithdrawState("deposit", dismiss));
      act(() => result.current.onClose());
      await act(async () => Promise.resolve());
      expect(dismiss).toHaveBeenCalledOnce();
    });
  });

  describe("scan feature", () => {
    it("onScan navigates to scanner view", () => {
      const { result } = renderHook(() => useDepositWithdrawState("deposit", onDismiss));
      act(() => result.current.onSelectMethod("ecash"));
      act(() => result.current.onScan());
      expect(result.current.currentView).toBe("scanner");
    });

    it("onScanQR navigates to scanner view", () => {
      const { result } = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
      act(() => result.current.onSelectMethod("lightning"));
      act(() => result.current.onScanQR());
      expect(result.current.currentView).toBe("scanner");
    });

    it("onScanResult with unknown data sets error", async () => {
      const { result } = renderHook(() => useDepositWithdrawState("deposit", onDismiss));
      act(() => result.current.onSelectMethod("ecash"));
      act(() => result.current.onScan());
      await act(async () => {
        await result.current.onScanResult("random-text");
      });
      expect(result.current.error).toMatch(/unrecognized/i);
    });

    it("routes the exact scanned Cashu token through durable ingress", async () => {
      const walletOps = await import("@/lib/walletOps");
      const ingress = vi.mocked(walletOps.ingressReceiveCashuToken);
      ingress.mockClear();
      const { result } = renderHook(() => useDepositWithdrawState("deposit", onDismiss));

      await act(async () => {
        await result.current.onScanResult("cashuB-animated-token");
      });

      expect(ingress).toHaveBeenCalledOnce();
      expect(ingress).toHaveBeenCalledWith("cashuB-animated-token", "scan");
    });
  });

  describe("request feature", () => {
    it.each([true, false])(
      "shows confirmed request receipt only for the active wallet: %s",
      async (sameWallet) => {
        const { result } = renderHook(() => useDepositWithdrawState("deposit", onDismiss));
        await act(async () => {
          await result.current.onRequest();
        });
        expect(result.current.currentView).toBe("payment-request-display");
        expect(result.current.paymentRequestEncoded).toBeTruthy();
        expect(result.current.paymentRequestStatus).toBe("waiting");
        const scope = browserWalletScopeIdFromMnemonic(useWalletStore.getState().mnemonic)!;
        const receivedScope = sameWallet
          ? scope
          : browserWalletScopeIdFromMnemonic(
              "legal winner thank year wave sausage worth useful legal winner thank yellow",
            )!;
        usePaymentRequestInbox
          .getState()
          .registerPending("req1", "http://localhost:8085", receivedScope);
        act(() =>
          usePaymentRequestInbox.getState().markReceived("req1", 1_001, "sat", receivedScope),
        );
        expect(result.current.currentView).toBe(sameWallet ? "success" : "payment-request-display");
        expect(result.current.successAmountMsat).toBe(sameWallet ? 1_001 : 0);
        expect(onDismiss).not.toHaveBeenCalled();
        expect(usePaymentRequestInbox.getState().entries.req1 !== undefined).toBe(!sameWallet);
        usePaymentRequestInbox.getState().clear("req1");
      },
    );
  });

  describe("onMintChange", () => {
    it("updates selectedMintId for a registered mint", () => {
      useWalletStore.setState({
        mints: [
          { url: "http://localhost:8085", info: { name: "Test Mint" } },
          { url: "http://localhost:8086", info: { name: "Second Mint" } },
        ],
      });
      const { result } = renderHook(() => useDepositWithdrawState("deposit", onDismiss));
      act(() => result.current.onMintChange("http://localhost:8086"));
      expect(result.current.selectedMintId).toBe("http://localhost:8086");
    });

    it("falls back to the active mint when the selected mint is no longer registered", () => {
      const { result } = renderHook(() => useDepositWithdrawState("deposit", onDismiss));
      act(() => result.current.onMintChange("unknown-mint"));
      expect(result.current.selectedMintId).toBe("http://localhost:8085");
    });
  });

  describe("onCreateInvoice — durable BOLT11 authority", () => {
    it("shows incomplete recovery without a failed invoice or automatic retry", async () => {
      createBrowserDurableBolt11MintQuote.mockRejectedValueOnce(
        new BrowserWalletCounterError("recovery_incomplete", "counter not ready"),
      );
      const { result } = renderHook(() => useDepositWithdrawState("deposit", vi.fn()));
      act(() => result.current.onSelectMethod("lightning"));
      act(() => result.current.onNumpadPress("1"));
      await act(async () => result.current.onCreateInvoice());
      expect(result.current.walletWait?.kind).toBe("recovery");
      expect(result.current.error).toBeNull();
      expect(result.current.invoiceStatus).toBe("pending");
      expect(createBrowserDurableBolt11MintQuote).toHaveBeenCalledOnce();
      expect(subscribeActiveBrowserDurableBolt11MintQuote).not.toHaveBeenCalled();
    });

    it("sets an invoice only after the coordinator commits it and suppresses rapid double-fire", async () => {
      let resolveQuote: (value: ReturnType<typeof durableQuote>) => void;
      createBrowserDurableBolt11MintQuote.mockImplementationOnce(
        () => new Promise((resolve) => (resolveQuote = resolve)),
      );
      const { result } = renderHook(() => useDepositWithdrawState("deposit", vi.fn()));
      act(() => result.current.onSelectMethod("lightning"));
      for (const key of ["1", "0", "0", "0"]) act(() => result.current.onNumpadPress(key));

      act(() => {
        result.current.onCreateInvoice();
        result.current.onCreateInvoice();
      });
      await act(async () => Promise.resolve());
      expect(result.current.bolt11).toBeNull();
      expect(createBrowserDurableBolt11MintQuote).toHaveBeenCalledOnce();
      expect(createBrowserDurableBolt11MintQuote).toHaveBeenCalledWith({
        amount: 1_000_000,
        mintUrl: "http://localhost:8085",
        unit: "msat",
      });

      await act(async () => resolveQuote!(durableQuote()));
      expect(result.current.bolt11).toBe("lnbc1durable");
      expect(subscribeActiveBrowserDurableBolt11MintQuote).toHaveBeenCalledOnce();
    });

    it.each(["wallet only", "account"])("deposits once for %s", async (state) => {
      if (state === "account") storeBrowserAccount({});
      const { result } = renderHook(() => useDepositWithdrawState("deposit", vi.fn()));
      act(() => result.current.onSelectMethod("lightning"));
      act(() => result.current.onNumpadPress("1"));
      act(() => result.current.onNumpadPress("0"));
      await act(async () => result.current.onCreateInvoice());
      const onResult = subscribeActiveBrowserDurableBolt11MintQuote.mock.calls[0][0].onResult;

      expect(result.current.currentView).not.toBe("success");
      act(() => onResult({ status: "PAID" }));
      expect(result.current.currentView).toBe("success");
      // The durable completion in the coordinator records the deposit activity.
      expect(useActivityLogStore.getState().items).toHaveLength(0);
    });

    it("hides the prior durable quote before one-click re-quote", async () => {
      const { result } = renderHook(() => useDepositWithdrawState("deposit", vi.fn()));
      act(() => result.current.onSelectMethod("lightning"));
      act(() => result.current.onNumpadPress("1"));
      await act(async () => result.current.onCreateInvoice());
      await act(async () => result.current.onRegenerateInvoice());

      expect(hideBrowserDurableBolt11MintQuote).toHaveBeenCalledWith("a".repeat(64));
      expect(createBrowserDurableBolt11MintQuote).toHaveBeenCalledTimes(2);
    });

    it("hides a quote that resolves after the user closes the deposit view", async () => {
      let resolveQuote: (value: ReturnType<typeof durableQuote>) => void;
      createBrowserDurableBolt11MintQuote.mockImplementationOnce(
        () => new Promise((resolve) => (resolveQuote = resolve)),
      );
      const { result } = renderHook(() => useDepositWithdrawState("deposit", vi.fn()));
      act(() => result.current.onSelectMethod("lightning"));
      act(() => result.current.onNumpadPress("1"));
      act(() => {
        void result.current.onCreateInvoice();
      });
      await act(async () => Promise.resolve());
      act(() => result.current.onClose());

      await act(async () => resolveQuote!(durableQuote()));
      expect(hideBrowserDurableBolt11MintQuote).toHaveBeenCalledWith("a".repeat(64));
      expect(subscribeActiveBrowserDurableBolt11MintQuote).not.toHaveBeenCalled();
      expect(result.current.bolt11).toBeNull();
    });
  });

  describe("onPaste — ecash from unknown mint", () => {
    it("routes durable redemption and storage through walletOps", async () => {
      const walletOps = await import("@/lib/walletOps");
      vi.mocked(walletOps.ingressReceiveCashuToken).mockResolvedValueOnce({
        added: true,
        mintUrl: "https://testnut.cashu.space",
        source: "paste",
        unit: "msat",
        amountSubunits: 50_000,
        baseAsset: "sat",
        proofs: [
          {
            secret: "s-new",
            amount: 50_000,
            id: "kid-B",
            C: "C",
            conditionId: "condition-1",
            outcomeCollection: "B",
            marketId: "condition-1-B",
          } as never,
        ],
      });
      // navigator.clipboard isn't in jsdom by default — install a stub.
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { readText: vi.fn().mockResolvedValue("cashuB-token-from-unknown-mint") },
      });

      const { result } = renderHook(() => useDepositWithdrawState("deposit", onDismiss));
      act(() => result.current.onSelectMethod("ecash"));
      expect(result.current.currentView).toBe("deposit-ecash");

      await act(async () => {
        await result.current.onPaste();
      });

      expect(walletOps.ingressReceiveCashuToken).toHaveBeenCalledWith(
        "cashuB-token-from-unknown-mint",
        "paste",
      );
      expect(result.current.currentView).toBe("success");
      expect(result.current.successAmountMsat).toBe(50_000);
      expect(result.current.error).toBeNull();
      expect(useActivityLogStore.getState().items[0]).toMatchObject({
        amountSubunits: 50_000,
        walletId: expect.stringMatching(/^[0-9a-f]{64}$/),
        baseAsset: "sat",
      });
    });

    it.each(["paste", "scan"] as const)(
      "retains a completed %s receive under its captured wallet but suppresses stale presentation",
      async (source) => {
        const walletOps = await import("@/lib/walletOps");
        let finishIngress!: (value: never) => void;
        vi.mocked(walletOps.ingressReceiveCashuToken).mockImplementationOnce(
          () => new Promise((resolve) => (finishIngress = resolve)) as never,
        );
        const capturedWalletId = browserWalletIdFromMnemonic(useWalletStore.getState().mnemonic);
        const { result } = renderHook(() => useDepositWithdrawState("deposit", onDismiss));
        act(() => result.current.onSelectMethod("ecash"));
        let paste!: Promise<void>;
        await act(async () => {
          if (source === "paste") {
            Object.defineProperty(navigator, "clipboard", {
              configurable: true,
              value: { readText: vi.fn().mockResolvedValue("cashuB-token") },
            });
            paste = result.current.onPaste() as unknown as Promise<void>;
          } else {
            paste = result.current.onScanResult("cashuB-token") as unknown as Promise<void>;
          }
          await Promise.resolve();
        });
        const newMnemonic =
          "legal winner thank year wave sausage worth useful legal winner thank yellow";
        act(() => useWalletStore.setState({ mnemonic: newMnemonic }));
        setActiveBrowserWalletProfile(newMnemonic);
        await act(async () => {
          finishIngress({
            added: true,
            mintUrl: "http://localhost:8085",
            source,
            unit: "msat",
            amountSubunits: 42_000,
            baseAsset: "sat",
            proofs: [],
          } as never);
          await paste;
        });

        expect(useActivityLogStore.getState().items).toEqual([
          expect.objectContaining({ walletId: capturedWalletId, amountSubunits: 42_000 }),
        ]);
        expect(
          useToastStore
            .getState()
            .toasts.some((toast) => toast.message.startsWith("Added new mint:")),
        ).toBe(false);
        expect(result.current.currentView).toBe("deposit-ecash");
        expect(result.current.isLoading).toBe(false);
      },
    );

    it("reports the durable receiver unit in the success state", async () => {
      const walletOps = await import("@/lib/walletOps");
      vi.mocked(walletOps.ingressReceiveCashuToken).mockResolvedValueOnce({
        added: false,
        mintUrl: "https://usd.mint",
        source: "paste",
        unit: "msat",
        amountSubunits: 23,
        baseAsset: "sat",
        proofs: [{ secret: "s-usd", amount: 23, id: "usd-kid", C: "C" } as never],
      });
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { readText: vi.fn().mockResolvedValue("cashuB-usd-token") },
      });

      const { result } = renderHook(() => useDepositWithdrawState("deposit", onDismiss));
      act(() => result.current.onSelectMethod("ecash"));
      await act(async () => {
        await result.current.onPaste();
      });

      expect(result.current.successBaseAsset).toBe("sat");
      expect(useActivityLogStore.getState().items[0]).toMatchObject({
        amountSubunits: 23,
        walletId: expect.stringMatching(/^[0-9a-f]{64}$/),
        baseAsset: "sat",
      });
    });

    it("shows a translated receive refusal, not the raw mint text", async () => {
      const walletOps = await import("@/lib/walletOps");
      vi.mocked(walletOps.ingressReceiveCashuToken).mockRejectedValueOnce(
        new MintOperationError(11001, "Token already spent"),
      );
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { readText: vi.fn().mockResolvedValue("cashuB-spent") },
      });

      const { result } = renderHook(() => useDepositWithdrawState("deposit", onDismiss));
      act(() => result.current.onSelectMethod("ecash"));
      await act(async () => {
        await result.current.onPaste();
      });

      expect(result.current.error).toBe("This token was already redeemed.");
    });

    it("tells the user to paste by hand when the clipboard read is denied", async () => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          readText: vi
            .fn()
            .mockRejectedValue(new DOMException("Read permission denied", "NotAllowedError")),
        },
      });
      const { result } = renderHook(() => useDepositWithdrawState("deposit", onDismiss));
      act(() => result.current.onSelectMethod("ecash"));
      await act(async () => result.current.onPaste());

      expect(result.current.error).toBe(
        "The browser blocked clipboard access. Paste into the field instead.",
      );
    });

    it("receives a token typed into the field", async () => {
      const walletOps = await import("@/lib/walletOps");
      vi.mocked(walletOps.ingressReceiveCashuToken).mockClear();
      const { result } = renderHook(() => useDepositWithdrawState("deposit", onDismiss));
      act(() => result.current.onSelectMethod("ecash"));
      await act(async () => result.current.onReceiveEcashText("  cashuBtyped  "));

      expect(walletOps.ingressReceiveCashuToken).toHaveBeenCalledExactlyOnceWith(
        "cashuBtyped",
        "paste",
      );
      expect(result.current.currentView).toBe("success");
    });
  });

  describe("onLightningInputChange", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    });

    it("updates lightningInput for non-invoice text", async () => {
      const { result } = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
      await act(async () => {
        await result.current.onLightningInputChange("some-text");
      });
      expect(result.current.lightningInput).toBe("some-text");
    });

    it("quotes a typed invoice only when the user continues", async () => {
      const cashu = await import("@/lib/cashu");
      const mockQuote = {
        quote: "q1",
        amount: 1000,
        fee_reserve: 10,
        state: "UNPAID",
        expiry: 0,
        payment_preimage: null,
      };
      vi.mocked(cashu.createMeltQuote).mockResolvedValueOnce(mockQuote as never);

      const { result } = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
      // First navigate to pay-lightning view (bolt11 detection only fires from input change)
      act(() => result.current.onSelectMethod("lightning"));
      expect(result.current.currentView).toBe("pay-lightning");

      vi.mocked(cashu.createMeltQuote).mockClear();
      for (const prefix of ["l", "lnbc", "lnbc100n1q"]) {
        await act(async () => result.current.onLightningInputChange(prefix));
      }
      await act(async () =>
        result.current.onLightningInputChange(`LIGHTNING:${INVOICE_10_SAT.toUpperCase()}`),
      );
      expect(cashu.createMeltQuote).not.toHaveBeenCalled();
      expect(result.current.error).toBeNull();

      await act(async () => result.current.onContinueLightning());
      expect(cashu.createMeltQuote).toHaveBeenCalledExactlyOnceWith(
        INVOICE_10_SAT,
        expect.any(String),
      );
      expect(result.current.currentView).toBe("melt-confirm");
      expect(result.current.meltInvoice).toBe(INVOICE_10_SAT);
    });

    it("accepts every prefix of a typed invoice and its BIP21 URI without an error", () => {
      const { result } = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
      act(() => result.current.onSelectMethod("lightning"));
      const uri = `bitcoin:bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4?lightning=${INVOICE_2000_SAT}`;
      for (const text of [INVOICE_2000_SAT, uri]) {
        for (let i = 1; i <= text.length; i++) {
          act(() => result.current.onLightningInputChange(text.slice(0, i)));
          expect(result.current.lightningDestinationError, `prefix length ${i}`).toBeNull();
        }
        act(() => result.current.onLightningInputBlur());
        expect(result.current.lightningDestinationError).toBeNull();
      }
    });

    it.each([
      [
        "a BIP21 URI without Lightning",
        `bitcoin:bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq?amount=0.1`,
        "On-chain payments are not supported. Use a Lightning invoice or address.",
        "on leave",
      ],
      [
        "an invoice of another network",
        SIGNET_INVOICE_10_SAT,
        "This invoice is for another Bitcoin network.",
        "while typing",
      ],
      [
        "other text",
        "hello",
        "Enter a Lightning invoice, Lightning address, or LNURL.",
        "on leave",
      ],
      ["an incomplete address", "alice@pay", "This is not a valid Lightning address.", "on leave"],
      [
        "a bad invoice checksum",
        INVOICE_10_SAT.slice(0, -1) + (INVOICE_10_SAT.endsWith("q") ? "p" : "q"),
        "This is not a valid Lightning invoice.",
        "on leave",
      ],
      [
        "an invalid bech32 character",
        INVOICE_10_SAT.slice(0, 80) + "b",
        "This is not a valid Lightning invoice.",
        "while typing",
      ],
      [
        "an incomplete invoice",
        INVOICE_10_SAT.slice(0, -1),
        "This is not a valid Lightning invoice.",
        "on leave",
      ],
      [
        "an invoice without a payment secret",
        INVOICE_10_SAT_WITHOUT_SECRET,
        "This is not a valid Lightning invoice.",
        "on leave",
      ],
      [
        "an amount that is not a whole msat",
        INVOICE_FRACTIONAL_MSAT,
        "This is not a valid Lightning invoice.",
        "on leave",
      ],
      [
        "an invoice in mixed case",
        `LNBC100N${INVOICE_10_SAT.slice("lnbc100n".length)}`,
        "This is not a valid Lightning invoice.",
        "on leave",
      ],
      [
        "a BIP21 URI with a required parameter",
        `bitcoin:bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq?req-pop=x&lightning=${INVOICE_10_SAT}`,
        "Enter a Lightning invoice, Lightning address, or LNURL.",
        "on leave",
      ],
    ])("explains typed text that cannot be paid: %s", async (_label, text, message, shown) => {
      const cashu = await import("@/lib/cashu");
      vi.mocked(cashu.createMeltQuote).mockClear();
      const { result } = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
      act(() => result.current.onSelectMethod("lightning"));
      await act(async () => result.current.onLightningInputChange(text));

      expect(result.current.lightningDestinationError).toBe(
        shown === "while typing" ? message : null,
      );
      // A Continue tap shows the problem and does not proceed.
      await act(async () => result.current.onContinueLightning());
      expect(result.current.error).toBeNull();
      expect(result.current.lightningDestinationError).toBe(message);
      expect(result.current.currentView).toBe("pay-lightning");
      expect(cashu.createMeltQuote).not.toHaveBeenCalled();

      // Typing again hides an error that the next keystroke can fix. Leaving the field shows it.
      act(() => result.current.onLightningInputChange(`${text} `));
      expect(result.current.lightningDestinationError).toBe(
        shown === "while typing" ? message : null,
      );
      act(() => result.current.onLightningInputBlur());
      expect(result.current.lightningDestinationError).toBe(message);
      expect(cashu.createMeltQuote).not.toHaveBeenCalled();
    });

    it("shows no destination error for an empty field, also after the user leaves it", () => {
      const { result } = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
      act(() => result.current.onSelectMethod("lightning"));
      act(() => result.current.onLightningInputBlur());

      expect(result.current.lightningDestinationError).toBeNull();
      // Leaving the empty field does not make the next incomplete text an error.
      act(() => result.current.onLightningInputChange("a"));
      expect(result.current.lightningDestinationError).toBeNull();
    });

    it("removes the error as soon as the text is a destination, and after the field is cleared", () => {
      const { result } = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
      act(() => result.current.onSelectMethod("lightning"));
      act(() => result.current.onLightningInputChange("alice@pay"));
      act(() => result.current.onLightningInputBlur());
      expect(result.current.lightningDestinationError).toBe(
        "This is not a valid Lightning address.",
      );

      act(() => result.current.onLightningInputChange("alice@pay.example"));
      expect(result.current.lightningDestinationError).toBeNull();

      act(() => result.current.onLightningInputChange("alice@pay."));
      expect(result.current.lightningDestinationError).toBeNull();
      act(() => result.current.onLightningInputBlur());
      expect(result.current.lightningDestinationError).toBe(
        "This is not a valid Lightning address.",
      );
      act(() => result.current.onLightningInputChange(""));
      act(() => result.current.onLightningInputChange("b"));
      expect(result.current.lightningDestinationError).toBeNull();
    });

    it("hides the error of a pasted destination while the user types over it", async () => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { readText: vi.fn().mockResolvedValue("alice@localhost") },
      });
      vi.stubGlobal("fetch", vi.fn<typeof fetch>());
      const { result } = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
      act(() => result.current.onSelectMethod("lightning"));
      await act(async () => result.current.onPaste());
      expect(result.current.lightningDestinationError).toBe(
        "This is not a valid Lightning address.",
      );

      act(() => result.current.onLightningInputChange("alice@localhos"));
      expect(result.current.lightningDestinationError).toBeNull();
      act(() => result.current.onLightningInputChange("alice@pay.examp"));
      expect(result.current.lightningDestinationError).toBeNull();
      act(() => result.current.onLightningInputBlur());
      expect(result.current.lightningDestinationError).toBeNull();
    });

    it("accepts an invoice of the configured network", () => {
      vi.stubEnv("VITE_BITCOIN_NETWORK", "signet");
      const { result } = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
      act(() => result.current.onSelectMethod("lightning"));
      act(() => result.current.onLightningInputChange(SIGNET_INVOICE_10_SAT));
      expect(result.current.lightningDestinationError).toBeNull();

      act(() => result.current.onLightningInputChange(INVOICE_10_SAT));
      expect(result.current.lightningDestinationError).toBe(
        "This invoice is for another Bitcoin network.",
      );
    });

    it.each([
      ["paste", "a local address", "alice@localhost", "This is not a valid Lightning address."],
      [
        "paste",
        "an invoice of another network",
        SIGNET_INVOICE_10_SAT,
        "This invoice is for another Bitcoin network.",
      ],
      [
        "scan",
        "an invoice of another network",
        SIGNET_INVOICE_10_SAT,
        "This invoice is for another Bitcoin network.",
      ],
    ])(
      "shows a %s of %s next to the field and asks no service",
      async (source, _label, text, message) => {
        const cashu = await import("@/lib/cashu");
        vi.mocked(cashu.createMeltQuote).mockClear();
        const fetchMock = vi.fn<typeof fetch>();
        vi.stubGlobal("fetch", fetchMock);
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: { readText: vi.fn().mockResolvedValue(text) },
        });
        const { result } = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
        act(() => result.current.onSelectMethod("lightning"));
        if (source === "scan") act(() => result.current.onScanQR());
        await act(async () =>
          source === "scan" ? result.current.onScanResult(text) : result.current.onPaste(),
        );

        expect(result.current.currentView).toBe("pay-lightning");
        expect(result.current.lightningInput).toBe(text);
        expect(result.current.lightningDestinationError).toBe(message);
        expect(result.current.error).toBeNull();
        expect(cashu.createMeltQuote).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
      },
    );

    it("states a scanned destination problem above the view that has no Lightning field", async () => {
      const cashu = await import("@/lib/cashu");
      vi.mocked(cashu.createMeltQuote).mockClear();
      const { result } = renderHook(() => useDepositWithdrawState("deposit", onDismiss));
      act(() => result.current.onSelectMethod("ecash"));
      act(() => result.current.onScan());
      await act(async () => result.current.onScanResult(SIGNET_INVOICE_10_SAT));

      expect(result.current.currentView).toBe("deposit-ecash");
      expect(result.current.error).toBe("This invoice is for another Bitcoin network.");
      expect(cashu.createMeltQuote).not.toHaveBeenCalled();
    });

    it.each([
      ["paste", `lightning:${INVOICE_10_SAT.toUpperCase()}`],
      [
        "scan",
        `bitcoin:bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq?lightning=${INVOICE_10_SAT.toUpperCase()}`,
      ],
    ])("quotes a %s invoice through the shared normalizer", async (source, text) => {
      const cashu = await import("@/lib/cashu");
      vi.mocked(cashu.createMeltQuote).mockReset();
      vi.mocked(cashu.createMeltQuote).mockResolvedValueOnce({
        quote: "q1",
        amount: 1000,
        fee_reserve: 10,
        state: "UNPAID",
        expiry: 0,
      } as never);
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { readText: vi.fn().mockResolvedValue(text) },
      });
      const { result } = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
      act(() => result.current.onSelectMethod("lightning"));
      if (source === "scan") act(() => result.current.onScanQR());
      await act(async () =>
        source === "scan" ? result.current.onScanResult(text) : result.current.onPaste(),
      );

      expect(cashu.createMeltQuote).toHaveBeenCalledExactlyOnceWith(
        INVOICE_10_SAT,
        "http://localhost:8085",
      );
      expect(result.current.currentView).toBe("melt-confirm");
    });
  });

  describe("pay a Cashu request", () => {
    const mintUrl = "http://localhost:8085";
    const receiver = derivePaymentRequestReceiveKeyPair(new Uint8Array(64).fill(2));
    const keysetId = "01" + "11".repeat(32);
    const encoded = createAmountlessCashuPaymentRequest({
      id: "private-request",
      mintUrl,
      nprofile: encodeNip17PaymentRequestNprofile(receiver.publicKey, ["wss://relay.example"]),
    }).encoded;
    afterEach(() => vi.unstubAllGlobals());
    it("scans an amountless request, resets stale input, sends once and records pending Activity without displaying a token", async () => {
      const token = getEncodedTokenV4({
        mint: mintUrl,
        unit: "msat",
        proofs: [
          {
            id: keysetId,
            C: "02" + "22".repeat(32),
            amount: Amount.from(50000),
            secret: "private-proof",
          },
        ],
      });
      executeBrowserBearerWithdrawal.mockResolvedValueOnce({
        ...bearerTransfer(),
        token: { encodedToken: token, proofs: [{ id: keysetId }] },
      });
      const publish = vi.fn();
      vi.stubGlobal(
        "WebSocket",
        class {
          onopen?: () => void;
          onmessage?: (message: { data: string }) => void;
          constructor() {
            queueMicrotask(() => this.onopen?.());
          }
          send(frame: string) {
            const dm = decryptNip17PaymentRequestMessage({
              wrap: JSON.parse(frame)[1],
              privateKey: receiver.privateKey,
            });
            publish(JSON.parse(dm!.content).proofs[0].id);
            this.onmessage?.({ data: JSON.stringify(["OK", JSON.parse(frame)[1].id, true, ""]) });
          }
          close() {}
        },
      );
      const { result } = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
      act(() => {
        result.current.onSelectMethod("ecash");
        result.current.onNumpadPress("9");
      });
      await act(async () => result.current.onScanResult(encoded));
      expect(result.current.requestPayment?.amountMsat).toBe(0);
      await act(async () => result.current.onSendEcash());
      expect(executeBrowserBearerWithdrawal).not.toHaveBeenCalled();
      act(() => {
        result.current.onNumpadPress("5");
        result.current.onNumpadPress("0");
      });
      expect(result.current.requestPayment?.amountMsat).toBe(50000);
      await act(async () => {
        await Promise.all([result.current.onSendEcash(), result.current.onSendEcash()]);
      });
      expect(executeBrowserBearerWithdrawal).toHaveBeenCalledExactlyOnceWith({
        mintUrl,
        amountMsat: 50000,
      });
      expect(publish).toHaveBeenCalledWith(keysetId);
      expect(result.current.requestPayment?.published).toBe(true);
      expect(result.current.ecashToken).toBeNull();
      expect(useActivityLogStore.getState().items).toEqual([
        expect.objectContaining({ type: "withdrawal", amountSubunits: 50000, status: "pending" }),
      ]);
    });
    it("pastes a fixed request and surfaces the existing F3 refusal without publishing", async () => {
      const request = PaymentRequest.fromEncodedRequest(encoded);
      request.amount = Amount.from(1001);
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { readText: async () => request.toEncodedRequest() },
      });
      const { result } = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
      act(() => result.current.onSelectMethod("ecash"));
      await act(async () => result.current.onPaste());
      expect(result.current.requestPayment).toMatchObject({
        amountMsat: 1001,
        mintUrl,
        fixed: true,
      });
      expect(executeBrowserBearerWithdrawal).not.toHaveBeenCalled();
      executeBrowserBearerWithdrawal.mockRejectedValueOnce(
        new WalletUserError("wallet.usedInAnotherBrowser"),
      );
      await act(async () => result.current.onSendEcash());
      expect(executeBrowserBearerWithdrawal).toHaveBeenCalledExactlyOnceWith({
        mintUrl,
        amountMsat: 1001,
      });
      expect(result.current.error).toMatch(/another browser|usedInAnotherBrowser/i);
      expect(result.current.ecashToken).toBeNull();
    });
    it("returns to the existing pending token instead of paying with it", async () => {
      const { result } = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
      act(() => result.current.onSelectMethod("ecash"));
      await act(async () => result.current.onScanResult(encoded));
      act(() => result.current.onNumpadPress("1"));
      resumeBrowserBearerWithdrawal.mockResolvedValueOnce(bearerTransfer());
      executeBrowserBearerWithdrawal.mockRejectedValueOnce(
        new WalletUserError("wallet.previousTokenPending"),
      );
      await act(async () => result.current.onSendEcash());
      expect(result.current.requestPayment).toBeNull();
      expect(result.current.amountSats).toBe(0);
      expect(result.current.bearerWithdrawal?.deliveryState).toBe("delivery-pending");
      expect(result.current.ecashToken).toBeNull();
    });

    it("blocks a second payment after an uncertain delivery", async () => {
      const { result } = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
      await act(async () => result.current.onScanResult(encoded));
      act(() => result.current.onNumpadPress("1"));
      // The reduced fixture has an unreadable encoded token after admission.
      await act(async () => result.current.onSendEcash());
      expect(result.current.error).toMatch(/delivery unconfirmed/i);
      expect(result.current.error).not.toMatch(/cashuA|private-request/);
      await act(async () => result.current.onSendEcash());
      expect(executeBrowserBearerWithdrawal).toHaveBeenCalledOnce();
      expect(useActivityLogStore.getState().items[0]?.status).toBe("pending");
    });

    it("refuses a different mint before any withdrawal", async () => {
      const request = PaymentRequest.fromEncodedRequest(encoded);
      request.mints = ["https://foreign.example"];
      const { result } = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
      await act(async () => result.current.onScanResult(request.toEncodedRequest()));
      expect(result.current.error).toMatch(/mint/i);
      expect(result.current.requestPayment).toBeNull();
      expect(executeBrowserBearerWithdrawal).not.toHaveBeenCalled();
    });
  });

  describe("msat withdrawal with sats display", () => {
    it.each([
      ["50", 50_000],
      ["1.001", 1_001],
    ])("sends %s sats as exactly %s msat only after Send", async (input, amountMsat) => {
      const { result } = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
      act(() => result.current.onSelectMethod("ecash"));
      act(() => {
        for (const key of input) result.current.onNumpadPress(key);
      });

      await act(async () => {
        await result.current.onSendEcash();
      });

      expect(executeBrowserBearerWithdrawal).toHaveBeenCalledWith({
        amountMsat,
        mintUrl: "http://localhost:8085",
      });
      expect(result.current.ecashToken).toBe("cashuAtoken123");
      expect(result.current.currentView).toBe("token-display");
    });

    it.each([["50000"], ["1001"]])(
      "opens the amount pad and keeps a retained %s msat token reachable",
      async (requestedAmount) => {
        const transfer = { ...bearerTransfer(), requestedAmount };
        resumeBrowserBearerWithdrawal.mockResolvedValueOnce(transfer);
        classifyBrowserBearerWithdrawal.mockResolvedValueOnce({
          ...transfer,
          token: { ...transfer.token, unspentProofs: transfer.token.proofs },
        });
        const { result } = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
        act(() => result.current.onSelectMethod("ecash"));
        await act(async () => undefined);
        // The amount pad opens. The earlier token is not handed out again by itself.
        expect(result.current.currentView).toBe("send-ecash");
        expect(result.current.ecashToken).toBeNull();
        expect(result.current.amountSats).toBe(0);
        expect(result.current.bearerWithdrawal?.deliveryState).toBe("delivery-pending");

        act(() => result.current.onShowPendingToken());
        expect(result.current.ecashToken).toBe("cashuAtoken123");
        expect(executeBrowserBearerWithdrawal).not.toHaveBeenCalled();
        expect(result.current.currentView).toBe("token-display");
        const pendingTransfer = result.current.bearerWithdrawal;
        act(() => result.current.onAcknowledgeEcashHandoff());
        expect(result.current.currentView).toBe("success");
        expect(result.current.successAmountMsat).toBe(Number(requestedAmount));
        expect(result.current.bearerWithdrawal).toBe(pendingTransfer);
        expect(result.current.ecashToken).toBe("cashuAtoken123");
        expect(reclaimBrowserBearerWithdrawal).not.toHaveBeenCalled();
      },
    );

    it("creates one bearer token for a double tap on Send", async () => {
      let finish!: (value: unknown) => void;
      executeBrowserBearerWithdrawal.mockReturnValueOnce(
        new Promise((resolve) => (finish = resolve)),
      );
      const { result } = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
      act(() => result.current.onSelectMethod("ecash"));
      act(() => result.current.onNumpadPress("5"));

      let first!: Promise<void>;
      let second!: Promise<void>;
      act(() => {
        first = result.current.onSendEcash() as unknown as Promise<void>;
        second = result.current.onSendEcash() as unknown as Promise<void>;
      });
      expect(result.current.isLoading).toBe(true);
      await act(async () => {
        finish(bearerTransfer());
        await Promise.all([first, second]);
      });

      expect(executeBrowserBearerWithdrawal).toHaveBeenCalledOnce();
      expect(result.current.currentView).toBe("token-display");
    });

    it("keeps Activity persistence errors private", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const record = vi
        .spyOn(useActivityLogStore.getState(), "recordWithdrawal")
        .mockImplementationOnce(() => {
          throw new Error("private-marker");
        });
      try {
        const { result } = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
        act(() => result.current.onNumpadPress("5"));
        await act(async () => result.current.onSendEcash());
        expect(record).toHaveBeenCalledOnce();
        expect(warn.mock.calls.some((call) => call.length > 1)).toBe(false);
      } finally {
        warn.mockRestore();
        record.mockRestore();
      }
    });

    it("records one Activity row for a sent token and updates it when spent", async () => {
      const { result } = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
      act(() => result.current.onSelectMethod("ecash"));
      act(() => result.current.onNumpadPress("5"));
      await act(async () => result.current.onSendEcash());

      expect(useActivityLogStore.getState().items).toEqual([
        expect.objectContaining({
          id: "cashu-withdrawal:bearer-withdrawal:test",
          type: "withdrawal",
          amountSubunits: 50_000,
          status: "pending",
        }),
      ]);
      const firstDate = useActivityLogStore.getState().items[0]!.date;

      // A later visit classifies the same token as spent.
      resumeBrowserBearerWithdrawal.mockResolvedValueOnce(bearerTransfer());
      classifyBrowserBearerWithdrawal.mockResolvedValueOnce({
        ...bearerTransfer(),
        deliveryState: "bearer-spent",
      });
      const later = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
      act(() => later.result.current.onSelectMethod("ecash"));
      await act(async () => undefined);

      expect(useActivityLogStore.getState().items).toEqual([
        expect.objectContaining({ status: "completed", date: firstDate }),
      ]);
    });

    it("shows a translated refusal instead of the internal withdrawal error", async () => {
      const { WalletUserError } = await import("@/lib/walletOperationError");
      executeBrowserBearerWithdrawal.mockRejectedValueOnce(
        new WalletUserError("wallet.withdrawalBalanceInsufficient"),
      );
      const { result } = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
      act(() => result.current.onSelectMethod("ecash"));
      act(() => result.current.onNumpadPress("5"));
      await act(async () => result.current.onSendEcash());

      expect(result.current.error).toBe(
        "The balance on this mint is too low for this amount and the mint fee. Use a smaller amount or deposit more.",
      );
      expect(useActivityLogStore.getState().items).toEqual([]);
    });

    it("follows the mint selector with the retained token", async () => {
      useWalletStore.setState({
        mints: [
          { url: "http://localhost:8085", info: { name: "Test Mint" } },
          { url: "http://localhost:8086", info: { name: "Second Mint" } },
        ],
      });
      resumeBrowserBearerWithdrawal.mockImplementation(async (mintUrl: string) =>
        mintUrl === "http://localhost:8085" ? bearerTransfer() : null,
      );
      const { result } = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
      act(() => result.current.onSelectMethod("ecash"));
      await act(async () => undefined);
      expect(result.current.bearerWithdrawal?.mintUrl).toBe("http://localhost:8085");

      act(() => result.current.onMintChange("http://localhost:8086"));
      expect(result.current.bearerWithdrawal).toBeNull();
      await act(async () => undefined);
      expect(resumeBrowserBearerWithdrawal).toHaveBeenLastCalledWith("http://localhost:8086");
      expect(result.current.bearerWithdrawal).toBeNull();

      act(() => result.current.onMintChange("http://localhost:8085"));
      await act(async () => undefined);
      expect(result.current.bearerWithdrawal?.mintUrl).toBe("http://localhost:8085");
    });

    it("keeps the retained token reachable when its state check fails", async () => {
      resumeBrowserBearerWithdrawal.mockResolvedValueOnce(bearerTransfer());
      classifyBrowserBearerWithdrawal.mockRejectedValueOnce(new Error("network down"));
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const { result } = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
      act(() => result.current.onSelectMethod("ecash"));
      await act(async () => undefined);

      expect(result.current.bearerWithdrawal?.transferId).toBe("bearer-withdrawal:test");
      act(() => result.current.onShowPendingToken());
      expect(result.current.ecashToken).toBe("cashuAtoken123");
      expect(result.current.currentView).toBe("token-display");
    });

    it("shows the retained token entry when Send meets an earlier token", async () => {
      const { WalletUserError } = await import("@/lib/walletOperationError");
      const { result } = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
      act(() => result.current.onSelectMethod("ecash"));
      await act(async () => undefined);
      expect(result.current.bearerWithdrawal).toBeNull();

      // Another tab sent a token after this overlay opened.
      executeBrowserBearerWithdrawal.mockRejectedValueOnce(
        new WalletUserError("wallet.previousTokenPending"),
      );
      const pending = bearerTransfer();
      resumeBrowserBearerWithdrawal.mockResolvedValueOnce(pending);
      classifyBrowserBearerWithdrawal.mockResolvedValueOnce({
        ...pending,
        token: { ...pending.token, unspentProofs: pending.token.proofs },
      });
      act(() => result.current.onNumpadPress("5"));
      await act(async () => result.current.onSendEcash());
      await act(async () => undefined);

      expect(result.current.error).toMatch(/^An earlier token is not redeemed yet/);
      expect(result.current.bearerWithdrawal?.transferId).toBe("bearer-withdrawal:test");
    });

    it("does not present a stale resumed token after the mint changes", async () => {
      let resolveResume: (value: unknown) => void = () => undefined;
      resumeBrowserBearerWithdrawal.mockReturnValueOnce(
        new Promise((resolve) => {
          resolveResume = resolve;
        }),
      );
      const { result } = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
      act(() => result.current.onSelectMethod("ecash"));
      act(() => result.current.onMintChange("https://other-mint.example"));
      await act(async () => {
        resolveResume(bearerTransfer());
      });
      expect(result.current.ecashToken).toBeNull();
    });

    it("never redisplays a partial token after explicit reclaim", async () => {
      const transfer = bearerTransfer();
      reclaimBrowserBearerWithdrawal.mockResolvedValueOnce({
        ...transfer,
        deliveryState: "bearer-partial",
        token: { ...transfer.token, unspentProofs: [] },
      });
      const { result } = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
      act(() => result.current.onSelectMethod("ecash"));
      await act(async () => undefined);
      await act(async () => {
        await result.current.onReclaimEcash();
      });
      expect(result.current.ecashToken).toBeNull();
      expect(result.current.currentView).toBe("send-ecash");
    });

    it.each([
      ["paid", null],
      ["payment-failed", "Payment failed. The funds stay in your wallet."],
      ["mint-limit", "The mint's payment limit is reached. Try again later."],
      [
        "mint-refused",
        "The mint refused this payment. Nothing was paid. The funds stay in your wallet.",
      ],
      // Raw error text is not shown.
      [
        "error",
        "We could not confirm that this finished. Check your balance before you try again.",
      ],
    ] as const)(
      "shows melt success only for confirmed payment: %s",
      async (outcome, expectedError) => {
        const proofDb = await import("@/stores/proof-db");
        vi.spyOn(proofDb, "getCanonicalSelectableProofs");
        vi.spyOn(proofDb, "addProofs");
        vi.spyOn(proofDb, "removeProofs");
        const cashu = await import("@/lib/cashu");
        vi.mocked(cashu.createMeltQuote).mockResolvedValueOnce({
          quote: "q1",
          amount: 1000,
          fee_reserve: 10,
          state: "UNPAID",
          expiry: 0,
          payment_preimage: null,
        } as never);
        if (outcome === "error") {
          vi.mocked(cashu.meltProofs).mockRejectedValueOnce(
            new Error("Payment status unavailable"),
          );
        } else {
          vi.mocked(cashu.meltProofs).mockResolvedValueOnce(
            outcome === "paid"
              ? { paid: true, change: [] }
              : { paid: false, unpaidReason: outcome, change: [] },
          );
        }

        const { result } = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
        act(() => result.current.onSelectMethod("lightning"));
        await act(async () => result.current.onLightningInputChange(INVOICE_10_SAT));
        await act(async () => result.current.onContinueLightning());
        await act(async () => {
          await result.current.onConfirmMelt();
        });

        expect(proofDb.getCanonicalSelectableProofs).not.toHaveBeenCalled();
        expect(proofDb.addProofs).not.toHaveBeenCalled();
        expect(proofDb.removeProofs).not.toHaveBeenCalled();
        expect(result.current.error).toBe(expectedError);
        expect(result.current.currentView).toBe(outcome === "paid" ? "success" : "melt-confirm");
        expect(result.current.successAmountMsat).toBe(outcome === "paid" ? 1_000 : 0);
        expect(result.current.successBaseAsset).toBe("sat");
        // The durable melt owns the withdrawal row. The mocked melt records none.
        expect(useActivityLogStore.getState().items).toEqual([]);
        expect(cashu.meltProofs).toHaveBeenCalledWith(expect.any(Object), "http://localhost:8085", {
          onPending: expect.any(Function),
        });
      },
    );

    it("pays with a higher mint fee after the user confirms it", async () => {
      const cashu = await import("@/lib/cashu");
      vi.mocked(cashu.createMeltQuote).mockResolvedValueOnce({
        quote: "q1",
        amount: 1000,
        fee_reserve: 10,
        inputFeeMsat: 3,
        state: "UNPAID",
        expiry: 0,
      } as never);
      vi.mocked(cashu.meltProofs)
        .mockRejectedValueOnce(new WalletInputFeeChangedError(11))
        .mockResolvedValueOnce({ paid: true, change: [] });
      const { result } = renderHook(() => useDepositWithdrawState("withdraw", onDismiss));
      act(() => result.current.onSelectMethod("lightning"));
      await act(async () => result.current.onLightningInputChange(INVOICE_10_SAT));
      await act(async () => result.current.onContinueLightning());
      await act(() => result.current.onConfirmMelt());

      expect(result.current.error).toBe(
        "The mint fee changed. Check the new total, then confirm again.",
      );
      expect(result.current.meltQuote?.inputFeeMsat).toBe(11);
      await act(() => result.current.onConfirmMelt());
      expect(vi.mocked(cashu.meltProofs).mock.lastCall![0].inputFeeMsat).toBe(11);
      expect(result.current.currentView).toBe("success");
    });
  });
});

describe("useDepositWithdrawState mint payment limits", () => {
  const DEPOSIT_LIMITS: MintPaymentLimits = { state: "enabled", minSat: 1, maxSat: 200_000 };
  const WITHDRAWAL_LIMITS: MintPaymentLimits = { state: "enabled", minSat: 1, maxSat: 150_000 };

  function serveLimits(deposit: MintPaymentLimits | null, withdrawal: MintPaymentLimits | null) {
    readBrowserMintPaymentLimits.mockImplementation(
      async (_mintUrl: string, selection: { direction: string }) =>
        selection.direction === "deposit" ? deposit : withdrawal,
    );
  }

  function pressAmount(
    result: { current: ReturnType<typeof useDepositWithdrawState> },
    digits: string,
  ) {
    for (const key of digits) act(() => result.current.onNumpadPress(key));
  }

  it("disables a deposit above the mint maximum and shows the limit only then", async () => {
    serveLimits(DEPOSIT_LIMITS, WITHDRAWAL_LIMITS);
    const { result } = renderHook(() => useDepositWithdrawState("deposit", vi.fn()));
    act(() => result.current.onSelectMethod("lightning"));
    await act(async () => undefined);
    expect(readBrowserMintPaymentLimits).toHaveBeenCalledWith("http://localhost:8085", {
      direction: "deposit",
      method: "bolt11",
      unit: "msat",
    });
    expect(readBrowserMintPaymentLimits).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ direction: "withdrawal" }),
    );

    pressAmount(result, "200000");
    expect(result.current.depositAmountError).toBeNull();
    act(() => result.current.onNumpadPress("1"));
    expect(result.current.amountSats).toBe(2_000_001);
    expect(result.current.depositAmountError).toBe(
      "This mint accepts 1 to 200,000 sats for each deposit. Deposit in parts.",
    );
    await act(async () => result.current.onCreateInvoice());
    expect(createBrowserDurableBolt11MintQuote).not.toHaveBeenCalled();
    expect(result.current.error).toBeNull();

    act(() => result.current.onNumpadPress("backspace"));
    expect(result.current.depositAmountError).toBeNull();
  });

  it("maps a mint refusal to the limit message and reads the limits again", async () => {
    readBrowserMintPaymentLimits
      .mockResolvedValueOnce(DEPOSIT_LIMITS)
      .mockResolvedValueOnce({ state: "enabled", minSat: 1, maxSat: 100_000 });
    createBrowserDurableBolt11MintQuote.mockRejectedValueOnce(
      new MintOperationError(11006, "Amount must be between `1000` and `100000000` is `150000000`"),
    );
    const { result } = renderHook(() => useDepositWithdrawState("deposit", vi.fn()));
    act(() => result.current.onSelectMethod("lightning"));
    await act(async () => undefined);
    pressAmount(result, "150000");
    expect(result.current.depositAmountError).toBeNull();

    await act(async () => result.current.onCreateInvoice());

    expect(createBrowserDurableBolt11MintQuote).toHaveBeenCalledOnce();
    expect(forgetBrowserMintPaymentLimits).toHaveBeenCalledWith("http://localhost:8085");
    expect(readBrowserMintPaymentLimits).toHaveBeenCalledTimes(2);
    expect(result.current.error).toBeNull();
    expect(result.current.invoiceStatus).toBe("pending");
    expect(result.current.currentView).toBe("deposit-lightning");
    expect(result.current.depositAmountError).toBe(
      "This mint accepts 1 to 100,000 sats for each deposit. Deposit in parts.",
    );
    await act(async () => result.current.onCreateInvoice());
    expect(createBrowserDurableBolt11MintQuote).toHaveBeenCalledOnce();
  });

  it("returns to the amount field when the mint refuses a re-quote", async () => {
    readBrowserMintPaymentLimits
      .mockResolvedValueOnce(DEPOSIT_LIMITS)
      .mockResolvedValueOnce({ state: "enabled", minSat: 1, maxSat: 100_000 });
    const { result } = renderHook(() => useDepositWithdrawState("deposit", vi.fn()));
    act(() => result.current.onSelectMethod("lightning"));
    await act(async () => undefined);
    pressAmount(result, "150000");
    await act(async () => result.current.onCreateInvoice());
    expect(result.current.currentView).toBe("invoice-display");

    createBrowserDurableBolt11MintQuote.mockRejectedValueOnce(
      new MintOperationError(11006, "Amount must be between `1000` and `100000000` is `150000000`"),
    );
    await act(async () => result.current.onRegenerateInvoice());

    expect(result.current.currentView).toBe("deposit-lightning");
    expect(result.current.error).toBeNull();
    expect(result.current.depositAmountError).toBe(
      "This mint accepts 1 to 100,000 sats for each deposit. Deposit in parts.",
    );
  });

  it("checks a withdrawal invoice against the NUT-05 maximum before it asks for a quote", async () => {
    const cashu = await import("@/lib/cashu");
    vi.mocked(cashu.createMeltQuote).mockReset();
    serveLimits(DEPOSIT_LIMITS, WITHDRAWAL_LIMITS);
    const { result } = renderHook(() => useDepositWithdrawState("withdraw", vi.fn()));
    act(() => result.current.onSelectMethod("lightning"));
    await act(async () => undefined);

    await act(async () => result.current.onLightningInputChange(INVOICE_200000_SAT));

    expect(cashu.createMeltQuote).not.toHaveBeenCalled();
    expect(result.current.currentView).toBe("pay-lightning");
    expect(result.current.lightningInput).toBe(INVOICE_200000_SAT);
    expect(result.current.withdrawalInvoiceError).toBe(
      "This mint accepts 1 to 150,000 sats for each withdrawal. Withdraw in parts.",
    );
    expect(result.current.error).toBeNull();
  });

  it("maps a melt quote refusal to the withdrawal limit message", async () => {
    const cashu = await import("@/lib/cashu");
    vi.mocked(cashu.createMeltQuote).mockReset();
    vi.mocked(cashu.createMeltQuote).mockRejectedValueOnce(
      new MintOperationError(11006, "Amount must be between `1000` and `150000000` is `200000000`"),
    );
    // The first Lightning read has no limits. The read after the refusal has them.
    let lightningReads = 0;
    readBrowserMintPaymentLimits.mockImplementation(
      async (_mintUrl: string, selection: { method: string }) => {
        if (selection.method !== "bolt11") return null;
        lightningReads += 1;
        return lightningReads === 1 ? null : WITHDRAWAL_LIMITS;
      },
    );
    const { result } = renderHook(() => useDepositWithdrawState("withdraw", vi.fn()));
    act(() => result.current.onSelectMethod("lightning"));
    await act(async () => undefined);

    await act(async () => result.current.onLightningInputChange(INVOICE_200000_SAT));
    await act(async () => result.current.onContinueLightning());

    expect(cashu.createMeltQuote).toHaveBeenCalledOnce();
    expect(forgetBrowserMintPaymentLimits).toHaveBeenCalledWith("http://localhost:8085");
    expect(result.current.currentView).toBe("pay-lightning");
    expect(result.current.error).toBeNull();
    expect(result.current.withdrawalInvoiceError).toBe(
      "This mint accepts 1 to 150,000 sats for each withdrawal. Withdraw in parts.",
    );
  });
});

// A mainnet BOLT11 invoice for 2000 sat (2_000_000 msat) with a plain description.
const INVOICE_2000_SAT =
  "lnbc20u1p3y0x3hpp5743k2g0fsqqxj7n8qzuhns5gmkk4djeejk3wkp64ppevgekvc0jsdqcve5kzar2v9nr5gpqd4hkuetesp5ez2g297jduwc20t6lmqlsg3man0vf2jfd8ar9fh8fhn2g8yttfkqxqy9gcqcqzys9qrsgqrzjqtx3k77yrrav9hye7zar2rtqlfkytl094dsp0ms5majzth6gt7ca6uhdkxl983uywgqqqqlgqqqvx5qqjqrzjqd98kxkpyw0l9tyy8r8q57k7zpy9zjmh6sez752wj6gcumqnj3yxzhdsmg6qq56utgqqqqqqqqqqqeqqjq7jd56882gtxhrjm03c93aacyfy306m4fq0tskf83c0nmet8zc2lxyyg3saz8x6vwcp26xnrlagf9semau3qm2glysp7sv95693fphvsp54l567";

// 2000 sat on mainnet, with the description hash of the Pay alice metadata. Signature words are filler.
const ADDRESS_INVOICE_2000_SAT =
  "lnbc20u1qqqqqqphp562gxtw9zjapczwx2kq0aykj7qdgqn3zwrpvkytv7y4ma9uughh7s8888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888824jna4";

// The same request for signet (lntbs prefix).
const SIGNET_ADDRESS_INVOICE_2000_SAT =
  "lntbs20u1qqqqqqphp562gxtw9zjapczwx2kq0aykj7qdgqn3zwrpvkytv7y4ma9uughh7s88888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888slkjsh";

// Invoices with a valid checksum, a timestamp, zero `p`, `s` and `d` fields, and filler
// signature words.
const INVOICE_10_SAT =
  "lnbc100n1qqqqqqppp5qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsp5qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqdqpq888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888885px2tc";
const INVOICE_200000_SAT =
  "lnbc2m1qqqqqqppp5qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsp5qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqdqpq88888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888vyze2w";
const SIGNET_INVOICE_10_SAT =
  "lntbs100n1qqqqqqppp5qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsp5qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqdqpq88888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888dqnrah";
// The 10 sat invoice without its `s` field, as BOLT11 invoices were before the payment secret.
const INVOICE_10_SAT_WITHOUT_SECRET =
  "lnbc100n1qqqqqqppp5qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqdqpq88888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888m7sw69";
// 2.5 msat: one pico-bitcoin is 0.1 msat, so 25p is not a whole msat.
const INVOICE_FRACTIONAL_MSAT =
  "lnbc25p1qqqqqqppp5qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsp5qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqdqpq8888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888872ynag";

describe("useDepositWithdrawState Lightning address", () => {
  const fetchMock = vi.fn<typeof fetch>();
  const payRequest = (minSendable: number, maxSendable: number) => ({
    tag: "payRequest",
    callback: "https://pay.example/callback",
    minSendable,
    maxSendable,
    metadata: '[["text/plain","Pay alice"]]',
  });
  const jsonResponse = (body: unknown) =>
    new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

  beforeEach(async () => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    const cashu = await import("@/lib/cashu");
    vi.mocked(cashu.createMeltQuote).mockReset();
    vi.mocked(cashu.createMeltQuote).mockResolvedValue({
      quote: "q-address",
      amount: 2_000_000,
      fee_reserve: 2_000,
      unit: "msat",
      request: ADDRESS_INVOICE_2000_SAT,
      state: "UNPAID",
      expiry: 0,
    } as never);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  async function openAmountStep(address: string) {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { readText: vi.fn().mockResolvedValue(address) },
    });
    const hook = renderHook(() => useDepositWithdrawState("withdraw", vi.fn()));
    act(() => hook.result.current.onSelectMethod("lightning"));
    await act(async () => hook.result.current.onPaste());
    return hook;
  }

  it("opens the amount step for a pasted address and pays only the verified invoice", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(payRequest(1_000, 100_000_000)))
      .mockResolvedValueOnce(jsonResponse({ pr: ADDRESS_INVOICE_2000_SAT }));
    const { result } = await openAmountStep("alice@pay.example");

    expect(fetchMock.mock.calls[0]![0]).toBe("https://pay.example/.well-known/lnurlp/alice");
    expect(result.current.currentView).toBe("pay-lightning-amount");
    expect(result.current.lightningAddress).toBe("alice@pay.example");
    act(() => {
      for (const key of "2000") result.current.onNumpadPress(key);
    });
    await act(async () => result.current.onRequestAddressInvoice());

    expect(new URL(String(fetchMock.mock.calls[1]![0])).searchParams.get("amount")).toBe("2000000");
    const cashu = await import("@/lib/cashu");
    expect(cashu.createMeltQuote).toHaveBeenCalledWith(
      ADDRESS_INVOICE_2000_SAT,
      "http://localhost:8085",
    );
    expect(result.current.currentView).toBe("melt-confirm");
    expect(result.current.error).toBeNull();
  });

  it.each([
    ["", ADDRESS_INVOICE_2000_SAT],
    ["bitcoin", ADDRESS_INVOICE_2000_SAT],
    ["signet", SIGNET_ADDRESS_INVOICE_2000_SAT],
  ])("pays an invoice of the configured network %j", async (network, invoice) => {
    vi.stubEnv("VITE_BITCOIN_NETWORK", network);
    fetchMock
      .mockResolvedValueOnce(jsonResponse(payRequest(1_000, 100_000_000)))
      .mockResolvedValueOnce(jsonResponse({ pr: invoice }));
    const { result } = await openAmountStep("alice@pay.example");
    act(() => {
      for (const key of "2000") result.current.onNumpadPress(key);
    });
    await act(async () => result.current.onRequestAddressInvoice());

    const cashu = await import("@/lib/cashu");
    expect(cashu.createMeltQuote).toHaveBeenCalledWith(invoice, "http://localhost:8085");
    expect(result.current.currentView).toBe("melt-confirm");
  });

  it.each([
    ["signet", ADDRESS_INVOICE_2000_SAT],
    ["bitcoin", SIGNET_ADDRESS_INVOICE_2000_SAT],
  ])("refuses an invoice of another network than %j", async (network, invoice) => {
    vi.stubEnv("VITE_BITCOIN_NETWORK", network);
    fetchMock
      .mockResolvedValueOnce(jsonResponse(payRequest(1_000, 100_000_000)))
      .mockResolvedValueOnce(jsonResponse({ pr: invoice }));
    const { result } = await openAmountStep("alice@pay.example");
    act(() => {
      for (const key of "2000") result.current.onNumpadPress(key);
    });
    await act(async () => result.current.onRequestAddressInvoice());

    const cashu = await import("@/lib/cashu");
    expect(cashu.createMeltQuote).not.toHaveBeenCalled();
    expect(result.current.currentView).toBe("pay-lightning-amount");
    expect(result.current.error).toBe(
      "The recipient returned an invoice that does not match. Nothing was paid.",
    );
  });

  it("refuses a mint quote for another amount and shows no confirm screen", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(payRequest(1_000, 100_000_000)))
      .mockResolvedValueOnce(jsonResponse({ pr: ADDRESS_INVOICE_2000_SAT }));
    const cashu = await import("@/lib/cashu");
    vi.mocked(cashu.createMeltQuote).mockReset();
    vi.mocked(cashu.createMeltQuote).mockResolvedValueOnce({
      quote: "q-other-amount",
      amount: 2_001_000,
      fee_reserve: 2_000,
      unit: "msat",
      request: ADDRESS_INVOICE_2000_SAT,
      state: "UNPAID",
      expiry: 0,
    } as never);
    const { result } = await openAmountStep("alice@pay.example");
    act(() => {
      for (const key of "2000") result.current.onNumpadPress(key);
    });
    await act(async () => result.current.onRequestAddressInvoice());

    expect(cashu.createMeltQuote).toHaveBeenCalledOnce();
    expect(result.current.meltQuote).toBeNull();
    expect(result.current.currentView).toBe("pay-lightning-amount");
    expect(result.current.error).toBe(
      "The recipient returned an invoice that does not match. Nothing was paid.",
    );
  });

  it("refuses an invoice for another amount and asks the mint for no quote", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(payRequest(1_000, 100_000_000)))
      .mockResolvedValueOnce(jsonResponse({ pr: ADDRESS_INVOICE_2000_SAT }));
    const { result } = await openAmountStep("alice@pay.example");
    act(() => {
      for (const key of "2001") result.current.onNumpadPress(key);
    });
    await act(async () => result.current.onRequestAddressInvoice());

    const cashu = await import("@/lib/cashu");
    expect(cashu.createMeltQuote).not.toHaveBeenCalled();
    expect(result.current.currentView).toBe("pay-lightning-amount");
    expect(result.current.error).toBe(
      "The recipient returned an invoice that does not match. Nothing was paid.",
    );
  });

  it("pays an invoice with a plain description and no description hash", async () => {
    // Wallet of Satoshi returns this shape. LUD-06 requires only the exact amount.
    fetchMock
      .mockResolvedValueOnce(jsonResponse(payRequest(1_000, 100_000_000)))
      .mockResolvedValueOnce(jsonResponse({ pr: INVOICE_2000_SAT }));
    const cashu = await import("@/lib/cashu");
    vi.mocked(cashu.createMeltQuote).mockResolvedValueOnce({
      quote: "q-plain-description",
      amount: 2_000_000,
      fee_reserve: 2_000,
      unit: "msat",
      request: INVOICE_2000_SAT,
      state: "UNPAID",
      expiry: 0,
    } as never);
    const { result } = await openAmountStep("alice@pay.example");
    act(() => {
      for (const key of "2000") result.current.onNumpadPress(key);
    });
    await act(async () => result.current.onRequestAddressInvoice());

    expect(cashu.createMeltQuote).toHaveBeenCalledWith(INVOICE_2000_SAT, "http://localhost:8085");
    expect(result.current.currentView).toBe("melt-confirm");
    expect(result.current.error).toBeNull();
  });

  it("shows the service range only for an amount outside it", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(payRequest(10_000_000, 20_000_000)));
    const { result } = await openAmountStep("alice@pay.example");
    expect(result.current.withdrawalInvoiceError).toBeNull();
    act(() => {
      for (const key of "2000") result.current.onNumpadPress(key);
    });

    expect(result.current.withdrawalInvoiceError).toBe("Enter 10,000 to 20,000 sats.");
    await act(async () => result.current.onRequestAddressInvoice());
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not request a typed address until the user continues", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(payRequest(1_000, 100_000_000)));
    const { result } = renderHook(() => useDepositWithdrawState("withdraw", vi.fn()));
    act(() => result.current.onSelectMethod("lightning"));
    await act(async () => result.current.onLightningInputChange("alice@pay.example"));
    expect(fetchMock).not.toHaveBeenCalled();

    await act(async () => result.current.onContinueLightning());

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(result.current.currentView).toBe("pay-lightning-amount");
    expect(result.current.lightningAddress).toBe("alice@pay.example");
  });
});

describe("useDepositWithdrawState melt result", () => {
  const quote = {
    quote: "q1",
    amount: 2_000_000,
    fee_reserve: 2_000,
    unit: "msat",
    request: INVOICE_2000_SAT,
    state: "UNPAID",
    expiry: 0,
  };

  async function confirmMelt(melt: (options: { onPending?: () => void }) => Promise<unknown>) {
    const cashu = await import("@/lib/cashu");
    vi.mocked(cashu.createMeltQuote).mockReset();
    vi.mocked(cashu.createMeltQuote).mockResolvedValueOnce(quote as never);
    vi.mocked(cashu.meltProofs).mockReset();
    vi.mocked(cashu.meltProofs).mockImplementationOnce(
      (_quote, _mint, options) => melt(options ?? {}) as never,
    );
    const hook = renderHook(() => useDepositWithdrawState("withdraw", vi.fn()));
    act(() => hook.result.current.onSelectMethod("lightning"));
    await act(async () => hook.result.current.onLightningInputChange(INVOICE_2000_SAT));
    await act(async () => hook.result.current.onContinueLightning());
    expect(hook.result.current.currentView).toBe("melt-confirm");
    await act(async () => hook.result.current.onConfirmMelt());
    return hook;
  }

  it("states that a failed payment leaves the funds in the wallet", async () => {
    const { result } = await confirmMelt(async () => ({
      paid: false,
      unpaidReason: "payment-failed",
      change: [],
    }));
    expect(result.current.error).toBe("Payment failed. The funds stay in your wallet.");
    expect(result.current.meltPending).toBe(false);
    expect(result.current.currentView).toBe("melt-confirm");
  });

  it("shows a pending payment instead of the raw timeout", async () => {
    let pendingSeen = false;
    const { result } = await confirmMelt(async ({ onPending }) => {
      onPending?.();
      pendingSeen = true;
      throw new DurableWalletMeltUnsettledError(
        "Request timed out after 60000ms at https://mint.bitcaster.cash",
      );
    });
    expect(pendingSeen).toBe(true);
    expect(result.current.meltPending).toBe(true);
    expect(result.current.error).toBeNull();
    expect(result.current.meltIsPaying).toBe(false);
  });

  it("never invites a second payment after a foreign mint answer", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { result } = await confirmMelt(async () => {
      throw new DurableWalletMeltForeignQuoteError("wallet melt response quote is foreign");
    });
    expect(result.current.error).toBe(
      "The mint answered for a different payment. The funds stay reserved until the wallet confirms this payment. Do not pay this invoice again.",
    );
    expect(result.current.meltPending).toBe(false);
  });

  it("shows the mint-unavailable copy, not the transport text, before the payment is sent", async () => {
    const { result } = await confirmMelt(async () => {
      throw new NetworkError("Request timed out after 60000ms at https://mint.bitcaster.cash");
    });
    expect(result.current.error).toBe("The mint did not respond. Nothing was paid. Try again.");
    expect(result.current.meltPending).toBe(false);
  });

  it("shows the mint-unavailable copy when the mint does not answer the quote request", async () => {
    const cashu = await import("@/lib/cashu");
    vi.mocked(cashu.createMeltQuote).mockReset();
    vi.mocked(cashu.createMeltQuote).mockRejectedValueOnce(
      new NetworkError("Network request failed at https://mint.bitcaster.cash"),
    );
    const { result } = renderHook(() => useDepositWithdrawState("withdraw", vi.fn()));
    act(() => result.current.onSelectMethod("lightning"));
    await act(async () => result.current.onLightningInputChange(INVOICE_2000_SAT));
    await act(async () => result.current.onContinueLightning());

    expect(result.current.currentView).toBe("pay-lightning");
    expect(result.current.error).toBe("The mint did not respond. Nothing was paid. Try again.");
  });

  it.each(["wallet only", "account"])("finishes a paid withdrawal for %s", async (state) => {
    if (state === "account") storeBrowserAccount({});
    const { result } = await confirmMelt(async () => ({ paid: true, change: [] }));
    expect(result.current.currentView).toBe("success");
    expect(result.current.successAmountMsat).toBe(2_000_000);
  });
});

describe("useDepositWithdrawState on-chain withdrawal", () => {
  const ADDRESS = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
  const LIGHTNING_LIMITS: MintPaymentLimits = { state: "enabled", minSat: 1, maxSat: 150_000 };
  const ONCHAIN_LIMITS: MintPaymentLimits = { state: "enabled", minSat: 1_000, maxSat: 5_000_000 };

  function serveOnchainLimits(onchain: MintPaymentLimits | null) {
    readBrowserMintPaymentLimits.mockImplementation(
      async (_mintUrl: string, selection: { method: string }) =>
        selection.method === "onchain" ? onchain : LIGHTNING_LIMITS,
    );
  }

  async function openLightningForm() {
    const hook = renderHook(() => useDepositWithdrawState("withdraw", vi.fn()));
    act(() => hook.result.current.onSelectMethod("lightning"));
    await act(async () => undefined);
    return hook;
  }

  async function failLightning(unpaidReason: "payment-failed" | "mint-refused") {
    const cashu = await import("@/lib/cashu");
    vi.mocked(cashu.createMeltQuote).mockReset();
    vi.mocked(cashu.createMeltQuote).mockResolvedValueOnce({
      quote: "q1",
      amount: 2_000_000,
      fee_reserve: 2_000,
      unit: "msat",
      request: INVOICE_2000_SAT,
      state: "UNPAID",
      expiry: 0,
    } as never);
    vi.mocked(cashu.meltProofs).mockReset();
    vi.mocked(cashu.meltProofs).mockResolvedValueOnce({
      paid: false,
      unpaidReason,
      change: [],
    } as never);
    const hook = await openLightningForm();
    await act(async () => hook.result.current.onLightningInputChange(INVOICE_2000_SAT));
    await act(async () => hook.result.current.onContinueLightning());
    await act(async () => hook.result.current.onConfirmMelt());
    return hook;
  }

  it("offers on-chain with the same amount after a failed Lightning withdrawal", async () => {
    serveOnchainLimits(ONCHAIN_LIMITS);
    const { result } = await failLightning("payment-failed");
    expect(result.current.error).toBe("Payment failed. The funds stay in your wallet.");
    expect(result.current.onUseOnchain).not.toBeNull();

    act(() => result.current.onUseOnchain!());

    expect(result.current.currentView).toBe("pay-lightning");
    expect(result.current.error).toBeNull();
    expect(result.current.onchainWithdrawal?.method).toBe("onchain");
    expect(result.current.onchainWithdrawal?.amountSats).toBe(2_000);
    expect(result.current.onchainWithdrawal?.address).toBe("");
  });

  it.each([
    [
      "the amount is outside the on-chain limits",
      { state: "enabled", minSat: 10_000, maxSat: null },
      "payment-failed",
    ],
    ["the mint has no on-chain withdrawal", { state: "unsupported" }, "payment-failed"],
    ["the mint refused the payment", ONCHAIN_LIMITS, "mint-refused"],
  ] as const)("offers no on-chain withdrawal when %s", async (_case, limits, reason) => {
    serveOnchainLimits(limits);
    const { result } = await failLightning(reason);
    expect(result.current.currentView).toBe("melt-confirm");
    expect(result.current.error).not.toBeNull();
    expect(result.current.onUseOnchain).toBeNull();
  });

  it("points a typed Bitcoin address to the On-chain method when the mint pays on-chain", async () => {
    serveOnchainLimits(ONCHAIN_LIMITS);
    const { result } = await openLightningForm();
    await act(async () => result.current.onLightningInputChange(ADDRESS));
    expect(result.current.lightningDestinationError).toBeNull();
    act(() => result.current.onLightningInputBlur());

    expect(result.current.lightningDestinationError).toBe(
      "This is a Bitcoin address. Use On-chain.",
    );
    expect(result.current.onchainWithdrawal?.method).toBe("lightning");
  });

  it("forgets the on-chain form when the user leaves the withdrawal method", async () => {
    serveOnchainLimits(ONCHAIN_LIMITS);
    const { result } = await openLightningForm();
    act(() => result.current.onBack());
    act(() => result.current.onSelectMethod("onchain"));
    expect(result.current.onchainWithdrawal?.method).toBe("onchain");
    act(() => result.current.onchainWithdrawal!.onAddressChange(ADDRESS));
    act(() => result.current.onchainWithdrawal!.onNumpadPress("5"));
    expect(result.current.onchainWithdrawal?.amountSats).toBe(5);

    act(() => result.current.onBack());
    act(() => result.current.onSelectMethod("lightning"));
    await act(async () => undefined);

    expect(result.current.onchainWithdrawal?.method).toBe("lightning");
    expect(result.current.onchainWithdrawal?.address).toBe("");
    expect(result.current.onchainWithdrawal?.amountSats).toBe(0);
  });

  it("keeps the on-chain refusal for a mint without on-chain withdrawal", async () => {
    serveOnchainLimits({ state: "disabled" });
    const { result } = await openLightningForm();
    await act(async () => result.current.onLightningInputChange(ADDRESS));
    expect(result.current.lightningDestinationError).toBeNull();
    act(() => result.current.onLightningInputBlur());

    expect(result.current.onchainWithdrawal).toBeNull();
    expect(result.current.lightningDestinationError).toBe(
      "On-chain payments are not supported. Use a Lightning invoice or address.",
    );
  });
});

function bearerTransfer(): {
  token: { encodedToken: string; unspentProofs: null; proofs: readonly unknown[] };
} & Record<string, unknown> {
  return {
    transferId: "bearer-withdrawal:test",
    walletScopeId: browserWalletScopeIdFromMnemonic(useWalletStore.getState().mnemonic),
    mintUrl: "http://localhost:8085",
    unit: "msat",
    requestedAmount: "50000",
    deliveryState: "delivery-pending",
    token: { encodedToken: "cashuAtoken123", unspentProofs: null, proofs: [] },
  };
}

function durableQuote() {
  return {
    invoiceRequest: "lnbc1durable",
    quote: {
      quoteRecordId: "a".repeat(64),
      expiryUnixSeconds: 123,
    },
  };
}
