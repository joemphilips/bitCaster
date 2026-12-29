import { refreshPlanKeyset } from "./browserMintKeysetPin";
import Dexie from "dexie";
import { requireValidCashuProofs } from "@bitcaster/client-sdk";
/**
 * cashu-ts wallet helpers for bitCaster.
 *
 * Responsibilities:
 *  - Initialize a CashuWallet connected to a configured mint
 *  - Provide typed helpers for CTF (Conditional Token Framework) operations
 *    as specified in NUT-CTF, NUT-CTF-split-merge, and NUT-CTF-numeric
 *  - Wrap common operations: mint, send, receive, melt
 */

import {
  Keyset as CashuKeyset,
  Mint as CashuMint,
  Wallet as CashuWallet,
  getEncodedTokenV4,
  getDecodedToken,
  type Proof,
  type MintQuoteResponse,
  type MeltQuoteResponse,
  type PartialMintQuoteResponse,
  type Token,
  type OperationCounters,
} from "@cashu/cashu-ts";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { getWalletForMnemonicUnit, useWalletStore } from "@/stores/wallet";
import {
  activeBrowserWalletScopeId,
  browserWalletScopeIdFromMnemonic,
} from "@/lib/browserWalletProfile";
import { normalizeUrl } from "@/lib/url";
import { BrowserWalletCounterDexieStore } from "@/stores/browser-wallet-counter-db";
import {
  addProofs,
  addProofsIfMissing,
  DURABLE_BOLT11_MINT_QUOTE_OPERATION_METADATA_KEY,
  getBoundedCanonicalRegularProofs,
  getProofOperation,
  getProofOperations,
  hasOpenFunderShare,
  isWalletCounterRecoveryComplete,
  markProofOperationCompleted,
  prepareProofOperation,
  restoreProofsAndAdvanceCounter,
  db,
  type BitcasterDB,
  type StoredProof,
} from "@/stores/proof-db";
import {
  COLLATERAL_UNIT_REGISTRY,
  DEFAULT_MARKET_BASE_ASSET,
  collateralScaleForUnit,
  defaultCollateralUnit,
  normalizeMarketBaseAsset,
  parseCashuProofUnit,
  type CashuProofUnit,
  type MarketBaseAsset,
} from "@bitcaster/client-sdk/marketUnits";
import type { ActiveCtfRangeMintKeyset } from "@bitcaster/client-sdk/ctfRangeOrderPreparation";
import type { ConditionalKeysetSeedRecoveryAuthority } from "@bitcaster/client-sdk/conditionalKeysetSeedRecovery";
import {
  recordSeedRestoreCondition,
  isSeedRestoreScanCapped,
  readSeedRestoreResyncRow,
  recordSeedRestoreDeferral,
  seedRestoreDatabase,
  settleSeedRestoreDeferral,
} from "@/stores/seed-restore-db";
import { publishBrowserCtfRangeRecoveryWake } from "@/lib/browserCtfRangeOrderRecoveryWake";
import {
  SEED_COUNTER_SKIP_AFTER_LAST_SIGNED,
  findLastSignedSeedCounter,
  nextSeedCounterAfterLastSigned,
} from "@bitcaster/client-sdk/seedCounterGapScan";
import { scanSeedCountersForAdmission } from "@bitcaster/client-sdk/seedCounterAdmissionScan";
import {
  admitBrowserReceivedProofs,
  admitBrowserReceivedProofsWithHeldProfileLock,
} from "@/lib/browserCustodyProofReceive";
import { withWalletProfileLock } from "@/lib/walletProfileLock";
import { reportBrowserWalletUsedElsewhere } from "@/lib/browserWalletUsedElsewhere";
import { toSeed } from "@/lib/bip39";
import {
  DURABLE_WALLET_OPERATION_METADATA_KEY,
  hydrateDurableWalletMintPreview,
  requireDurableWalletMintJournal,
  runDurableWalletMintOperation,
  serializeDurableWalletMintOperation,
  toDurableCustodyProofOperationInput,
} from "@bitcaster/client-sdk/durableWalletOperation";
import {
  readBrowserCurrentCustodyProofPage,
  receiveBrowserDurableWalletToken,
  recoverBrowserDurableWalletReceives,
} from "@/lib/browserDurableWalletReceive";
import {
  DURABLE_CUSTODY_RECOVERY_PAGE_LIMIT_MAX,
  decodeDurableCustodyRecord,
  deriveDurableCustodyArtifactFingerprint,
  deriveDurableCustodyProofId,
  type DurableCustodyOwnerAuthorization,
} from "@bitcaster/client-sdk/durableCustody";
import { DURABLE_CUSTODY_PROOF_IMPORT_PAGE_PROOF_LIMIT_MAX } from "@bitcaster/client-sdk/durableCustodyProofImport";
import {
  decodeDurableWalletProofDerivationLocator,
  deriveDurableWalletProofSecret,
  durableWalletProofDerivationLocatorsEqual,
  type DurableWalletProofDerivationLocator,
} from "@bitcaster/client-sdk/durableWalletProofDerivationLocator";
import { locateSeedDerivedProofLineage } from "@bitcaster/client-sdk/durableSeedDerivedProofLineage";
import { assertCanonicalNut02V2KeysetId } from "@bitcaster/client-sdk/durableSeedDerivedOutputs";
import { serializeDurableCustodyProofArtifact } from "@bitcaster/client-sdk/durableCustodyProofMaterial";
import {
  decodeTokenImportLocally,
  type TokenImportContext,
  type ValidatedTokenImport,
} from "@bitcaster/client-sdk/tokenImportValidation";
import type { CtfRangeConditionalMintKeyset } from "@bitcaster/client-sdk/ctfRangeOrderProtocol";
import { WalletUserError } from "./walletOperationError";
import { selectMeltInputs, selectWalletProofs } from "@bitcaster/client-sdk/walletProofSelection";
import {
  listBrowserDurableOutgoingCashuDueMints,
  recoverBrowserDurableOutgoingCashuDuePage,
} from "@/lib/browserDurableOutgoingCashuTransfer";
import {
  meltBrowserDurableWallet,
  type BrowserDurableWalletMeltResult,
} from "@/lib/browserDurableWalletMelt";
import { createBrowserCustodyProofRow } from "@/stores/durable-custody-db";
import {
  decodeBrowserCustodyProofRow,
  type BrowserCustodyProofRow,
} from "@/stores/durable-custody-types";
import {
  requireBrowserLiveProofBackupAuthorityTableRow,
  type BrowserProofBackupAuthorityRow,
} from "@/stores/browser-proof-backup-authority";

// ---------------------------------------------------------------------------
// Default mint (can be overridden at runtime)
// ---------------------------------------------------------------------------

const DEFAULT_MINT_URL = normalizeUrl(import.meta.env.VITE_MINT_URL ?? "http://localhost:8085");

/**
 * Small sats buffer added to top-up prefills to cover NUT-05 melt fees and
 * the counterparty's expected fee contribution during atomic-swap. Users can
 * raise this in the UI; the prefill just avoids the common case where the
 * user funds exactly `deficit` and then can't afford mint-side overhead.
 */
export const FEE_BUFFER_SATS = 10;

// ---------------------------------------------------------------------------
// Singleton wallet — delegates to wallet store when available
// ---------------------------------------------------------------------------

let _wallet: CashuWallet | null = null;
let _mintUrl: string = DEFAULT_MINT_URL;
let _walletUnit: CashuProofUnit = defaultCollateralUnit("sat");

/** Return the shared CashuWallet, initialising it lazily. */
export async function getWallet(
  mintUrl: string | undefined,
  baseAsset: MarketBaseAsset,
): Promise<CashuWallet> {
  // If the wallet store has a mnemonic, delegate to it for deterministic secrets
  const store = useWalletStore.getState();
  const unit = defaultCollateralUnit(baseAsset);
  if (store.mnemonic) {
    return store.getWallet(mintUrl, baseAsset);
  }

  // Fallback for pre-setup usage
  const url = mintUrl ?? _mintUrl;

  if (!_wallet || url !== _mintUrl || unit !== _walletUnit) {
    _mintUrl = url;
    _walletUnit = unit;
    const mint = new CashuMint(url);
    _wallet = new CashuWallet(mint, { unit, selectProofs: selectWalletProofs });
    await _wallet.loadMint();
  }

  return _wallet;
}

/** Return a wallet for an explicit Cashu unit (for non-CTF regular units). */
export async function getWalletForUnit(
  mintUrl: string | undefined,
  unit: string,
): Promise<CashuWallet> {
  const normalizedUnit = requireCashuProofUnit(unit);

  const store = useWalletStore.getState();
  if (store.mnemonic) {
    return store.getWalletForUnit(mintUrl, normalizedUnit);
  }

  const url = mintUrl ?? _mintUrl;
  if (!_wallet || url !== _mintUrl || normalizedUnit !== _walletUnit) {
    _mintUrl = url;
    _walletUnit = normalizedUnit;
    const mint = new CashuMint(url);
    _wallet = new CashuWallet(mint, { unit: normalizedUnit, selectProofs: selectWalletProofs });
    await _wallet.loadMint();
  }

  return _wallet;
}

// ---------------------------------------------------------------------------
// Basic wallet operations
// ---------------------------------------------------------------------------

/** Request a Lightning invoice to fund the wallet. */
export async function createMintQuote(
  amountSats: number,
  mintUrl: string | undefined,
  baseAsset: MarketBaseAsset,
): Promise<MintQuoteResponse> {
  const wallet = await getWallet(mintUrl, baseAsset);
  return wallet.createMintQuote(collateralSubunitsFromBaseAmount(amountSats, baseAsset));
}

/** Request a Lightning invoice for an explicit Cashu unit, e.g. regular sat Score funds. */
export async function createMintQuoteForUnit(
  amount: number,
  mintUrl: string | undefined,
  unit: CashuProofUnit | string,
): Promise<MintQuoteResponse> {
  const wallet = await getWalletForUnit(mintUrl, unit);
  return wallet.createMintQuote(amount);
}

/** Mint proofs after the invoice in `quote` has been paid.
 *
 * Wraps cashu-ts `wallet.mintProofs` with a one-shot recovery+retry on CDK's
 * database-duplicate response. Older CDK builds surfaced this as the
 * misleading `"Invoice already paid or pending"` detail. Current CDK maps the
 * same database duplicate to `"Blinded message already signed or pending"` /
 * `ErrorCode::BlindedMessageAlreadySigned`. Both mean the wallet's
 * deterministic blinded outputs (counter-derived) collided with outputs the
 * mint already signed for this seed.
 *
 * When the safety net trips:
 *  1. Force a counter rescan against the relevant keysets (bypassing the
 *     idempotency flag — the flag's "scanned at startup" status is now
 *     irrelevant; we have evidence that another writer has advanced the
 *     mint's seen-outputs since then, e.g. another device with the same
 *     seed).
 *  2. Retry `wallet.mintProofs` ONCE. If the retry still fails — recovery
 *     didn't unstick the issue (e.g. recovery itself failed against the
 *     active keyset, or this is actually an unrelated error CDK rebadged) —
 *     propagate to the caller. */
export async function mintProofs(
  amountSats: number,
  quote: MintQuoteResponse,
  mintUrl: string | undefined,
  baseAsset: MarketBaseAsset,
): Promise<Proof[]> {
  const unit = defaultCollateralUnit(baseAsset);
  return mintAndStoreProofs({
    amount: collateralSubunitsFromBaseAmount(amountSats, baseAsset),
    quote,
    mintUrl,
    baseAsset,
    unit,
  });
}

interface MintAndStoreProofsInput {
  readonly amount: number;
  readonly quote: MintQuoteResponse;
  readonly mintUrl: string | undefined;
  readonly baseAsset: MarketBaseAsset;
  readonly unit: CashuProofUnit;
}

export interface BrowserMintPersistenceContext {
  readonly activeMintUrl: string;
  readonly database: BitcasterDB;
  readonly seed: Uint8Array;
  readonly scopeId: string;
  requireCapturedProfile(): void;
}

async function mintAndStoreProofs(input: MintAndStoreProofsInput): Promise<Proof[]> {
  const { amount, quote, mintUrl, baseAsset, unit } = input;
  const context = captureBrowserMintPersistenceContext();
  const normalizedMintUrl = normalizeUrl(mintUrl ?? context.activeMintUrl);
  const wallet = await getWalletForMnemonicUnit(normalizedMintUrl, unit, context.mnemonic);
  context.requireCapturedProfile();
  const prepared = await withWalletProfileLock(context.scopeId, async () => {
    let counters: OperationCounters | undefined;
    context.requireCapturedProfile();
    await refreshPlanKeyset(wallet, context.scopeId);
    const preview = await wallet.prepareMint("bolt11", amount, quote, {
      onCountersReserved: (reserved) => {
        counters = reserved;
      },
    });
    context.requireCapturedProfile();
    if (!counters || counters.count <= 0) {
      throw new Error("Cashu mint did not reserve a deterministic recovery range");
    }
    const operationId = `wallet-mint:${crypto.randomUUID()}`;
    const durable = serializeDurableWalletMintOperation({
      operationId,
      mintUrl: normalizedMintUrl,
      unit,
      preview,
    });
    const custody = toDurableCustodyProofOperationInput(durable);
    context.requireCapturedProfile();
    await prepareProofOperation(
      {
        operationId,
        kind: "wallet-mint",
        mintUrl: normalizedMintUrl,
        inputs: [],
        outputs: structuredClone(custody.outputs) as unknown as Record<
          string,
          import("@/stores/proof-db").StoredOutputData[]
        >,
        metadata: {
          ...custody.metadata,
          baseAsset,
          keysetId: counters.keysetId,
          counterStart: counters.start,
          counterCount: counters.count,
        },
      },
      context.database,
    );
    context.requireCapturedProfile();
    return { operationId, preview };
  });
  context.requireCapturedProfile();
  const result = await runDurableWalletMintOperation({
    mode: "execute",
    operationId: prepared.operationId,
    currentPreview: prepared.preview,
    wallet,
    store: browserDurableWalletMintStore({ baseAsset, context, unit, wallet }),
    restoreExactOutputs: (recovery) => restoreExactMintOutputs(wallet, recovery),
  });
  context.requireCapturedProfile();
  if (result.state === "nonterminal") {
    throw new Error("wallet mint did not reach a terminal state");
  }
  return result.proofs;
}

export function captureBrowserMintPersistenceContext(): BrowserMintPersistenceContext & {
  readonly mnemonic: string;
} {
  const state = useWalletStore.getState();
  const mnemonic = state.mnemonic;
  const scopeId = browserWalletScopeIdFromMnemonic(mnemonic);
  if (scopeId === null || !mnemonic) throw new Error("The wallet profile is unavailable");
  return {
    activeMintUrl: state.activeMintUrl,
    database: db,
    mnemonic,
    seed: toSeed(mnemonic.trim().split(/\s+/)),
    scopeId,
    requireCapturedProfile: () => {
      if (activeBrowserWalletScopeId() !== scopeId) {
        throw new Error("The wallet profile changed during mint recovery.");
      }
    },
  };
}

/** Mint proofs for an explicit Cashu unit, without market-collateral scaling. */
export async function mintProofsForUnit(
  amount: number,
  quote: MintQuoteResponse,
  mintUrl: string | undefined,
  unit: CashuProofUnit | string,
): Promise<Proof[]> {
  const proofUnit = requireCashuProofUnit(unit);
  if (proofUnit !== "msat") throw new Error("Product wallet mint requires msat proofs");
  return mintAndStoreProofs({
    amount,
    quote,
    mintUrl,
    baseAsset: COLLATERAL_UNIT_REGISTRY[proofUnit].baseAsset,
    unit: proofUnit,
  });
}

export function browserDurableWalletMintStore(input: {
  readonly baseAsset: MarketBaseAsset;
  readonly context: BrowserMintPersistenceContext;
  readonly unit: CashuProofUnit;
  readonly wallet: CashuWallet;
}) {
  return {
    loadOperation: async (operationId: string) => {
      input.context.requireCapturedProfile();
      const record = await getProofOperation(operationId, input.context.database);
      input.context.requireCapturedProfile();
      if (!record) return null;
      const operation = requireDurableWalletMintJournal({
        operationId: record.operationId,
        kind: record.kind,
        mintUrl: record.mintUrl,
        unit: record.metadata.unit,
        outputs: record.outputs,
        metadata: record.metadata,
      });
      return mintSnapshotFromRecord(operation, record);
    },
    persistCompletedResult: async ({
      operation,
      result,
    }: {
      operation: ReturnType<typeof requireDurableWalletMintJournal>;
      result: { receive: readonly Proof[] };
    }) => {
      input.context.requireCapturedProfile();
      await persistBrowserMintProofs({
        operationId: operation.operationId,
        mintUrl: operation.mintUrl,
        baseAsset: input.baseAsset,
        unit: input.unit,
        wallet: input.wallet,
        proofs: result.receive,
        context: input.context,
      });
      input.context.requireCapturedProfile();
      return "completed" as const;
    },
  };
}

function mintSnapshotFromRecord(
  operation: ReturnType<typeof requireDurableWalletMintJournal>,
  record: Awaited<ReturnType<typeof getProofOperation>> & {},
) {
  if (record === null) throw new Error("durable wallet mint operation is absent");
  switch (record.state as string) {
    case "prepared":
      return { operation, state: "prepared", result: null } as const;
    case "completed": {
      const receive = record.resultProofs?.receive;
      return { operation, state: "completed", result: receive ? { receive } : null } as const;
    }
    case "Failed":
      throw new Error("durable wallet mint was abandoned");
    default:
      throw new Error("durable wallet mint state is invalid");
  }
}

export async function restoreExactMintOutputs(
  wallet: CashuWallet,
  input: {
    readonly mintUrl: string;
    readonly unit: string;
    readonly outputs: readonly {
      blindedMessage: { amount: string; id: string; B_: string };
      blindingFactor: string;
      secret: string;
      ephemeralE: string | null;
    }[];
  },
): Promise<Proof[]> {
  const preview = hydrateDurableWalletMintPreview({
    schemaVersion: 1,
    operationId: "restore-only",
    kind: "wallet-mint",
    mintUrl: input.mintUrl,
    unit: input.unit,
    preview: {
      method: "bolt11",
      quoteExpiryUnixSeconds: null,
      payload: {
        quote: "restore-only",
        outputs: input.outputs.map((output) => output.blindedMessage),
        signature: null,
      },
      outputData: [...input.outputs],
      keysetId: input.outputs[0]?.blindedMessage.id ?? "",
    },
  });
  const response = await wallet.mint.restore({
    outputs: preview.outputData.map((output) => output.blindedMessage),
  });
  if (response.outputs.length !== response.signatures.length) {
    throw new Error("mint restore response is incomplete");
  }
  const signatures = new Map(
    response.outputs.map((output, index) => [output.B_, response.signatures[index]]),
  );
  if (
    signatures.size !== response.outputs.length ||
    response.outputs.length !== preview.outputData.length
  ) {
    throw new Error("mint restore response conflicts with persisted outputs");
  }
  await wallet.ensureOperableKeysets?.([preview.keysetId]);
  const keyset = wallet.getKeyset(preview.keysetId);
  if (keyset.unit !== input.unit || !keyset.verify())
    throw new Error("mint restore keyset is invalid");
  const proofs = preview.outputData.map((output) => {
    const signature = signatures.get(output.blindedMessage.B_);
    if (!signature) throw new Error("mint restore response omits a persisted output");
    return output.toProof(signature, keyset);
  });
  return proofs;
}

/**
 * Recover only persisted Lightning mints. Never create fresh blinded outputs at startup.
 * The on-chain deposit quote owns each on-chain mint operation: it sends an active one again,
 * and an operation that it abandoned after a refusal stays prepared and is never sent.
 */
export async function recoverPendingWalletMints(): Promise<{ pending: number }> {
  let context: ReturnType<typeof captureBrowserMintPersistenceContext>;
  try {
    context = captureBrowserMintPersistenceContext();
  } catch {
    return { pending: 0 };
  }
  const records = await getProofOperations(
    { states: ["prepared"], kinds: ["wallet-mint"] },
    context.database,
  );
  context.requireCapturedProfile();
  let pending = 0;
  for (const record of records) {
    if (hasValidBolt11MintQuoteOwnership(record.metadata)) continue;
    if (isOnchainWalletMint(record.metadata)) continue;
    try {
      context.requireCapturedProfile();
      const operation = requireDurableWalletMintJournal({
        operationId: record.operationId,
        kind: record.kind,
        mintUrl: record.mintUrl,
        unit: record.metadata.unit,
        outputs: record.outputs,
        metadata: record.metadata,
      });
      const unit = requireCashuProofUnit(operation.unit);
      const baseAsset = normalizeMarketBaseAsset(record.metadata.baseAsset as string);
      if (COLLATERAL_UNIT_REGISTRY[unit].baseAsset !== baseAsset) {
        throw new Error("durable wallet mint unit is incompatible with its base asset");
      }
      const wallet = await getWalletForMnemonicUnit(operation.mintUrl, unit, context.mnemonic);
      context.requireCapturedProfile();
      const result = await runDurableWalletMintOperation({
        mode: "recover",
        operationId: operation.operationId,
        wallet,
        store: browserDurableWalletMintStore({
          baseAsset,
          context,
          unit,
          wallet,
        }),
        restoreExactOutputs: (input) => restoreExactMintOutputs(wallet, input),
      });
      context.requireCapturedProfile();
      if (result.state === "nonterminal") pending += 1;
    } catch {
      pending += 1;
    }
  }
  return { pending };
}

/** Recover one bounded outgoing-transfer page per configured or due scoped mint. */
export async function recoverBrowserDurableOutgoingCashuTransfersInPass(input: {
  readonly mintUrls: readonly string[];
  readonly passCutoffMs: number;
}): Promise<{ pending: number; hasMore: boolean }> {
  let context: ReturnType<typeof captureBrowserMintPersistenceContext>;
  try {
    context = captureBrowserMintPersistenceContext();
  } catch {
    return { pending: 0, hasMore: false };
  }
  const dueMintPage = await listBrowserDurableOutgoingCashuDueMints({
    scopeId: context.scopeId,
    dueBeforeMs: input.passCutoffMs,
    database: context.database,
  });
  const mints = new Set([...input.mintUrls.map(normalizeUrl), ...dueMintPage.mints]);
  const wallets = new Map<string, CashuWallet>();
  let pending = 0;
  let hasMore = dueMintPage.hasMore;
  for (const mintUrl of mints) {
    context.requireCapturedProfile();
    const walletForMint = async (url: string, unit: string): Promise<CashuWallet> => {
      const proofUnit = requireCashuProofUnit(unit);
      const key = `${url}\u0000${proofUnit}`;
      let wallet = wallets.get(key);
      if (wallet === undefined) {
        wallet = await getWalletForMnemonicUnit(url, proofUnit, context.mnemonic);
        wallets.set(key, wallet);
      }
      return wallet;
    };
    const page = await recoverBrowserDurableOutgoingCashuDuePage({
      mintUrl,
      dueBeforeMs: input.passCutoffMs,
      cursor: null,
      walletForMint,
      restoreExactOutputs: async ({ mintUrl: restoreMintUrl, unit, outputs }) => {
        const wallet = await walletForMint(restoreMintUrl, unit);
        const combined = [...outputs.keep, ...outputs.send];
        const restored = await restoreExactMintOutputs(wallet, {
          mintUrl: restoreMintUrl,
          unit,
          outputs: combined,
        });
        if (restored.length !== combined.length) {
          throw new Error("outgoing Cashu restore result is incomplete");
        }
        return {
          keep: restored.slice(0, outputs.keep.length),
          send: restored.slice(outputs.keep.length),
        };
      },
      context,
    });
    pending += page.failed;
    hasMore ||= page.nextCursor !== null;
  }
  return { pending, hasMore };
}

function hasValidBolt11MintQuoteOwnership(metadata: Record<string, unknown>): boolean {
  const quoteRecordId = metadata[DURABLE_BOLT11_MINT_QUOTE_OPERATION_METADATA_KEY];
  return typeof quoteRecordId === "string" && /^[0-9a-f]{64}$/.test(quoteRecordId);
}

/** The payment method comes from the embedded operation, so a row without an owner key is found. */
function isOnchainWalletMint(metadata: Record<string, unknown>): boolean {
  const operation = metadata[DURABLE_WALLET_OPERATION_METADATA_KEY];
  if (typeof operation !== "object" || operation === null) return false;
  const preview = (operation as { preview?: unknown }).preview;
  return (
    typeof preview === "object" &&
    preview !== null &&
    (preview as { method?: unknown }).method === "onchain"
  );
}

async function persistBrowserMintProofs(input: {
  readonly operationId: string;
  readonly mintUrl: string;
  readonly baseAsset: MarketBaseAsset;
  readonly unit: CashuProofUnit;
  readonly wallet: CashuWallet;
  readonly proofs: readonly Proof[];
  readonly context: BrowserMintPersistenceContext;
}): Promise<void> {
  input.context.requireCapturedProfile();
  requireValidCashuProofs([...input.proofs], (keysetId) => input.wallet.getKeyset(keysetId));
  input.context.requireCapturedProfile();
  const stored = input.proofs.map((proof) => ({
    ...proof,
    mintUrl: input.mintUrl,
    baseAsset: input.baseAsset,
    unit: input.unit,
  }));
  const derivationAuthority = await persistedDerivationAuthority(
    input.operationId,
    input.context.database,
  );
  input.context.requireCapturedProfile();
  await admitBrowserReceivedProofs({
    seed: input.context.seed,
    sourceOperationId: input.operationId,
    mintUrl: input.mintUrl,
    unit: input.unit,
    wallet: input.wallet,
    proofs: stored,
    derivationAuthority,
    database: input.context.database,
  });
  input.context.requireCapturedProfile();
  await addProofs(stored, input.context.database);
  input.context.requireCapturedProfile();
  await markProofOperationCompleted(
    input.operationId,
    { receive: [...input.proofs] },
    input.context.database,
  );
  input.context.requireCapturedProfile();
}

async function persistedDerivationAuthority(operationId: string, database: BitcasterDB) {
  const operation = await getProofOperation(operationId, database);
  if (!operation) throw new Error("wallet mint recovery authority is missing");
  return {
    keysetId: requiredReceiveMetadataString(operation.metadata.keysetId, "keysetId"),
    counterStart: requiredReceiveMetadataInteger(
      operation.metadata.counterStart,
      "counterStart",
      0,
    ),
    counterCount: requiredReceiveMetadataInteger(
      operation.metadata.counterCount,
      "counterCount",
      1,
    ),
  };
}

function requiredReceiveMetadataString(value: unknown, field: string): string {
  if (typeof value === "string" && value.length > 0) return value;
  throw new Error(`wallet operation is missing ${field}`);
}

function requiredReceiveMetadataInteger(value: unknown, field: string, minimum: number): number {
  if (Number.isSafeInteger(value) && (value as number) >= minimum) return value as number;
  throw new Error(`wallet operation has invalid ${field}`);
}

function collateralSubunitsFromBaseAmount(
  amountSats: number,
  baseAsset?: MarketBaseAsset | string | null,
): number {
  const base = normalizeMarketBaseAsset(baseAsset);
  const unit = defaultCollateralUnit(base);
  const subunits = amountSats * collateralScaleForUnit(unit);
  if (!Number.isSafeInteger(subunits)) {
    throw new Error(`Amount exceeds safe integer range for ${unit}: ${amountSats}`);
  }
  return subunits;
}

export interface KeysetRecoveryResult {
  /** Keyset IDs that were scanned (regardless of whether anything new was
   *  found). Empty means recovery couldn't run (e.g. mint unreachable). */
  scannedKeysets: string[];
  complete: boolean;
  /**
   * Keysets whose recovery waits in a deferral marker. A restored proof that
   * the mint reports `PENDING` keeps a marker at its counter and backs off the
   * next scan (ADR-033). A scan that stopped at its counter budget keeps a
   * marker where it stopped (`continuedKeysets`). Their counters advanced,
   * but their recovery stays incomplete.
   */
  pendingKeysets?: string[];
  /**
   * The keysets of `pendingKeysets` whose scan stopped at its counter budget.
   * A later pass continues the scan from the marker.
   */
  continuedKeysets?: string[];
  /** A keyset scan or the keyset discovery failed. A pending proof alone is not a failure. */
  failed?: boolean;
  /**
   * Deferral scans that admitted nothing because custody work started during
   * the scan. The caller postpones them; this is not a failure.
   */
  postponedKeysets?: string[];
}

/** A recovery scan met custody work in flight at admission. The caller waits; it is no failure. */
export class CounterRecoveryPostponedError extends Error {}

/**
 * True when an operation of this browser in flight can own outputs on this
 * keyset. A recovery scan of the keyset must not admit them before the
 * operation records them. An operation records the keysets of its output
 * plan, but not one counter range in a common form, so each output on the
 * keyset counts as one at or above a deferral marker. An operation whose
 * output plan cannot be read counts too.
 */
export async function browserCustodyWorkTouchesKeyset(
  scopeId: string,
  keysetId: string,
): Promise<boolean> {
  const active = await db.custodyActiveWork
    .where("[scopeId+operationId]")
    .between([scopeId, Dexie.minKey], [scopeId, Dexie.maxKey], true, true)
    .toArray();
  if (active.length === 0) return false;
  const operations = await db.custodyOperations.bulkGet(
    active.map(({ operationId }): [string, string] => [scopeId, operationId]),
  );
  return operations.some((row) => {
    if (row === undefined) return true;
    try {
      const { operation } = decodeDurableCustodyRecord(row.record);
      return operation.verification.outputKeysets.some((keyset) => keyset.keysetId === keysetId);
    } catch {
      return true;
    }
  });
}

type RecoverableMintKeyset = {
  id: string;
  unit?: string | null;
};

// The seed restore also scans inactive (resolved) keysets.
type ConditionalCounterRecoveryKeyset = Omit<ActiveCtfRangeMintKeyset, "active"> & {
  active: boolean;
  conditionId: string;
  outcomeCollection: string;
  outcomeCollectionId: string;
  registeredAt: number;
};

export class WalletKeysetCounterReadinessError extends Error {
  constructor(message = "Wallet counter recovery is incomplete for the selected keyset.") {
    super(message);
    this.name = "WalletKeysetCounterReadinessError";
  }
}

/**
 * The selected keyset holds a restored proof that the mint reports as
 * `PENDING`. Its recovery stays incomplete until a later pass sees the proof
 * `SPENT` or `UNSPENT` (ADR-033).
 */
export class WalletKeysetCounterPendingError extends WalletKeysetCounterReadinessError {
  constructor() {
    super("A restored proof of the selected keyset is pending at the mint.");
    this.name = "WalletKeysetCounterPendingError";
  }
}

const walletKeysetCounterReadiness = new Map<string, Promise<void>>();

/**
 * The wallet-profile lock state of a counter readiness caller. A caller that
 * holds the lock names the custody owner that it claimed, or null when it
 * claimed none. Recovered proofs are then admitted under that owner, because a
 * second claim inside the same lock hold refuses a live owner of this page.
 */
export type WalletKeysetCounterReadinessLock =
  | { profileLockHeld?: false; custodyOwner?: never }
  | { profileLockHeld: true; custodyOwner: DurableCustodyOwnerAuthorization | null };

/** Ensure one preparation-selected keyset has completed counter recovery. */
export function ensureWalletKeysetCounterReady(
  input: {
    scopeId: string;
    mintUrl: string;
    unit: "msat";
    keyset: ActiveCtfRangeMintKeyset;
    conditionalAsset?: { conditionId: string; outcomeCollection: string };
  } & WalletKeysetCounterReadinessLock,
): Promise<void> {
  let url: string;
  let conditionalKeyset: ConditionalCounterRecoveryKeyset | undefined;
  try {
    ({ url, conditionalKeyset } = requireSelectedCounterRecovery(input));
  } catch {
    return Promise.reject(new WalletKeysetCounterReadinessError());
  }

  // Held-lock and unlocked work must not share a promise. A held-lock caller
  // cannot wait for an unlocked scan that must acquire the same lock to commit.
  const coalescingKey = JSON.stringify([
    input.scopeId,
    url,
    input.unit,
    input.keyset.id,
    conditionalKeyset?.conditionId ?? null,
    conditionalKeyset?.outcomeCollection ?? null,
    conditionalKeyset?.outcomeCollectionId ?? null,
    conditionalKeyset?.registeredAt ?? null,
    input.profileLockHeld === true,
    input.custodyOwner?.incarnationId ?? null,
    input.custodyOwner?.fencingEpoch ?? null,
  ]);
  const pending = walletKeysetCounterReadiness.get(coalescingKey);
  if (pending !== undefined) return pending;

  const promise = recoverSelectedKeysetCounterReadiness({
    scopeId: input.scopeId,
    mintUrl: url,
    unit: input.unit,
    keysetId: input.keyset.id,
    conditionalKeyset,
    profileLockHeld: input.profileLockHeld === true,
    custodyOwner: input.custodyOwner ?? null,
  }).catch((error: unknown) => {
    throw error instanceof WalletKeysetCounterPendingError
      ? error
      : new WalletKeysetCounterReadinessError();
  });
  walletKeysetCounterReadiness.set(coalescingKey, promise);
  void promise
    .finally(() => {
      if (walletKeysetCounterReadiness.get(coalescingKey) === promise) {
        walletKeysetCounterReadiness.delete(coalescingKey);
      }
    })
    .catch(() => undefined);
  return promise;
}

/**
 * Advance one selected keyset's counter past every output that the mint
 * signed for this seed and the 150 counters after it (ADR-051 cursor rule),
 * even after an earlier scan completed. Use it after
 * the mint reports a reused output: another client with the same seed signed
 * outputs past this browser's cursor. It admits no proof, so it claims no
 * custody scope and can run while the caller owns that scope. The scan has a
 * work bound (`findLastSignedSeedCounter`), so a mint that reports every
 * output as signed cannot hold the wallet profile lock forever. It first
 * writes the deferral marker, so a later pass admits the skipped outputs
 * (ADR-033).
 */
export async function advanceWalletKeysetCounterPastMint(input: {
  scopeId: string;
  mintUrl: string;
  unit: "msat";
  keyset: ActiveCtfRangeMintKeyset;
  conditionalAsset?: { conditionId: string; outcomeCollection: string };
  /**
   * The first counter of the refused output plan. The mint signed outputs
   * from here, and the cursor can already be past them.
   */
  plannedFromCounter?: number;
}): Promise<void> {
  let selected: ReturnType<typeof requireSelectedCounterRecovery>;
  try {
    selected = requireSelectedCounterRecovery(input);
    if (input.plannedFromCounter !== undefined) requireCounter(input.plannedFromCounter);
  } catch {
    throw new WalletKeysetCounterReadinessError();
  }
  // The mint refused outputs that it already signed: another client of this
  // seed used these counters (ADR-033, ADR-051 "Restore").
  reportBrowserWalletUsedElsewhere(input.scopeId);
  const counters = selectedCounterStore(input.scopeId);
  try {
    const wallet = (await useWalletStore
      .getState()
      .getWalletForUnit(selected.url, input.unit)) as CashuWallet;
    const start =
      (
        await counters.readSnapshotInContext(
          { mintUrl: selected.url, unit: input.unit },
          input.keyset.id,
        )
      ).nextCounter ?? 0;
    // The refused outputs lie below the cursor, which already moved past them.
    // Any outputs that the other client signed beyond them start at or after
    // the cursor, so the scan starts there.
    const lastSigned = await findLastSignedSeedCounter({
      mint: wallet.mint,
      seed: toSeed(useWalletStore.getState().mnemonic.trim().split(/\s+/)),
      keysetId: input.keyset.id,
      startCounter: start,
    });
    await deferAndAdvanceSelectedKeyset({
      ...input,
      url: selected.url,
      counters,
      fromCounter: Math.min(input.plannedFromCounter ?? start, start),
      lastSigned,
      // ADR-051 cursor rule: the next 150 counters stay unused.
      nextCounter:
        lastSigned === null ? null : lastSigned + 1 + SEED_COUNTER_SKIP_AFTER_LAST_SIGNED,
      deferred: lastSigned !== null || input.plannedFromCounter !== undefined,
    });
  } catch {
    throw new WalletKeysetCounterReadinessError();
  }
  if (activeBrowserWalletScopeId() !== input.scopeId) {
    throw new WalletKeysetCounterReadinessError();
  }
}

/**
 * Advance one selected keyset's counter to `nextCounter` after the order
 * output check found outputs that the mint signed from `fromCounter` to
 * `lastSignedCounter`. The SDK already ran the bounded gap scan and the
 * ADR-051 cursor rule. It admits no proof. It first writes the deferral
 * marker, so a later pass admits the skipped outputs (ADR-033).
 */
export async function advanceWalletKeysetCounterPastSignedOutputs(input: {
  scopeId: string;
  mintUrl: string;
  unit: "msat";
  keyset: ActiveCtfRangeMintKeyset;
  conditionalAsset?: { conditionId: string; outcomeCollection: string };
  fromCounter: number;
  lastSignedCounter: number;
  nextCounter: number;
}): Promise<void> {
  let selected: ReturnType<typeof requireSelectedCounterRecovery>;
  try {
    selected = requireSelectedCounterRecovery(input);
    requireCounter(input.fromCounter);
    if (
      !Number.isSafeInteger(input.lastSignedCounter) ||
      input.lastSignedCounter < input.fromCounter ||
      !Number.isSafeInteger(input.nextCounter) ||
      input.nextCounter <= input.lastSignedCounter
    ) {
      throw new Error("signed counter range is invalid");
    }
  } catch {
    throw new WalletKeysetCounterReadinessError();
  }
  // The order output check found outputs of another client of this seed.
  reportBrowserWalletUsedElsewhere(input.scopeId);
  try {
    await deferAndAdvanceSelectedKeyset({
      ...input,
      url: selected.url,
      counters: selectedCounterStore(input.scopeId),
      lastSigned: input.lastSignedCounter,
      nextCounter: input.nextCounter,
      deferred: true,
    });
  } catch {
    throw new WalletKeysetCounterReadinessError();
  }
  if (activeBrowserWalletScopeId() !== input.scopeId) {
    throw new WalletKeysetCounterReadinessError();
  }
}

function selectedCounterStore(scopeId: string): BrowserWalletCounterDexieStore {
  return new BrowserWalletCounterDexieStore({
    database: db,
    scopeId,
    isCurrentProfile: () => activeBrowserWalletScopeId() === scopeId,
  });
}

function requireCounter(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("counter is invalid");
}

/**
 * The signed outputs can hold funds or positions of this seed: those past the
 * cursor, and the planned outputs below it. Record them before the
 * counter-only advance, so a later pass scans from `fromCounter` and admits
 * them. A recorded marker wakes the recovery pass, which admits them (ADR-033).
 */
async function deferAndAdvanceSelectedKeyset(input: {
  scopeId: string;
  url: string;
  unit: "msat";
  keyset: ActiveCtfRangeMintKeyset;
  conditionalAsset?: { conditionId: string; outcomeCollection: string };
  counters: BrowserWalletCounterDexieStore;
  fromCounter: number;
  lastSigned: number | null;
  /** The counter after the skipped outputs, or null when nothing is skipped. */
  nextCounter: number | null;
  deferred: boolean;
}): Promise<void> {
  if (input.deferred) {
    await recordSeedRestoreDeferral({
      scopeId: input.scopeId,
      mintUrl: input.url,
      keysetId: input.keyset.id,
      fromCounter: input.fromCounter,
      highestCounter: input.lastSigned,
      condition: input.conditionalAsset ?? null,
      finding: true,
      nowMs: Date.now(),
    });
  }
  if (input.nextCounter !== null) {
    await input.counters.advanceToAtLeastInContext(
      {
        mintUrl: input.url,
        unit: input.unit,
        ...(input.conditionalAsset === undefined ? {} : { conditional: input.conditionalAsset }),
      },
      input.keyset.id,
      input.nextCounter,
      true,
    );
  }
  if (input.deferred) publishBrowserCtfRangeRecoveryWake({ scopeId: input.scopeId });
}

function requireSelectedCounterRecovery(input: {
  scopeId: string;
  mintUrl: string;
  unit: "msat";
  keyset: ActiveCtfRangeMintKeyset;
  conditionalAsset?: { conditionId: string; outcomeCollection: string };
}): { url: string; conditionalKeyset: ConditionalCounterRecoveryKeyset | undefined } {
  const url = normalizeUrl(input.mintUrl);
  const conditionalKeyset = requireCounterRecoveryKeyset(
    input.keyset,
    url,
    input.unit,
    input.conditionalAsset,
  );
  const store = useWalletStore.getState();
  const capturedScopeId = store.mnemonic ? browserWalletScopeIdFromMnemonic(store.mnemonic) : null;
  if (
    capturedScopeId === null ||
    capturedScopeId !== input.scopeId ||
    activeBrowserWalletScopeId() !== input.scopeId
  ) {
    throw new Error("wallet profile changed");
  }
  return { url, conditionalKeyset };
}

async function recoverSelectedKeysetCounterReadiness(input: {
  scopeId: string;
  mintUrl: string;
  unit: "msat";
  keysetId: string;
  conditionalKeyset: ConditionalCounterRecoveryKeyset | undefined;
  profileLockHeld: boolean;
  custodyOwner: DurableCustodyOwnerAuthorization | null;
}): Promise<void> {
  if (input.conditionalKeyset !== undefined) {
    // A later deferral of this keyset can then find its keyset authority
    // without a walk of the mint listing. The record only saves mint work.
    await recordSeedRestoreCondition({
      scopeId: input.scopeId,
      mintUrl: input.mintUrl,
      keysetId: input.keysetId,
      condition: {
        conditionId: input.conditionalKeyset.conditionId,
        outcomeCollection: input.conditionalKeyset.outcomeCollection,
      },
    }).catch(() => undefined);
  }
  const result = await recoverKeysetCountersForMintCore(input.mintUrl, {
    unit: input.unit,
    keysetId: input.keysetId,
    conditionalKeyset: input.conditionalKeyset,
    profileLockHeld: input.profileLockHeld,
    custodyOwner: input.custodyOwner,
  });
  // A scan that stopped at its counter budget continues in a later pass.
  if (result.continuedKeysets?.includes(input.keysetId) === true) {
    throw new Error("counter recovery is incomplete");
  }
  if (result.pendingKeysets?.includes(input.keysetId) === true) {
    throw new WalletKeysetCounterPendingError();
  }
  const ready =
    result.complete &&
    (result.scannedKeysets.includes(input.keysetId) ||
      (await isWalletCounterRecoveryComplete({
        scopeId: input.scopeId,
        mintUrl: input.mintUrl,
        unit: input.unit,
        keysetId: input.keysetId,
        isCurrentProfile: () => activeBrowserWalletScopeId() === input.scopeId,
      })));
  if (!ready || activeBrowserWalletScopeId() !== input.scopeId) {
    throw new Error("counter recovery is incomplete");
  }
}

function requireCounterRecoveryKeyset(
  value: ActiveCtfRangeMintKeyset,
  mintUrl: string,
  unit: "msat",
  expectedConditionalAsset: { conditionId: string; outcomeCollection: string } | undefined,
): ConditionalCounterRecoveryKeyset | undefined {
  const keyset = value as unknown as Record<string, unknown>;
  if (
    value.canonicalMintUrl !== mintUrl ||
    value.unit !== unit ||
    value.active !== true ||
    typeof value.id !== "string" ||
    (value.finalExpiry !== null &&
      (!Number.isSafeInteger(value.finalExpiry) || value.finalExpiry <= 0))
  ) {
    throw new Error("counter recovery keyset is invalid");
  }
  assertCanonicalNut02V2KeysetId(value.id, "counter recovery keyset id");
  const mintKeys = {
    id: value.id,
    unit,
    keys: { ...value.keys },
    input_fee_ppk: value.inputFeePpk,
    ...(value.finalExpiry === null ? {} : { final_expiry: value.finalExpiry }),
  };

  const conditionalFields = [
    "conditionId",
    "outcomeCollection",
    "outcomeCollectionId",
    "registeredAt",
  ] as const;
  const hasAnyConditionalField = conditionalFields.some((field) => field in keyset);
  if (expectedConditionalAsset === undefined) {
    if (hasAnyConditionalField || !CashuKeyset.verifyKeysetId(mintKeys)) {
      throw new Error("counter recovery regular keyset is invalid");
    }
    return undefined;
  }
  if (conditionalFields.some((field) => !(field in keyset))) {
    throw new Error("counter recovery conditional keyset is incomplete");
  }

  const conditionId = keyset.conditionId;
  const outcomeCollection = keyset.outcomeCollection;
  const outcomeCollectionId = keyset.outcomeCollectionId;
  const registeredAt = keyset.registeredAt;
  if (
    typeof conditionId !== "string" ||
    typeof outcomeCollection !== "string" ||
    outcomeCollection.length === 0 ||
    typeof outcomeCollectionId !== "string" ||
    !Number.isSafeInteger(registeredAt) ||
    (registeredAt as number) < 0 ||
    conditionId.toLowerCase() !== expectedConditionalAsset.conditionId.toLowerCase() ||
    outcomeCollection !== expectedConditionalAsset.outcomeCollection
  ) {
    throw new Error("counter recovery conditional binding is invalid");
  }
  const conditionalMetadata = {
    conditionId,
    outcomeCollection,
    outcomeCollectionId,
    registeredAt: registeredAt as number,
  };
  if (!CashuKeyset.verifyConditionalKeysetId(mintKeys, conditionalMetadata)) {
    throw new Error("counter recovery conditional keyset is invalid");
  }
  return {
    ...value,
    ...conditionalMetadata,
  };
}

function registerCounterRecoveryConditionalKeyset(
  wallet: CashuWallet,
  authority: ConditionalCounterRecoveryKeyset,
): void {
  const conditional = {
    conditionId: authority.conditionId,
    outcomeCollection: authority.outcomeCollection,
    outcomeCollectionId: authority.outcomeCollectionId,
    registeredAt: authority.registeredAt,
  };
  const meta = {
    id: authority.id,
    unit: authority.unit,
    active: authority.active,
    input_fee_ppk: authority.inputFeePpk,
    ...(authority.finalExpiry === null ? {} : { final_expiry: authority.finalExpiry }),
    conditional,
  };
  const keys = {
    ...meta,
    keys: { ...authority.keys },
  };
  const registered = wallet.keyChain.registerConditionalKeyset(meta, keys);
  if (
    registered.id !== authority.id ||
    registered.unit !== authority.unit ||
    !registered.verify()
  ) {
    throw new Error("counter recovery conditional keyset registration failed");
  }
}

const COUNTER_RECOVERY_DERIVATION_PAGE_SIZE = DURABLE_CUSTODY_RECOVERY_PAGE_LIMIT_MAX;

/** The unit of a keyset, or null for a unit that this wallet does not hold, such as usd. */
function keysetCashuUnit(keyset: RecoverableMintKeyset): CashuProofUnit | null {
  return typeof keyset.unit !== "string"
    ? defaultCollateralUnit(DEFAULT_MARKET_BASE_ASSET)
    : parseCashuProofUnit(keyset.unit);
}

function requireValidCounterRecoveryResult(lastCounterWithSignature: number | undefined): void {
  if (
    lastCounterWithSignature !== undefined &&
    (!Number.isSafeInteger(lastCounterWithSignature) || lastCounterWithSignature < 0)
  ) {
    throw new Error("counter recovery high-water mark is invalid");
  }
}

/**
 * Locate recovered proofs without materializing an unbounded counter range.
 *
 * `locateSeedDerivedProofLineage` accepts a complete contiguous range. A
 * broad mint scan can report a much larger high-water mark than the number of
 * spendable proofs. Build one exact, single-counter lineage at a time. Walk
 * the counter space in bounded derivation pages, but do not cap the wallet's
 * lifetime counter history.
 */
function locateRecoveredProofs(
  seed: Uint8Array,
  keysetId: string,
  proofs: readonly Pick<Proof, "secret">[],
  lastCounterWithSignature: number,
  // A scan from a counter finds only outputs at or above it.
  firstCounter = 0,
): ReadonlyMap<string, DurableWalletProofDerivationLocator> {
  if (!Number.isSafeInteger(lastCounterWithSignature) || lastCounterWithSignature < 0) {
    throw new Error("counter recovery high-water mark is invalid");
  }
  const remaining = new Set(proofs.map((proof) => proof.secret));
  const locators = new Map<string, DurableWalletProofDerivationLocator>();
  for (
    let pageStart = Math.min(firstCounter, lastCounterWithSignature);
    pageStart <= lastCounterWithSignature && remaining.size > 0;
    pageStart += COUNTER_RECOVERY_DERIVATION_PAGE_SIZE
  ) {
    const pageEnd = Math.min(
      lastCounterWithSignature,
      pageStart + COUNTER_RECOVERY_DERIVATION_PAGE_SIZE - 1,
    );
    for (let counter = pageStart; counter <= pageEnd && remaining.size > 0; counter += 1) {
      const secret = deriveDurableWalletProofSecret({
        seed,
        locator: { schemaVersion: 1, kind: "nut13", keysetId, counter },
        proofKeysetId: keysetId,
        proofAmount: 1,
      });
      if (!remaining.has(secret)) continue;
      const lineage = locateSeedDerivedProofLineage({
        seed,
        keysetId,
        counterStart: counter,
        counterCount: 1,
        proofs: [{ id: keysetId, secret }],
      });
      const locator = lineage[0];
      if (locator === undefined) throw new Error("counter recovery lineage is incomplete");
      const { secret: _secret, ...exactLocator } = locator;
      locators.set(secret, exactLocator);
      remaining.delete(secret);
    }
  }
  if (remaining.size !== 0) {
    throw new Error("counter recovery proof is outside the deterministic lineage");
  }
  return locators;
}

function recoveryProofId(
  scopeId: string,
  mintUrl: string,
  unit: CashuProofUnit,
  proof: Proof,
): string {
  return deriveDurableCustodyProofId({
    scopeId,
    normalizedMint: mintUrl,
    unit,
    keysetId: proof.id,
    secret: proof.secret,
  });
}

function counterRecoverySourceOperationId(
  scopeId: string,
  mintUrl: string,
  unit: CashuProofUnit,
  keysetId: string,
  proofs: readonly Proof[],
): string {
  const proofFingerprint = deriveDurableCustodyArtifactFingerprint(
    proofs
      .map(serializeDurableCustodyProofArtifact)
      .sort((left, right) => left.secret.localeCompare(right.secret)),
  );
  const identity = new TextEncoder().encode(
    JSON.stringify([scopeId, mintUrl, unit, keysetId, proofFingerprint]),
  );
  return `counter-recovery:${bytesToHex(sha256(identity))}`;
}

function validateRecoveredProofs(
  wallet: CashuWallet,
  mintUrl: string,
  unit: CashuProofUnit,
  keysetId: string,
  proofs: readonly Proof[],
): void {
  if (normalizeUrl(wallet.mint.mintUrl) !== mintUrl) {
    throw new Error("counter recovery mint is foreign");
  }
  assertCanonicalNut02V2KeysetId(keysetId, "counter recovery keyset id");
  if (proofs.some((proof) => proof.id !== keysetId)) {
    throw new Error("counter recovery proof keyset is foreign");
  }
  const keyset = wallet.getKeyset(keysetId);
  if (keyset.id !== keysetId || keyset.unit !== unit || !keyset.verify()) {
    throw new Error("counter recovery keyset is invalid");
  }
  requireValidCashuProofs([...proofs], (proofKeysetId) => wallet.getKeyset(proofKeysetId));
}

type CounterRecoveryProofAsset =
  | { readonly kind: "regular" }
  | {
      readonly kind: "conditional";
      readonly conditionId: string;
      readonly outcomeCollection: string;
    };

/** The asset of a recovered proof comes only from the authority of its keyset. */
function counterRecoveryProofAsset(
  wallet: CashuWallet,
  keysetId: string,
): CounterRecoveryProofAsset {
  const keyset = wallet.getKeyset(keysetId);
  if (!keyset.conditional) return { kind: "regular" };
  const conditionId = keyset.conditional.conditionId;
  if (typeof conditionId !== "string" || !/^[0-9a-fA-F]{64}$/.test(conditionId)) {
    throw new Error("counter recovery keyset condition id is invalid");
  }
  const outcomeCollection = keyset.conditional.outcomeCollection;
  if (
    typeof outcomeCollection !== "string" ||
    outcomeCollection.length === 0 ||
    outcomeCollection.length > 512
  ) {
    throw new Error("counter recovery keyset outcome collection is invalid");
  }
  return {
    kind: "conditional",
    conditionId: conditionId.toLowerCase(),
    outcomeCollection,
  };
}

function expectedCounterRecoveryProofRow(
  scopeId: string,
  mintUrl: string,
  unit: CashuProofUnit,
  wallet: CashuWallet,
  proof: StoredProof,
): BrowserCustodyProofRow {
  return createBrowserCustodyProofRow({
    scopeId,
    normalizedMint: mintUrl,
    unit,
    proof,
    asset: counterRecoveryProofAsset(wallet, proof.id),
    receivedAtMs: 0,
  });
}

function sameBytes(left: unknown, right: Uint8Array): boolean {
  return (
    left instanceof Uint8Array &&
    left.length === right.length &&
    left.every((byte, index) => byte === right[index])
  );
}

function requireMatchingCounterRecoveryProof(
  existing: BrowserCustodyProofRow,
  expected: BrowserCustodyProofRow,
): void {
  if (
    existing.scopeId !== expected.scopeId ||
    existing.normalizedMint !== expected.normalizedMint ||
    existing.unit !== expected.unit ||
    existing.assetKind !== expected.assetKind ||
    existing.conditionId !== expected.conditionId ||
    existing.outcomeCollection !== expected.outcomeCollection ||
    existing.baseAsset !== expected.baseAsset ||
    existing.proofId !== expected.proofId ||
    existing.keysetId !== expected.keysetId ||
    existing.amount !== expected.amount ||
    existing.proofFingerprint !== expected.proofFingerprint ||
    existing.curve !== expected.curve ||
    existing.dleqPresence !== expected.dleqPresence ||
    !sameBytes(existing.proofBody, expected.proofBody)
  ) {
    throw new Error("counter recovery canonical proof material conflicts");
  }
}

function requireMatchingCounterRecoveryBackupAuthority(
  existing: BrowserCustodyProofRow,
  authority: BrowserProofBackupAuthorityRow | undefined,
  locator: DurableWalletProofDerivationLocator,
): void {
  if (
    authority === undefined ||
    authority.scopeId !== existing.scopeId ||
    authority.proofId !== existing.proofId ||
    authority.proofFingerprint !== existing.proofFingerprint ||
    authority.proofRevision !== existing.revision ||
    authority.proofState !== existing.selectability ||
    authority.derivationLocator === null
  ) {
    throw new Error("counter recovery canonical proof backup authority conflicts");
  }
  let authorityLocator: DurableWalletProofDerivationLocator;
  try {
    authorityLocator = decodeDurableWalletProofDerivationLocator(authority.derivationLocator);
  } catch {
    throw new Error("counter recovery canonical proof backup locator is invalid");
  }
  if (!durableWalletProofDerivationLocatorsEqual(authorityLocator, locator)) {
    throw new Error("counter recovery canonical proof backup locator conflicts");
  }
}

function requireExactCounterRecoveryProofStates(
  expected: readonly Proof[],
  groups: { readonly unspent: Proof[]; readonly pending: Proof[]; readonly spent: Proof[] },
): ReadonlySet<string> {
  const expectedSecrets = new Set(expected.map(({ secret }) => secret));
  if (expectedSecrets.size !== expected.length) {
    throw new Error("counter recovery result is duplicated");
  }
  const classified = [...groups.unspent, ...groups.pending, ...groups.spent];
  const classifiedSecrets = new Set(classified.map(({ secret }) => secret));
  if (
    classified.length !== expected.length ||
    classifiedSecrets.size !== expectedSecrets.size ||
    [...classifiedSecrets].some((secret) => !expectedSecrets.has(secret))
  ) {
    throw new Error("counter recovery proof states are invalid");
  }
  return new Set(groups.unspent.map(({ secret }) => secret));
}

/**
 * Walk the mint's seen-outputs space (via the SDK admitting NUT-09 scan) for
 * every keyset of `mintUrl`, advance its authoritative cursor past the highest
 * signed output, and admit UNSPENT recovered proofs in the same transaction.
 * One scan of a keyset asks about at most the SDK counter budget. A scan that
 * stops at the budget keeps a deferral marker, and a later pass continues it.
 *
 * Returns the list of keyset IDs that were actually scanned so the caller
 * can decide whether a retry is worthwhile.
 */
export async function recoverKeysetCountersForMint(
  mintUrl: string,
  opts: {
    force?: boolean;
    baseAsset?: MarketBaseAsset | string | null;
    unit?: CashuProofUnit;
    keysetId?: string;
  } & WalletKeysetCounterReadinessLock = {},
): Promise<KeysetRecoveryResult> {
  return recoverKeysetCountersForMintCore(mintUrl, opts);
}

/**
 * Scan one validated conditional keyset for the seed restore event (ADR-039,
 * amendment 2026-11-04). The keyset can be inactive. The caller validated the
 * authority with the mint keys and the condition. The scan verifies each
 * proof, admits only UNSPENT proofs, and advances the NUT-13 cursor.
 */
export async function restoreBrowserConditionalKeyset(input: {
  mintUrl: string;
  authority: ConditionalKeysetSeedRecoveryAuthority;
  /** Scan again although an earlier scan completed. */
  force?: boolean;
  startCounter?: number;
}): Promise<KeysetRecoveryResult> {
  const url = normalizeUrl(input.mintUrl);
  const authority = input.authority;
  if (authority.unit !== "msat") throw new Error("seed restore keyset unit is invalid");
  return recoverKeysetCountersForMintCore(url, {
    unit: "msat",
    keysetId: authority.id,
    force: input.force === true,
    ...(input.startCounter === undefined ? {} : { startCounter: input.startCounter }),
    conditionalKeyset: {
      canonicalMintUrl: url,
      id: authority.id,
      unit: "msat",
      keys: { ...authority.keys },
      inputFeePpk: authority.inputFeePpk,
      finalExpiry: authority.finalExpiry,
      active: authority.active,
      conditionId: authority.conditionId,
      outcomeCollection: authority.outcomeCollection,
      outcomeCollectionId: authority.outcomeCollectionId,
      registeredAt: authority.registeredAt,
    },
  });
}

/** Scan one regular keyset again from a counter, for a deferral marker. */
export async function rescanBrowserRegularKeyset(input: {
  mintUrl: string;
  keysetId: string;
  startCounter: number;
}): Promise<KeysetRecoveryResult> {
  return recoverKeysetCountersForMintCore(input.mintUrl, {
    unit: "msat",
    keysetId: input.keysetId,
    force: true,
    startCounter: input.startCounter,
  });
}

async function recoverKeysetCountersForMintCore(
  mintUrl: string,
  opts: {
    force?: boolean;
    baseAsset?: MarketBaseAsset | string | null;
    unit?: CashuProofUnit;
    keysetId?: string;
    conditionalKeyset?: ConditionalCounterRecoveryKeyset;
    profileLockHeld?: boolean;
    /** The custody owner of a lock holder. Recovered proofs are admitted under it. */
    custodyOwner?: DurableCustodyOwnerAuthorization | null;
    /** The first counter to scan. A deferral scan starts at its marker. */
    startCounter?: number;
  } = {},
): Promise<KeysetRecoveryResult> {
  const startCounter = opts.startCounter ?? 0;
  if (!Number.isSafeInteger(startCounter) || startCounter < 0) {
    throw new Error("counter recovery start counter is invalid");
  }
  const url = normalizeUrl(mintUrl);
  const store = useWalletStore.getState();
  if (!store.mnemonic) return { scannedKeysets: [], complete: true };
  const scopeId = browserWalletScopeIdFromMnemonic(store.mnemonic);
  if (scopeId === null) return { scannedKeysets: [], complete: true };
  const requireCapturedProfile = () => {
    if (activeBrowserWalletScopeId() !== scopeId) {
      throw new Error("The wallet profile changed during counter recovery.");
    }
  };
  const requestedBaseAsset =
    opts.baseAsset === undefined || opts.baseAsset === null
      ? null
      : normalizeMarketBaseAsset(opts.baseAsset);
  if ((opts.unit === undefined) !== (opts.keysetId === undefined)) {
    throw new Error("counter recovery selection is incomplete");
  }
  if (
    opts.conditionalKeyset !== undefined &&
    (opts.keysetId === undefined ||
      opts.unit === undefined ||
      opts.conditionalKeyset.id !== opts.keysetId ||
      opts.conditionalKeyset.unit !== opts.unit ||
      opts.conditionalKeyset.canonicalMintUrl !== url)
  ) {
    throw new Error("counter recovery conditional selection is invalid");
  }
  const discoveryUnit = defaultCollateralUnit(requestedBaseAsset ?? DEFAULT_MARKET_BASE_ASSET);
  const discoveryWallet = (await store.getWalletForUnit(url, discoveryUnit)) as CashuWallet;
  const seed = toSeed(store.mnemonic.trim().split(/\s+/));
  // Use the wallet's freshly-loaded keysets via the underlying mint, not the
  // possibly-stale `store.mints[].keysets`. After mint key rotation the
  // store can be days behind; the duplicate-error path needs to scan
  // whatever keyset the wallet is actually trying to mint against right now.
  const fresh = await discoveryWallet.mint.getKeySets().catch(() => null);
  requireCapturedProfile();
  const discoveredKeysets: RecoverableMintKeyset[] =
    fresh?.keysets ?? store.mints.find((m) => m.url === url)?.keysets ?? [];
  if (
    opts.keysetId !== undefined &&
    opts.conditionalKeyset === undefined &&
    !discoveredKeysets.some(
      (keyset) => keyset.id === opts.keysetId && keysetCashuUnit(keyset) === opts.unit,
    )
  ) {
    return { scannedKeysets: [], complete: false };
  }
  if (
    opts.conditionalKeyset !== undefined &&
    discoveredKeysets.some((keyset) => keyset.id === opts.conditionalKeyset?.id)
  ) {
    return { scannedKeysets: [], complete: false };
  }
  const keysets: RecoverableMintKeyset[] =
    opts.conditionalKeyset === undefined
      ? discoveredKeysets
      : [
          ...discoveredKeysets,
          { id: opts.conditionalKeyset.id, unit: opts.conditionalKeyset.unit },
        ];
  const units = Array.from(
    new Set(
      keysets
        .map(keysetCashuUnit)
        .filter(
          (unit): unit is "msat" =>
            unit === "msat" &&
            (requestedBaseAsset === null ||
              COLLATERAL_UNIT_REGISTRY[unit].baseAsset === requestedBaseAsset) &&
            (opts.unit === undefined || unit === opts.unit),
        ),
    ),
  );
  const scanned: string[] = [];
  const pendingKeysets: string[] = [];
  const continuedKeysets: string[] = [];
  const postponedKeysets: string[] = [];
  // A scan that stopped at its counter budget did not finish its keyset.
  let budgetStopped = false;
  // A deferral scan can start below counters that an operation of this
  // browser reserved. It must not admit that operation's outputs first.
  const deferralScan = opts.force === true && opts.startCounter !== undefined;
  let failed = !(
    fresh !== null ||
    discoveredKeysets.length > 0 ||
    opts.conditionalKeyset !== undefined
  );
  const condition =
    opts.conditionalKeyset === undefined
      ? null
      : {
          conditionId: opts.conditionalKeyset.conditionId,
          outcomeCollection: opts.conditionalKeyset.outcomeCollection,
        };
  for (const unit of units) {
    const wallet =
      unit === discoveryUnit
        ? discoveryWallet
        : ((await store.getWalletForUnit(url, unit)) as CashuWallet);
    for (const keyset of keysets.filter(
      (keyset) =>
        keysetCashuUnit(keyset) === unit &&
        (opts.keysetId === undefined || keyset.id === opts.keysetId),
    )) {
      try {
        if (opts.conditionalKeyset !== undefined) {
          registerCounterRecoveryConditionalKeyset(wallet, opts.conditionalKeyset);
        }
        const recoveredBefore = await isWalletCounterRecoveryComplete({
          scopeId,
          mintUrl: url,
          unit,
          keysetId: keyset.id,
          isCurrentProfile: () => activeBrowserWalletScopeId() === scopeId,
        });
        if (!opts.force && recoveredBefore) continue;
        // An earlier scan that covered every lower counter recorded a marker:
        // at the counter of a PENDING proof, or where the scan stopped at its
        // counter budget. The next scan starts there, after the marker's backoff.
        const deferral = await readCounterRecoveryDeferral(scopeId, url, keyset.id);
        const pendingFrom =
          deferral?.waitReason === "pending-proof" || deferral?.waitReason === "scan-budget"
            ? deferral.pendingFromCounter
            : null;
        let scanFrom = startCounter;
        const resumes = !opts.force && opts.startCounter === undefined && pendingFrom !== null;
        // A continuation at its cap waits for Retry. A scan that would resume
        // it sends no mint request.
        const capped =
          isSeedRestoreScanCapped(deferral) &&
          (resumes || (opts.startCounter !== undefined && opts.startCounter >= pendingFrom!));
        if (capped || (resumes && deferral!.nextAttemptAtMs > Date.now())) {
          pendingKeysets.push(keyset.id);
          if (deferral!.waitReason === "scan-budget") continuedKeysets.push(keyset.id);
          continue;
        }
        if (resumes) scanFrom = pendingFrom!;
        // Only a scan that covers every lower counter can complete the keyset.
        const coversLowerCounters =
          scanFrom === 0 || recoveredBefore || (pendingFrom !== null && scanFrom <= pendingFrom);
        // One pass asks about at most the SDK counter budget. A mint that
        // signs every queried output cannot hold the pass without end.
        await wallet.ensureOperableKeysets([keyset.id]);
        const scan = await scanSeedCountersForAdmission({
          restore: (outputs) => wallet.mint.restore({ outputs }),
          seed,
          keyset: wallet.getKeyset(keyset.id),
          startCounter: scanFrom,
        });
        const proofs = [...scan.proofs];
        const lastCounterWithSignature = scan.lastCounterWithSignature ?? undefined;
        // A scan that does not cover the lower counters keeps no continuation.
        // The keyset stays incomplete, so a later full scan covers them.
        const continueFrom =
          scan.stop === "counter-budget" && coversLowerCounters ? scan.nextCounter : null;
        // A PENDING proof that an earlier covering scan passed, below this scan,
        // keeps the keyset incomplete until a later scan checks it again.
        const passedPending = deferral === undefined ? null : deferral.pendingProofCounter;
        const pendingBelow = passedPending !== null && passedPending < scanFrom;
        requireCapturedProfile();
        requireValidCounterRecoveryResult(lastCounterWithSignature);
        // A keyset that an unfinished seed restore still owns, regular or
        // conditional (an order readiness scan), gets the restore cursor rule
        // (ADR-051): another browser's reserved counters after the last
        // signed output stay unused.
        const restoreOwned =
          scanFrom === 0 && (await seedRestoreOwnsKeyset(scopeId, url, keyset.id));
        const next =
          lastCounterWithSignature === undefined
            ? 0
            : restoreOwned
              ? nextSeedCounterAfterLastSigned(lastCounterWithSignature)
              : lastCounterWithSignature + 1;
        // CRITICAL: the scan returns ALL deterministic proofs the mint
        // ever signed for this seed, including SPENT ones. Persisting spent
        // proofs would inflate the displayed balance and cause spent-token
        // errors on the next spend. Filter via `groupProofsByState` and keep
        // only UNSPENT. PENDING is also excluded — those are mid-flight on
        // another device and will resolve to SPENT or UNSPENT later. A
        // PENDING proof keeps the keyset recovery incomplete, so a later pass
        // admits it if it becomes UNSPENT (ADR-033).
        validateRecoveredProofs(wallet, url, unit, keyset.id, proofs);
        const groups =
          proofs.length === 0
            ? { unspent: [], pending: [], spent: [] }
            : await wallet.groupProofsByState(proofs);
        const unspentSecrets =
          proofs.length === 0
            ? new Set<string>()
            : requireExactCounterRecoveryProofStates(proofs, groups);
        const proofPending = groups.pending.length > 0;
        const safe = proofs.filter((proof) => unspentSecrets.has(proof.secret));
        requireCapturedProfile();
        const stored: StoredProof[] = safe.map((proof) => {
          const recoveredProof: StoredProof = {
            ...proof,
            mintUrl: url,
            baseAsset: COLLATERAL_UNIT_REGISTRY[unit].baseAsset,
            unit,
          };
          const asset = counterRecoveryProofAsset(wallet, keyset.id);
          return {
            ...recoveredProof,
            ...(asset.kind === "conditional"
              ? {
                  conditionId: asset.conditionId,
                  outcomeCollection: asset.outcomeCollection,
                }
              : {}),
          };
        });
        const locators =
          stored.length === 0
            ? new Map<string, DurableWalletProofDerivationLocator>()
            : locateRecoveredProofs(
                seed,
                keyset.id,
                stored,
                lastCounterWithSignature ?? -1,
                scanFrom,
              );
        const lowestPendingCounter = proofPending
          ? Math.min(
              ...[
                ...locateRecoveredProofs(
                  seed,
                  keyset.id,
                  groups.pending,
                  lastCounterWithSignature ?? -1,
                  scanFrom,
                ).values(),
              ].map(nut13Counter),
            )
          : null;
        const persistRecoveredKeyset = () =>
          persistCounterRecoveryWindow({
            scopeId,
            mintUrl: url,
            unit,
            keysetId: keyset.id,
            wallet,
            seed,
            stored,
            locators,
            restoredNext: next,
            recovery:
              coversLowerCounters && !proofPending && !pendingBelow && scan.stop === "gap-limit"
                ? "complete"
                : "incomplete",
            conditional:
              condition === null || keyset.id !== opts.conditionalKeyset?.id ? null : condition,
            refuseWhileCustodyWork: deferralScan,
            custodyOwner: opts.profileLockHeld === true ? (opts.custodyOwner ?? null) : null,
            requireCapturedProfile,
          });
        if (opts.profileLockHeld === true) {
          await persistRecoveredKeyset();
        } else {
          await withWalletProfileLock(scopeId, persistRecoveredKeyset);
        }
        // The scan admitted the deferred outputs from `scanFrom`. A PENDING
        // proof keeps a marker at its counter and backs off (ADR-033). A
        // budget stop keeps a marker where the scan stopped. The marker is a
        // record that only saves mint work: without it, the incomplete keyset
        // scans again from counter 0.
        await settleSeedRestoreDeferral({
          scopeId,
          mintUrl: url,
          keysetId: keyset.id,
          scannedFrom: scanFrom,
          pendingFrom: lowestPendingCounter,
          continueFrom,
          condition,
          nowMs: Date.now(),
        }).catch(() => undefined);
        scanned.push(keyset.id);
        budgetStopped ||= scan.stop === "counter-budget";
        // A continuation goes on above a PENDING proof; the proof waits beside it.
        if (proofPending || pendingBelow || continueFrom !== null) pendingKeysets.push(keyset.id);
        if (continueFrom !== null) continuedKeysets.push(keyset.id);
      } catch (error) {
        if (error instanceof CounterRecoveryPostponedError) {
          postponedKeysets.push(keyset.id);
          continue;
        }
        // Best-effort: retry a failed keyset scan on the next startup.
        failed = true;
      }
    }
  }
  return {
    scannedKeysets: scanned,
    complete:
      !failed && !budgetStopped && pendingKeysets.length === 0 && postponedKeysets.length === 0,
    failed,
    ...(pendingKeysets.length === 0 ? {} : { pendingKeysets }),
    ...(continuedKeysets.length === 0 ? {} : { continuedKeysets }),
    ...(postponedKeysets.length === 0 ? {} : { postponedKeysets }),
  };
}

/**
 * Admit recovered proofs and move the counter of one keyset in one wallet
 * transaction. The caller holds the wallet profile lock. An existing proof
 * row must match the recovered proof exactly, so a repeated window admits
 * nothing twice.
 */
async function persistCounterRecoveryWindow(input: {
  readonly scopeId: string;
  readonly mintUrl: string;
  readonly unit: CashuProofUnit;
  readonly keysetId: string;
  readonly wallet: CashuWallet;
  readonly seed: Uint8Array;
  readonly stored: readonly StoredProof[];
  readonly locators: ReadonlyMap<string, DurableWalletProofDerivationLocator>;
  readonly restoredNext: number;
  readonly recovery: "complete" | "incomplete";
  readonly conditional: { readonly conditionId: string; readonly outcomeCollection: string } | null;
  /** A scan below the cursor must not admit the outputs of an operation in flight. */
  readonly refuseWhileCustodyWork: boolean;
  readonly custodyOwner: DurableCustodyOwnerAuthorization | null;
  readonly requireCapturedProfile: () => void;
}): Promise<void> {
  const { scopeId, mintUrl: url, unit, wallet } = input;
  input.requireCapturedProfile();
  await db.transaction("rw", db.tables, async () => {
    input.requireCapturedProfile();
    // Check again in the admission transaction: an operation can start
    // after the caller's check and while this scan runs.
    if (
      // An open share owns its signed outputs until the user retries the payment.
      (input.stored.length > 0 && (await hasOpenFunderShare(scopeId, url, input.locators))) ||
      (input.refuseWhileCustodyWork &&
        (await browserCustodyWorkTouchesKeyset(scopeId, input.keysetId)))
    ) {
      throw new CounterRecoveryPostponedError();
    }
    const cacheSafe: StoredProof[] = [];
    for (
      let pageStart = 0;
      pageStart < input.stored.length;
      pageStart += DURABLE_CUSTODY_PROOF_IMPORT_PAGE_PROOF_LIMIT_MAX
    ) {
      const page = input.stored.slice(
        pageStart,
        pageStart + DURABLE_CUSTODY_PROOF_IMPORT_PAGE_PROOF_LIMIT_MAX,
      );
      const proofIds = page.map((proof) => recoveryProofId(scopeId, url, unit, proof));
      const keys = proofIds.map((proofId) => [scopeId, proofId] as [string, string]);
      const existingRows = await db.custodyProofs.bulkGet(keys);
      const backupAuthorities = await db.custodyProofBackupAuthorities.bulkGet(keys);
      const freshPage: StoredProof[] = [];
      const freshLocators = new Map<string, DurableWalletProofDerivationLocator>();
      for (const [index, proof] of page.entries()) {
        const locator = input.locators.get(proof.secret);
        if (locator === undefined) {
          throw new Error("counter recovery proof locator is missing");
        }
        const proofId = proofIds[index]!;
        const existingRow = existingRows[index];
        const backupAuthority = requireBrowserLiveProofBackupAuthorityTableRow(
          backupAuthorities[index],
          [scopeId, proofId],
        );
        if (existingRow === undefined) {
          if (backupAuthority !== undefined) {
            throw new Error("counter recovery canonical backup authority is orphaned");
          }
          freshPage.push(proof);
          freshLocators.set(proof.secret, locator);
          cacheSafe.push(proof);
          continue;
        }
        let canonicalRow: BrowserCustodyProofRow;
        try {
          canonicalRow = decodeBrowserCustodyProofRow(existingRow);
        } catch {
          throw new Error("counter recovery canonical proof row is invalid");
        }
        requireMatchingCounterRecoveryProof(
          canonicalRow,
          expectedCounterRecoveryProofRow(scopeId, url, unit, wallet, proof),
        );
        requireMatchingCounterRecoveryBackupAuthority(canonicalRow, backupAuthority, locator);
      }
      if (freshPage.length > 0) {
        await admitBrowserReceivedProofsWithHeldProfileLock({
          seed: input.seed,
          sourceOperationId: counterRecoverySourceOperationId(
            scopeId,
            url,
            unit,
            input.keysetId,
            freshPage,
          ),
          mintUrl: url,
          unit,
          wallet,
          proofs: freshPage,
          derivationAuthority: null,
          proofLocators: freshLocators,
          database: db,
          ...(input.custodyOwner ? { custodyOwner: input.custodyOwner } : {}),
        });
      }
    }
    await restoreProofsAndAdvanceCounter({
      proofs: cacheSafe,
      scopeId,
      mintUrl: url,
      unit,
      keysetId: input.keysetId,
      restoredNext: input.restoredNext,
      recovery: input.recovery,
      ...(input.conditional === null ? {} : { conditional: { ...input.conditional } }),
      isCurrentProfile: () => activeBrowserWalletScopeId() === scopeId,
    });
    input.requireCapturedProfile();
  });
}

/** The keyset of one recovery index restore window. The SDK scan verified it with the mint keys. */
export type BrowserRecoveryIndexWindowKeyset =
  | { readonly kind: "regular"; readonly id: string }
  | { readonly kind: "conditional"; readonly authority: ConditionalKeysetSeedRecoveryAuthority };

/**
 * Admit the verified UNSPENT proofs of one recovery index restore window and
 * move the NUT-13 cursor to at least `next` (ADR-051 "Restore", ADR-039
 * "Restore order"). The SDK scan checked the keyset, each DLEQ, and NUT-07.
 * `recovery: "complete"` marks the counter association complete. The local
 * cursor never moves back.
 */
export async function admitBrowserRecoveryIndexWindow(input: {
  readonly scopeId: string;
  /** The 64-byte BIP-39 seed of the scope. */
  readonly seed: Uint8Array;
  readonly mintUrl: string;
  readonly keyset: BrowserRecoveryIndexWindowKeyset;
  readonly proofs: readonly Proof[];
  /** The NUT-13 counter of each proof, in the order of the proofs. */
  readonly counters: readonly number[];
  readonly next: number;
  readonly recovery: "complete" | "incomplete";
}): Promise<void> {
  const url = normalizeUrl(input.mintUrl);
  const { scopeId, seed } = input;
  const requireCapturedProfile = () => {
    if (activeBrowserWalletScopeId() !== scopeId) {
      throw new Error("The wallet profile changed during the seed restore.");
    }
  };
  if (input.proofs.length !== input.counters.length) {
    throw new Error("seed restore window counters are invalid");
  }
  requireCounter(input.next);
  const unit = "msat" as const;
  const wallet = (await useWalletStore.getState().getWalletForUnit(url, unit)) as CashuWallet;
  const keysetId = input.keyset.kind === "regular" ? input.keyset.id : input.keyset.authority.id;
  let conditional: { conditionId: string; outcomeCollection: string } | null = null;
  if (input.keyset.kind === "conditional") {
    const { authority } = input.keyset;
    if (authority.unit !== unit) throw new Error("seed restore keyset unit is invalid");
    registerCounterRecoveryConditionalKeyset(wallet, {
      canonicalMintUrl: url,
      id: authority.id,
      unit,
      keys: { ...authority.keys },
      inputFeePpk: authority.inputFeePpk,
      finalExpiry: authority.finalExpiry,
      active: authority.active,
      conditionId: authority.conditionId,
      outcomeCollection: authority.outcomeCollection,
      outcomeCollectionId: authority.outcomeCollectionId,
      registeredAt: authority.registeredAt,
    });
    conditional = {
      conditionId: authority.conditionId.toLowerCase(),
      outcomeCollection: authority.outcomeCollection,
    };
  }
  await wallet.ensureOperableKeysets([keysetId]);
  requireCapturedProfile();
  validateRecoveredProofs(wallet, url, unit, keysetId, input.proofs);
  const asset = counterRecoveryProofAsset(wallet, keysetId);
  const stored: StoredProof[] = input.proofs.map((proof) => ({
    ...proof,
    mintUrl: url,
    baseAsset: COLLATERAL_UNIT_REGISTRY[unit].baseAsset,
    unit,
    ...(asset.kind === "conditional"
      ? { conditionId: asset.conditionId, outcomeCollection: asset.outcomeCollection }
      : {}),
  }));
  const locators = new Map<string, DurableWalletProofDerivationLocator>();
  for (const [index, proof] of stored.entries()) {
    const counter = input.counters[index]!;
    requireCounter(counter);
    // The lineage check proves that the proof secret is the NUT-13 secret of its counter.
    const lineage = locateSeedDerivedProofLineage({
      seed,
      keysetId,
      counterStart: counter,
      counterCount: 1,
      proofs: [{ id: keysetId, secret: proof.secret }],
    });
    const located = lineage[0];
    if (located === undefined) throw new Error("seed restore proof is outside its counter");
    const { secret: _secret, ...locator } = located;
    locators.set(proof.secret, locator);
  }
  await withWalletProfileLock(scopeId, () =>
    persistCounterRecoveryWindow({
      scopeId,
      mintUrl: url,
      unit,
      keysetId,
      wallet,
      seed,
      stored,
      locators,
      restoredNext: input.next,
      recovery: input.recovery,
      conditional,
      // A scan from counter 0 must not admit the outputs of an operation of
      // this browser before the operation records them.
      refuseWhileCustodyWork: true,
      custodyOwner: null,
      requireCapturedProfile,
    }),
  );
}

/** Whether an unfinished seed restore still plans to scan this keyset. A read failure means no. */
async function seedRestoreOwnsKeyset(
  scopeId: string,
  mintUrl: string,
  keysetId: string,
): Promise<boolean> {
  try {
    const row = await seedRestoreDatabase(scopeId).keysets.get([scopeId, mintUrl, keysetId]);
    return row?.state === "queued";
  } catch {
    return false;
  }
}

/**
 * Reads the deferral marker of one keyset. The seed restore record is a
 * separate database. When it cannot be read, the scan starts at counter 0,
 * which covers the marker.
 */
async function readCounterRecoveryDeferral(scopeId: string, mintUrl: string, keysetId: string) {
  try {
    const row = await seedRestoreDatabase(scopeId).resync.get([scopeId, mintUrl, keysetId]);
    return row === undefined ? undefined : readSeedRestoreResyncRow(row);
  } catch {
    return undefined;
  }
}

function nut13Counter(locator: DurableWalletProofDerivationLocator): number {
  if (locator.kind !== "nut13") throw new Error("counter recovery locator is not NUT-13");
  return locator.counter;
}

/** Encode proofs as a cashuV4 token string ready to share. */
export function encodeToken(proofs: Proof[], mintUrl?: string, unit?: CashuProofUnit): string {
  const token: Token = { mint: mintUrl ?? _mintUrl, proofs, unit };
  return getEncodedTokenV4(token);
}

/** Decode a cashu token string into proofs.
 *  Fetches mint keyset IDs to expand v1 short keyset IDs when needed.
 *  Searches ALL configured mints' keysets (not just active) for cross-mint tokens. */
export async function decodeToken(tokenStr: string): Promise<Token> {
  // First try without keysets (works for v0 keyset IDs and full-length IDs)
  try {
    return getDecodedToken(tokenStr, []);
  } catch {
    // v1 short keyset IDs need expansion — try all configured mints' stored keysets first
    const store = useWalletStore.getState();
    const allStoredKeysetIds = store.mints.flatMap((m) => m.keysets ?? []).map((k) => k.id);

    if (allStoredKeysetIds.length > 0) {
      try {
        return getDecodedToken(tokenStr, allStoredKeysetIds);
      } catch {
        // Fall through to fetch from active mint
      }
    }

    // P8 fix: a v4 cashuB token from an unconfigured mint (e.g. a testnut
    // token pasted from cashu.me) lands here. The active-mint fallback below
    // would fetch the WRONG keysets and throw "Couldn't map short keyset ID".
    // Pre-extract the mint URL from the v4 CBOR payload so we can fetch
    // keysets from the issuing mint.
    const mintFromToken = extractMintUrlFromV4Token(tokenStr);
    const mintUrl = mintFromToken ?? store.activeMintUrl ?? _mintUrl;
    const mint = new CashuMint(mintUrl);
    const { keysets } = await mint.getKeySets();
    const keysetIds = keysets.map((k) => k.id);
    return getDecodedToken(tokenStr, keysetIds);
  }
}

/**
 * Extract the mint URL from a v4 cashuB token's CBOR payload without needing
 * keyset knowledge. Used as a pre-decode step so that a token issued by an
 * unconfigured mint (e.g. testnut.cashu.space pasted from cashu.me) can have
 * its keysets fetched directly rather than against the user's active mint —
 * which would otherwise throw "Couldn't map short keyset ID" and break the
 * receive flow. Returns null if the token isn't v4 or the parse fails.
 */
export function extractMintUrlFromV4Token(tokenStr: string): string | null {
  if (!tokenStr.startsWith("cashuB")) return null;
  try {
    const b64 = tokenStr.slice(6).replaceAll("-", "+").replaceAll("_", "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const bin = atob(padded);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return walkCborForMintUrl(bytes);
  } catch {
    return null;
  }
}

// Minimal CBOR walker: read the top-level map and return the value of the
// "m" key (the v4 cashu mint-url field). Supports the small subset of CBOR
// that cashu v4 emits — see NUT-00 §3.2. CBOR major types per RFC 8949 §3.1:
// 0=uint, 1=neg-int, 2=bytes, 3=text, 4=array, 5=map, 6=tag, 7=simple/float.
// Additional info 24/25/26 means the length follows in 1/2/4 bytes.
function walkCborForMintUrl(b: Uint8Array): string | null {
  if ((b[0] & 0xe0) !== 0xa0) return null; // top-level must be a map
  const [n, start] = readLen(b, 0);
  let i = start;
  for (let e = 0; e < n; e++) {
    const [key, j] = readString(b, i);
    if (key === "m") return readString(b, j)[0];
    i = skipValue(b, j);
  }
  return null;
}

function readLen(b: Uint8Array, i: number): [number, number] {
  const ai = b[i] & 0x1f;
  if (ai < 24) return [ai, i + 1];
  if (ai === 24) return [b[i + 1], i + 2];
  if (ai === 25) return [(b[i + 1] << 8) | b[i + 2], i + 3];
  if (ai === 26)
    return [((b[i + 1] << 24) | (b[i + 2] << 16) | (b[i + 3] << 8) | b[i + 4]) >>> 0, i + 5];
  throw new Error("CBOR len > uint32");
}

function readString(b: Uint8Array, i: number): [string, number] {
  const major = b[i] >> 5;
  if (major !== 3 && major !== 2) throw new Error("CBOR not string");
  const [len, j] = readLen(b, i);
  return [new TextDecoder().decode(b.slice(j, j + len)), j + len];
}

function skipValue(b: Uint8Array, i: number): number {
  const major = b[i] >> 5;
  if (major === 0 || major === 1 || major === 7) return readLen(b, i)[1];
  if (major === 2 || major === 3) {
    const [len, j] = readLen(b, i);
    return j + len;
  }
  if (major === 4) {
    const [n, j] = readLen(b, i);
    let p = j;
    for (let k = 0; k < n; k++) p = skipValue(b, p);
    return p;
  }
  if (major === 5) {
    const [n, j] = readLen(b, i);
    let p = j;
    for (let k = 0; k < n; k++) {
      p = skipValue(b, p);
      p = skipValue(b, p);
    }
    return p;
  }
  if (major === 6) return skipValue(b, readLen(b, i)[1]);
  throw new Error("CBOR major " + major);
}

/** Receive one validated conditional bearer through its matching durable path. */
export function receiveAndStoreTokenRecoverably(
  tokenStr: string,
  mintUrl: string,
  baseAsset: MarketBaseAsset | string | null,
  unitValue: CashuProofUnit | string,
  importContext: "ctf-position-msat",
  persistenceContext: ReturnType<typeof captureBrowserMintPersistenceContext> | undefined,
  validatedImport: ValidatedTokenImport,
): Promise<StoredProof[]>;
/** Receive regular product-wallet tokens without changing their decode path. */
export function receiveAndStoreTokenRecoverably(
  tokenStr: string,
  mintUrl: string,
  baseAsset: MarketBaseAsset | string | null,
  unitValue: CashuProofUnit | string,
  importContext: Exclude<TokenImportContext, "ctf-position-msat">,
  persistenceContext?: ReturnType<typeof captureBrowserMintPersistenceContext>,
): Promise<StoredProof[]>;
export async function receiveAndStoreTokenRecoverably(
  tokenStr: string,
  mintUrl: string,
  baseAsset: MarketBaseAsset | string | null,
  unitValue: CashuProofUnit | string,
  importContext: TokenImportContext,
  persistenceContext?: ReturnType<typeof captureBrowserMintPersistenceContext>,
  validatedImport?: ValidatedTokenImport,
): Promise<StoredProof[]> {
  const unit = requireCashuProofUnit(unitValue);
  if (unit !== "msat") {
    throw new Error("Product wallet receive requires msat tokens");
  }
  const normalizedMintUrl = normalizeUrl(mintUrl);
  normalizeMarketBaseAsset(baseAsset);
  const context = persistenceContext ?? captureBrowserMintPersistenceContext();
  if (importContext !== "ctf-position-msat" && importContext !== "ctf-collateral-msat") {
    throw new Error("Cashu token import context does not match its unit");
  }
  const wallet = (await getWalletForMnemonicUnit(
    normalizedMintUrl,
    unit,
    context.mnemonic,
  )) as import("@/lib/browserDurableWalletReceive").BrowserDurableWalletReceiveWallet;
  context.requireCapturedProfile();
  if (importContext === "ctf-position-msat") {
    if (validatedImport === undefined) {
      throw new Error("Conditional Cashu receive requires validated keyset resolution");
    }
    const conditionalInputProofs = decodeValidatedConditionalInputProofs({
      validatedImport,
      tokenStr,
      mintUrl: normalizedMintUrl,
      unit,
    });
    context.requireCapturedProfile();
    const proofs = await receiveBrowserDurableWalletToken({
      token: tokenStr,
      mintUrl: normalizedMintUrl,
      unit,
      asset: "conditional",
      conditionalInputProofs,
      ensureConditionalCounterReady: async (authority, owner) => {
        const keyset: CtfRangeConditionalMintKeyset = {
          canonicalMintUrl: authority.normalizedMint,
          id: authority.keysetId,
          unit: "msat",
          keys: { ...authority.denominationPublicKeys },
          inputFeePpk: authority.inputFeePpk,
          finalExpiry: authority.finalExpiryUnixSeconds,
          active: true,
          conditionId: authority.conditionId,
          outcomeCollection: authority.outcomeCollection,
          outcomeCollectionId: authority.outcomeCollectionId,
          registeredAt: authority.registeredAtUnixSeconds,
        };
        await ensureWalletKeysetCounterReady({
          scopeId: context.scopeId,
          mintUrl: normalizedMintUrl,
          unit: "msat",
          keyset,
          conditionalAsset: {
            conditionId: authority.conditionId,
            outcomeCollection: authority.outcomeCollection,
          },
          profileLockHeld: true,
          custodyOwner: owner,
        });
      },
      wallet,
      context,
    });
    context.requireCapturedProfile();
    const stored = proofs.map((proof) =>
      conditionalStoredProof(wallet as CashuWallet, proof, normalizedMintUrl),
    );
    await addProofsIfMissing(stored, context.database);
    context.requireCapturedProfile();
    return stored;
  }
  const proofs = await receiveBrowserDurableWalletToken({
    token: tokenStr,
    mintUrl: normalizedMintUrl,
    unit,
    wallet,
    context,
  });
  context.requireCapturedProfile();
  const stored = proofs.map((proof) => ({
    ...proof,
    mintUrl: normalizedMintUrl,
    baseAsset: "sat" as const,
    unit,
  }));
  await addProofsIfMissing(stored, context.database);
  context.requireCapturedProfile();
  return stored;
}

function decodeValidatedConditionalInputProofs(input: {
  validatedImport: ValidatedTokenImport;
  tokenStr: string;
  mintUrl: string;
  unit: CashuProofUnit;
}): Proof[] {
  const { validatedImport, tokenStr, mintUrl, unit } = input;
  if (
    validatedImport.encodedToken !== tokenStr ||
    validatedImport.context !== "ctf-position-msat" ||
    validatedImport.unit !== unit ||
    validatedImport.canonicalMintUrls.length !== 1 ||
    validatedImport.canonicalMintUrls[0] !== mintUrl
  ) {
    throw new Error("Conditional Cashu token authority does not match the validated import");
  }

  const decoded = decodeTokenImportLocally(validatedImport.encodedToken);
  if (
    normalizeUrl(decoded.mint) !== mintUrl ||
    decoded.unit !== unit ||
    decoded.proofs.length === 0 ||
    decoded.proofs.length !== validatedImport.proofs.length
  ) {
    throw new Error("Conditional Cashu token authority does not match the validated import");
  }

  return decoded.proofs.map((proof, proofIndex) => {
    const resolution = validatedImport.proofs[proofIndex];
    if (
      resolution === undefined ||
      resolution.tokenIndex !== 0 ||
      resolution.proofIndex !== proofIndex ||
      resolution.canonicalMintUrl !== mintUrl ||
      resolution.encodedKeysetId !== proof.id ||
      resolution.activity !== "active" ||
      resolution.source !== "conditional"
    ) {
      throw new Error("Conditional Cashu token proof does not match its validated keyset");
    }
    return { ...proof, id: resolution.resolvedKeysetId };
  });
}

function conditionalStoredProof(wallet: CashuWallet, proof: Proof, mintUrl: string): StoredProof {
  assertCanonicalNut02V2KeysetId(proof.id, "Conditional Cashu token keyset id");
  const conditional = wallet.getKeyset(proof.id).conditional;
  if (!conditional) throw new Error("Conditional Cashu token keyset is not conditional");
  return {
    ...proof,
    mintUrl,
    baseAsset: "sat",
    unit: "msat",
    conditionId: conditional.conditionId,
    outcomeCollection: conditional.outcomeCollection,
    marketId: `${conditional.conditionId}-${conditional.outcomeCollection}`,
  };
}

/** Recover persisted ordinary receives and repair the non-authoritative GUI cache. */
export async function recoverPendingTokenReceives(input: {
  readonly repairCurrentInventory: boolean;
  readonly afterOperationId: string | null;
}): Promise<{ pending: number; lastAttemptedOperationId: string | null }> {
  let context: ReturnType<typeof captureBrowserMintPersistenceContext>;
  try {
    context = captureBrowserMintPersistenceContext();
  } catch {
    return { pending: 0, lastAttemptedOperationId: null };
  }
  const recovered = await recoverBrowserDurableWalletReceives({
    context,
    afterOperationId: input.afterOperationId,
    walletForMint: async (mintUrl, unit) =>
      (await getWalletForMnemonicUnit(
        mintUrl,
        unit,
        context.mnemonic,
      )) as import("@/lib/browserDurableWalletReceive").BrowserDurableWalletReceiveWallet,
  });
  context.requireCapturedProfile();
  await repairMissingLegacyProofs(
    recovered.repaired,
    context.database,
    context.requireCapturedProfile,
  );
  if (input.repairCurrentInventory) {
    for (const selectability of ["selectable", "locked"] as const) {
      let cursor: string | null = null;
      do {
        const page = await readBrowserCurrentCustodyProofPage({
          context,
          selectability,
          cursor,
        });
        await repairMissingLegacyProofs(
          page.proofs,
          context.database,
          context.requireCapturedProfile,
        );
        cursor = page.nextCursor;
      } while (cursor !== null);
    }
  }
  context.requireCapturedProfile();
  return {
    pending: recovered.pending,
    lastAttemptedOperationId: recovered.lastAttemptedOperationId,
  };
}

async function repairMissingLegacyProofs(
  proofs: readonly StoredProof[],
  database: BitcasterDB,
  requireCurrentProfile: () => void,
): Promise<void> {
  if (proofs.length === 0) return;
  requireCurrentProfile();
  await addProofsIfMissing(proofs, database);
  requireCurrentProfile();
}

export type BrowserMeltQuote = MeltQuoteResponse & { inputFeeMsat: number };

/** Create a melt quote for a Lightning invoice. */
export async function createMeltQuote(
  invoice: string,
  mintUrl?: string,
): Promise<BrowserMeltQuote> {
  const context = captureBrowserMintPersistenceContext();
  const normalizedMintUrl = normalizeUrl(mintUrl ?? context.activeMintUrl);
  const wallet = await getWalletForMnemonicUnit(normalizedMintUrl, "msat", context.mnemonic);
  context.requireCapturedProfile();
  return withWalletProfileLock(context.scopeId, async () => {
    context.requireCapturedProfile();
    const quote = await wallet.createMeltQuote(invoice);
    const proofs = await getBoundedCanonicalRegularProofs(
      normalizedMintUrl,
      { scopeId: context.scopeId, unit: "msat" },
      context.database,
    );
    await wallet.ensureOperableKeysets(proofs.map((p) => p.id));
    context.requireCapturedProfile();
    const selection = selectMeltInputs(wallet, proofs, quote.amount, quote.fee_reserve);
    if (!selection) throw new WalletUserError("wallet.withdrawalBalanceInsufficient");
    return { ...quote, inputFeeMsat: selection.inputFeeMsat };
  });
}

/** Melt proofs to pay a Lightning invoice. */
export async function meltProofs(
  quote: BrowserMeltQuote,
  mintUrl?: string,
  options: { readonly onPending?: () => void } = {},
): Promise<BrowserDurableWalletMeltResult> {
  const context = captureBrowserMintPersistenceContext();
  const normalizedMintUrl = normalizeUrl(mintUrl ?? context.activeMintUrl);
  const wallet = await getWalletForMnemonicUnit(normalizedMintUrl, "msat", context.mnemonic);
  const proofs = await getBoundedCanonicalRegularProofs(
    normalizedMintUrl,
    { scopeId: context.scopeId, unit: "msat" },
    context.database,
  );
  context.requireCapturedProfile();
  const response = await meltBrowserDurableWallet({
    shownInputFeeMsat: quote.inputFeeMsat,
    quote,
    mintUrl: normalizedMintUrl,
    proofs,
    wallet: wallet as import("@/lib/browserDurableWalletMelt").BrowserDurableWalletMeltWallet,
    context,
    ...(options.onPending === undefined ? {} : { onPending: options.onPending }),
  });
  context.requireCapturedProfile();
  return response;
}

/** Check the status of a mint quote. */
export async function checkMintQuote(
  quoteId: string,
  mintUrl: string | undefined,
  baseAsset: MarketBaseAsset,
): Promise<PartialMintQuoteResponse> {
  const wallet = await getWallet(mintUrl, baseAsset);
  return wallet.checkMintQuote(quoteId);
}

/**
 * Discriminated terminal result of `waitForMintQuotePaid`.
 *
 * - `PAID`    — the mint reported the bolt11 paid; caller should mint proofs.
 * - `EXPIRED` — the bolt11's `expiry` (unix-seconds) has passed; the quote is
 *               unrecoverable and the caller MUST request a new one.
 * - `ERROR`   — terminal poll failure (e.g. mint returned a non-recoverable
 *               error, or `ISSUED` arrived before we minted — see below).
 *
 * `ISSUED` from the mint is treated as terminal `ERROR`: it means the proofs
 * for this quote were already minted by some other client/session, and the
 * mint will refuse to issue them again. There is no recovery from inside this
 * helper — the caller surfaces the error and the user re-requests.
 */
export type MintQuoteWaitResult =
  | { status: "PAID"; quote: PartialMintQuoteResponse }
  | { status: "EXPIRED"; quote?: PartialMintQuoteResponse }
  | { status: "ERROR"; error: Error; quote?: PartialMintQuoteResponse };

export interface WaitForMintQuoteOptions {
  /** Bolt11 expiry as unix-seconds. Defaults to the quote's own `expiry`. */
  expiresAtSec?: number;
  /**
   * Delay between NUT-04 checks after the first check, which runs at once.
   * A function is read again before each later check. Default 2s — short
   * enough to mask <3s fakewallet latency.
   */
  pollIntervalMs?: number | (() => number);
  /**
   * Returns false when NUT-04 checks pause while an acknowledged NUT-17
   * subscription watches the quote. Checks resume after a WebSocket error.
   * The first check and the final check at expiry always run. Default: true.
   */
  pollWhileSubscribed?: () => boolean;
  /**
   * Receives the polling controls. `resume` restarts paused checks, for
   * example when an invoice becomes visible. `checkNow` runs one check at
   * once, also while an acknowledged subscription pauses checks.
   */
  bindPollingControls?: (controls: { resume: () => void; checkNow: () => void }) => void;
  /** Fired on each non-terminal poll error so the UI can surface diagnostics
   *  without tearing the wait down. */
  onTransientError?: (error: Error) => void;
  /** Fired after each non-terminal NUT-04 check that the mint answered. */
  onCheckSucceeded?: () => void;
}

const DEFAULT_POLL_INTERVAL_MS = 2_000;
/**
 * A subscription without a first notification in this time counts as failed.
 * cashu-ts gives no callback for a clean close before the acknowledgement.
 */
const NUT17_ACKNOWLEDGEMENT_TIMEOUT_MS = 10_000;

/**
 * Subscribe to mint quote payment updates. Runs NUT-17 WS and polling
 * concurrently — whichever sees PAID first wins — so we don't hang when the
 * WS silently drops its subscription ACK (cashu-ts only registers the sub
 * listener *after* the ACK; if it never arrives, no error, no callback).
 * NUT-17 sends the current quote state after it accepts a subscription, so
 * the first notification proves the acknowledgement.
 *
 * Returns an unsubscribe function that tears down both paths AND the expiry
 * timer. The single `onResult` callback fires exactly once with a terminal
 * `MintQuoteWaitResult` (or never, if the caller unsubscribes first). A
 * terminal result also tears both paths down.
 *
 * Bounded by the bolt11's `expiry`: once that timestamp passes, one final
 * NUT-04 check runs and the wait resolves to its result or to `EXPIRED`
 * instead of polling forever — the bug behind P8's "Waiting for payment…"
 * forever symptom.
 */
export async function waitForMintQuotePaid(
  quote: MintQuoteResponse,
  onResult: (result: MintQuoteWaitResult) => void,
  options: WaitForMintQuoteOptions = {},
  mintUrl: string | undefined,
  baseAsset: MarketBaseAsset,
): Promise<() => void> {
  const wallet = await getWallet(mintUrl, baseAsset);
  return waitForMintQuotePaidWithWallet(wallet, quote, onResult, options);
}

/** Subscribe to mint quote payment updates for an explicit Cashu unit. */
export async function waitForMintQuotePaidForUnit(
  quote: MintQuoteResponse,
  onResult: (result: MintQuoteWaitResult) => void,
  options: WaitForMintQuoteOptions = {},
  mintUrl: string | undefined,
  unit: CashuProofUnit | string,
): Promise<() => void> {
  const wallet = await getWalletForUnit(mintUrl, unit);
  return waitForMintQuotePaidWithWallet(wallet, quote, onResult, options);
}

function waitForMintQuotePaidWithWallet(
  wallet: CashuWallet,
  quote: MintQuoteResponse,
  onResult: (result: MintQuoteWaitResult) => void,
  options: WaitForMintQuoteOptions = {},
): () => void {
  const configuredInterval = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const intervalMs =
    typeof configuredInterval === "function" ? configuredInterval : () => configuredInterval;
  const pollWhileSubscribed = options.pollWhileSubscribed ?? (() => true);
  let done = false;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let acknowledgementTimer: ReturnType<typeof setTimeout> | null = null;
  let subscription: (() => void) | null = null;
  // Each subscription attempt has a number. A failed attempt is abandoned,
  // so its late callbacks cannot change the state of a newer attempt.
  let attempt = 0;
  let subscribing = false;
  let acknowledged = false;
  const shouldPoll = () => !acknowledged || pollWhileSubscribed();
  const clearAcknowledgementTimer = () => {
    if (acknowledgementTimer) clearTimeout(acknowledgementTimer);
    acknowledgementTimer = null;
  };
  const stop = () => {
    done = true;
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = null;
    clearAcknowledgementTimer();
    if (expiryTimer) clearTimeout(expiryTimer);
    subscription?.();
    subscription = null;
  };
  const fire = (result: MintQuoteWaitResult) => {
    if (done) return;
    stop();
    onResult(result);
  };
  const schedulePoll = (delayMs: number) => {
    if (done || pollTimer !== null) return;
    pollTimer = setTimeout(() => void poll(false), delayMs);
  };
  const checkOnce = async (): Promise<MintQuoteWaitResult | null> =>
    classifyPollState(await wallet.checkMintQuote(quote.quote));
  const poll = async (always: boolean) => {
    pollTimer = null;
    if (done) return;
    if (!acknowledged && !subscribing) subscribe();
    if (!always && !shouldPoll()) return;
    try {
      const terminal = await checkOnce();
      if (terminal) return fire(terminal);
      options.onCheckSucceeded?.();
    } catch (e) {
      options.onTransientError?.(e as Error);
    }
    if (shouldPoll()) schedulePoll(intervalMs());
  };
  const subscriptionFailed = (failedAttempt: number, error: unknown) => {
    if (done || failedAttempt !== attempt) return;
    console.warn("[cashu] mint quote WS subscription failed, polling until it resubscribes", error);
    attempt += 1;
    acknowledged = false;
    subscribing = false;
    clearAcknowledgementTimer();
    const stale = subscription;
    subscription = null;
    stale?.();
    // The next check also tries a new subscription. It is not immediate, so
    // a failing WebSocket does not make a tight loop.
    schedulePoll(intervalMs());
  };
  const subscribe = () => {
    attempt += 1;
    const current = attempt;
    subscribing = true;
    acknowledgementTimer = setTimeout(() => {
      acknowledgementTimer = null;
      subscriptionFailed(current, new Error("NUT-17 subscription was not acknowledged"));
    }, NUT17_ACKNOWLEDGEMENT_TIMEOUT_MS);
    wallet.on
      .mintQuoteUpdates(
        [quote.quote],
        (update) => {
          if (done) return;
          if (current === attempt && !acknowledged) {
            acknowledged = true;
            subscribing = false;
            clearAcknowledgementTimer();
            if (!shouldPoll() && pollTimer) {
              clearTimeout(pollTimer);
              pollTimer = null;
            }
          }
          // A payment notice is evidence from any attempt.
          const terminal = classifyPollState(update as PartialMintQuoteResponse);
          if (terminal) fire(terminal);
        },
        (error) => subscriptionFailed(current, error),
      )
      .then((cancel) => {
        if (!done && current === attempt) subscription = cancel;
        else cancel();
      })
      .catch((error: unknown) => subscriptionFailed(current, error));
  };
  // A paid quote can still be minted. One check at expiry keeps a payment in
  // the last seconds from showing as expired.
  const finalCheck = async () => {
    if (done) return;
    try {
      const terminal = await checkOnce();
      if (terminal) return fire(terminal);
    } catch {
      // The expiry still ends the wait. Durable recovery checks the quote again.
    }
    fire({ status: "EXPIRED" });
  };
  const expiryTimer = scheduleExpiryTimer(
    options.expiresAtSec ?? quote.expiry ?? undefined,
    () => void finalCheck(),
  );
  subscribe();
  // A payment can arrive before the invoice is shown, or while no waiter runs.
  pollTimer = setTimeout(() => void poll(true), 0);
  options.bindPollingControls?.({
    resume: () => {
      if (shouldPoll()) schedulePoll(intervalMs());
    },
    checkNow: () => {
      if (done) return;
      if (pollTimer) clearTimeout(pollTimer);
      pollTimer = null;
      void poll(true);
    },
  });
  return stop;
}

/** Map a poll-observed MintQuoteState into a terminal result, or `null` if
 *  we should keep polling. Total mapping — a new upstream variant breaks
 *  compilation, not silently. */
function classifyPollState(q: PartialMintQuoteResponse): MintQuoteWaitResult | null {
  switch (q.state) {
    case "PAID":
      return { status: "PAID", quote: q };
    case "ISSUED":
      return {
        status: "ERROR",
        quote: q,
        error: new Error(
          "Mint reports quote already issued — proofs were minted elsewhere; request a new invoice.",
        ),
      };
    case "UNPAID":
      return null;
    default:
      return assertNeverState(q.state);
  }
}

function scheduleExpiryTimer(
  expiresAtSec: number | undefined,
  onExpiry: () => void,
): ReturnType<typeof setTimeout> | null {
  if (!expiresAtSec || !Number.isFinite(expiresAtSec)) return null;
  // An already expired quote fires on the next tick, after the caller has
  // received its unsubscribe handle.
  return setTimeout(onExpiry, Math.max(0, expiresAtSec * 1000 - Date.now()));
}

function assertNeverState(s: never): never {
  throw new Error(`unhandled MintQuoteState: ${JSON.stringify(s)}`);
}

function requireCashuProofUnit(value: string | null | undefined): CashuProofUnit {
  const unit = parseCashuProofUnit(value);
  if (!unit) throw new Error(`Unsupported Cashu proof unit '${value ?? ""}'`);
  return unit;
}
