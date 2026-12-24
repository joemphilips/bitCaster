import Dexie from "dexie";
import { Mint } from "@cashu/cashu-ts";
import {
  decodeDurableOnchainMintQuote,
  observeDurableOnchainMintQuote,
} from "@bitcaster/client-sdk/durableOnchainMintQuote";
import { decodeDurableWalletProofDerivationLocator } from "@bitcaster/client-sdk/durableWalletProofDerivationLocator";
import { seedCounterGapWarning } from "@bitcaster/client-sdk/recoveryIndexRestore";
import {
  pageActiveCtfRangePreparations,
  readActiveCtfRangePreparationByClientOrderId,
} from "../stores/ctf-range-order-db";
import {
  DURABLE_BOLT11_MINT_QUOTE_OPERATION_METADATA_KEY,
  DURABLE_ONCHAIN_MINT_QUOTE_OPERATION_METADATA_KEY,
  type ProofOperationRecord,
} from "../stores/proof-db";
import { deriveRootCtfOutcomeCollectionId } from "@bitcaster/client-sdk/durableCtfRangeOperation";
import type { DurableCustodyScope } from "@bitcaster/client-sdk/durableCustody";
import {
  deriveRecoveryIndexKeys,
  unlistedRecoveryIndexEntries,
  recoveryIndexEntryKey,
  recoveryIndexEntryMatchesKeyset,
  type RecoveryIndexEntry,
  type RecoveryIndexKeysetAuthority,
} from "@bitcaster/client-sdk/recoveryIndexDocument";
import {
  createRecoveryIndexEngineStore,
  isRecoveryIndexRealm,
  RECOVERY_INDEX_REALMS,
  type RecoveryIndexRealm,
  type RecoveryIndexStore,
} from "@bitcaster/client-sdk/recoveryIndexEngine";
import {
  listedRecoveryIndexEntriesWithoutCursor,
  RECOVERY_INDEX_READ_MINT_REFUSAL_CODES,
  RecoveryIndexSync,
  type RecoveryIndexKnownDocument,
  type RecoveryIndexReadOutcome,
  type RecoveryIndexReadTrigger,
  type RecoveryIndexUploadOutcome,
} from "@bitcaster/client-sdk/recoveryIndexSync";
import {
  RecoveryIndexUploader,
  type RecoveryIndexUploaderStatus,
} from "@bitcaster/client-sdk/recoveryIndexUploader";
import { canonicalizeMintIdentityUrl } from "@bitcaster/client-sdk/tokenImportValidation";
import { BROWSER_WALLET_COUNTER_SNAPSHOT_MAX } from "../stores/browser-wallet-counter-db";
import { decodeBrowserCustodyConditionalKeysetRow } from "../stores/durable-custody-types";
import type { BitcasterDB } from "../stores/proof-db";
import type { PendingTrade } from "../stores/pendingTrades";
import { readBrowserTradeRecoveryObservation } from "./browserTradeRecoveryObservation";
import { isExactlySettledCtfRangeJournal } from "./browserCtfRangeOrderCoordinator";
import type { CtfRangeOrderPreparationPageCursor } from "@bitcaster/client-sdk/ctfRangeOrderJournal";

/**
 * The browser client of the recovery index (ADR-051, ADR-034 recovery index
 * amendment). The backup is always on. A funded operation never waits for
 * an upload: a counter write only asks for an upload, and the local counter
 * cursors are the retry queue. The SDK uploader, which the daemon also uses,
 * owns the coalesced uploads, the status, and the one timer for the waits that
 * the SDK asks for.
 */

export type BrowserRecoveryIndexStatus = RecoveryIndexUploaderStatus;

/** The state of the index for account removal (ADR-034 recovery index amendment, "Account removal"). */
export type RemovalIndexStatus =
  /** The engine acknowledged an index that lists these keysets. */
  | { readonly kind: "acknowledged"; readonly listed: readonly RecoveryIndexEntry[] }
  /** A limit, a budget refusal, or a local over-cap merge refused a growing write. */
  | { readonly kind: "growing-write-refused" }
  /** The engine is unreachable or failed otherwise, or the document cannot be decoded. */
  | { readonly kind: "unavailable" };

/** The realm of this build. A development build without one uses the local realm. */
export function browserRecoveryIndexRealm(
  env: { readonly VITE_RECOVERY_INDEX_REALM?: string; readonly DEV?: boolean } = import.meta.env,
): RecoveryIndexRealm | null {
  const value = env.VITE_RECOVERY_INDEX_REALM;
  if (value === undefined || value === "")
    return env.DEV === true ? RECOVERY_INDEX_REALMS.local : null;
  return isRecoveryIndexRealm(value) ? value : null;
}

/**
 * The local keysets: each keyset with a counter cursor, in the form of its
 * index entry (ADR-051 "Upload"). A conditional keyset takes its identity
 * from the counter association that an order recorded, or else from the
 * conditional keyset authority of an admitted proof.
 */
export async function readBrowserRecoveryIndexLocalEntries(
  database: BitcasterDB,
  scopeId: string,
): Promise<readonly RecoveryIndexEntry[]> {
  return database.transaction(
    "r",
    [
      database.walletCounterCursors,
      database.walletCounterAssociations,
      database.custodyConditionalKeysets,
    ],
    async () => {
      const cursors = await database.walletCounterCursors
        .where("scopeId")
        .equals(scopeId)
        .limit(BROWSER_WALLET_COUNTER_SNAPSHOT_MAX + 1)
        .toArray();
      if (cursors.length > BROWSER_WALLET_COUNTER_SNAPSHOT_MAX) {
        throw new Error("browser recovery index local keysets exceed the limit");
      }
      const entries = new Map<string, RecoveryIndexEntry>();
      for (const cursor of cursors) {
        const associations = await database.walletCounterAssociations
          .where("[scopeId+keysetId]")
          .equals([scopeId, cursor.keysetId])
          .toArray();
        for (const association of associations) {
          const entry = await localEntry(database, scopeId, association);
          entries.set(recoveryIndexEntryKey(entry), entry);
        }
      }
      return [...entries.values()];
    },
  );
}

async function localEntry(
  database: BitcasterDB,
  scopeId: string,
  association: import("../stores/proof-db").BrowserWalletCounterAssociationRow,
): Promise<RecoveryIndexEntry> {
  const mintUrl = canonicalizeMintIdentityUrl(association.normalizedMint);
  const keysetId = association.keysetId;
  if (association.conditional !== undefined) {
    const { conditionId, outcomeCollection } = association.conditional;
    return {
      kind: "conditional",
      mintUrl,
      keysetId,
      conditionId,
      outcomeCollectionId: deriveRootCtfOutcomeCollectionId({ conditionId, outcomeCollection }),
    };
  }
  const raw = await database.custodyConditionalKeysets.get([
    scopeId,
    association.normalizedMint,
    association.unit,
    keysetId,
  ]);
  if (raw === undefined) return { kind: "regular", mintUrl, keysetId };
  const keyset = decodeBrowserCustodyConditionalKeysetRow(raw);
  return {
    kind: "conditional",
    mintUrl,
    keysetId,
    conditionId: keyset.conditionId,
    outcomeCollectionId: keyset.outcomeCollectionId,
  };
}

/**
 * Whether the acknowledged index lists every local keyset. The upload before
 * this check wrote the local form of each keyset that this browser can check.
 * A listed form that this browser cannot check stays, and a restore scans it.
 */
export async function browserRecoveryIndexListsEveryLocalKeyset(
  database: BitcasterDB,
  scopeId: string,
  listed: readonly RecoveryIndexEntry[],
): Promise<boolean> {
  const local = await readBrowserRecoveryIndexLocalEntries(database, scopeId);
  return unlistedRecoveryIndexEntries(local, listed).length === 0;
}

export interface BrowserRecoveryIndexInput {
  readonly database: BitcasterDB;
  readonly scopeId: string;
  /** The 64-byte BIP-39 seed. */
  readonly seed: Uint8Array;
  readonly realm: RecoveryIndexRealm;
  /** The canonical URLs of the wallet mints. */
  readonly walletMints: () => readonly string[];
  /** The mint keys of a regular keyset that the client already holds, for a merge conflict. */
  readonly regularKeysetAuthority: (
    mintUrl: string,
    keysetId: string,
  ) => RecoveryIndexKeysetAuthority | null;
  /** The engine store. The default calls the engine through the same-origin `/api` proxy. */
  readonly store?: RecoveryIndexStore;
  readonly fetchImpl?: typeof fetch;
  readonly engineBaseUrl?: string;
  readonly lockManager?: Pick<LockManager, "request"> | null;
  readonly nowMs?: () => number;
  readonly random?: () => number;
  readonly setTimer?: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimer?: (timer: unknown) => void;
  /**
   * Called after each index read and each upload with the document and the
   * listed keysets that have no local cursor. ADR-033: after a read, the
   * browser scans only those keysets. A read that failed reports `failed`.
   */
  readonly onIndexRead?: (read: BrowserRecoveryIndexRead) => Promise<void>;
}

/** One index read for the scan rule of ADR-033. */
export type BrowserRecoveryIndexRead =
  | {
      readonly status: "read";
      readonly document: RecoveryIndexKnownDocument;
      readonly scan: readonly RecoveryIndexEntry[];
    }
  | { readonly status: "failed" };

/** The recovery index of one active wallet. Create one runtime for each wallet activation. */
type BrowserRecoveryIndexConditionalAuthority =
  | { readonly kind: "keys"; readonly authority: RecoveryIndexKeysetAuthority }
  | {
      readonly kind: "identity";
      readonly conditionId: string;
      readonly outcomeCollectionId: string;
    };

export class BrowserRecoveryIndex {
  readonly #input: BrowserRecoveryIndexInput;
  readonly #sync: RecoveryIndexSync;
  readonly #uploader: RecoveryIndexUploader;
  readonly #nowMs: () => number;
  #stopped = false;
  #lastRead: Promise<RecoveryIndexReadOutcome> | null = null;

  constructor(input: BrowserRecoveryIndexInput) {
    this.#input = input;
    this.#nowMs = input.nowMs ?? Date.now;
    const keys = deriveRecoveryIndexKeys(input.seed, input.realm);
    const store =
      input.store ??
      createRecoveryIndexEngineStore({
        // A browser reads the version header only from a same-origin response.
        engineBaseUrl: input.engineBaseUrl ?? globalThis.location.origin,
        realm: input.realm,
        keys,
        fetchImpl: input.fetchImpl ?? globalThis.fetch,
        nowMs: this.#nowMs,
      });
    this.#sync = new RecoveryIndexSync({
      store,
      keys,
      localEntries: () => readBrowserRecoveryIndexLocalEntries(input.database, input.scopeId),
      verifyEntry: (entry) => this.#verifyEntry(entry),
      walletMints: input.walletMints,
      nowMs: this.#nowMs,
      ...(input.random === undefined ? {} : { random: input.random }),
    });
    this.#uploader = new RecoveryIndexUploader({
      sync: this.#sync,
      nowMs: this.#nowMs,
      ...(input.random === undefined ? {} : { random: input.random }),
      ...(input.setTimer === undefined ? {} : { setTimer: input.setTimer }),
      ...(input.clearTimer === undefined ? {} : { clearTimer: input.clearTimer }),
      withSeedLock: (work) => this.#withSeedLock(work),
      afterCurrent: () => this.#reportDocument(),
    });
  }

  get status(): BrowserRecoveryIndexStatus {
    return this.#uploader.status;
  }

  subscribe(listener: () => void): () => void {
    return this.#uploader.subscribe(listener);
  }

  /**
   * Read the index on one of the ADR-033 events, report the keysets that the
   * read lets the browser scan, then upload the pending keysets.
   */
  read(trigger: RecoveryIndexReadTrigger): Promise<RecoveryIndexReadOutcome> {
    const read = (async () => {
      const outcome = await this.#sync.read(trigger);
      await this.#report(
        outcome.status === "failed"
          ? { status: "failed" }
          : { status: "read", document: outcome.document, scan: outcome.scan },
      );
      this.requestUpload();
      return outcome;
    })();
    this.#lastRead = read;
    return read;
  }

  /**
   * The outcome of the latest read, for the restore of a seed entry. It
   * resolves after the read reported its scans. Null before a read.
   */
  lastRead(): Promise<RecoveryIndexReadOutcome> | null {
    return this.#lastRead;
  }

  async #report(read: BrowserRecoveryIndexRead): Promise<void> {
    if (this.#stopped || this.#input.onIndexRead === undefined) return;
    await this.#input.onIndexRead(read).catch(() => undefined);
  }

  /**
   * An upload can read the document again, for example after a 409 (ADR-034
   * "Client upload"). That read is an index read for the scan rule too.
   */
  async #reportDocument(): Promise<void> {
    const document = this.#sync.document;
    if (document.status !== "listed" || this.#input.onIndexRead === undefined) return;
    let local: readonly RecoveryIndexEntry[];
    try {
      local = await readBrowserRecoveryIndexLocalEntries(this.#input.database, this.#input.scopeId);
    } catch {
      return;
    }
    const scan = listedRecoveryIndexEntriesWithoutCursor(
      document.entries,
      local,
      this.#input.walletMints(),
    );
    if (scan.length > 0) await this.#report({ status: "read", document, scan });
  }

  /**
   * Ask for an upload of the pending keysets. The caller never awaits the
   * upload: a funded operation continues while the engine is unreachable.
   */
  requestUpload(): void {
    this.#uploader.requestUpload();
  }

  /** Wait for the running upload, for a test or account removal. */
  settled(): Promise<void> {
    return this.#uploader.settled();
  }

  /** Read the index again, upload the pending keysets, and report the removal gate. */
  async checkRemovalIndex(): Promise<RemovalIndexStatus> {
    const read = await this.#sync.read("account-removal");
    if (read.status !== "read") return { kind: "unavailable" };
    await this.settled();
    let outcome: RecoveryIndexUploadOutcome;
    try {
      outcome = await this.#uploader.uploadOnce();
    } catch {
      return { kind: "unavailable" };
    }
    switch (outcome.status) {
      case "current":
      case "written": {
        const document = this.#sync.document;
        return {
          kind: "acknowledged",
          listed: document.status === "listed" ? document.entries : [],
        };
      }
      case "blocked":
        return outcome.reason === "over-cap"
          ? { kind: "growing-write-refused" }
          : { kind: "unavailable" };
      case "retry":
        return outcome.reason === "limited" && outcome.operation === "growing-write"
          ? { kind: "growing-write-refused" }
          : { kind: "unavailable" };
      default:
        return assertNever(outcome);
    }
  }

  stop(): void {
    this.#stopped = true;
    this.#uploader.stop();
  }

  /** At most one upload of a seed runs at a time, also across tabs of this browser. */
  #withSeedLock<T>(work: () => Promise<T>): Promise<T> {
    const lockManager =
      this.#input.lockManager === undefined ? globalThis.navigator?.locks : this.#input.lockManager;
    if (lockManager == null) return work();
    return lockManager.request(
      `bitcaster:recovery-index:${this.#input.scopeId}`,
      { mode: "exclusive" },
      work,
    ) as Promise<T>;
  }

  /**
   * Verify one entry of a merge conflict with the keyset authority that this
   * browser already holds. It makes no mint request. Without an authority the
   * check throws, so the merge keeps the stored value (ADR-051 "Merge").
   *
   * A conditional authority is the custody keyset row, whose mint keys derive
   * the keyset id, or else the NUT-CTF identity that a counter association
   * recorded after the mint keys derived the keyset id with it. A keyset with
   * a conditional authority is not a regular keyset.
   */
  async #verifyEntry(entry: RecoveryIndexEntry): Promise<boolean> {
    const conditional = await this.#conditionalKeysetAuthority(entry);
    if (entry.kind === "regular") {
      if (conditional !== null) return false;
      const authority = this.#input.regularKeysetAuthority(entry.mintUrl, entry.keysetId);
      if (authority === null) throw new Error("recovery index keyset authority is unavailable");
      return recoveryIndexEntryMatchesKeyset(entry, authority);
    }
    switch (conditional?.kind) {
      case "keys":
        return recoveryIndexEntryMatchesKeyset(entry, conditional.authority);
      case "identity":
        return (
          entry.conditionId === conditional.conditionId &&
          entry.outcomeCollectionId === conditional.outcomeCollectionId
        );
      case undefined:
        throw new Error("recovery index keyset authority is unavailable");
      default:
        return assertNever(conditional);
    }
  }

  async #conditionalKeysetAuthority(
    entry: RecoveryIndexEntry,
  ): Promise<BrowserRecoveryIndexConditionalAuthority | null> {
    const { database, scopeId } = this.#input;
    const associations = (
      await database.walletCounterAssociations
        .where("[scopeId+keysetId]")
        .equals([scopeId, entry.keysetId])
        .toArray()
    ).filter(
      (association) => canonicalizeMintIdentityUrl(association.normalizedMint) === entry.mintUrl,
    );
    for (const association of associations) {
      const raw = await database.custodyConditionalKeysets.get([
        scopeId,
        association.normalizedMint,
        association.unit,
        entry.keysetId,
      ]);
      if (raw === undefined) continue;
      const keyset = decodeBrowserCustodyConditionalKeysetRow(raw);
      return {
        kind: "keys",
        authority: {
          id: keyset.keysetId,
          unit: keyset.unit,
          keys: keyset.denominationPublicKeys,
          inputFeePpk: keyset.inputFeePpk,
          finalExpiry: keyset.finalExpiryUnixSeconds,
        },
      };
    }
    const identity = associations.find(({ conditional }) => conditional !== undefined)?.conditional;
    if (identity === undefined) return null;
    return {
      kind: "identity",
      conditionId: identity.conditionId,
      outcomeCollectionId: deriveRootCtfOutcomeCollectionId(identity),
    };
  }
}

const runtimes = new Map<string, BrowserRecoveryIndex>();
const registryListeners = new Set<() => void>();

export function registerBrowserRecoveryIndex(
  scopeId: string,
  runtime: BrowserRecoveryIndex,
): () => void {
  runtimes.set(scopeId, runtime);
  registryListeners.forEach((listener) => listener());
  return () => {
    if (runtimes.get(scopeId) !== runtime) return;
    runtimes.delete(scopeId);
    registryListeners.forEach((listener) => listener());
  };
}

export function activeBrowserRecoveryIndex(scopeId: string): BrowserRecoveryIndex | null {
  return runtimes.get(scopeId) ?? null;
}

export function subscribeBrowserRecoveryIndexRegistry(listener: () => void): () => void {
  registryListeners.add(listener);
  return () => {
    registryListeners.delete(listener);
  };
}

/**
 * After a recovery pass, upload the keysets that the pass found and that the
 * index does not list (ADR-039 "Restore order"). The request coalesces with
 * the upload that a new counter cursor asked for.
 */
export function uploadBrowserRecoveryIndexAfterRecovery(scopeId: string): void {
  activeBrowserRecoveryIndex(scopeId)?.requestUpload();
}

/** A mint refusal 11001, 11003, or 11008 reads the index again (ADR-033). */
export function readBrowserRecoveryIndexAfterMintRefusal(scopeId: string, code: number): void {
  if (!RECOVERY_INDEX_READ_MINT_REFUSAL_CODES.has(code)) return;
  void activeBrowserRecoveryIndex(scopeId)
    ?.read("mint-refusal")
    .catch(() => undefined);
}

function assertNever(value: never): never {
  throw new Error(`unexpected browser recovery index value: ${JSON.stringify(value)}`);
}
const TEXT_KEY_MIN = "";
const TEXT_KEY_MAX = "￿";

/** Warn when a GUI restore would stop before a later signed output (ADR-034).
 * A missing locator can lengthen a gap. Assume its latest possible counter.
 */
export async function removalCounterGap(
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

/** Keep the database while an operation can settle or a refund is due (ADR-034). */
export async function hasPendingWalletWork(
  database: BitcasterDB,
  scopeId: string,
): Promise<boolean> {
  const pending = await Promise.all([
    database.custodyActiveWork
      .where("[scopeId+operationId]")
      .between([scopeId, TEXT_KEY_MIN], [scopeId, TEXT_KEY_MAX])
      .first(),
    hasUnownedPreparedOperation(database, scopeId),
    hasUnsettledCtfRangePreparation(database, scopeId),
    database.outgoingCashuTransfers
      .where("[scopeId+localAuthorityState+transferId]")
      .between([scopeId, "nonterminal", TEXT_KEY_MIN], [scopeId, "nonterminal", TEXT_KEY_MAX])
      .first(),
    // An unfinished deposit has no signed proof yet. The seed restore cannot
    // recover it after the old database is deleted.
    database.mintQuotes
      .where("[scopeId+paymentMethod+recoveryState+lastRecoveryAttemptAtMs+quoteRecordId]")
      .between(
        [scopeId, "bolt11", "pending", Dexie.minKey, Dexie.minKey],
        [scopeId, "bolt11", "pending", Dexie.maxKey],
      )
      .first(),
    hasOpenOnchainDeposit(database, scopeId, Date.now()),
    database.custodyProofs
      .where("[scopeId+selectability]")
      .anyOf([
        [scopeId, "locked"],
        [scopeId, "retained-unverified"],
      ])
      .first(),
  ]);
  return pending.some(Boolean);
}

/** An active range journal blocks removal until the wallet applies its exact settlement (ADR-034). */
async function hasUnsettledCtfRangePreparation(
  database: BitcasterDB,
  scopeId: string,
): Promise<boolean> {
  return database.transaction(
    "r",
    [database.ctfRangePreparations, database.custodyOperations, database.custodyArtifacts],
    async () => {
      let after: CtfRangeOrderPreparationPageCursor | null = null;
      do {
        const page = await pageActiveCtfRangePreparations(
          { scopeId, limit: 64, ...(after === null ? {} : { after }) },
          database,
        );
        for (const journal of page.preparations) {
          if (!(await isExactlySettledCtfRangeJournal(journal, database))) return true;
        }
        after = page.nextCursor;
      } while (after !== null);
      return false;
    },
  );
}

/**
 * Whether a pending order can still move funds. An order whose exact range
 * settlement the wallet applied waits only for the engine acknowledgement
 * (ADR-034). Every other order blocks, also an order of another wallet.
 */
export async function hasFundsMovingOrder(
  database: BitcasterDB,
  scope: Extract<DurableCustodyScope, { scopeKind: "wallet" }>,
  orders: readonly Pick<PendingTrade, "walletId" | "marketId" | "orderId" | "clientOrderId">[],
): Promise<boolean> {
  for (const order of orders) {
    // The observation checks that the order is the order of its active journal.
    const observed = await readBrowserTradeRecoveryObservation(scope, order, database);
    const journal =
      observed?.resultState === "applied" &&
      (await readActiveCtfRangePreparationByClientOrderId(
        scope.scopeId,
        order.clientOrderId!,
        database,
      ));
    if (!journal || !(await isExactlySettledCtfRangeJournal(journal, database))) return true;
  }
  return false;
}

/** Let the owning quote decide. Ended quotes can leave their mint operation prepared. */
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

/** An apparently unpaid quote may still be waiting for confirmations. Fail closed on decode errors. */
async function hasOpenOnchainDeposit(
  database: BitcasterDB,
  scopeId: string,
  nowMs: number,
): Promise<boolean> {
  const rows = await database.onchainMintQuotes
    .where("[scopeId+quoteRecordId]")
    .between([scopeId, TEXT_KEY_MIN], [scopeId, TEXT_KEY_MAX])
    .toArray();
  for (const row of rows) {
    if (await isOpenOnchainDeposit(row.quote, nowMs)) return true;
  }
  return false;
}

async function isOpenOnchainDeposit(value: unknown, nowMs: number): Promise<boolean> {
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
      if (
        quote.expiryUnixSeconds === null ||
        nowMs < quote.expiryUnixSeconds * 1_000 + ONCHAIN_DEPOSIT_CONFIRMATION_GRACE_MS
      )
        return true;
      try {
        const response = await new Mint(quote.mintUrl).checkMintQuoteOnchain(quote.quoteId);
        const current = observeDurableOnchainMintQuote(quote, response);
        return current.amountPaid !== current.amountIssued;
      } catch {
        return true;
      }
    default:
      return assertNever(quote.mintState);
  }
}
