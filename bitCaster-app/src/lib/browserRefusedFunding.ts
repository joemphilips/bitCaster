import type { NDKSigner } from "@nostr-dev-kit/ndk";
import { deriveDurableCustodyProofId } from "@bitcaster/client-sdk/durableCustody";
import type { DurableOutgoingCashuTransfer } from "@bitcaster/client-sdk/durableOutgoingCashuTransfer";
import { computeInputFeeSubunitsForProofs, sumProofs } from "@bitcaster/client-sdk/proofSelection";
import {
  browserBearerReclaimFeeDisclosure,
  reclaimBrowserBearerWithdrawal,
} from "@/lib/browserBearerWithdrawal";
import {
  readBrowserDurableOutgoingCashuTransfer,
  readBrowserOutgoingInputFeePpk,
} from "@/lib/browserDurableOutgoingCashuTransfer";
import { reconcileBrowserMarketFundingDelivery } from "@/lib/browserMarketFundingDelivery";
import { captureBrowserMintPersistenceContext } from "@/lib/cashu";
import { createAuthenticatedBrowserEngineClient } from "@/lib/markets";
import { isMintUnavailableError } from "@/lib/walletOperationError";
import { ingressRegisterMint } from "@/lib/walletOps";
import {
  decodeBrowserMarketFundingHeadRow,
  decodeBrowserOutgoingCashuTransferRow,
  type BitcasterDB,
} from "@/stores/proof-db";

/** The most payments that one read asks about. */
export const OPEN_FUNDING_READ_LIMIT = 20;
/** When this page asked about each payment. A read starts with the longest wait, then the oldest. */
const lastAsked = new Map<string, number>();
const askedAt = ({ transferId }: DurableOutgoingCashuTransfer) => lastAsked.get(transferId) ?? 0;

export interface RefusedFundingQuote {
  /** The amount that comes back, after the mint fee. */
  readonly amountMsat: number;
  readonly mintFeeMsat: number;
}

export interface BrowserRefusedFunding extends RefusedFundingQuote {
  readonly transferId: string;
  /** The stored payment that this quote belongs to. */
  readonly revision: number;
  readonly conditionId: string;
}

export type TakeBackResult =
  | { readonly state: "returned"; readonly amountMsat: number }
  | { readonly state: "spent" | "pending" }
  | ({ readonly state: "changed"; readonly revision: number } & RefusedFundingQuote);

/** The rows that can be read. A damaged row does not hide the others. */
async function readable<T>(reads: readonly Promise<T>[]): Promise<T[]> {
  return (await Promise.allSettled(reads)).flatMap((read) =>
    read.status === "fulfilled" ? [read.value] : [],
  );
}

/** The unfinished market payments of one wallet. */
async function readOpenFundings(scopeId: string, database: BitcasterDB) {
  const rows = await database.outgoingCashuTransfers
    .where("[scopeId+localAuthorityState+transferId]")
    .between([scopeId, "nonterminal", ""], [scopeId, "nonterminal", "\uffff"])
    .toArray();
  return readable(
    rows.map(async (row) => ({
      transfer: decodeBrowserOutgoingCashuTransferRow(scopeId, row),
      // An open payment is always the last one of its market. Other payments have no head.
      head: decodeBrowserMarketFundingHeadRow(
        await database.marketFundingHeads.get({ scopeId, transferId: row.transferId }),
      ),
    })),
  );
}

function savedQuote(transfer: DurableOutgoingCashuTransfer): RefusedFundingQuote | null {
  const saved = browserBearerReclaimFeeDisclosure(transfer);
  return (
    saved && { amountMsat: Number(saved.returnedAmount), mintFeeMsat: Number(saved.receiveFee) }
  );
}

async function quote(
  transfer: DurableOutgoingCashuTransfer,
  database: BitcasterDB,
): Promise<RefusedFundingQuote> {
  const saved = savedQuote(transfer);
  if (saved !== null) return saved;
  if (transfer.token === null) throw new Error("Refused funding has no ecash");
  const proofs = transfer.token.unspentProofs ?? transfer.token.proofs;
  const mintFeeMsat = computeInputFeeSubunitsForProofs(
    proofs,
    await readBrowserOutgoingInputFeePpk({ transfer, database }),
  );
  return { amountMsat: Math.max(0, sumProofs(proofs) - mintFeeMsat), mintFeeMsat };
}

/** Each refused payment of the active wallet that is not back yet. This reads the store only. */
export async function readBrowserRefusedFundings(): Promise<BrowserRefusedFunding[]> {
  const { scopeId, database, requireCapturedProfile } = captureBrowserMintPersistenceContext();
  const open = await readOpenFundings(scopeId, database);
  const refused = await readable(
    open
      .filter(({ transfer }) => transfer.recipientRejection !== undefined)
      .map(async ({ transfer, head: { transferId, conditionId } }) => ({
        transferId,
        conditionId,
        revision: transfer.revision,
        ...(await quote(transfer, database)),
      })),
  );
  requireCapturedProfile();
  return refused;
}

/**
 * Ask the engine once for the result of each open market payment of the signed-in account.
 * This submits no token. A failed read leaves its payment open for the next read.
 */
export async function checkOpenBrowserFundings(
  signer: NDKSigner,
  accountSubject: string,
  signal: AbortSignal,
): Promise<void> {
  const context = captureBrowserMintPersistenceContext();
  const engine = createAuthenticatedBrowserEngineClient(signer, context.requireCapturedProfile);
  const open = await Promise.all(
    (await readOpenFundings(context.scopeId, context.database))
      .filter(
        ({ transfer, head }) =>
          transfer.deliveryState === "delivery-pending" && head.accountSubject === accountSubject,
      )
      .map(async (funding) => ({
        ...funding,
        // Without its time, a payment counts as the oldest one.
        sentAtMs: await sentAtMs(funding.transfer, context).catch(() => 0),
      })),
  );
  open.sort(
    (left, right) =>
      askedAt(left.transfer) - askedAt(right.transfer) || left.sentAtMs - right.sentAtMs,
  );
  for (const { transfer, head } of open.slice(0, OPEN_FUNDING_READ_LIMIT)) {
    if (signal.aborted) return;
    lastAsked.set(transfer.transferId, performance.now());
    try {
      await reconcileBrowserMarketFundingDelivery({
        transfer,
        metadata: {
          deliveryId: transfer.transferId,
          accountSubject,
          conditionId: head.conditionId,
          mintUrl: transfer.mintUrl,
          unit: "msat",
          requestedAmount: transfer.requestedAmount,
          divisibility: head.divisibility,
        },
        statusOnly: true,
        readStatus: (deliveryId) => engine.getDurableRecipientDeliveryStatus(deliveryId, signal),
        submit: () => Promise.reject(new Error("A status read submits no ecash")),
        context,
      });
    } catch {
      // The next read asks again.
    }
  }
}

/** A payment has no time of its own. Its ecash has the time at which the mint made it. */
async function sentAtMs(
  { token, mintUrl, unit }: DurableOutgoingCashuTransfer,
  { scopeId, database }: { readonly scopeId: string; readonly database: BitcasterDB },
): Promise<number> {
  const proof = token?.proofs[0];
  if (proof === undefined) return 0;
  const proofId = deriveDurableCustodyProofId({
    scopeId,
    normalizedMint: mintUrl,
    unit,
    keysetId: proof.id,
    secret: proof.secret,
  });
  return (await database.custodyProofs.get([scopeId, proofId]))?.receivedAtMs ?? 0;
}

/**
 * Take the ecash of one refused payment back, after one press of the button.
 * The stored payment decides each step, so a second press or another tab continues the same
 * operation. Nothing goes to the mint when the amount or the fee is not the shown one.
 */
export async function takeBackBrowserRefusedFunding({
  transferId,
  amountMsat,
  mintFeeMsat,
}: Omit<BrowserRefusedFunding, "conditionId" | "revision">): Promise<TakeBackResult> {
  const context = captureBrowserMintPersistenceContext();
  const read = async () => {
    const transfer = await readBrowserDurableOutgoingCashuTransfer({ transferId, context });
    if (transfer?.recipientRejection === undefined) throw new Error("Refused funding is missing");
    return transfer;
  };
  return navigator.locks.request(
    `bitcaster:refused-funding:${context.scopeId}:${transferId}`,
    { mode: "exclusive" },
    async () => {
      let changed: RefusedFundingQuote | undefined;
      const isShown = (next: RefusedFundingQuote) => {
        if (next.amountMsat !== amountMsat || next.mintFeeMsat !== mintFeeMsat) changed = next;
        return changed === undefined;
      };
      let failure: unknown;
      let transfer = await read();
      try {
        // The user can remove a mint while its payment has no result yet.
        await ingressRegisterMint(transfer.mintUrl, "reclaim");
        if (transfer.deliveryState === "recipient-rejected") {
          transfer = await reclaimBrowserBearerWithdrawal({
            transfer,
            approve: ({ returnedAmount, receiveFee }) =>
              isShown({ amountMsat: Number(returnedAmount), mintFeeMsat: Number(receiveFee) }),
          });
        }
        const saved = savedQuote(transfer);
        if (saved !== null && isShown(saved)) await reclaimBrowserBearerWithdrawal({ transfer });
      } catch (error) {
        failure = error;
      }
      if (changed !== undefined) {
        return { state: "changed", revision: transfer.revision, ...changed };
      }
      // An answer can get lost after the result is stored. The store has the truth.
      const stored = await read();
      switch (stored.deliveryState) {
        case "reclaimed":
          return {
            state: "returned",
            amountMsat: Number(stored.reclaim!.walletReceiveOperation.preview.amount),
          };
        case "bearer-spent":
          return { state: "spent" };
        case "reclaim-prepared":
          return { state: "pending" };
        default:
          if (failure !== undefined && !isMintUnavailableError(failure)) throw failure;
          return { state: "pending" };
      }
    },
  );
}
