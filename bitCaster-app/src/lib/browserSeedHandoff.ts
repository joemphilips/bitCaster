import Dexie from "dexie";
import { decodeDurableOnchainMintQuote } from "@bitcaster/client-sdk/durableOnchainMintQuote";
import { decodeDurableWalletProofDerivationLocator } from "@bitcaster/client-sdk/durableWalletProofDerivationLocator";
import { seedCounterGapWarning } from "@bitcaster/client-sdk/recoveryIndexRestore";
import { pageActiveCtfRangePreparations } from "../stores/ctf-range-order-db";
import {
  DURABLE_BOLT11_MINT_QUOTE_OPERATION_METADATA_KEY,
  DURABLE_ONCHAIN_MINT_QUOTE_OPERATION_METADATA_KEY,
  type BitcasterDB,
  type ProofOperationRecord,
} from "../stores/proof-db";
import { deleteSeedRestoreDatabase } from "../stores/seed-restore-db";
import {
  browserRecoveryIndexListsEveryLocalKeyset,
  type BrowserRecoveryIndexHandoff,
} from "./browserRecoveryIndex";
import { browserWalletDatabaseName } from "./browserWalletProfile";
import { assertNever } from "./enumDiscipline";
import { withWalletProfileLock } from "./walletProfileLock";

const TEXT_KEY_MIN = "";
const TEXT_KEY_MAX = "￿";

export type BrowserSeedHandoffRefusalCode =
  | "active-wallet-work"
  | "backup-not-current"
  | "backup-partial"
  | "browser-lock-unavailable"
  | "counter-gap"
  | "seed-backup-unconfirmed";

export class BrowserSeedHandoffRefusal extends Error {
  constructor(
    readonly code: BrowserSeedHandoffRefusalCode,
    message: string,
    /** For `counter-gap`: the CLI gap that passes the longest run of unused counters. */
    readonly cliGapLimit: number | null = null,
  ) {
    super(message);
    this.name = "BrowserSeedHandoffRefusal";
  }
}

/**
 * The longest run of unused counters before a later signed output, over the
 * local keysets of this browser (ADR-034 recovery index amendment, "Seed
 * handoff"). A GUI restore stops after 300 unused counters, so it would miss
 * the later output. The signed outputs are the NUT-13 counters of the proofs
 * that this browser holds or held. A counter that the browser does not know
 * can only lengthen a run, so the check can warn too often but not too rarely.
 * A live proof without a NUT-13 locator, for example melt change, has an
 * unknown counter below the cursor: the run can end there.
 */
export async function browserSeedHandoffCounterGap(
  database: BitcasterDB,
  scopeId: string,
): Promise<{ readonly longestRun: number; readonly cliGapLimit: number } | null> {
  const cursors = new Map(
    (await database.walletCounterCursors.where("scopeId").equals(scopeId).toArray()).map(
      ({ keysetId, next }) => [keysetId, next],
    ),
  );
  const local = new Set(cursors.keys());
  const signed = new Map<string, number[]>();
  const located = new Set<string>();
  const authorities = await database.custodyProofBackupAuthorities
    .where("[scopeId+proofId]")
    .between([scopeId, Dexie.minKey], [scopeId, Dexie.maxKey], true, true)
    .toArray();
  for (const row of authorities) {
    // A removal marker holds no locator.
    const derivationLocator = (row as { readonly derivationLocator?: unknown }).derivationLocator;
    if (derivationLocator === undefined || derivationLocator === null) continue;
    let locator;
    try {
      locator = decodeDurableWalletProofDerivationLocator(derivationLocator);
    } catch {
      continue;
    }
    if (locator.kind !== "nut13" || !local.has(locator.keysetId)) continue;
    located.add(row.proofId);
    const counters = signed.get(locator.keysetId) ?? [];
    counters.push(locator.counter);
    signed.set(locator.keysetId, counters);
  }
  // The keysets that hold a live proof whose counter is not recorded.
  const unknown = new Set<string>();
  const proofs = await database.custodyProofs
    .where("[scopeId+selectability]")
    .between([scopeId, Dexie.minKey], [scopeId, Dexie.maxKey], true, true)
    .toArray();
  for (const proof of proofs) {
    if (proof.selectability === "spent" || located.has(proof.proofId)) continue;
    if (local.has(proof.keysetId)) unknown.add(proof.keysetId);
  }
  let worst: { readonly longestRun: number; readonly cliGapLimit: number } | null = null;
  for (const keysetId of local) {
    const counters = [...(signed.get(keysetId) ?? [])];
    // The latest place of an unknown signed output: the counter below the cursor.
    const cursor = cursors.get(keysetId);
    if (unknown.has(keysetId) && cursor !== undefined && cursor > 0) counters.push(cursor - 1);
    const warning = seedCounterGapWarning(counters);
    if (warning !== null && (worst === null || warning.longestRun > worst.longestRun)) {
      worst = warning;
    }
  }
  return worst;
}

/**
 * Activate a new seed, then delete the old wallet database (ADR-034 recovery
 * index amendment, "Seed handoff"). The user restores the old wallet from its
 * written seed and the recovery index. The handoff waits while an operation
 * can still settle, or while the index of a local keyset is not acknowledged.
 * The caller holds the secret writer lock, and the handoff takes the wallet
 * profile lock inside it. `isCurrentProfile` also checks the stored seed.
 */
export async function handoffBrowserSeed(input: {
  readonly database: BitcasterDB;
  readonly scopeId: string;
  readonly isCurrentProfile: () => boolean;
  /** The user confirmed the written copy of the current seed. */
  readonly currentSeedBackupConfirmed: boolean;
  /**
   * The user saw that the backup of the current wallet is incomplete and
   * replaces the wallet anyway. Without it, a refused growing write stops the
   * handoff before the commit point.
   */
  readonly acceptPartialBackup: boolean;
  /**
   * The user saw that a GUI restore of the current wallet can miss funds after
   * a long run of unused counters, and replaces the wallet anyway.
   */
  readonly acceptCounterGap: boolean;
  /** Read the recovery index again and upload the pending keysets. */
  readonly prepareRecoveryIndex: () => Promise<BrowserRecoveryIndexHandoff>;
  /** Check app-level unfinished orders after the asynchronous checks and before invalidation. */
  readonly assertNoPendingOrders: () => void;
  readonly lockManager?: Pick<LockManager, "request">;
  readonly invalidateOldProfile: () => void;
  readonly activateNewProfile: () => Promise<void>;
  readonly restoreOldProfile: () => Promise<void>;
}): Promise<void> {
  requireCapturedDatabase(input);
  const lockManager = input.lockManager ?? globalThis.navigator?.locks;
  if (!lockManager) {
    throw new BrowserSeedHandoffRefusal(
      "browser-lock-unavailable",
      "This browser cannot safely lock the wallet profile",
    );
  }
  if (!input.currentSeedBackupConfirmed) {
    throw new BrowserSeedHandoffRefusal(
      "seed-backup-unconfirmed",
      "browser seed handoff requires a confirmed written seed",
    );
  }
  const index = await input.prepareRecoveryIndex();
  if (index.kind === "unavailable") {
    throw new BrowserSeedHandoffRefusal(
      "backup-not-current",
      "browser seed handoff waits for the recovery index",
    );
  }
  if (index.kind === "growing-write-refused" && !input.acceptPartialBackup) {
    throw new BrowserSeedHandoffRefusal(
      "backup-partial",
      "browser seed handoff needs the user to accept a partial backup",
    );
  }
  await withWalletProfileLock(
    input.scopeId,
    async () => {
      requireCapturedDatabase(input);
      await requireNoPendingWalletWork(input.database, input.scopeId);
      // A keyset that an operation added after the acknowledgement is pending.
      if (
        index.kind === "acknowledged" &&
        !(await browserRecoveryIndexListsEveryLocalKeyset(
          input.database,
          input.scopeId,
          index.listed,
        ))
      ) {
        throw new BrowserSeedHandoffRefusal(
          "backup-not-current",
          "browser seed handoff has a keyset that the recovery index does not list",
        );
      }
      // The warning comes before the commit point. The handoff stays permitted.
      const gap = input.acceptCounterGap
        ? null
        : await browserSeedHandoffCounterGap(input.database, input.scopeId);
      if (gap !== null) {
        throw new BrowserSeedHandoffRefusal(
          "counter-gap",
          "browser seed handoff needs the user to accept a long run of unused counters",
          gap.cliGapLimit,
        );
      }
      requireCapturedDatabase(input);
      input.assertNoPendingOrders();
      input.invalidateOldProfile();
      try {
        await input.activateNewProfile();
      } catch (error) {
        await input.restoreOldProfile();
        throw error;
      }

      // Persisting the new seed is the commit point. If cache cleanup then
      // fails, keep the new profile active and leave the old cache recoverable.
      try {
        // Delete the seed restore record first. A "generated" origin without
        // the wallet data would skip the restore of a later import of this
        // seed. A record without wallet data only repeats the mint scan.
        await deleteSeedRestoreDatabase(input.scopeId);
        input.database.close();
        await input.database.delete();
      } catch {
        // Do not roll back to the old profile after the new seed is durable.
      }
    },
    lockManager,
  );
}

/**
 * An order or mint operation that can still settle, an uncertain settlement,
 * an unapplied exact refund, or an unfinished outgoing transfer, deposit, or
 * withdrawal keeps the old wallet database (ADR-034, "Seed handoff").
 */
async function requireNoPendingWalletWork(database: BitcasterDB, scopeId: string): Promise<void> {
  const [activeWork, unownedOperation, activeRanges, outgoingAuthority, pendingDeposit, onchain] =
    await Promise.all([
      database.custodyActiveWork
        .where("[scopeId+operationId]")
        .between([scopeId, TEXT_KEY_MIN], [scopeId, TEXT_KEY_MAX])
        .limit(1)
        .first(),
      hasUnownedPreparedOperation(database, scopeId),
      pageActiveCtfRangePreparations({ scopeId, limit: 1 }, database),
      database.outgoingCashuTransfers
        .where("[scopeId+localAuthorityState+transferId]")
        .between([scopeId, "nonterminal", TEXT_KEY_MIN], [scopeId, "nonterminal", TEXT_KEY_MAX])
        .limit(1)
        .first(),
      // An unfinished deposit has no signed proof yet. The seed restore cannot
      // recover it after the old database is deleted.
      database.mintQuotes
        .where("[scopeId+paymentMethod+recoveryState+lastRecoveryAttemptAtMs+quoteRecordId]")
        .between(
          [scopeId, "bolt11", "pending", Dexie.minKey, Dexie.minKey],
          [scopeId, "bolt11", "pending", Dexie.maxKey],
        )
        .limit(1)
        .first(),
      hasOpenOnchainDeposit(database, scopeId, Date.now()),
    ]);
  if (
    activeWork !== undefined ||
    unownedOperation ||
    activeRanges.preparations.length > 0 ||
    outgoingAuthority !== undefined ||
    pendingDeposit !== undefined ||
    onchain
  ) {
    throw new BrowserSeedHandoffRefusal(
      "active-wallet-work",
      "browser seed handoff has unfinished wallet work",
    );
  }
  // A reserved or unverified proof can still settle.
  for (const selectability of ["locked", "retained-unverified"] as const) {
    const proof = await database.custodyProofs
      .where("[scopeId+selectability]")
      .equals([scopeId, selectability])
      .limit(1)
      .first();
    if (proof !== undefined) {
      throw new BrowserSeedHandoffRefusal(
        "active-wallet-work",
        "browser seed handoff has a reserved or unverified proof",
      );
    }
  }
}

/**
 * A prepared wallet mint that a stored deposit quote owns does not block by
 * itself: the check of its quote decides. A BOLT11 quote blocks while its
 * recovery is pending, and an on-chain quote while it can still credit. A part
 * that a quote ended or abandoned stays prepared, so it would block for good.
 */
async function hasUnownedPreparedOperation(
  database: BitcasterDB,
  scopeId: string,
): Promise<boolean> {
  const prepared = await database.proofOperations.where("state").equals("prepared").toArray();
  for (const operation of prepared) {
    if (!(await hasStoredQuoteOwner(database, scopeId, operation))) return true;
  }
  return false;
}

async function hasStoredQuoteOwner(
  database: BitcasterDB,
  scopeId: string,
  operation: ProofOperationRecord,
): Promise<boolean> {
  if (operation.kind !== "wallet-mint") return false;
  const bolt11 = operation.metadata[DURABLE_BOLT11_MINT_QUOTE_OPERATION_METADATA_KEY];
  const onchain = operation.metadata[DURABLE_ONCHAIN_MINT_QUOTE_OPERATION_METADATA_KEY];
  if (typeof bolt11 === "string" && onchain === undefined) {
    return (await database.mintQuotes.get([scopeId, "bolt11", bolt11])) !== undefined;
  }
  if (typeof onchain === "string" && bolt11 === undefined) {
    return (await database.onchainMintQuotes.get([scopeId, onchain])) !== undefined;
  }
  return false;
}

/** A payment sent just before the expiry can still wait this long for its confirmations. */
const ONCHAIN_DEPOSIT_CONFIRMATION_GRACE_MS = 6 * 60 * 60 * 1_000;

/**
 * An on-chain deposit quote keeps the old database while it binds a mint
 * operation, while a paid amount is not minted, or while its address can get
 * a credit: the mint knows the quote, and its expiry plus the confirmation
 * grace is not past. A payment that waits for its confirmations looks like an
 * unpaid quote. A record that does not decode also keeps the database.
 */
async function hasOpenOnchainDeposit(
  database: BitcasterDB,
  scopeId: string,
  nowMs: number,
): Promise<boolean> {
  const rows = await database.onchainMintQuotes
    .where("[scopeId+quoteRecordId]")
    .between([scopeId, TEXT_KEY_MIN], [scopeId, TEXT_KEY_MAX])
    .toArray();
  return rows.some((row) => isOpenOnchainDeposit(row.quote, nowMs));
}

function isOpenOnchainDeposit(value: unknown, nowMs: number): boolean {
  let quote: ReturnType<typeof decodeDurableOnchainMintQuote>;
  try {
    quote = decodeDurableOnchainMintQuote(value);
  } catch {
    return true;
  }
  if (quote.activeMintOperation !== null || BigInt(quote.amountPaid) > BigInt(quote.amountIssued)) {
    return true;
  }
  switch (quote.mintState) {
    case "unknown":
      return false;
    case "known":
      return (
        quote.expiryUnixSeconds === null ||
        nowMs < quote.expiryUnixSeconds * 1_000 + ONCHAIN_DEPOSIT_CONFIRMATION_GRACE_MS
      );
    default:
      return assertNever(quote.mintState);
  }
}

function requireCapturedDatabase(input: {
  readonly database: BitcasterDB;
  readonly scopeId: string;
  readonly isCurrentProfile: () => boolean;
}): void {
  if (
    input.database.name !== browserWalletDatabaseName(input.scopeId) ||
    !input.isCurrentProfile()
  ) {
    throw new Error("browser seed handoff profile is stale");
  }
}
