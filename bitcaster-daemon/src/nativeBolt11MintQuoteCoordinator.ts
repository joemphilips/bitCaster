import type { DatabaseSync } from 'node:sqlite'
import {
  bindDurableOnchainMintQuoteOperation,
  type DurableOnchainMintQuote,
} from '@bitcaster-market/client-sdk/durableOnchainMintQuote'
import type { OnchainDepositMintPreparation } from '@bitcaster-market/client-sdk/onchainDeposit'
import type { PlannedSeedOutput } from '@bitcaster-market/client-sdk/seedCounterGapScan'
import { creditedProofAmountMsat, writeNativeCompletedActivity } from './nativeCompletedActivity.ts'
import type { CounterSource, MintPreview, MintQuoteBolt11Response, Proof } from '@cashu/cashu-ts'
import {
  applyDurableCustodyTransaction,
  deriveDurableCustodyOperationId,
  type DurableCustodyOwnerAuthorization,
  type DurableCustodyRecord,
  type DurableCustodyScope,
} from '@bitcaster-market/client-sdk/durableCustody'
import {
  assertDurableCustodyMintOperationAuthority,
  prepareDurableCustodyMintOperationAuthority,
  prepareDurableCustodyVerifiedMintResult,
  readDurableCustodyVerifiedMintResult,
  stageDurableCustodyPreparedMintResult,
} from '@bitcaster-market/client-sdk/durableCustodyMintResult'
import {
  bindNewDurableCustodyProofOperation,
  createDurableCustodyProofOperation,
} from '@bitcaster-market/client-sdk/durableCustodyProofOperationRecord'
import {
  bindDurableBolt11MintQuoteOperation,
  createDurableBolt11MintQuote,
  decodeDurableBolt11MintQuote,
  hideDurableBolt11MintQuote,
  observeDurableBolt11MintQuoteState,
  verifyDurableBolt11MintQuoteRetry,
  type DurableBolt11MintQuote,
} from '@bitcaster-market/client-sdk/durableBolt11MintQuote'
import {
  requireDurableWalletMintJournal,
  runDurableWalletMintOperation,
  serializeDurableWalletMintOperation,
  toDurableCustodyProofOperationInput,
  type DurableWalletMintOperation,
  type DurableWalletOutputData,
  type DurableWalletMintOperationSnapshot,
  type DurableWalletMintOperationStore,
} from '@bitcaster-market/client-sdk/durableWalletOperation'
import { decodeCanonicalMintOrigin } from '@bitcaster-market/client-sdk/durableCustody'
import { amountToNumber } from '@bitcaster-market/client-sdk/proofSelection'
import { createCustodyProofSqliteRowFromMaterial } from './custodyProofSqliteRow.ts'
import { DurableCustodySqliteStore } from './durableCustodySqliteStore.ts'
import { DurableCustodyTransactionSqlite } from './durableCustodyTransactionSqlite.ts'
import {
  withDurableCustodyFencedRead,
  withDurableCustodyUnitOfWork,
} from './durableCustodyUnitOfWork.ts'
import type { CustodyScopeFence } from './profileFencing.ts'
import { createDaemonStateSqliteSession, type StateSqliteFaultPhase } from './stateSqlite.ts'
import {
  admitExactAvailableWalletProofsFromDatabase,
  readExactBoundCounter,
  readDaemonCounterSnapshots,
  commitDaemonCounterTranscript,
  DaemonCounterSnapshotConflictError,
} from './state.ts'
import { createSpeculativeCounterTranscript } from '@bitcaster-market/client-sdk/speculativeCounterTranscript'
import { NativeBolt11MintQuoteSqliteStore } from './nativeBolt11MintQuoteSqlite.ts'

const QUOTE_RECOVERY_ERROR = 'native BOLT11 mint quote recovery failed'

type NativeBolt11MintQuoteCreateStage =
  | 'validate-input'
  | 'load-wallet'
  | 'create-quote'
  | 'validate-quote'
  | 'bind-quote'
  | 'prepare-output'
  | 'validate-output'
  | 'serialize-operation'
  | 'prepare-authority'
  | 'create-custody-record'
  | 'persist-quote'

export function formatNativeBolt11MintQuoteCreateDiagnostic(
  stage: NativeBolt11MintQuoteCreateStage,
  error: unknown,
): string {
  const errorClass =
    error instanceof TypeError
      ? 'TypeError'
      : error instanceof RangeError
        ? 'RangeError'
        : error instanceof Error
          ? 'Error'
          : 'NonError'
  return `native-bolt11-invoice-create-failed stage=${stage} error=${errorClass}\n`
}

function writeNativeBolt11MintQuoteCreateDiagnostic(
  stage: NativeBolt11MintQuoteCreateStage,
  error: unknown,
): void {
  try {
    process.stderr.write(formatNativeBolt11MintQuoteCreateDiagnostic(stage, error))
  } catch {
    // Diagnostics must not replace the original operation error.
  }
}

export interface NativeBolt11MintQuoteWallet {
  readonly mint: { readonly mintUrl: string }
  loadMint(): Promise<unknown>
  createMintQuoteBolt11(amountMsat: number): Promise<MintQuoteBolt11Response>
  prepareMint(
    method: 'bolt11' | 'onchain',
    amountMsat: number,
    quote: MintQuoteBolt11Response | { quote: string; pubkey: string },
    config: {
      readonly privkey?: string
      readonly keysetId: string
      readonly onCountersReserved: (range: NativeBolt11MintCounterRange) => void
    },
  ): Promise<MintPreview<{ quote: string; expiry?: number | null }>>
  checkMintQuote(quoteId: string): Promise<Pick<MintQuoteBolt11Response, 'quote' | 'state'>>
  completeMint(preview: MintPreview<{ quote: string; expiry?: number | null }>): Promise<Proof[]>
  getKeyset(keysetId?: string): NativeBolt11MintKeyset | undefined
}

export interface NativeBolt11MintKeyset {
  readonly id: string
  readonly unit?: string
  readonly keys: Readonly<Record<string, string>> | Readonly<Record<number, string>>
  readonly fee?: number
  readonly expiry?: number
  readonly conditional?: unknown
  verify?(): boolean
}

export interface NativeBolt11MintCounterRange {
  readonly keysetId: string
  readonly start: number
  readonly count: number
  readonly next: number
}

export interface NativeBolt11MintQuoteView {
  readonly quoteRecordId: string
  readonly mintUrl: string
  readonly unit: 'msat'
  readonly paymentMethod: 'bolt11'
  readonly requestedAmount: string
  readonly quoteId: string
  readonly invoiceRequest: string
  readonly expiryUnixSeconds: number | null
  readonly presentationState: 'visible' | 'hidden'
  readonly observedState: 'UNPAID' | 'PAID' | 'ISSUED'
  readonly revision: number
}

export type NativeBolt11MintQuoteRecoveryItem =
  | {
      readonly quoteRecordId: string
      readonly outcome: 'recovered'
      readonly blocking: false
    }
  | {
      readonly quoteRecordId: string
      readonly outcome: 'unpaid'
      readonly retryPending: true
      readonly blocking: false
    }
  | {
      readonly quoteRecordId: string
      readonly outcome: 'pending'
      readonly retryPending: true
      readonly blocking: false
    }
  | {
      readonly quoteRecordId: string
      readonly outcome: 'error'
      readonly blocking: true
      readonly error: string
    }

export interface NativeBolt11MintQuoteCoordinatorOptions {
  readonly directory: string
  readonly getFence: () => CustodyScopeFence
  readonly walletFor: (
    mintUrl: string,
    unit: 'msat',
    counterSource?: CounterSource,
  ) => Promise<NativeBolt11MintQuoteWallet>
  readonly restoreExactOutputs: (input: {
    readonly mintUrl: string
    readonly unit: string
    readonly outputs: readonly DurableWalletOutputData[]
  }) => Promise<readonly Proof[]>
  readonly now?: () => number
  /** Transaction fault seam for deterministic interrupted-commit tests. */
  readonly injectFault?: (phase: StateSqliteFaultPhase) => void
}

type ScanCounters = (id: string, planned?: PlannedSeedOutput[]) => Promise<boolean>

interface LoadedQuote {
  readonly record: DurableCustodyRecord
  readonly quote: DurableBolt11MintQuote
  readonly operation: DurableWalletMintOperation
  readonly exactAuthority: ReturnType<typeof requiredAuthorityArtifact>
  readonly exactResult: ReturnType<typeof requiredResultArtifact> | null
}

/** Fenced adapter from durable BOLT11 quotes to existing custody and SDK mint owners. */
export class NativeBolt11MintQuoteCoordinator {
  readonly #storage
  readonly #getFence: () => CustodyScopeFence
  readonly #walletFor: NativeBolt11MintQuoteCoordinatorOptions['walletFor']
  readonly #restoreExactOutputs: NativeBolt11MintQuoteCoordinatorOptions['restoreExactOutputs']
  readonly #now: () => number
  readonly #injectFault: NativeBolt11MintQuoteCoordinatorOptions['injectFault']

  constructor(options: NativeBolt11MintQuoteCoordinatorOptions) {
    this.#storage = createDaemonStateSqliteSession(options.directory)
    this.#getFence = options.getFence
    this.#walletFor = options.walletFor
    this.#restoreExactOutputs = options.restoreExactOutputs
    this.#now = options.now ?? Date.now
    this.#injectFault = options.injectFault
  }

  /** Create and bind exact outputs before returning the invoice request. */
  async create(input: {
    readonly mintUrl: string
    readonly amountMsat: number
  }): Promise<NativeBolt11MintQuoteView> {
    const saved = await this.#prepare(input)
    if (saved.paymentMethod !== 'bolt11') throw new Error('invoice binding conflicts')
    return toView(saved)
  }

  async prepareOnchain(
    part: OnchainDepositMintPreparation,
    scan: ScanCounters,
    save: (db: DatabaseSync, quote: DurableOnchainMintQuote) => void,
  ) {
    const saved = await this.#prepare(
      { ...part, mintUrl: part.quote.mintUrl },
      { ...part, save, scan },
    )
    if (saved.paymentMethod !== 'onchain') throw new Error('deposit binding conflicts')
    return saved
  }

  async #prepare(
    input: { mintUrl: string; amountMsat: number },
    chain?: OnchainDepositMintPreparation & {
      scan: ScanCounters
      save: (db: DatabaseSync, quote: DurableOnchainMintQuote) => void
    },
  ) {
    let stage: NativeBolt11MintQuoteCreateStage = 'validate-input'
    const plan = async () => {
      const capturedFence = this.#getFence()
      const requireOperationFence = () => {
        const current = this.#getFence()
        if (
          current.scopeId !== capturedFence.scopeId ||
          current.incarnationId !== capturedFence.incarnationId ||
          current.fencingEpoch !== capturedFence.fencingEpoch
        )
          throw new Error('native BOLT11 mint operation fence changed')
        return current
      }
      requirePositiveAmount(input.amountMsat)
      const mintUrl = canonicalMintUrl(input.mintUrl)
      stage = 'load-wallet'
      const wallet = await this.#loadedWallet(mintUrl)
      const common = { wallet, mintUrl, requireOperationFence }
      if (chain) {
        const { quote, operationId } = chain
        const request = { quote: quote.quoteId, pubkey: quote.quotePubkey }
        return { ...common, quote, operationId, request }
      }
      stage = 'create-quote'
      const response = await wallet.createMintQuoteBolt11(input.amountMsat)
      stage = 'validate-quote'
      assertNewQuoteResponse(response, input.amountMsat)
      stage = 'bind-quote'
      const quote = createDurableBolt11MintQuote({
        mintUrl,
        unit: 'msat',
        requestedAmount: String(input.amountMsat),
        quoteId: response.quote,
        invoiceRequest: response.request,
        expiryUnixSeconds: response.expiry,
        observedState: response.state,
      })
      return { ...common, quote, request: response, operationId: quote.walletMintOperationId }
    }
    try {
      const { wallet, mintUrl, requireOperationFence, quote, operationId, request } = await plan()
      const method = quote.paymentMethod
      const selectedKeyset = requireMintOutputKeyset(wallet.getKeyset())
      const pinnedKeyset = {
        id: selectedKeyset.id,
        unit: selectedKeyset.unit,
        fee: selectedKeyset.fee,
        expiry: selectedKeyset.expiry,
        conditional: selectedKeyset.conditional,
        keys: { ...selectedKeyset.keys },
      }
      if (chain) await chain.scan(pinnedKeyset.id)
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const transcript = createSpeculativeCounterTranscript(
          await readDaemonCounterSnapshots({
            storage: this.#storage,
            mutation: { fence: requireOperationFence(), observedAtMs: this.#now() },
            keysetIds: [pinnedKeyset.id],
            binding: { normalizedMint: mintUrl, unit: 'msat' },
          }),
        )
        const draftWallet = await this.#loadedWallet(mintUrl, transcript.counterSource)
        const draftKeyset = draftWallet.getKeyset(pinnedKeyset.id)
        if (
          !draftKeyset ||
          draftKeyset.id !== pinnedKeyset.id ||
          draftKeyset.unit !== pinnedKeyset.unit ||
          draftKeyset.fee !== pinnedKeyset.fee ||
          draftKeyset.expiry !== pinnedKeyset.expiry ||
          draftKeyset.conditional !== undefined ||
          draftKeyset.verify?.() !== true ||
          JSON.stringify(Object.entries(draftKeyset.keys).sort()) !==
            JSON.stringify(Object.entries(pinnedKeyset.keys).sort())
        )
          throw new Error('native BOLT11 mint pinned keyset changed')
        let reservationCallbacks = 0
        let reservedRange: NativeBolt11MintCounterRange | null = null
        stage = 'prepare-output'
        const preview = await draftWallet.prepareMint(method, input.amountMsat, request, {
          ...(chain && { privkey: chain.quoteSigningKey }),
          keysetId: pinnedKeyset.id,
          onCountersReserved: (range) => {
            reservationCallbacks += 1
            if (reservedRange !== null) {
              throw new Error('native BOLT11 mint counter range was reserved more than once')
            }
            reservedRange = decodeCounterRange(range)
          },
        })
        stage = 'validate-output'
        assertPreparedMintPlan(preview, quote, reservedRange)
        const allocations = transcript.allocations()
        const allocation = allocations[0]
        if (
          reservationCallbacks !== 1 ||
          allocations.length !== 1 ||
          !allocation ||
          allocation.keysetId !== pinnedKeyset.id ||
          allocation.start !== reservedRange!.start ||
          allocation.count !== reservedRange!.count
        ) {
          throw new Error('native BOLT11 mint counter transcript conflicts')
        }
        if (chain) {
          const planned = preview.payload.outputs.map(({ id, B_ }, index) => ({
            keysetId: id,
            counter: allocation.start + index,
            B_,
          }))
          if (await chain.scan(pinnedKeyset.id, planned)) continue
        }
        stage = 'serialize-operation'
        const operation = serializeDurableWalletMintOperation({
          operationId,
          mintUrl,
          unit: 'msat',
          preview,
        })
        const boundQuote =
          quote.paymentMethod === 'bolt11'
            ? bindDurableBolt11MintQuoteOperation(quote, operation)
            : bindDurableOnchainMintQuoteOperation(quote, operation)
        const custodyOperation = toDurableCustodyProofOperationInput(operation)
        stage = 'prepare-authority'
        const authority = prepareDurableCustodyMintOperationAuthority({
          operation: custodyOperation,
          keysets: mintKeysets(custodyOperation, {
            getKeyset: (id) =>
              id === pinnedKeyset.id ? { ...pinnedKeyset, verify: () => true } : undefined,
          }),
        })
        const fence = requireOperationFence()
        const scope = walletScope(fence)
        stage = 'create-custody-record'
        const record = createDurableCustodyProofOperation({
          scope,
          operation: custodyOperation,
          facts: authority.facts,
          inventoryAccountId: null,
          exactBoundary: {
            method: 'POST',
            path: `/v1/mint/${quote.paymentMethod}`,
            idempotencyKey: operation.operationId,
            requestBody: authority.exactRequest,
            output: authority.exactOutput,
            privateMaterial: authority.exactAuthority,
          },
        })
        const observedAtMs = this.#now()
        stage = 'persist-quote'
        try {
          const committedQuote = await withDurableCustodyUnitOfWork(
            this.#storage,
            fence,
            observedAtMs,
            (database) => {
              const saved = new NativeBolt11MintQuoteSqliteStore(database).get(
                scope.scopeId,
                quote.quoteRecordId,
              )
              if (saved !== null && quote.paymentMethod === 'bolt11') {
                const loaded = loadQuoteWithCustody(database, scope.scopeId, saved)
                assertSameRemoteQuote(loaded.quote, quote)
                return loaded.quote
              }
              if (
                new DurableCustodySqliteStore(database).getOperationByRetainedOperationKey(
                  scope.scopeId,
                  operationId,
                ) !== null
              )
                throw new Error('native BOLT11 mint quote binding is incomplete')
              commitDaemonCounterTranscript(
                database,
                scope.scopeId,
                { normalizedMint: mintUrl, unit: 'msat' },
                transcript,
                observedAtMs,
              )
              const transaction = new DurableCustodyTransactionSqlite(
                database,
                scope.scopeId,
                observedAtMs,
              )
              applyDurableCustodyTransaction(
                transaction,
                selection(record, owner(fence, observedAtMs), null),
                (selected) =>
                  bindNewDurableCustodyProofOperation(selected, record, {
                    requestBody: authority.exactRequest,
                    output: authority.exactOutput,
                    privateMaterial: authority.exactAuthority,
                  }),
              )
              if (boundQuote.paymentMethod === 'onchain') {
                chain!.save(database, boundQuote)
                return boundQuote
              }
              new NativeBolt11MintQuoteSqliteStore(database).insert({
                scopeId: scope.scopeId,
                custodyOperationId: record.operation.operationId,
                quote: boundQuote,
              })
              return boundQuote
            },
            this.#transactionOptions(),
          )
          return committedQuote
        } catch (error) {
          requireOperationFence()
          const saved = chain ? null : await this.#loadQuote(quote.quoteRecordId, operationId)
          if (saved !== null && quote.paymentMethod === 'bolt11') {
            assertSameRemoteQuote(saved.quote, quote)
            return saved.quote
          }
          if (!(error instanceof DaemonCounterSnapshotConflictError) || attempt === 2) throw error
        }
      }
      throw new Error('native BOLT11 mint preparation exhausted')
    } catch (error) {
      if (!chain) writeNativeBolt11MintQuoteCreateDiagnostic(stage, error)
      throw error
    }
  }

  /** Read redacted quote metadata. Proofs and output authority are never returned. */
  async get(quoteRecordId: string): Promise<NativeBolt11MintQuoteView | null> {
    const loaded = await this.#loadQuote(quoteRecordId)
    return loaded === null ? null : toView(loaded.quote)
  }

  /** Hide an invoice without deleting or disabling its recovery state. */
  async hide(quoteRecordId: string): Promise<NativeBolt11MintQuoteView> {
    const loaded = await this.#loadQuote(quoteRecordId)
    if (loaded === null) throw new Error('native BOLT11 mint quote was not found')
    if (loaded.quote.presentationState === 'hidden') return toView(loaded.quote)
    const hidden = hideDurableBolt11MintQuote(loaded.quote)
    const fence = this.#getFence()
    const observedAtMs = this.#now()
    await withDurableCustodyUnitOfWork(
      this.#storage,
      fence,
      observedAtMs,
      (database) =>
        new NativeBolt11MintQuoteSqliteStore(database).update({
          scopeId: fence.scopeId,
          custodyOperationId: loaded.record.operation.operationId,
          expectedRevision: loaded.quote.revision,
          quote: hidden,
        }),
      this.#transactionOptions(),
    )
    return toView(hidden)
  }

  /** Process one page from the generic custody active-work index. */
  async recoverActivePage(input: { readonly cursor: string | null }): Promise<{
    readonly outcomes: readonly NativeBolt11MintQuoteRecoveryItem[]
    readonly nextCursor: string | null
    readonly hasMore: boolean
  }> {
    const fence = this.#getFence()
    const page = await withDurableCustodyFencedRead(
      this.#storage,
      fence,
      this.#now(),
      (database) => {
        const custody = new DurableCustodySqliteStore(database)
        const active = custody.listActiveWorkPage(fence.scopeId, input.cursor)
        const quotes = new NativeBolt11MintQuoteSqliteStore(
          database,
        ).getActiveByCustodyOperationIds(
          fence.scopeId,
          active.rows.map(({ operationId }) => operationId),
        )
        return { active, quotes }
      },
    )
    const outcomes: NativeBolt11MintQuoteRecoveryItem[] = []
    for (const record of page.quotes) {
      outcomes.push(await this.#recoverQuote(record.quote.quoteRecordId))
    }
    return {
      outcomes,
      nextCursor: page.active.nextCursor,
      hasMore: page.active.nextCursor !== null,
    }
  }

  async #recoverQuote(quoteRecordId: string): Promise<NativeBolt11MintQuoteRecoveryItem> {
    try {
      const loaded = await this.#loadQuote(quoteRecordId)
      if (loaded === null) throw new Error('quote missing')
      if (loaded.record.operation.result.state !== 'none') {
        const result = await this.#runMint(loaded, null)
        return result.state === 'nonterminal'
          ? pendingOutcome(quoteRecordId)
          : recoveredOutcome(quoteRecordId)
      }

      // Verify the saved SDK operation before loading mint metadata or making a mint request.
      const wallet = await this.#loadedWallet(loaded.quote.mintUrl)
      const quoteStatus = await wallet.checkMintQuote(loaded.quote.quoteId)
      assertQuoteStatus(loaded.quote, quoteStatus)
      const updated = observeDurableBolt11MintQuoteState(loaded.quote, quoteStatus.state)
      if (updated.revision !== loaded.quote.revision) {
        await this.#updateQuote(loaded, updated)
      }
      if (quoteStatus.state === 'UNPAID') return unpaidOutcome(quoteRecordId)

      const current =
        updated.revision === loaded.quote.revision ? loaded : await this.#loadQuote(quoteRecordId)
      if (current === null) throw new Error('quote missing after state update')
      const result = await this.#runMint(current, wallet)
      return result.state === 'nonterminal'
        ? pendingOutcome(quoteRecordId)
        : recoveredOutcome(quoteRecordId)
    } catch {
      return {
        quoteRecordId,
        outcome: 'error',
        blocking: true,
        error: QUOTE_RECOVERY_ERROR,
      }
    }
  }

  async #runMint(
    loaded: LoadedQuote,
    wallet: NativeBolt11MintQuoteWallet | null,
  ): Promise<{ readonly state: 'completed' | 'external-applied' | 'nonterminal' }> {
    const custodyOperationId = loaded.record.operation.operationId
    const sdkWallet = wallet ?? terminalOnlyWallet(loaded.operation.mintUrl)
    return runDurableWalletMintOperation({
      mode: 'recover',
      operationId: loaded.operation.operationId,
      wallet: sdkWallet,
      store: {
        loadOperation: () => this.#loadMintSnapshot(custodyOperationId),
        persistCompletedResult: ({ operation, result }) =>
          this.#persistCompletedResult(custodyOperationId, operation, result),
      },
      restoreExactOutputs: this.#restoreExactOutputs,
    })
  }

  #custodyId(id: string) {
    return deriveDurableCustodyOperationId(this.#getFence().scopeId, {
      retainedOperationKey: id,
      binding: { kind: 'wallet', activityId: id, stage: 'receive' },
    })
  }

  readonly onchainOperations: DurableWalletMintOperationStore = {
    loadOperation: (id) => this.#loadMintSnapshot(this.#custodyId(id)),
    persistCompletedResult: async ({ operation, result }) =>
      this.#persistCompletedResult(this.#custodyId(operation.operationId), operation, result),
  }

  async #loadMintSnapshot(
    custodyOperationId: string,
  ): Promise<DurableWalletMintOperationSnapshot | null> {
    const loaded = await this.#loadQuoteByCustodyOperationId(custodyOperationId)
    if (loaded === null) return null
    switch (loaded.record.operation.result.state) {
      case 'none':
        return { operation: loaded.operation, state: 'prepared', result: null }
      case 'verified-staged':
        await this.#applyStaged(custodyOperationId)
        return this.#loadMintSnapshot(custodyOperationId)
      case 'applied':
        return {
          operation: loaded.operation,
          state: 'completed',
          result: {
            receive: readVerifiedProofs(loaded),
          },
        }
      default:
        throw new Error('native BOLT11 mint result state is invalid')
    }
  }

  async #persistCompletedResult(
    custodyOperationId: string,
    _operation: DurableWalletMintOperation,
    result: { readonly receive: readonly Proof[] },
  ): Promise<'completed'> {
    const loaded = await this.#loadQuoteByCustodyOperationId(custodyOperationId)
    if (loaded === null) throw new Error('native BOLT11 mint operation is missing')
    if (loaded.record.operation.result.state === 'applied') return 'completed'
    if (loaded.record.operation.result.state === 'none') {
      const prepared = prepareDurableCustodyVerifiedMintResult({
        record: loaded.record,
        exactAuthority: loaded.exactAuthority,
        result: { receive: result.receive },
      })
      const fence = this.#getFence()
      const observedAtMs = this.#now()
      await withDurableCustodyUnitOfWork(
        this.#storage,
        fence,
        observedAtMs,
        (database) => {
          const store = new DurableCustodySqliteStore(database)
          const current = requiredRecord(store, custodyOperationId)
          if (current.operation.result.state !== 'none') return
          stageVerifiedReceive(database, fence, observedAtMs, current, prepared)
        },
        this.#transactionOptions(),
      )
    }
    await this.#applyStaged(custodyOperationId)
    return 'completed'
  }

  async #applyStaged(custodyOperationId: string): Promise<void> {
    const loaded = await this.#loadQuoteByCustodyOperationId(custodyOperationId)
    if (loaded === null) throw new Error('native BOLT11 mint operation is missing')
    if (loaded.record.operation.result.state === 'applied') return
    if (loaded.record.operation.result.state !== 'verified-staged') {
      throw new Error('native BOLT11 mint result is not staged')
    }
    const exactResult = loaded.exactResult
    if (exactResult === null) throw new Error('native BOLT11 mint result artifact is missing')
    const verified = readDurableCustodyVerifiedMintResult({
      record: loaded.record,
      exactAuthority: loaded.exactAuthority,
      exactResult,
    })
    const fence = this.#getFence()
    const observedAtMs = this.#now()
    await withDurableCustodyUnitOfWork(
      this.#storage,
      fence,
      observedAtMs,
      (database) => {
        const current = requiredRecord(new DurableCustodySqliteStore(database), custodyOperationId)
        if (current.operation.result.state === 'applied') return
        if (current.operation.result.state !== 'verified-staged') {
          throw new Error('native BOLT11 mint result stage changed')
        }
        admitVerifiedReceive(database, fence, observedAtMs, current, verified)
        if (loaded.operation.preview.method === 'onchain') {
          const proofs = verified.proofs.map(({ proof }) => proof)
          writeNativeCompletedActivity(database, {
            scopeId: fence.scopeId,
            sourceKind: 'onchain-mint',
            sourceId: loaded.operation.operationId,
            type: 'deposit',
            amountMsat: creditedProofAmountMsat(proofs, 'msat'),
            completedAtMs: observedAtMs,
            txId: loaded.operation.preview.payload.quote,
          })
          return
        }
        const quoteStore = new NativeBolt11MintQuoteSqliteStore(database)
        const quote = quoteStore.getByCustodyOperationId(fence.scopeId, custodyOperationId)
        if (quote === null) throw new Error('native BOLT11 mint quote is missing')
        quoteStore.update({
          scopeId: fence.scopeId,
          custodyOperationId,
          expectedRevision: quote.quote.revision,
          quote: observeDurableBolt11MintQuoteState(quote.quote, 'ISSUED'),
        })
        writeNativeCompletedActivity(database, {
          scopeId: current.scope.scopeId,
          sourceKind: 'bolt11-mint',
          sourceId: quote.quote.quoteRecordId,
          type: 'deposit',
          amountMsat: creditedProofAmountMsat(
            verified.proofs.map(({ proof }) => proof),
            mintUnitFromRecord(current),
          ),
          completedAtMs: observedAtMs,
          txId: quote.quote.quoteId,
          lightningInvoice: quote.quote.invoiceRequest,
        })
      },
      this.#transactionOptions(),
    )
  }

  async #loadQuote(
    quoteRecordId: string,
    retainedOperationId?: string,
  ): Promise<LoadedQuote | null> {
    const fence = this.#getFence()
    return withDurableCustodyFencedRead(this.#storage, fence, this.#now(), (database) => {
      const quoteRecord = new NativeBolt11MintQuoteSqliteStore(database).get(
        fence.scopeId,
        quoteRecordId,
      )
      if (quoteRecord === null) {
        if (
          retainedOperationId !== undefined &&
          new DurableCustodySqliteStore(database).getOperationByRetainedOperationKey(
            fence.scopeId,
            retainedOperationId,
          ) !== null
        )
          throw new Error('native BOLT11 mint quote binding is incomplete')
        return null
      }
      return loadQuoteWithCustody(database, fence.scopeId, quoteRecord)
    })
  }

  async #loadQuoteByCustodyOperationId(
    custodyOperationId: string,
  ): Promise<Omit<LoadedQuote, 'quote'> | null> {
    const fence = this.#getFence()
    return withDurableCustodyFencedRead(this.#storage, fence, this.#now(), (database) => {
      const quoteRecord = new NativeBolt11MintQuoteSqliteStore(database).getByCustodyOperationId(
        fence.scopeId,
        custodyOperationId,
      )
      if (quoteRecord === null) {
        const store = new DurableCustodySqliteStore(database)
        const record = requiredRecord(store, custodyOperationId)
        const loaded = loadMintAuthority(store, record)
        if (record.scope.scopeId !== fence.scopeId || loaded.operation.preview.method !== 'onchain')
          throw new Error('foreign deposit')
        return loaded
      }
      return loadQuoteWithCustody(database, fence.scopeId, quoteRecord)
    })
  }

  async #updateQuote(loaded: LoadedQuote, quote: DurableBolt11MintQuote): Promise<void> {
    const fence = this.#getFence()
    const observedAtMs = this.#now()
    await withDurableCustodyUnitOfWork(
      this.#storage,
      fence,
      observedAtMs,
      (database) =>
        new NativeBolt11MintQuoteSqliteStore(database).update({
          scopeId: fence.scopeId,
          custodyOperationId: loaded.record.operation.operationId,
          expectedRevision: loaded.quote.revision,
          quote,
        }),
      this.#transactionOptions(),
    )
  }

  async #loadedWallet(
    mintUrl: string,
    counterSource?: CounterSource,
  ): Promise<NativeBolt11MintQuoteWallet> {
    const wallet = await this.#walletFor(mintUrl, 'msat', counterSource)
    if (canonicalMintUrl(wallet.mint.mintUrl) !== mintUrl) {
      throw new Error('native BOLT11 mint wallet URL conflicts')
    }
    await wallet.loadMint()
    return wallet
  }

  #transactionOptions() {
    return this.#injectFault === undefined ? {} : { injectFault: this.#injectFault }
  }
}

export function stageVerifiedReceive(
  database: DatabaseSync,
  fence: CustodyScopeFence,
  observedAtMs: number,
  current: DurableCustodyRecord,
  prepared: ReturnType<typeof prepareDurableCustodyVerifiedMintResult>,
) {
  const transaction = new DurableCustodyTransactionSqlite(database, fence.scopeId, observedAtMs, [
    current,
  ])
  applyDurableCustodyTransaction(
    transaction,
    selection(current, owner(fence, observedAtMs), current.revision),
    (selected) =>
      stageDurableCustodyPreparedMintResult({
        transaction: selected,
        record: current,
        prepared,
        authorization: owner(fence, observedAtMs),
      }),
  )
}

export function admitVerifiedReceive(
  database: DatabaseSync,
  fence: CustodyScopeFence,
  observedAtMs: number,
  current: DurableCustodyRecord,
  verified: ReturnType<typeof readDurableCustodyVerifiedMintResult>,
) {
  const custodyOperationId = current.operation.operationId
  const successors = verified.proofs.map(({ material, dleqState }) => ({
    proof: createCustodyProofSqliteRowFromMaterial({
      scopeId: current.scope.scopeId,
      normalizedMint: current.operation.custodyContext.normalizedMint,
      unit: mintUnitFromRecord(current),
      material,
      baseAsset: 'sat',
      conditionId: null,
      outcomeSetId: null,
      productBinding: null,
      signatureVerified: true,
      dleqState,
      nut07State: 'UNSPENT',
      selectability: 'retained',
      storageClass: current.operation.proofStorage.storageClass,
      reservationOperationId: null,
      revision: 0,
      nowMs: observedAtMs,
    }),
    expectedRevision: null,
  }))
  const authorization = owner(fence, observedAtMs)
  const transaction = new DurableCustodyTransactionSqlite(database, fence.scopeId, observedAtMs, [
    current,
  ])
  transaction.stageSuccessorProofCas(custodyOperationId, successors)
  applyDurableCustodyTransaction(
    transaction,
    selection(current, authorization, current.revision),
    (selected) => {
      selected.applyVerifiedResult({
        operationId: custodyOperationId,
        expectedRevision: current.revision,
        authorization,
        outputPlanFingerprint: current.operation.outputPlan.outputPlanFingerprint,
        resultHandle: requiredText(current.operation.result.resultHandle),
        resultFingerprint: requiredText(current.operation.result.resultFingerprint),
        successorAdmission: {
          scopeId: current.scope.scopeId,
          operationId: custodyOperationId,
          admissionId: `wallet-mint:${requiredText(current.operation.result.resultFingerprint)}`,
          proofRows: successors.map(({ proof, expectedRevision }) => ({
            proofId: proof.proofId,
            expectedRevision,
            admittedRevision: proof.revision,
          })),
        },
      })
    },
  )
  transaction.rebuildActiveWorkIndex({
    scopeId: current.scope.scopeId,
    operationRows: [{ operationId: custodyOperationId, expectedRevision: current.revision + 1 }],
  })
  for (const { proof } of verified.proofs) {
    admitExactAvailableWalletProofsFromDatabase(database, {
      mintUrl: current.operation.custodyContext.normalizedMint,
      proofs: [proof],
      asset: { kind: 'sats', baseAsset: 'sat', unit: mintUnitFromRecord(current) },
      nowMs: observedAtMs,
    })
  }
}

function loadQuoteWithCustody(
  database: Parameters<typeof readExactBoundCounter>[0],
  scopeId: string,
  quoteRecord: ReturnType<NativeBolt11MintQuoteSqliteStore['get']> & {},
): LoadedQuote {
  const custodyStore = new DurableCustodySqliteStore(database)
  const record = custodyStore.getOperation(quoteRecord.custodyOperationId)
  if (
    record === null ||
    record.scope.scopeId !== scopeId ||
    record.operation.operationId !== quoteRecord.custodyOperationId ||
    record.operation.retainedOperationKey !== quoteRecord.quote.walletMintOperationId
  ) {
    throw new Error('native BOLT11 mint custody operation binding conflicts')
  }
  const retained = custodyStore.getOperationByRetainedOperationKey(
    scopeId,
    quoteRecord.quote.walletMintOperationId,
  )
  if (retained?.operation.operationId !== record.operation.operationId) {
    throw new Error('native BOLT11 mint retained operation binding conflicts')
  }
  const loaded = loadMintAuthority(custodyStore, record)
  const quote = verifyDurableBolt11MintQuoteRetry(quoteRecord.quote, loaded.operation)
  return { ...loaded, quote }
}

function loadMintAuthority(custodyStore: DurableCustodySqliteStore, record: DurableCustodyRecord) {
  const exactAuthority = requiredAuthorityArtifact(record, custodyStore)
  const authority = assertDurableCustodyMintOperationAuthority(record, exactAuthority)
  const operation = requireDurableWalletMintJournal({
    operationId: record.operation.retainedOperationKey,
    kind: authority.operation.kind,
    mintUrl: record.operation.custodyContext.normalizedMint,
    unit: record.operation.custodyContext.unit,
    outputs: authority.operation.outputs,
    metadata: authority.operation.metadata ?? {},
  })
  if (
    authority.operation.kind !== 'wallet-mint' ||
    authority.operation.inputs.length !== 0 ||
    operation.operationId !== record.operation.retainedOperationKey ||
    operation.mintUrl !== record.operation.custodyContext.normalizedMint ||
    operation.unit !== record.operation.custodyContext.unit
  ) {
    throw new Error('native BOLT11 mint operation authority conflicts')
  }
  const exactResult =
    record.operation.result.exactResult === null
      ? null
      : requiredResultArtifact(record, custodyStore)
  return { record, operation, exactAuthority, exactResult }
}

function mintKeysets(
  operation: ReturnType<typeof toDurableCustodyProofOperationInput>,
  wallet: Pick<NativeBolt11MintQuoteWallet, 'getKeyset'>,
) {
  const ids = new Set(
    Object.values(operation.outputs).flatMap((outputs) =>
      outputs.map(({ blindedMessage }) => blindedMessage.id),
    ),
  )
  if (ids.size !== 1) throw new Error('native BOLT11 mint output keyset is invalid')
  return [...ids].map((id) => {
    if (!isV2KeysetId(id)) throw new Error('native BOLT11 mint supports only V2 keysets')
    const keyset = wallet.getKeyset(id)
    if (
      !keyset ||
      keyset.id !== id ||
      keyset.unit !== 'msat' ||
      keyset.verify?.() !== true ||
      keyset.conditional !== undefined
    ) {
      throw new Error('native BOLT11 mint keyset is invalid')
    }
    return {
      canonicalMintUrl: operation.mintUrl,
      id,
      unit: 'msat',
      keys: Object.fromEntries(Object.entries(keyset.keys)),
      inputFeePpk: keyset.fee ?? 0,
      finalExpiry: keyset.expiry ?? null,
      identity: { kind: 'regular' as const },
    }
  })
}

function assertSameRemoteQuote(
  saved: DurableBolt11MintQuote,
  expected: DurableBolt11MintQuote,
): void {
  for (const key of [
    'quoteRecordId',
    'walletMintOperationId',
    'mintUrl',
    'unit',
    'requestedAmount',
    'quoteId',
    'invoiceRequest',
    'expiryUnixSeconds',
  ] as const) {
    if (saved[key] !== expected[key]) throw new Error('native BOLT11 mint saved quote conflicts')
  }
}

function assertPreparedMintPlan(
  preview: MintPreview<{ quote: string; expiry?: number | null }>,
  quote: { quoteId: string },
  range: NativeBolt11MintCounterRange | null,
): void {
  if (
    range === null ||
    range.count <= 0 ||
    range.keysetId !== preview.keysetId ||
    range.count !== preview.outputData.length ||
    preview.payload.quote !== quote.quoteId ||
    preview.payload.outputs.length !== preview.outputData.length ||
    preview.outputData.length === 0
  ) {
    throw new Error('native BOLT11 mint output plan is invalid')
  }
  for (const [index, output] of preview.outputData.entries()) {
    const blinded = preview.payload.outputs[index]
    if (
      output.blindedMessage.id !== range.keysetId ||
      blinded === undefined ||
      blinded.id !== output.blindedMessage.id ||
      amountToNumber(blinded.amount) !== amountToNumber(output.blindedMessage.amount) ||
      blinded.B_ !== output.blindedMessage.B_
    ) {
      throw new Error('native BOLT11 mint output plan conflicts with its counter range')
    }
  }
  if (range.next !== range.start + range.count) {
    throw new Error('native BOLT11 mint counter range is invalid')
  }
}

function assertNewQuoteResponse(response: MintQuoteBolt11Response, amountMsat: number): void {
  if (
    response.unit !== 'msat' ||
    response.state !== 'UNPAID' ||
    amountToNumber(response.amount) !== amountMsat ||
    typeof response.quote !== 'string' ||
    typeof response.request !== 'string'
  ) {
    throw new Error('native BOLT11 mint quote response is invalid')
  }
}

function assertQuoteStatus(
  quote: DurableBolt11MintQuote,
  response: Pick<MintQuoteBolt11Response, 'quote' | 'state'>,
): asserts response is Pick<MintQuoteBolt11Response, 'quote' | 'state'> & {
  state: DurableBolt11MintQuote['observedState']
} {
  if (
    response.quote !== quote.quoteId ||
    (response.state !== 'UNPAID' && response.state !== 'PAID' && response.state !== 'ISSUED')
  ) {
    throw new Error('native BOLT11 mint quote status is foreign')
  }
}

function readVerifiedProofs(loaded: Omit<LoadedQuote, 'quote'>): Proof[] {
  if (loaded.exactResult === null) {
    throw new Error('native BOLT11 mint result artifact is missing')
  }
  return readDurableCustodyVerifiedMintResult({
    record: loaded.record,
    exactAuthority: loaded.exactAuthority,
    exactResult: loaded.exactResult,
  }).proofs.map(({ proof }) => proof)
}

export function requiredAuthorityArtifact(
  record: DurableCustodyRecord,
  store: DurableCustodySqliteStore,
) {
  const row = store.getArtifact({
    scopeId: record.scope.scopeId,
    operationId: record.operation.operationId,
    expectedOperationRevision: record.revision,
    reference: record.operation.privateMaterial.exactPrivateMaterial,
  })
  if (row === null) throw new Error('native BOLT11 mint private authority is missing')
  return row.artifact
}

function requiredResultArtifact(record: DurableCustodyRecord, store: DurableCustodySqliteStore) {
  const reference = record.operation.result.exactResult
  if (reference === null) throw new Error('native BOLT11 mint result authority is missing')
  const row = store.getArtifact({
    scopeId: record.scope.scopeId,
    operationId: record.operation.operationId,
    expectedOperationRevision: record.revision,
    reference,
  })
  if (row === null) throw new Error('native BOLT11 mint result artifact is missing')
  return row.artifact
}

export function requiredRecord(
  store: DurableCustodySqliteStore,
  operationId: string,
): DurableCustodyRecord {
  const record = store.getOperation(operationId)
  if (record === null) throw new Error('native BOLT11 mint operation is missing')
  return record
}

export function selection(
  record: DurableCustodyRecord,
  authorization: DurableCustodyOwnerAuthorization,
  expectedRevision: number | null,
) {
  return {
    scope: record.scope,
    owner: authorization,
    operationRows: [{ operationId: record.operation.operationId, expectedRevision }],
  }
}

export function walletScope(fence: CustodyScopeFence): DurableCustodyScope {
  if (!fence.scopeId.startsWith('custody:wallet:')) {
    throw new Error('native BOLT11 mint custody scope is foreign')
  }
  return {
    scopeKind: 'wallet',
    scopeId: fence.scopeId,
    walletId: fence.scopeId.slice('custody:wallet:'.length),
  }
}

export function owner(
  fence: CustodyScopeFence,
  observedAtMs: number,
): DurableCustodyOwnerAuthorization {
  return {
    incarnationId: fence.incarnationId,
    fencingEpoch: fence.fencingEpoch,
    observedAtMs,
  }
}

function mintUnitFromRecord(record: DurableCustodyRecord): 'msat' {
  if (record.operation.custodyContext.unit !== 'msat') {
    throw new Error('native BOLT11 mint custody unit is invalid')
  }
  return 'msat'
}

function decodeCounterRange(value: NativeBolt11MintCounterRange): NativeBolt11MintCounterRange {
  if (
    typeof value.keysetId !== 'string' ||
    !Number.isSafeInteger(value.start) ||
    value.start < 0 ||
    !Number.isSafeInteger(value.count) ||
    value.count <= 0 ||
    !Number.isSafeInteger(value.next) ||
    value.next !== value.start + value.count
  ) {
    throw new Error('native BOLT11 mint counter range is invalid')
  }
  return { ...value }
}

function terminalOnlyWallet(mintUrl: string): NativeBolt11MintQuoteWallet {
  const unexpected = async (): Promise<never> => {
    throw new Error('terminal mint operation attempted mint I/O')
  }
  return {
    mint: { mintUrl },
    loadMint: unexpected,
    createMintQuoteBolt11: unexpected,
    prepareMint: unexpected,
    checkMintQuote: unexpected,
    completeMint: unexpected,
    getKeyset: () => undefined,
  }
}

function toView(quote: DurableBolt11MintQuote): NativeBolt11MintQuoteView {
  const decoded = decodeDurableBolt11MintQuote(quote)
  return {
    quoteRecordId: decoded.quoteRecordId,
    mintUrl: decoded.mintUrl,
    unit: 'msat',
    paymentMethod: 'bolt11',
    requestedAmount: decoded.requestedAmount,
    quoteId: decoded.quoteId,
    invoiceRequest: decoded.invoiceRequest,
    expiryUnixSeconds: decoded.expiryUnixSeconds,
    presentationState: decoded.presentationState,
    observedState: decoded.observedState,
    revision: decoded.revision,
  }
}

function canonicalMintUrl(value: string): string {
  try {
    return decodeCanonicalMintOrigin(value)
  } catch {
    throw new Error('native BOLT11 mint URL is invalid')
  }
}

function requirePositiveAmount(value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error('native BOLT11 mint amount must be a positive integer msat value')
  }
}

export function requireMintOutputKeyset(keyset: NativeBolt11MintKeyset | undefined) {
  if (
    !keyset ||
    !isV2KeysetId(keyset.id) ||
    keyset.unit !== 'msat' ||
    keyset.verify?.() !== true ||
    keyset.conditional !== undefined
  )
    throw new Error('native BOLT11 mint output keyset is invalid')
  return keyset
}

function isV2KeysetId(value: unknown): value is string {
  return typeof value === 'string' && /^01[0-9a-f]{64}$/.test(value)
}

function unpaidOutcome(quoteRecordId: string): NativeBolt11MintQuoteRecoveryItem {
  return { quoteRecordId, outcome: 'unpaid', retryPending: true, blocking: false }
}

function pendingOutcome(quoteRecordId: string): NativeBolt11MintQuoteRecoveryItem {
  return { quoteRecordId, outcome: 'pending', retryPending: true, blocking: false }
}

function recoveredOutcome(quoteRecordId: string): NativeBolt11MintQuoteRecoveryItem {
  return { quoteRecordId, outcome: 'recovered', blocking: false }
}

function requiredText(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error('native BOLT11 mint result authority is invalid')
  }
  return value
}
