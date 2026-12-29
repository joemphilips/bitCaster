import { useCallback, useEffect, useRef, useState } from "react";
import { activeBrowserWalletScopeId } from "@/lib/browserWalletProfile";
import { useTranslation } from "react-i18next";
import {
  browserOnchainDepositController,
  type OnchainDepositController,
  type OnchainDepositReference,
  type OnchainQuoteProgress,
  type BrowserOnchainDepositAddress,
  type BrowserOnchainMintResult,
} from "@/lib/browserOnchainDeposit";
import type { BrowserOnchainDepositSettings } from "@/lib/mintPaymentLimits";
import {
  browserOnchainDepositReads,
  systemClock,
  type OnchainDepositClock,
  type OnchainDepositReads,
} from "@/lib/onchainDepositReads";
import { assertNever } from "@/lib/enumDiscipline";
import { walletOperationIssue, type WalletOperationWait } from "@/lib/walletOperationError";
import type {
  OnchainDepositMintOutcome,
  OnchainPayment,
} from "@bitcaster/client-sdk/onchainDeposit";

export type { OnchainDepositClock };

export type DepositMethod = "lightning" | "onchain";

// The SDK only reuses unpaid quotes. Remember a dismissed address until its credit is shown.
const pendingAddresses = new Map<string, OnchainDepositReference>();

/**
 * - `opening`: the wallet stores the quote record and gets the address.
 * - `waiting`: the wallet reads the quote. The first credit hides the address.
 * - `expired`: the address is hidden. The wallet still reads the quote.
 * - `unknown-at-mint`: the mint does not know the quote. The address is hidden.
 * - `error`: no address. `message` tells why.
 */
export type OnchainDepositStatus =
  | "opening"
  | "waiting"
  | "expired"
  | "unknown-at-mint"
  | WalletOperationWait["kind"]
  | "error";

/** A short message under the address about the last quote read. */
export type OnchainDepositNotice = "pending" | "blocked" | "refused" | "retrying";

export interface OnchainDepositView {
  readonly method: DepositMethod;
  onMethodChange(method: DepositMethod): void;
  readonly payments?: readonly OnchainPayment[];
  readonly creditedMsat: number;
  readonly minimumSat: number | null;
  readonly confirmations: number | null;
  readonly status: OnchainDepositStatus;
  /** Null unless the status is `waiting`. */
  readonly address: string | null;
  readonly expiresAtMs: number | null;
  readonly nowMs: number;
  readonly notice: OnchainDepositNotice | null;
  readonly message: string | null;
  onNewAddress(): void;
}

interface Session {
  readonly payments?: readonly OnchainPayment[];
  readonly progress?: OnchainQuoteProgress;
  readonly mintUrl: string;
  readonly status: OnchainDepositStatus;
  readonly address: BrowserOnchainDepositAddress | null;
  readonly notice: OnchainDepositNotice | null;
  readonly message: string | null;
}

/**
 * The on-chain method of the deposit view. Returns null when the mint does not
 * advertise an enabled NUT-04 `onchain` / `msat` method: the view is then the
 * Lightning view alone. The quote records the cumulative issued amount.
 * `onMinted` gets its increase since opening, once all paid parts have issued.
 */
export function useOnchainDeposit(input: {
  readonly mintUrl: string | null;
  readonly onMinted: (mintedMsat: number) => void;
  readonly chooser?: boolean;
  readonly controller?: OnchainDepositController;
  readonly reads?: OnchainDepositReads;
  readonly clock?: OnchainDepositClock;
}): OnchainDepositView | null {
  const { t } = useTranslation();
  const { mintUrl, onMinted } = input;
  const controller = input.controller ?? browserOnchainDepositController;
  const reads = input.reads ?? browserOnchainDepositReads;
  const clock = input.clock ?? systemClock;
  const [settings, setSettings] = useState<{
    mintUrl: string;
    value: BrowserOnchainDepositSettings | null;
  } | null>(null);
  const [method, setMethod] = useState<DepositMethod>("lightning");
  const [session, setSession] = useState<Session | null>(null);
  const [nowMs, setNowMs] = useState(() => clock.now());
  const openGeneration = useRef(0);
  const currentQuote = useRef<string | null>(null);
  const onMintedRef = useRef(onMinted);
  onMintedRef.current = onMinted;

  const available = mintUrl !== null && settings?.mintUrl === mintUrl ? settings.value : null;
  const scopeId = activeBrowserWalletScopeId();
  const activeMethod: DepositMethod = available === null || input.chooser ? "lightning" : method;

  useEffect(() => {
    setSettings(null);
    if (mintUrl === null) return;
    let current = true;
    void controller.readSettings(mintUrl).then(
      (value) => {
        if (current) setSettings({ mintUrl, value });
      },
      () => {
        if (current) setSettings({ mintUrl, value: null });
      },
    );
    return () => {
      current = false;
    };
  }, [controller, mintUrl]);

  const openAddress = useCallback(
    (target: string, resume = false) => {
      const generation = ++openGeneration.current;
      currentQuote.current = null;
      setSession({
        mintUrl: target,
        status: "opening",
        address: null,
        notice: null,
        message: null,
      });
      const key = JSON.stringify([scopeId, target]);
      const open = async () => {
        const pending = pendingAddresses.get(key);
        if (resume && scopeId && pending) {
          const saved = await controller.resume(scopeId, target, pending);
          if (saved) return saved;
        }
        return controller.open(target);
      };
      open().then(
        (address) => {
          if (openGeneration.current !== generation) return;
          const now = clock.now();
          currentQuote.current = address.quoteRecordId;
          if (scopeId) {
            const { quoteRecordId, issuedAtOpen } = address;
            pendingAddresses.set(key, { quoteRecordId, issuedAtOpen });
          }
          setNowMs(now);
          setSession({
            mintUrl: target,
            status: isExpired(address, now) ? "expired" : "waiting",
            address,
            payments: address.payments,
            notice: null,
            message: null,
          });
        },
        (error: unknown) => {
          if (openGeneration.current !== generation) return;
          const issue = walletOperationIssue(error, t);
          setSession({
            mintUrl: target,
            status: typeof issue === "string" ? "error" : issue.kind,
            address: null,
            notice: null,
            message: typeof issue === "string" ? issue : t(issue.key),
          });
        },
      );
    },
    [clock, controller, scopeId, t],
  );

  // Leave the view, or change the mint: the old address stops. Its record stays.
  useEffect(() => {
    if (session !== null && session.mintUrl !== mintUrl) {
      openGeneration.current += 1;
      currentQuote.current = null;
      setSession(null);
    }
  }, [mintUrl, session]);

  useEffect(() => {
    if (mintUrl === null || available === null || activeMethod !== "onchain") return;
    if (session === null) openAddress(mintUrl, true);
  }, [activeMethod, available, mintUrl, openAddress, session]);

  // Read the quote of the shown address, also after its expiry: the mint credits a late payment.
  const quoteRecordId = session?.address?.quoteRecordId ?? null;
  const observing = activeMethod === "onchain" && session?.mintUrl === mintUrl;
  const address = session?.address;
  useEffect(() => {
    if (!observing || !scopeId || !address) return;
    return controller.watchQuote(scopeId, address.quoteRecordId, (progress) => {
      setSession((previous) => {
        if (previous?.address !== address) return previous;
        return progress
          ? { ...previous, progress }
          : { ...previous, status: "error", address: null, message: null };
      });
    });
  }, [address, controller, observing, scopeId]);

  const progress = session?.progress;
  const credited =
    address && progress ? Number(BigInt(progress.amountIssued) - BigInt(address.issuedAtOpen)) : 0;
  const complete =
    Number.isSafeInteger(credited) &&
    credited > 0 &&
    progress?.active === false &&
    progress.amountIssued === progress.amountPaid;
  useEffect(() => {
    if (!observing || !complete || !quoteRecordId || currentQuote.current !== quoteRecordId) return;
    currentQuote.current = null;
    const key = JSON.stringify([scopeId, mintUrl]);
    if (pendingAddresses.get(key)?.quoteRecordId === quoteRecordId) pendingAddresses.delete(key);
    onMintedRef.current(credited);
  }, [complete, credited, mintUrl, observing, quoteRecordId, scopeId]);

  const readsQuote =
    observing &&
    !complete &&
    quoteRecordId !== null &&
    session !== null &&
    readsQuoteIn(session.status);
  useEffect(() => {
    if (!readsQuote || quoteRecordId === null) return;
    return reads.show(quoteRecordId, (result) => {
      setNowMs(clock.now());
      setSession((previous) => previous && afterRead(previous, result));
    });
  }, [clock, quoteRecordId, reads, readsQuote]);

  // Hide the address at its expiry.
  const expiresAtMs = expiryMs(session?.address ?? null);
  const shown = session?.status === "waiting";
  useEffect(() => {
    if (!shown || expiresAtMs === null) return;
    const handle = clock.setTimeout(
      () => {
        setNowMs(clock.now());
        setSession((previous) =>
          previous?.status === "waiting" ? { ...previous, status: "expired" } : previous,
        );
      },
      Math.max(0, expiresAtMs - clock.now()),
    );
    return () => clock.clearTimeout(handle);
  }, [clock, expiresAtMs, shown]);

  if (mintUrl === null || available === null) return null;
  // Do not flash a payable address before the first read of a resumed quote.
  const visible = session?.mintUrl === mintUrl && (!quoteRecordId || progress) ? session : null;
  const issuing = progress && progress.amountPaid !== progress.amountIssued;
  return {
    method: activeMethod,
    payments: visible?.payments,
    onMethodChange: setMethod,
    creditedMsat: visible && !complete ? credited : 0,
    minimumSat: available.limits.minSat,
    confirmations: available.confirmations,
    status: visible?.status ?? "opening",
    address:
      visible?.status === "waiting" && credited === 0 && !issuing
        ? (visible.address?.address ?? null)
        : null,
    expiresAtMs: visible?.status === "waiting" ? expiresAtMs : null,
    nowMs,
    notice: visible?.notice ?? ((issuing || credited > 0) && !complete ? "pending" : null),
    message: visible?.message ?? null,
    onNewAddress: () => openAddress(mintUrl),
  };
}

/** The wallet reads the quote while its address shows, and after its expiry. */
function readsQuoteIn(status: OnchainDepositStatus): boolean {
  switch (status) {
    case "waiting":
    case "expired":
      return true;
    case "opening":
    case "unknown-at-mint":
    case "recovery":
    case "contention":
    case "error":
      return false;
    default:
      return assertNever(status);
  }
}

function afterRead(session: Session, result: BrowserOnchainMintResult | null): Session {
  if (result === null) return { ...session, notice: "retrying" };
  switch (result.kind) {
    case "refused":
      return { ...session, notice: "refused" };
    case "outcome": {
      const { outcome } = result;
      return outcome.kind === "unknown-at-mint"
        ? { ...session, status: "unknown-at-mint", payments: undefined, notice: null }
        : { ...session, payments: outcome.payments, notice: outcomeNotice(outcome) };
    }
    default:
      return assertNever(result);
  }
}

function outcomeNotice(outcome: OnchainDepositMintOutcome): OnchainDepositNotice | null {
  switch (outcome.kind) {
    case "settled":
    case "unknown-at-mint":
      return null;
    case "pending":
      return "pending";
    case "blocked":
      return "blocked";
    default:
      return assertNever(outcome);
  }
}

function expiryMs(address: BrowserOnchainDepositAddress | null): number | null {
  return address?.expiryUnixSeconds == null ? null : address.expiryUnixSeconds * 1_000;
}

function isExpired(address: BrowserOnchainDepositAddress, nowMs: number): boolean {
  const expiry = expiryMs(address);
  return expiry !== null && nowMs >= expiry;
}
