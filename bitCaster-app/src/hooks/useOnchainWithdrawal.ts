import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { MeltQuoteOnchainResponse } from "@cashu/cashu-ts";
import {
  DurableWalletMeltForeignQuoteError,
  DurableWalletMeltUnsettledError,
  type DurableWalletMeltUnpaidReason,
} from "@bitcaster/client-sdk/durableWalletMelt";
import {
  checkMintPaymentAmount,
  isMintAmountOutsideLimitError,
} from "@bitcaster/client-sdk/mintPaymentLimits";
import {
  checkOnchainMeltQuote,
  checkOnchainWithdrawal,
  incompleteOnchainDestination,
  parseOnchainWithdrawalDestination,
  type OnchainWithdrawalProblem,
} from "@bitcaster/client-sdk/onchainWithdrawalInput";
import { useMintPaymentAmountLimit } from "@/hooks/useMintPaymentAmountLimit";
import type { OnchainDepositClock } from "@/hooks/useOnchainDeposit";
import type { BrowserDurableWalletOnchainMeltResult } from "@/lib/browserDurableWalletMelt";
import {
  checkBrowserOnchainWithdrawal,
  quoteBrowserOnchainWithdrawal,
  withdrawBrowserOnchain,
} from "@/lib/browserOnchainWithdrawal";
import { assertNever } from "@/lib/enumDiscipline";
import { configuredLightningNetwork } from "@/lib/lightningNetwork";
import {
  WalletInputFeeChangedError,
  WalletUserError,
  isMintUnavailableError,
  readClipboardText,
  walletOperationErrorMessage,
  walletOperationWait,
  type WalletOperationWait,
} from "@/lib/walletOperationError";

/** A pending withdrawal reads its quote at this interval while the view shows. */
export const ONCHAIN_WITHDRAWAL_POLL_INTERVAL_MS = 30_000;

export const MELT_UNPAID_KEYS = {
  "mint-limit": "mintLimits.withdrawal.limitReached",
  "payment-failed": "deposit.meltFailed",
  "mint-refused": "deposit.meltRefused",
} as const satisfies Record<DurableWalletMeltUnpaidReason, string>;

export type WithdrawalMethod = "lightning" | "onchain";

/** The wallet calls of the on-chain withdrawal. Tests give a fake. */
export interface OnchainWithdrawalController {
  quote(input: {
    mintUrl: string;
    address: string;
    amountMsat: number;
  }): ReturnType<typeof quoteBrowserOnchainWithdrawal>;
  withdraw(input: {
    mintUrl: string;
    quote: MeltQuoteOnchainResponse;
    address: string;
    amountMsat: number;
    feeIndex: number;
    shownFeeReserveMsat: number;
    shownInputFeeMsat: number;
  }): Promise<BrowserDurableWalletOnchainMeltResult>;
  check(input: {
    mintUrl: string;
    quote: MeltQuoteOnchainResponse;
  }): Promise<BrowserDurableWalletOnchainMeltResult>;
}

const browserController: OnchainWithdrawalController = {
  quote: quoteBrowserOnchainWithdrawal,
  withdraw: withdrawBrowserOnchain,
  check: checkBrowserOnchainWithdrawal,
};

const systemClock: OnchainDepositClock = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface OnchainFeeOption {
  readonly feeIndex: number;
  readonly feeReserveMsat: number;
  readonly inputFeeMsat: number;
  readonly estimatedBlocks: number;
}

/**
 * - `confirm`: the fee shows, and nothing is stored.
 * - `paying`: the wallet stores and sends the melt.
 * - `pending`: the payment result is unknown. The funds stay reserved.
 * - `failed`: the mint did not pay. The funds are back in the wallet.
 */
export type OnchainWithdrawalStage = "confirm" | "paying" | "pending" | "failed";

export interface OnchainWithdrawalConfirmation {
  readonly stage: OnchainWithdrawalStage;
  readonly address: string;
  readonly amountMsat: number;
  readonly feeOptions: readonly OnchainFeeOption[];
  readonly feeIndex: number;
  readonly feeReserveMsat: number;
  /** `txid:vout` once the mint broadcasts the transaction. */
  readonly outpoint: string | null;
  readonly message: string | WalletOperationWait | null;
  onFeeIndexChange(feeIndex: number): void;
  onConfirm(): void;
  onBack(): void;
}

export interface OnchainWithdrawalView {
  readonly method: WithdrawalMethod;
  onMethodChange(method: WithdrawalMethod): void;
  readonly address: string;
  onAddressChange(value: string): void;
  onAddressBlur(): void;
  onPaste(): void;
  readonly addressError: string | null;
  readonly amountSats: number;
  onNumpadPress(key: string): void;
  readonly amountError: string | null;
  readonly isLoading: boolean;
  readonly canContinue: boolean;
  onContinue(): void;
  /** A quote refusal or another error before the fee shows. */
  readonly message: string | null;
  readonly confirmation: OnchainWithdrawalConfirmation | null;
  /** True while the melt request runs. The dialog then stays open. */
  readonly paying: boolean;
  /** True when the mint accepts this msat amount as one on-chain withdrawal. */
  accepts(amountMsat: number): boolean;
  /** Open the on-chain form with this amount, for example after a failed Lightning withdrawal. */
  startWithAmount(amountMsat: number): void;
}

interface Confirmation {
  readonly quote: MeltQuoteOnchainResponse;
  readonly address: string;
  readonly amountMsat: number;
  readonly feeOptions: readonly OnchainFeeOption[];
  readonly feeIndex: number;
  readonly stage: OnchainWithdrawalStage;
  readonly outpoint: string | null;
  readonly message: string | WalletOperationWait | null;
}

/**
 * A problem that more typed text cannot fix shows at once. A malformed
 * address can be incomplete, so its problem shows after the user leaves the field.
 */
const ADDRESS_PROBLEMS: Readonly<
  Record<OnchainWithdrawalProblem, { readonly key: string; readonly whileTyping: boolean }>
> = {
  malformed: { key: "deposit.onchainWithdrawal.invalidAddress", whileTyping: false },
  "wrong-network": { key: "deposit.onchainWithdrawal.wrongNetwork", whileTyping: true },
  "unsupported-address": { key: "deposit.onchainWithdrawal.unsupportedAddress", whileTyping: true },
  "unknown-required-parameter": {
    key: "deposit.onchainWithdrawal.requiredParameter",
    whileTyping: true,
  },
  "invalid-amount": { key: "deposit.onchainWithdrawal.invalidAddress", whileTyping: false },
  "amount-mismatch": { key: "deposit.onchainWithdrawal.amountMismatch", whileTyping: false },
};

/**
 * The on-chain method of the withdrawal view. Returns null when the mint does
 * not advertise an enabled NUT-05 `onchain` / `msat` method: the view is then
 * the Lightning view alone. `onPaid` gets the msat amount of a paid withdrawal.
 */
export function useOnchainWithdrawal(input: {
  readonly mintUrl: string | null;
  readonly chooser?: boolean;
  readonly onPaid: (amountMsat: number) => void;
  readonly controller?: OnchainWithdrawalController;
  readonly clock?: OnchainDepositClock;
}): OnchainWithdrawalView | null {
  const { t } = useTranslation();
  const { mintUrl } = input;
  const controller = input.controller ?? browserController;
  const clock = input.clock ?? systemClock;
  const network = useMemo(() => configuredLightningNetwork(), []);
  const [method, setMethod] = useState<WithdrawalMethod>("lightning");
  const [address, setAddress] = useState("");
  const [addressEntered, setAddressEntered] = useState(false);
  const [amountString, setAmountString] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [pollTick, setPollTick] = useState(0);
  const generation = useRef(0);
  const onPaidRef = useRef(input.onPaid);
  onPaidRef.current = input.onPaid;

  const amountMsat = amountString === "" ? 0 : Number(amountString) * 1_000;
  const limit = useMintPaymentAmountLimit({
    mintUrl,
    direction: "withdrawal",
    method: "onchain",
    unit: "msat",
    amountMsat: amountMsat > 0 ? amountMsat : null,
  });
  const limits = limit.limits?.state === "enabled" ? limit.limits : null;
  const recordMintRefusal = limit.recordMintRefusal;

  // A new mint or a closed view ends the shown quote. A stored melt stays in recovery.
  // A closed view also forgets the form, so an old address never shows again.
  useEffect(() => {
    generation.current += 1;
    setConfirmation(null);
    setMessage(null);
    setIsLoading(false);
    if (mintUrl !== null && !input.chooser) return;
    setMethod("lightning");
    setAddress("");
    setAddressEntered(false);
    setAmountString("");
  }, [mintUrl, input.chooser]);

  const parsed = address.trim() === "" ? null : parseOnchainWithdrawalDestination(address, network);
  const addressProblem = parsed === null || parsed.ok ? null : parsed.problem;
  const addressError =
    addressProblem !== null &&
    (addressEntered ||
      ADDRESS_PROBLEMS[addressProblem].whileTyping ||
      !incompleteOnchainDestination(address, network))
      ? t(ADDRESS_PROBLEMS[addressProblem].key)
      : null;
  const requestedSat = parsed?.ok === true ? parsed.destination.amountSat : null;
  const mismatch = amountMsat > 0 && requestedSat !== null && requestedSat * 1_000 !== amountMsat;
  const amountError =
    addressEntered && mismatch ? t(ADDRESS_PROBLEMS["amount-mismatch"].key) : limit.error;
  const canContinue =
    parsed?.ok === true && amountMsat > 0 && !mismatch && limit.error === null && !isLoading;

  const applyResult = useCallback(
    (result: BrowserDurableWalletOnchainMeltResult, amount: number) => {
      switch (result.state) {
        case "paid":
          onPaidRef.current(amount);
          return;
        case "unpaid":
          setConfirmation((previous) =>
            previous === null
              ? null
              : { ...previous, stage: "failed", message: t(MELT_UNPAID_KEYS[result.unpaidReason]) },
          );
          return;
        case "pending":
          setConfirmation((previous) =>
            previous === null
              ? null
              : {
                  ...previous,
                  stage: "pending",
                  message: null,
                  outpoint: result.outpoint ?? previous.outpoint,
                },
          );
          return;
        default:
          assertNever(result);
      }
    },
    [t],
  );

  const onContinue = useCallback(() => {
    if (mintUrl === null) return;
    const checked = checkOnchainWithdrawal(address, { network, amountMsat });
    if (!checked.ok || !canContinue) {
      setAddressEntered(true);
      return;
    }
    const current = ++generation.current;
    setIsLoading(true);
    setMessage(null);
    controller
      .quote({ mintUrl, address: checked.address, amountMsat })
      .then(
        ({ quote, inputFees }) => {
          if (generation.current !== current) return;
          const feeOptions = readFeeOptions(quote, checked.address, amountMsat, inputFees);
          if (feeOptions === null) {
            setMessage(t("deposit.onchainWithdrawal.quoteMismatch"));
            return;
          }
          setConfirmation({
            quote,
            address: checked.address,
            amountMsat,
            feeOptions,
            feeIndex: feeOptions[0]!.feeIndex,
            stage: "confirm",
            outpoint: null,
            message: null,
          });
        },
        (error: unknown) => {
          if (generation.current !== current) return;
          if (error instanceof WalletUserError) return setMessage(t(error.messageKey));
          // The amount field shows the limits read again after this refusal.
          if (isMintAmountOutsideLimitError(error)) {
            recordMintRefusal(amountMsat);
            return;
          }
          // No fee estimate at the mint is a refusal. The wallet uses no other rate.
          setMessage(
            isMintUnavailableError(error)
              ? t("deposit.mintUnavailable")
              : t("deposit.onchainWithdrawal.quoteRefused"),
          );
        },
      )
      .finally(() => {
        if (generation.current === current) setIsLoading(false);
      });
  }, [address, amountMsat, canContinue, controller, mintUrl, network, recordMintRefusal, t]);

  const onConfirm = useCallback(() => {
    if (mintUrl === null || confirmation === null || confirmation.stage !== "confirm") return;
    const option = confirmation.feeOptions.find(
      ({ feeIndex }) => feeIndex === confirmation.feeIndex,
    );
    if (option === undefined) return;
    const current = generation.current;
    setConfirmation({ ...confirmation, stage: "paying", message: null });
    controller
      .withdraw({
        mintUrl,
        quote: confirmation.quote,
        address: confirmation.address,
        amountMsat: confirmation.amountMsat,
        feeIndex: option.feeIndex,
        shownFeeReserveMsat: option.feeReserveMsat,
        shownInputFeeMsat: option.inputFeeMsat,
      })
      .then(
        (result) => {
          if (generation.current === current) applyResult(result, confirmation.amountMsat);
        },
        (error: unknown) => {
          if (generation.current !== current) return;
          // The request went out without a final answer. Recovery keeps the funds reserved.
          if (error instanceof DurableWalletMeltUnsettledError) {
            setConfirmation((previous) =>
              previous === null ? null : { ...previous, stage: "pending", message: null },
            );
            return;
          }
          const message = walletOperationWait(error) ?? withdrawalErrorMessage(error, t);
          const inputFeeMsat =
            error instanceof WalletInputFeeChangedError ? error.inputFeeMsat : option.inputFeeMsat;
          setConfirmation({
            ...confirmation,
            stage: "confirm",
            message,
            feeOptions: confirmation.feeOptions.map((shown) =>
              shown === option ? { ...shown, inputFeeMsat } : shown,
            ),
          });
        },
      );
  }, [applyResult, confirmation, controller, mintUrl, t]);

  // Read the stored melt while the pending view shows. The app recovery also reads it.
  // A new outpoint does not restart the interval.
  const pendingQuote = confirmation?.stage === "pending" ? confirmation.quote : null;
  const pendingAmountMsat = confirmation?.amountMsat ?? 0;
  useEffect(() => {
    if (pendingQuote === null || mintUrl === null) return;
    const current = generation.current;
    const handle = clock.setTimeout(() => {
      controller
        .check({ mintUrl, quote: pendingQuote })
        .then(
          (result) => {
            if (generation.current === current) applyResult(result, pendingAmountMsat);
          },
          // The next read tries again. The funds stay reserved.
          () => undefined,
        )
        .finally(() => setPollTick((tick) => tick + 1));
    }, ONCHAIN_WITHDRAWAL_POLL_INTERVAL_MS);
    return () => clock.clearTimeout(handle);
  }, [applyResult, clock, controller, mintUrl, pendingAmountMsat, pendingQuote, pollTick]);

  const accepts = useCallback(
    (amount: number) =>
      limits !== null &&
      Number.isSafeInteger(amount) &&
      amount > 0 &&
      amount % 1_000 === 0 &&
      checkMintPaymentAmount(limits, amount).kind === "within-limits",
    [limits],
  );

  const onNumpadPress = useCallback(
    (key: string) => setAmountString((previous) => nextWholeSatAmount(previous, key)),
    [],
  );

  // Pasted text is complete: its problem shows at once. A BIP21 amount fills the amount.
  const onPaste = useCallback(() => {
    setMessage(null);
    readClipboardText().then(
      (text) => {
        const trimmed = text.trim();
        if (trimmed === "") return;
        setAddress(trimmed);
        setAddressEntered(true);
        const destination = parseOnchainWithdrawalDestination(trimmed, network);
        if (destination.ok && destination.destination.amountSat !== null) {
          setAmountString(String(destination.destination.amountSat));
        }
      },
      (error: unknown) => setMessage(walletOperationErrorMessage(error, t)),
    );
  }, [network, t]);

  const startWithAmount = useCallback((amount: number) => {
    generation.current += 1;
    setMethod("onchain");
    setAddress("");
    setAddressEntered(false);
    setAmountString(String(amount / 1_000));
    setConfirmation(null);
    setMessage(null);
    setIsLoading(false);
  }, []);

  if (mintUrl === null || limits === null) return null;
  return {
    method,
    onMethodChange: setMethod,
    address,
    onAddressChange: (value) => {
      setAddress(value);
      // Typed text can be incomplete. Leaving the field shows its error again.
      setAddressEntered(false);
      setMessage(null);
    },
    onAddressBlur: () => {
      if (address.trim() !== "") setAddressEntered(true);
    },
    onPaste,
    addressError,
    amountSats: amountMsat / 1_000,
    onNumpadPress,
    amountError,
    isLoading,
    canContinue,
    onContinue,
    message,
    paying: confirmation?.stage === "paying",
    confirmation:
      confirmation === null
        ? null
        : {
            stage: confirmation.stage,
            address: confirmation.address,
            amountMsat: confirmation.amountMsat,
            feeOptions: confirmation.feeOptions,
            feeIndex: confirmation.feeIndex,
            feeReserveMsat:
              confirmation.feeOptions.find(({ feeIndex }) => feeIndex === confirmation.feeIndex)
                ?.feeReserveMsat ?? 0,
            outpoint: confirmation.outpoint,
            message: confirmation.message,
            onFeeIndexChange: (feeIndex) =>
              setConfirmation((previous) =>
                previous?.stage === "confirm" ? { ...previous, feeIndex, message: null } : previous,
              ),
            onConfirm,
            onBack: () => {
              if (confirmation.stage === "paying" || confirmation.stage === "pending") return;
              generation.current += 1;
              setConfirmation(null);
            },
          },
    accepts,
    startWithAmount,
  };
}

/**
 * The fee of each option, checked against the withdrawal. Returns null when
 * the quote is for another withdrawal.
 */
function readFeeOptions(
  quote: MeltQuoteOnchainResponse,
  address: string,
  amountMsat: number,
  inputFees: ReadonlyMap<number, number>,
): OnchainFeeOption[] | null {
  try {
    const payable = quote.fee_options.filter(({ fee_index }) => inputFees.has(fee_index));
    const options = payable.map((option) => ({
      feeIndex: option.fee_index,
      feeReserveMsat: checkOnchainMeltQuote(quote, {
        address,
        amountMsat,
        feeIndex: option.fee_index,
      }).feeReserveMsat,
      inputFeeMsat: inputFees.get(option.fee_index)!,
      estimatedBlocks: option.estimated_blocks,
    }));
    return options.length === 0 ? null : options;
  } catch {
    return null;
  }
}

/** An on-chain amount is whole sat: the decimal key does nothing. */
function nextWholeSatAmount(previous: string, key: string): string {
  if (key === "backspace") return previous.slice(0, -1);
  if (!/^\d$/.test(key)) return previous;
  if (previous === "" && key === "0") return "";
  const next = previous + key;
  return Number.isSafeInteger(Number(next) * 1_000) ? next : previous;
}

/** A withdrawal error before the payment is sent. Transport text is not shown. */
export function withdrawalErrorMessage(error: unknown, t: (key: string) => string): string {
  // The reservation stays after a corrupt answer. The payment can still settle.
  if (error instanceof DurableWalletMeltForeignQuoteError) return t("deposit.meltForeignAnswer");
  return isMintUnavailableError(error)
    ? t("deposit.mintUnavailable")
    : walletOperationErrorMessage(error, t);
}
