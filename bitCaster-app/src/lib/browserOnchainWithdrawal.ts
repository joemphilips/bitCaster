import { selectMeltInputs } from "@bitcaster/client-sdk/walletProofSelection";
import { WalletUserError } from "./walletOperationError";
import type { MeltQuoteOnchainResponse } from "@cashu/cashu-ts";
import {
  checkBrowserDurableWalletOnchainMelt,
  meltBrowserDurableWalletOnchain,
  type BrowserDurableWalletMeltWallet,
  type BrowserDurableWalletOnchainMeltResult,
} from "@/lib/browserDurableWalletMelt";
import { captureBrowserMintPersistenceContext } from "@/lib/cashu";
import { normalizeUrl } from "@/lib/url";
import { withWalletProfileLock } from "@/lib/walletProfileLock";
import { getBoundedCanonicalRegularProofs } from "@/stores/proof-db";
import { getWalletForMnemonicUnit } from "@/stores/wallet";

/** The NUT-30 melt quote of an on-chain withdrawal. The mint refuses it without a fee estimate. */
export async function quoteBrowserOnchainWithdrawal(input: {
  readonly mintUrl: string;
  readonly address: string;
  readonly amountMsat: number;
}) {
  const context = captureBrowserMintPersistenceContext();
  const wallet = await getWalletForMnemonicUnit(
    normalizeUrl(input.mintUrl),
    "msat",
    context.mnemonic,
  );
  context.requireCapturedProfile();
  return withWalletProfileLock(context.scopeId, async () => {
    context.requireCapturedProfile();
    const quote = await wallet.createMeltQuoteOnchain(input.address, input.amountMsat);
    const proofs = await getBoundedCanonicalRegularProofs(
      input.mintUrl,
      { scopeId: context.scopeId, unit: "msat" },
      context.database,
    );
    await wallet.ensureOperableKeysets(proofs.map((p) => p.id));
    context.requireCapturedProfile();
    const inputFees = new Map<number, number>();
    for (const option of quote.fee_options) {
      const selection = selectMeltInputs(wallet, proofs, quote.amount, option.fee_reserve);
      if (selection) inputFees.set(option.fee_index, selection.inputFeeMsat);
    }
    if (!inputFees.size) throw new WalletUserError("wallet.withdrawalBalanceInsufficient");
    return { quote, inputFees };
  });
}

/** Store and send the confirmed on-chain withdrawal. */
export async function withdrawBrowserOnchain(input: {
  readonly mintUrl: string;
  readonly quote: MeltQuoteOnchainResponse;
  readonly address: string;
  readonly amountMsat: number;
  readonly feeIndex: number;
  readonly shownFeeReserveMsat: number;
  readonly shownInputFeeMsat: number;
}): Promise<BrowserDurableWalletOnchainMeltResult> {
  const context = captureBrowserMintPersistenceContext();
  const mintUrl = normalizeUrl(input.mintUrl);
  const wallet = await getWalletForMnemonicUnit(mintUrl, "msat", context.mnemonic);
  const proofs = await getBoundedCanonicalRegularProofs(
    mintUrl,
    { scopeId: context.scopeId, unit: "msat" },
    context.database,
  );
  context.requireCapturedProfile();
  return meltBrowserDurableWalletOnchain({
    ...input,
    mintUrl,
    proofs,
    wallet: wallet as BrowserDurableWalletMeltWallet,
    context,
  });
}

/** Read the stored on-chain withdrawal of this quote again. */
export async function checkBrowserOnchainWithdrawal(input: {
  readonly mintUrl: string;
  readonly quote: Pick<MeltQuoteOnchainResponse, "quote" | "amount">;
}): Promise<BrowserDurableWalletOnchainMeltResult> {
  const context = captureBrowserMintPersistenceContext();
  const mintUrl = normalizeUrl(input.mintUrl);
  const wallet = await getWalletForMnemonicUnit(mintUrl, "msat", context.mnemonic);
  context.requireCapturedProfile();
  return checkBrowserDurableWalletOnchainMelt({
    mintUrl,
    quote: input.quote,
    wallet: wallet as BrowserDurableWalletMeltWallet,
    context,
  });
}
