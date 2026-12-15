import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  captureBrowserOnchainDepositRuntime,
  mintBrowserOnchainDeposit,
  openBrowserOnchainDeposit,
  recoverBrowserOnchainDeposit,
  type BrowserOnchainDepositAddress,
  type BrowserOnchainMintResult,
  type BrowserOnchainRecoveryResult,
} from "@/lib/browserOnchainDeposit";
import {
  readBrowserOnchainDepositSettings,
  type BrowserOnchainDepositSettings,
} from "@/lib/mintPaymentLimits";
import { assertNever } from "@/lib/enumDiscipline";
import {
  walletOperationErrorMessage,
  walletOperationIssue,
  type WalletOperationWait,
} from "@/lib/walletOperationError";
import type { OnchainDepositMintOutcome } from "@bitcaster/client-sdk/onchainDeposit";

/** A shown address reads its quote at this interval. */
export const ONCHAIN_DEPOSIT_POLL_INTERVAL_MS = 30_000;

export type DepositMethod = "lightning" | "onchain";

/** The wallet calls of the on-chain deposit view. Tests give a fake. */
export interface OnchainDepositController {
  readSettings(mintUrl: string): Promise<BrowserOnchainDepositSettings | null>;
  open(mintUrl: string): Promise<BrowserOnchainDepositAddress>;
  mint(quoteRecordId: string): Promise<BrowserOnchainMintResult>;
  recover(input: { mintUrl: string; quoteId: string }): Promise<BrowserOnchainRecoveryResult>;
}

export interface OnchainDepositClock {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

const browserController: OnchainDepositController = {
  readSettings: (mintUrl) => readBrowserOnchainDepositSettings(mintUrl),
  open: (mintUrl) => openBrowserOnchainDeposit(mintUrl, captureBrowserOnchainDepositRuntime()),
  mint: (quoteRecordId) =>
    mintBrowserOnchainDeposit(quoteRecordId, captureBrowserOnchainDepositRuntime()),
  recover: (input) => recoverBrowserOnchainDeposit(input, captureBrowserOnchainDepositRuntime()),
};

const systemClock: OnchainDepositClock = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * - `opening`: the wallet stores the quote record and gets the address.
 * - `waiting`: the address shows, and the wallet reads the quote.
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

export interface OnchainDepositRecovery {
  readonly open: boolean;
  readonly quoteId: string;
  readonly running: boolean;
  readonly message: string | null;
  onOpen(): void;
  onQuoteIdChange(value: string): void;
  onSubmit(): void;
}

export interface OnchainDepositView {
  readonly method: DepositMethod;
  onMethodChange(method: DepositMethod): void;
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
  readonly recovery: OnchainDepositRecovery;
}

interface Session {
  readonly mintUrl: string;
  readonly status: OnchainDepositStatus;
  readonly address: BrowserOnchainDepositAddress | null;
  readonly notice: OnchainDepositNotice | null;
  readonly message: string | null;
  readonly retryAtMs: number | null;
}

/**
 * The on-chain method of the deposit view. Returns null when the mint does not
 * advertise an enabled NUT-04 `onchain` / `msat` method: the view is then the
 * Lightning view alone. `onMinted` gets each msat amount that the wallet minted.
 */
export function useOnchainDeposit(input: {
  readonly mintUrl: string | null;
  readonly onMinted: (mintedMsat: number) => void;
  readonly chooser?: boolean;
  readonly controller?: OnchainDepositController;
  readonly clock?: OnchainDepositClock;
}): OnchainDepositView | null {
  const { t } = useTranslation();
  const { mintUrl, onMinted } = input;
  const controller = input.controller ?? browserController;
  const clock = input.clock ?? systemClock;
  const [settings, setSettings] = useState<{
    mintUrl: string;
    value: BrowserOnchainDepositSettings | null;
  } | null>(null);
  const [method, setMethod] = useState<DepositMethod>("lightning");
  const [session, setSession] = useState<Session | null>(null);
  const [nowMs, setNowMs] = useState(() => clock.now());
  const [pollTick, setPollTick] = useState(0);
  const [recovery, setRecovery] = useState({
    open: false,
    quoteId: "",
    running: false,
    message: null as string | null,
  });
  const openGeneration = useRef(0);
  const currentQuote = useRef<string | null>(null);
  const polling = useRef(false);
  const onMintedRef = useRef(onMinted);
  onMintedRef.current = onMinted;

  const available = mintUrl !== null && settings?.mintUrl === mintUrl ? settings.value : null;
  const activeMethod: DepositMethod = available === null || input.chooser ? "lightning" : method;

  useEffect(() => {
    setSettings(null);
    setRecovery({ open: false, quoteId: "", running: false, message: null });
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
    (target: string) => {
      const generation = ++openGeneration.current;
      currentQuote.current = null;
      setSession({
        mintUrl: target,
        status: "opening",
        address: null,
        notice: null,
        message: null,
        retryAtMs: null,
      });
      controller.open(target).then(
        (address) => {
          if (openGeneration.current !== generation) return;
          const now = clock.now();
          currentQuote.current = address.quoteRecordId;
          setNowMs(now);
          setSession({
            mintUrl: target,
            status: isExpired(address, now) ? "expired" : "waiting",
            address,
            notice: null,
            message: null,
            retryAtMs: null,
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
            retryAtMs: null,
          });
        },
      );
    },
    [clock, controller, t],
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
    if (session === null) openAddress(mintUrl);
  }, [activeMethod, available, mintUrl, openAddress, session]);

  const applyMintResult = useCallback(
    (quoteRecordId: string, result: BrowserOnchainMintResult) => {
      if (currentQuote.current !== quoteRecordId) return;
      setNowMs(clock.now());
      switch (result.kind) {
        case "refused":
          setSession((previous) =>
            previous === null
              ? null
              : { ...previous, notice: "refused", retryAtMs: result.retryAtMs },
          );
          return;
        case "outcome":
          break;
        default:
          assertNever(result);
      }
      const minted = Number(result.outcome.mintedMsat);
      if (minted > 0) {
        onMintedRef.current(minted);
        return;
      }
      setSession((previous) => {
        if (previous === null) return null;
        const notice = outcomeNotice(result.outcome);
        return result.outcome.kind === "unknown-at-mint"
          ? { ...previous, status: "unknown-at-mint", notice: null, retryAtMs: null }
          : { ...previous, notice, retryAtMs: null };
      });
    },
    [clock],
  );

  // Read the quote of the shown address, also after its expiry: the mint credits a late payment.
  const quoteRecordId = session?.address?.quoteRecordId ?? null;
  const readsQuote =
    activeMethod === "onchain" &&
    quoteRecordId !== null &&
    session !== null &&
    readsQuoteIn(session.status);
  const retryAtMs = session?.retryAtMs ?? null;
  useEffect(() => {
    if (!readsQuote || quoteRecordId === null || polling.current) return;
    const delay = Math.max(ONCHAIN_DEPOSIT_POLL_INTERVAL_MS, (retryAtMs ?? 0) - clock.now());
    const handle = clock.setTimeout(() => {
      polling.current = true;
      controller
        .mint(quoteRecordId)
        .then(
          (result) => applyMintResult(quoteRecordId, result),
          () => {
            if (currentQuote.current !== quoteRecordId) return;
            setNowMs(clock.now());
            setSession((previous) =>
              previous === null ? null : { ...previous, notice: "retrying" },
            );
          },
        )
        .finally(() => {
          polling.current = false;
          setPollTick((tick) => tick + 1);
        });
    }, delay);
    return () => clock.clearTimeout(handle);
  }, [applyMintResult, clock, controller, pollTick, quoteRecordId, readsQuote, retryAtMs]);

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

  const submitRecovery = useCallback(() => {
    if (mintUrl === null || recovery.running || recovery.quoteId.trim() === "") return;
    const target = mintUrl;
    setRecovery((previous) => ({ ...previous, running: true, message: null }));
    controller.recover({ mintUrl: target, quoteId: recovery.quoteId }).then(
      (result) => {
        const minted = result.kind === "recovered" ? Number(result.outcome.mintedMsat) : 0;
        if (minted > 0) {
          setRecovery((previous) => ({ ...previous, running: false }));
          onMintedRef.current(minted);
          return;
        }
        setRecovery((previous) => ({
          ...previous,
          running: false,
          message: t(recoveryMessageKey(result)),
        }));
      },
      (error: unknown) => {
        setRecovery((previous) => ({
          ...previous,
          running: false,
          message: walletOperationErrorMessage(error, t),
        }));
      },
    );
  }, [controller, mintUrl, recovery.quoteId, recovery.running, t]);

  if (mintUrl === null || available === null) return null;
  const visible = session?.mintUrl === mintUrl ? session : null;
  return {
    method: activeMethod,
    onMethodChange: setMethod,
    minimumSat: available.limits.minSat,
    confirmations: available.confirmations,
    status: visible?.status ?? "opening",
    address: visible?.status === "waiting" ? (visible.address?.address ?? null) : null,
    expiresAtMs: visible?.status === "waiting" ? expiresAtMs : null,
    nowMs,
    notice: visible?.notice ?? null,
    message: visible?.message ?? null,
    onNewAddress: () => openAddress(mintUrl),
    recovery: {
      ...recovery,
      onOpen: () => setRecovery((previous) => ({ ...previous, open: true })),
      onQuoteIdChange: (value) =>
        setRecovery((previous) => ({ ...previous, quoteId: value, message: null })),
      onSubmit: submitRecovery,
    },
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

function recoveryMessageKey(result: BrowserOnchainRecoveryResult): string {
  switch (result.kind) {
    case "recovered":
      switch (result.outcome.kind) {
        case "settled":
          return "deposit.onchainDeposit.recoverNothing";
        case "pending":
          return "deposit.onchainDeposit.pending";
        case "blocked":
          return "deposit.onchainDeposit.blocked";
        case "unknown-at-mint":
          return "deposit.onchainDeposit.recoverUnknown";
        default:
          return assertNever(result.outcome);
      }
    case "unknown-at-mint":
      return "deposit.onchainDeposit.recoverUnknown";
    case "key-not-found":
      return "deposit.onchainDeposit.recoverForeign";
    case "refused":
      return "deposit.onchainDeposit.refused";
    default:
      return assertNever(result);
  }
}

function expiryMs(address: BrowserOnchainDepositAddress | null): number | null {
  return address?.expiryUnixSeconds == null ? null : address.expiryUnixSeconds * 1_000;
}

function isExpired(address: BrowserOnchainDepositAddress, nowMs: number): boolean {
  const expiry = expiryMs(address);
  return expiry !== null && nowMs >= expiry;
}
