import Dexie from "dexie";
import { Mint } from "@cashu/cashu-ts";
import {
  decodeCanonicalMintOrigin,
  deriveDurableCustodyWalletId,
} from "@bitcaster/client-sdk/durableCustody";
import {
  requireDurableWalletOperationFromCustody,
  toDurableCustodyProofOperationInput,
  type DurableFunderShareOperation,
} from "@bitcaster/client-sdk/durableWalletOperation";
import {
  cashOutFunderShare,
  type FunderShareScope,
  type FunderShareStore,
} from "@bitcaster/client-sdk/funderShareCashOut";
import { COLLATERAL_UNIT_REGISTRY } from "@bitcaster/client-sdk/marketUnits";
import { BrowserWalletCounterDexieStore } from "@/stores/browser-wallet-counter-db";
import {
  db,
  prepareProofOperation,
  type BitcasterDB,
  type ProofOperationRecord,
  type StoredOutputData,
  type StoredProof,
} from "@/stores/proof-db";
import { DEFAULT_MINT_URL, getWalletForMnemonicUnit, useWalletStore } from "@/stores/wallet";
import type { ActivityDisplayItem } from "@/types/portfolio";
import { admitBrowserReceivedProofsWithHeldProfileLock } from "./browserCustodyProofReceive";
import { activeBrowserWalletActivation, browserWalletDatabaseName } from "./browserWalletProfile";
import { captureBrowserMintPersistenceContext, recoverKeysetCountersForMint } from "./cashu";
import { createAuthenticatedBrowserEngineClient } from "./markets";
import { getNdk } from "./nostr";
import { getNostrSignerRevision } from "./nostrSignerRevision";
import { readPersistedWalletSecrets, requirePersistedSignerPair } from "./persistedWalletSecrets";
import { withWalletProfileLock } from "./walletProfileLock";

const unit = "msat";
type Account = Omit<FunderShareScope, "conditionId">;
type Share = Pick<DurableFunderShareOperation["preview"], "conditionId" | "amountMsat">;

function captureAccount() {
  const context = captureBrowserMintPersistenceContext();
  const activation = activeBrowserWalletActivation();
  const accountSubject = useWalletStore.getState().pairedPubkey;
  if (!accountSubject) throw new Error("Missing wallet account");
  const mintUrl = decodeCanonicalMintOrigin(DEFAULT_MINT_URL);
  const account = { walletId: deriveDurableCustodyWalletId(context.seed), accountSubject, mintUrl };
  function requireAccount() {
    const current = useWalletStore.getState();
    if (
      activeBrowserWalletActivation() !== activation ||
      activation.scopeId !== context.scopeId ||
      db !== context.database ||
      db.name !== browserWalletDatabaseName(context.scopeId) ||
      current.mnemonic !== context.mnemonic ||
      current.pairedPubkey !== accountSubject ||
      readPersistedWalletSecrets(localStorage).seedWords?.join(" ") !== context.mnemonic ||
      DEFAULT_MINT_URL !== mintUrl ||
      !current.mints.some((mint) => mint.url === mintUrl)
    )
      throw new Error("Funder share wallet, account or mint changed");
    requirePersistedSignerPair(account.accountSubject);
  }
  requireAccount();
  return { context, activation, account, requireAccount };
}

// The SDK operation ID commits to the whole plan, including its private material and scope.
function attempt(row: ProofOperationRecord) {
  const { operationId, kind, mintUrl, inputs, outputs } = row;
  const { attemptIndex, outcome, ...metadata } = row.metadata;
  if (
    kind !== "funder-share" ||
    typeof attemptIndex !== "number" ||
    !Number.isSafeInteger(attemptIndex) ||
    attemptIndex < 0
  )
    throw new Error("Invalid funder share attempt");
  const operation = requireDurableWalletOperationFromCustody({
    operationId,
    kind,
    mintUrl,
    inputs,
    outputs,
    metadata,
  });
  if (operation.kind !== kind) throw new Error("Invalid funder share operation");
  return { row, operation, attemptIndex, outcome };
}

async function attempts(database: BitcasterDB, account: Account, conditionId?: string) {
  const rows = await database.proofOperations
    .where("kind")
    .equals("funder-share")
    .and((row) => row.mintUrl === account.mintUrl)
    .toArray();
  return rows
    .map(attempt)
    .filter(
      ({ operation: { preview } }) =>
        preview.walletId === account.walletId &&
        preview.accountSubject === account.accountSubject &&
        (conditionId === undefined || preview.conditionId === conditionId),
    );
}

/**
 * The stored cash-outs of the active wallet and its account. Only a local credit is in `paid`. A lost reply stays
 * `unfinished`, even if the engine says that the share is paid. `settled` has each share that needs no more action.
 */
export async function readBrowserFunderShares() {
  const { context, activation, account, requireAccount } = captureAccount();
  const unfinished = new Map<string, Share>();
  const paid: (Share & { paidAtMs: number })[] = [];
  const settled = new Set<string>();
  for (const { row, operation, outcome } of await attempts(context.database, account)) {
    const { conditionId, amountMsat } = operation.preview;
    if (row.state === "prepared") unfinished.set(conditionId, { conditionId, amountMsat });
    if (row.state !== "completed") continue;
    if (outcome === "paid") paid.push({ conditionId, amountMsat, paidAtMs: row.updatedAt });
    if (outcome === "paid" || outcome === "paid-elsewhere") settled.add(conditionId);
  }
  requireAccount();
  return {
    accountSubject: account.accountSubject,
    activation,
    unfinished: [...unfinished.values()],
    paid,
    settled: [...settled],
  };
}

/** One Activity entry for each paid share. The stored row gives it a stable ID. */
export async function readFunderSharePayouts(walletId: string): Promise<ActivityDisplayItem[]> {
  const { paid } = await readBrowserFunderShares();
  return paid.map(({ conditionId, amountMsat, paidAtMs }) => ({
    id: `funder-share:${conditionId}`,
    walletId,
    type: "payout_claimed",
    amountSubunits: amountMsat,
    baseAsset: "sat",
    date: new Date(paidAtMs).toISOString(),
    status: "completed",
    marketId: conditionId,
    txId: null,
    lightningInvoice: null,
  }));
}

/** One explicit click. Serialize across tabs without holding the profile lock during network I/O. */
export async function cashOutBrowserFunderShare(conditionId: string, amountMsat: number) {
  const { context, account, requireAccount } = captureAccount();
  const { seed, scopeId } = context;
  const { mintUrl, accountSubject } = account;
  const signer = getNdk().signer;
  const revision = getNostrSignerRevision();
  const requireCurrent = () => {
    requireAccount();
    if (
      !signer ||
      signer !== getNdk().signer ||
      signer.pubkey !== accountSubject ||
      revision !== getNostrSignerRevision()
    )
      throw new Error("Funder share signer changed");
  };
  requireCurrent();
  return navigator.locks.request(
    `bitcaster:funder-share:${scopeId}:${accountSubject}:${mintUrl}:${conditionId}`,
    { mode: "exclusive" },
    async () => {
      requireCurrent();
      const result = await cashOutFunderShare({
        seed,
        mintUrl,
        accountSubject,
        conditionId,
        amountMsat,
        mint: new Mint(mintUrl),
        store: browserStore(context, requireCurrent),
        engine: createAuthenticatedBrowserEngineClient(signer, requireCurrent),
      });
      requireCurrent();
      return result;
    },
  );
}

function browserStore(
  context: ReturnType<typeof captureBrowserMintPersistenceContext>,
  requireCurrent: () => void,
): FunderShareStore {
  const { database, scopeId, seed } = context;
  const counters = new BrowserWalletCounterDexieStore({ database, scopeId });
  const load: FunderShareStore["load"] = async (scope) => {
    const rows = await attempts(database, scope, scope.conditionId);
    requireCurrent();
    const plans: DurableFunderShareOperation[] = [];
    // Attempt order survives clock changes and rotations to a different keyset.
    rows.sort((a, b) => a.attemptIndex - b.attemptIndex);
    for (const { row, operation, attemptIndex, outcome } of rows) {
      if (row.state === "completed" && (outcome === "paid" || outcome === "paid-elsewhere"))
        return { state: outcome };
      if (row.state === "prepared") {
        if (attemptIndex !== plans.length) throw new Error("Incomplete funder share journal");
        plans.push(operation);
      }
    }
    return { state: "open", plans };
  };
  return {
    load,
    async readCounter({ mintUrl }, keysetId) {
      requireCurrent();
      const target = { mintUrl, unit } as const;
      if (!(await counters.isRecoveryComplete(target, keysetId))) {
        requireCurrent();
        await recoverKeysetCountersForMint(mintUrl, { unit, keysetId });
      }
      const snapshot = await counters.readSnapshotInContext(target, keysetId);
      requireCurrent();
      return snapshot.nextCounter;
    },
    async append(scope, previousId, operation, change, keyset) {
      const { keysetId, counterStart, counterCount } = operation.preview.plan;
      if (
        keyset.id !== keysetId ||
        change.keysetId !== keysetId ||
        (change.expectedNextCounter ?? 0) !== counterStart ||
        change.nextCounter !== counterStart + counterCount
      )
        throw new Error("Invalid funder share counter range");
      const custody = toDurableCustodyProofOperationInput(operation);
      await withWalletProfileLock(scopeId, () =>
        database.transaction(
          "rw",
          [
            database.proofOperations,
            database.walletCounterAssociations,
            database.walletCounterCursors,
          ],
          async () => {
            const current = await load(scope);
            if (
              !("plans" in current) ||
              (current.plans.at(-1)?.operationId ?? null) !== previousId ||
              (await database.proofOperations.get(operation.operationId))
            )
              throw new Error("Funder share plan changed");
            await counters.compareAndAdvanceInCurrentTransaction(
              Dexie.currentTransaction!,
              { mintUrl: scope.mintUrl, unit },
              change,
            );
            await prepareProofOperation(
              {
                operationId: operation.operationId,
                kind: operation.kind,
                mintUrl: scope.mintUrl,
                inputs: [],
                outputs: custody.outputs as Record<string, StoredOutputData[]>,
                metadata: { ...custody.metadata, attemptIndex: current.plans.length },
              },
              database,
            );
            requireCurrent();
          },
        ),
      );
    },
    async close(scope, plans, result) {
      const { mintUrl } = scope;
      // Also runs inside the custody transaction. A changed set aborts every write.
      const finish = async () => {
        const current = await load(scope);
        if (
          !plans.length ||
          !("plans" in current) ||
          current.plans.length !== plans.length ||
          current.plans.some((op, i) => op.operationId !== plans[i].operationId)
        )
          throw new Error("Open funder share plans changed");
        const updatedAt = Date.now();
        for (const plan of plans) {
          const outcome =
            result.state === "paid" && plan.operationId !== result.operationId
              ? "superseded"
              : result.state;
          await database.proofOperations.update(plan.operationId, {
            state: "completed",
            updatedAt,
            "metadata.outcome": outcome,
          });
        }
        requireCurrent();
      };
      if (result.state !== "paid") {
        return withWalletProfileLock(scopeId, () =>
          database.transaction("rw", database.proofOperations, finish),
        );
      }
      const winner = plans.find((op) => op.operationId === result.operationId);
      if (!winner) throw new Error("Missing winning funder share plan");
      requireCurrent();
      const wallet = await getWalletForMnemonicUnit(mintUrl, unit, context.mnemonic);
      if (wallet.mint.mintUrl !== mintUrl) throw new Error("Funder share mint changed");
      await wallet.ensureOperableKeysets([winner.preview.plan.keysetId]);
      const proofs = result.proofs.map<StoredProof>((proof) => ({
        ...proof,
        unit,
        mintUrl,
        baseAsset: COLLATERAL_UNIT_REGISTRY[unit].baseAsset,
      }));
      return withWalletProfileLock(scopeId, () => {
        requireCurrent();
        return admitBrowserReceivedProofsWithHeldProfileLock(
          {
            seed,
            sourceOperationId: winner.operationId,
            mintUrl,
            unit,
            wallet,
            proofs,
            derivationAuthority: winner.preview.plan,
            database,
          },
          {
            includeProofOperations: true,
            legacyProofCache: { spentSecrets: [], freshProofs: proofs },
            afterPersist: finish,
          },
        );
      });
    },
  };
}
