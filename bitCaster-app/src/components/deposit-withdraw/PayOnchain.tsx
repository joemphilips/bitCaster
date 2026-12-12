import { useId } from "react";
import { Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { OnchainWithdrawalView } from "@/hooks/useOnchainWithdrawal";
import { AmountDisplay } from "./AmountDisplay";
import { Numpad } from "./Numpad";

/** The on-chain method of the withdrawal view: the address, then a whole-sat amount. */
export function PayOnchain({ onchain }: { onchain: OnchainWithdrawalView }) {
  const { t } = useTranslation();
  const addressErrorId = useId();
  const { addressError, amountError, message } = onchain;
  return (
    <div data-testid="pay-onchain" className="flex flex-1 flex-col">
      <div className="px-5 pt-4">
        <div className="rounded-xl border border-slate-700 bg-slate-800 p-4">
          <textarea
            value={onchain.address}
            onChange={(event) => onchain.onAddressChange(event.target.value)}
            onBlur={onchain.onAddressBlur}
            aria-label={t("deposit.onchainWithdrawal.address")}
            aria-invalid={addressError !== null}
            aria-describedby={addressError !== null ? addressErrorId : undefined}
            placeholder={t("deposit.onchainWithdrawal.address")}
            rows={2}
            autoComplete="off"
            spellCheck={false}
            className="w-full resize-none break-all bg-transparent font-mono text-sm text-white placeholder-slate-500 focus:outline-none"
          />
          <div className="mt-2 flex justify-end">
            <button
              type="button"
              onClick={onchain.onPaste}
              className="text-sm font-semibold text-white transition-colors hover:text-slate-300"
            >
              {t("common.paste")}
            </button>
          </div>
        </div>
        {addressError !== null && (
          <p
            id={addressErrorId}
            role="alert"
            data-testid="onchain-address-error"
            className="mt-2 text-sm text-red-300"
          >
            {addressError}
          </p>
        )}
      </div>

      <div className="flex flex-1 flex-col items-center justify-center">
        <AmountDisplay amountSats={onchain.amountSats} />
        {amountError !== null && (
          <p
            role="alert"
            data-testid="onchain-amount-error"
            className="px-5 pb-4 text-center text-sm text-red-300"
          >
            {amountError}
          </p>
        )}
        {message !== null && (
          <p
            role="alert"
            data-testid="onchain-withdrawal-message"
            className="px-5 pb-4 text-center text-sm text-red-300"
          >
            {message}
          </p>
        )}
      </div>

      <Numpad onPress={onchain.onNumpadPress} decimal={false} />

      <div className="px-5 py-6">
        <button
          type="button"
          onClick={onchain.onContinue}
          disabled={!onchain.canContinue}
          className="flex w-full items-center justify-center gap-2 rounded-xl bg-slate-200 py-4 text-base font-bold uppercase tracking-wide text-slate-900 transition-colors hover:bg-white active:bg-slate-300 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-slate-200"
        >
          {onchain.isLoading && <Loader2 className="h-5 w-5 animate-spin" />}
          {t("common.continue")}
        </button>
      </div>
    </div>
  );
}
