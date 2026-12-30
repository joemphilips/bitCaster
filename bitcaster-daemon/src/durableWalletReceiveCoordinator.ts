import {
  assertTranscriptRange,
  type PreparedDaemonWalletReceive,
} from './speculativeWalletReceivePreparation.ts'
import { creditedProofAmountMsat, writeNativeCompletedActivity } from './nativeCompletedActivity.ts'
import { createSpeculativeCounterTranscript } from '@bitcaster-market/client-sdk/speculativeCounterTranscript'
import { reserveAndConstructDurableSeedDerivedOutputs } from '@bitcaster-market/client-sdk/durableSeedDerivedOutputs'
import type { WalletProofImportSource } from './walletProofImportSqlite.ts'
import { splitAmount, MintOperationError, type Proof } from '@cashu/cashu-ts'
import {
  applyDurableCustodyTransaction,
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
  serializeDurableWalletReceiveOperation,
  requireDurableWalletOperationFromCustody,
  isReceiveAbort,
  type ReceiveAbortReason,
  runDurableWalletReceiveOperation,
  toDurableCustodyProofOperationInput,
  type DurableWalletReceiveExecutionInput,
  type DurableWalletReceiveOperation,
  type DurableWalletReceiveOperationSnapshot,
} from '@bitcaster-market/client-sdk/durableWalletOperation'
import {
  amountToNumber,
  computeInputFeeSubunitsForProofs,
  sumProofs,
} from '@bitcaster-market/client-sdk/proofSelection'
import { createCustodyProofSqliteRowFromMaterial } from './custodyProofSqliteRow.ts'
import { DurableCustodySqliteStore } from './durableCustodySqliteStore.ts'
import { DurableCustodyTransactionSqlite } from './durableCustodyTransactionSqlite.ts'
import {
  withDurableCustodyFencedRead,
  withDurableCustodyUnitOfWork,
} from './durableCustodyUnitOfWork.ts'
import type { CustodyScopeFence } from './profileFencing.ts'
import { createDaemonStateSqliteSession } from './stateSqlite.ts'
import type { StateSqliteFaultPhase } from './stateSqlite.ts'
import {
  readDaemonCounterSnapshots,
  commitDaemonCounterTranscript,
  DaemonCounterSnapshotConflictError,
  admitExactAvailableWalletProofsFromDatabase,
} from './state.ts'
import type { CashuWalletLike } from './walletOps.ts'
import {
  NativePaymentRequestReceiptSqlite,
  type NativePaymentRequestReceiptBinding,
} from './nativePaymentRequestReceiptSqlite.ts'

export type { PreparedDaemonWalletReceive } from './speculativeWalletReceivePreparation.ts'

export interface DaemonWalletReceiveResult {
  readonly proofs: readonly Proof[]
  readonly operationId: string
}

const spentMessage = 'The token was already spent, so nothing was received.'

export function refusalText(reason: ReceiveAbortReason, credited = false) {
  if (credited)
    return 'Part of the token was received. Another part was already spent. Keep the token. The rest can still be in it.'
  if (reason === 'keyset-changed')
    return 'The mint refused the token, so nothing was received. Keep the token and try once more.'
  return reason === 'partly-spent'
    ? 'Part of the token was already spent, so nothing was received. Keep the token. The rest can still be in it.'
    : spentMessage
}

export class OutcomeReceiveError extends Error {}
export class SpentTokenError extends Error {
  static outcome(all: boolean, credited: boolean, spent?: number) {
    const message =
      spent && !all
        ? `The mint reports ${spent} spent proof${spent === 1 ? '' : 's'}. Keep the token. Ask the sender to resend the rest.`
        : refusalText(all ? 'recipient-spent' : 'partly-spent', credited)
    return new SpentTokenError(message, { cause: new MintOperationError(11001, message) })
  }
}
class ReceiveOperationAbsentError extends Error {}

export function abortSpentReceive(
  database: import('node:sqlite').DatabaseSync,
  fence: CustodyScopeFence,
  nowMs: number,
  record: DurableCustodyRecord | null,
  reason: ReceiveAbortReason,
): void {
  if (record === null || record.operation.result.state !== 'none')
    throw new Error('wallet receive operation is invalid')
  if (record.operation.state === 'aborted') return
  const authorization = owner(fence, nowMs)
  const transaction = new DurableCustodyTransactionSqlite(database, fence.scopeId, nowMs, [record])
  const { operationId } = record.operation
  database
    .prepare('UPDATE custody_operations SET abort_reason=? WHERE operation_id=?')
    .run(reason, operationId)
  const expectedRevision = record.revision
  applyDurableCustodyTransaction(
    transaction,
    selection(record, authorization, expectedRevision),
    (selected) =>
      selected.transitionOperation({
        operationId,
        expectedRevision,
        transition: { kind: 'abort', authorization, expectedRevision },
      }),
  )
  transaction.rebuildActiveWorkIndex({
    scopeId: fence.scopeId,
    operationRows: [{ operationId, expectedRevision: expectedRevision + 1 }],
  })
}

/** Fenced SQLite coordinator for the SDK's wallet receive state machine. */
export class DaemonDurableWalletReceiveCoordinator {
  readonly #storage
  readonly #getFence: () => CustodyScopeFence
  readonly #now: () => number
  readonly #injectFault: ((phase: StateSqliteFaultPhase) => void) | undefined
  readonly #restoreExactOutputs: (
    mintUrl: string,
    outputs: Record<string, StoredReceiveOutput[]>,
    allowEmpty: boolean,
  ) => Promise<Record<string, Proof[]>>

  constructor(
    directory: string,
    getFence: () => CustodyScopeFence,
    restoreExactOutputs: (
      mintUrl: string,
      outputs: Record<string, StoredReceiveOutput[]>,
      allowEmpty: boolean,
    ) => Promise<Record<string, Proof[]>>,
    now: () => number = Date.now,
    injectFault?: (phase: StateSqliteFaultPhase) => void,
  ) {
    this.#storage = createDaemonStateSqliteSession(directory)
    this.#getFence = getFence
    this.#restoreExactOutputs = restoreExactOutputs
    this.#now = now
    this.#injectFault = injectFault
  }

  async execute(input: {
    readonly prepared: PreparedDaemonWalletReceive
    readonly wallet: CashuWalletLike
    readonly receipt?: NativePaymentRequestReceiptBinding
  }): Promise<DaemonWalletReceiveResult> {
    let current = input
    let bound:
      | { custodyOperationId: string; operationId: string; mode: 'execute' | 'recover' }
      | undefined
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        bound = await this.#bind(current.prepared, current.wallet, current.receipt)
        break
      } catch (error) {
        // A missing COMMIT reply is not rollback evidence. Reconcile saved authority first.
        try {
          bound = await this.#bind(current.prepared, current.wallet, current.receipt, true)
          break
        } catch (reconciliationError) {
          if (!(reconciliationError instanceof ReceiveOperationAbsentError))
            throw reconciliationError
          if (
            !(error instanceof DaemonCounterSnapshotConflictError) ||
            attempt === 2 ||
            !current.prepared.rebuild
          )
            throw error
        }
        current = { ...(await current.prepared.rebuild()), receipt: input.receipt }
      }
    }
    if (!bound) throw new Error('receive preparation did not commit')
    if (bound.mode === 'recover' && current.wallet.ensureOperableKeysets) {
      const saved = await this.#loadRecord(bound.custodyOperationId)
      if (!saved) throw new Error('saved receive operation is missing')
      const operation = this.#operationFromRecord(saved.record, saved.exactAuthority)
      await current.wallet.ensureOperableKeysets([
        ...new Set([
          ...operation.preview.inputs.map((proof) => proof.id),
          ...operation.preview.keepOutputs.map((output) => output.blindedMessage.id),
        ]),
      ])
    }
    const result = await this.#run(
      bound.mode,
      bound.operationId,
      bound.custodyOperationId,
      current.wallet,
    )
    if (isReceiveAbort(result))
      throw new SpentTokenError(refusalText(result.state), { cause: result.cause })
    if (result.state === 'nonterminal')
      throw new Error('daemon wallet receive did not reach a terminal state')
    return { proofs: result.proofs, operationId: bound.operationId }
  }

  /** Resume the saved operation. Do not prepare another output range. */
  async resumePaymentRequest(requestId: string, wallet: CashuWalletLike): Promise<void> {
    for (const { id, operation, loaded } of await this.#loadPaymentRequest(requestId)) {
      if (loaded.record.operation.state !== 'aborted')
        await this.#run('recover', operation.operationId, id, wallet)
    }
  }

  async paymentRequestResult(requestId: string) {
    const rows = await this.#loadPaymentRequest(requestId)
    const proofs: Proof[] = []
    let failure: ReceiveAbortReason | undefined
    for (const { loaded } of rows) {
      if (loaded.record.operation.state === 'aborted') failure = loaded.reason
      else if (loaded.record.operation.result.state !== 'applied') return null
      else
        proofs.push(
          ...this.#verifiedProofs(loaded.record, loaded.exactAuthority, loaded.exactResult),
        )
    }
    if (failure)
      return {
        error: refusalText(failure, proofs.length > 0),
        ...(rows.length > 1 ? { amountMsat: sumProofs(proofs) } : {}),
      }
    return proofs
  }

  async #loadPaymentRequest(requestId: string) {
    const receipt = await withDurableCustodyFencedRead(
      this.#storage,
      this.#getFence(),
      this.#now(),
      (database) =>
        new NativePaymentRequestReceiptSqlite(database).getReceipt(
          this.#getFence().scopeId,
          requestId,
        ),
    )
    if (receipt === null || receipt.kind !== 'regular')
      throw new Error('payment request regular receipt is missing')
    const sql =
      'SELECT operation_id FROM custody_operations WHERE scope_id=? AND retained_operation_key GLOB ?'
    // The receipt points to the first swap. Its fingerprint binds every group.
    const pattern = `wallet-receive:request:${receipt.fingerprint}:*`
    const fence = this.#getFence()
    const ids = await withDurableCustodyFencedRead(this.#storage, fence, this.#now(), (db) =>
      db.prepare(sql).all(receipt.scopeId, pattern),
    )
    const rows = []
    const keys = new Set(ids.map((row) => String(row.operation_id)))
    for (const id of keys.add(receipt.operationId)) {
      const loaded = await this.#loadRecord(id)
      if (!loaded) throw new Error('payment request receive operation is missing')
      const operation = this.#operationFromRecord(loaded.record, loaded.exactAuthority)
      rows.push({ id, loaded, operation })
    }

    const operations = rows.map((row) => row.operation)
    await withDurableCustodyFencedRead(this.#storage, this.#getFence(), this.#now(), (database) =>
      new NativePaymentRequestReceiptSqlite(database).bindRegular(
        receipt,
        receipt.operationId,
        ...operations,
      ),
    )
    return rows
  }

  async recover(input: {
    readonly walletFor: (mintUrl: string, unit: 'sat' | 'msat') => Promise<CashuWalletLike>
  }): Promise<{
    recovered: string[]
    recoveredCount: number
    pending: Array<{ operationId: string; error: string }>
    pendingCount: number
    hasMore: boolean
  }> {
    const recovered: string[] = []
    const pending: Array<{ operationId: string; error: string }> = []
    let recoveredCount = 0
    const page = await this.#activePage()
    const wallets = new Map<string, Promise<CashuWalletLike>>()
    for (const row of page.rows) {
      try {
        const loaded = await this.#loadRecord(row.operationId)
        if (loaded === null || !isReceiveRecord(loaded.record)) continue
        const operation = this.#operationFromRecord(loaded.record, loaded.exactAuthority)
        const unit = receiveUnit(operation)
        const walletKey = `${operation.mintUrl}\u0000${unit}`
        let wallet = wallets.get(walletKey)
        if (wallet === undefined) {
          wallet = input.walletFor(operation.mintUrl, unit).then(async (created) => {
            await created.loadMint()
            return created
          })
          wallets.set(walletKey, wallet)
        }
        const result = await this.#run(
          'recover',
          operation.operationId,
          row.operationId,
          await wallet,
        )
        if (result.state === 'nonterminal') {
          pending.push({
            operationId: operation.operationId,
            error: 'mint proof state remains pending',
          })
        } else {
          recoveredCount += 1
          recovered.push(operation.operationId)
        }
      } catch (error) {
        pending.push({ operationId: row.operationId, error: errorMessage(error) })
      }
    }
    await this.#advanceRecoveryCursor(page.nextCursor)
    const pendingCount = await this.#activeReceiveCount()
    return {
      recovered,
      recoveredCount,
      pending,
      pendingCount,
      hasMore: page.nextCursor !== null,
    }
  }

  async receiveOutcomes(
    sources: WalletProofImportSource[],
    seed: Uint8Array,
    wallet: CashuWalletLike,
    receipt?: NativePaymentRequestReceiptBinding,
  ): Promise<Proof[]> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.#receiveOutcomes(sources, seed, wallet, receipt)
      } catch (error) {
        // The conflict rolls the whole batch back before any request to the mint.
        if (!(error instanceof DaemonCounterSnapshotConflictError) || attempt === 2) throw error
      }
    }
  }

  async #receiveOutcomes(
    sources: WalletProofImportSource[],
    seed: Uint8Array,
    wallet: CashuWalletLike,
    receipt?: NativePaymentRequestReceiptBinding,
  ) {
    const fence = this.#getFence()
    const batch = await Promise.all(
      sources.map(async ({ mintUrl, keysets, proofs, rootId }, index) => {
        const keyset = keysets[0]!
        const keysetId = keyset.id
        const unit = 'msat'
        const net =
          sumProofs(proofs) -
          computeInputFeeSubunitsForProofs(proofs, { [keysetId]: keyset.inputFeePpk })
        if (net <= 0)
          throw new OutcomeReceiveError('The receive fee consumes this outcome. Keep the token.')
        if (keyset.finalExpiry !== null && keyset.finalExpiry * 1000 < this.#now())
          throw new OutcomeReceiveError('The outcome keyset expired. Keep the token.')
        const transcript = createSpeculativeCounterTranscript(
          await readDaemonCounterSnapshots({
            storage: this.#storage,
            mutation: { fence, observedAtMs: this.#now() },
            keysetIds: [keysetId],
            binding: { normalizedMint: mintUrl, unit },
          }),
        )
        const { outputData, plan } = await reserveAndConstructDurableSeedDerivedOutputs({
          seed,
          counterSource: transcript.counterSource,
          keyset,
          amounts: splitAmount(net, keyset.keys).map(amountToNumber),
        })
        const { counterStart, counterCount } = plan
        const outputDataByLabel = { receive: [...outputData] }
        const operation = serializeDurableWalletReceiveOperation({
          operationId: receipt
            ? `wallet-receive:request:${receipt.fingerprint}:${index}`
            : (await this.#outcomeReceive(rootId)).key,
          mintUrl,
          unit,
          asset: 'conditional',
          inputFeePpk: keyset.inputFeePpk,
          preview: { keysetId, inputs: [...proofs], outputDataByLabel },
          derivationRange: { keysetId, counterStart, counterCount },
        })
        return this.#plan({ operation, transcript }, wallet, keysets)
      }),
    )
    const operations = batch.map((p) => p.operation)
    const now = this.#now()
    await withDurableCustodyUnitOfWork(
      this.#storage,
      fence,
      now,
      (db) => {
        for (const plan of batch) plan.bind(db, now)
        const receipts = new NativePaymentRequestReceiptSqlite(db)
        if (receipt) receipts.bindRegular(receipt, batch[0]!.id, ...operations)
      },
      this.#transactionOptions(),
    )
    if (!receipt)
      return this.#runOutcome('execute', operations[0]!.operationId, batch[0]!.id, wallet)
    for (const { id, operation } of batch)
      await this.#run('execute', operation.operationId, id, wallet)
    return []
  }

  async replayOutcome(rootId: string, wallet: CashuWalletLike) {
    const { key, id } = await this.#outcomeReceive(rootId)
    if (id !== undefined) return this.#runOutcome('recover', key, id, wallet)
  }

  /** The holder can receive a token again after the mint finally refused the last attempt. */
  async #outcomeReceive(rootId: string) {
    const fence = this.#getFence()
    for (let attempt = 0; ; attempt += 1) {
      const key = `wallet-receive:${rootId}${attempt ? `:attempt-${attempt}` : ''}`
      const record = await withDurableCustodyFencedRead(this.#storage, fence, this.#now(), (db) =>
        new DurableCustodySqliteStore(db).getOperationByRetainedOperationKey(fence.scopeId, key),
      )
      const id = record?.operation.operationId
      if (id === undefined || (await this.#loadRecord(id))?.reason !== 'keyset-changed')
        return { key, id }
    }
  }

  async #runOutcome(mode: 'execute' | 'recover', key: string, id: string, wallet: CashuWalletLike) {
    const result = await this.#run(mode, key, id, wallet)
    if (isReceiveAbort(result))
      throw new SpentTokenError(refusalText(result.state), { cause: result.cause })
    if (result.state === 'nonterminal') throw new Error('Outcome receive is pending.')
    return [...result.proofs]
  }

  #plan(
    prepared: PreparedDaemonWalletReceive,
    wallet: CashuWalletLike,
    keysets?: WalletProofImportSource['keysets'],
    receipt?: NativePaymentRequestReceiptBinding,
    existingOnly = false,
  ) {
    const operation = prepared.operation
    const custody = toDurableCustodyProofOperationInput(operation)
    const authority = prepareDurableCustodyMintOperationAuthority({
      operation: custody,
      keysets: keysets ?? receiveKeysets(custody, wallet),
    })
    const scope = walletScope(this.#getFence())
    const record = createDurableCustodyProofOperation({
      scope,
      operation: custody,
      facts: authority.facts,
      inventoryAccountId: null,
      exactBoundary: {
        method: 'POST',
        path: '/v1/swap',
        idempotencyKey: operation.operationId,
        requestBody: authority.exactRequest,
        output: authority.exactOutput,
        privateMaterial: authority.exactAuthority,
      },
    })
    const fence = this.#getFence()
    return {
      operation,
      id: record.operation.operationId,
      bind: (database: import('node:sqlite').DatabaseSync, observedAtMs: number) => {
        const store = new DurableCustodySqliteStore(database)
        if (receipt !== undefined) {
          const receipts = new NativePaymentRequestReceiptSqlite(database)
          const saved = receipts.assertCandidate(receipt)
          if (saved !== null) {
            if (saved.kind !== 'regular') throw new Error('payment request receipt kind is foreign')
            const retained = requiredRecord(store, saved.operationId)
            const material = requiredAuthorityArtifact(retained, store)
            const savedOperation = this.#operationFromRecord(retained, material)
            receipts.bindRegular(receipt, saved.operationId, savedOperation)
            return {
              custodyOperationId: saved.operationId,
              operationId: savedOperation.operationId,
              mode: 'recover' as const,
            }
          }
        }
        const existing = store.getOperation(record.operation.operationId)
        if (existing !== null) {
          if (keysets) throw new OutcomeReceiveError('The wallet already has this token.')
          assertDurableCustodyMintOperationAuthority(existing, authority.exactAuthority)
          if (receipt !== undefined)
            new NativePaymentRequestReceiptSqlite(database).bindRegular(
              receipt,
              record.operation.operationId,
              operation,
            )
          return {
            custodyOperationId: record.operation.operationId,
            operationId: operation.operationId,
            mode: 'recover' as const,
          }
        }
        if (existingOnly)
          throw new ReceiveOperationAbsentError('receive operation was not committed')
        assertTranscriptRange(prepared)
        commitDaemonCounterTranscript(
          database,
          fence.scopeId,
          { normalizedMint: operation.mintUrl, unit: receiveUnit(operation) },
          prepared.transcript,
          observedAtMs,
        )
        applyDurableCustodyTransaction(
          new DurableCustodyTransactionSqlite(database, fence.scopeId, observedAtMs),
          selection(record, owner(fence, observedAtMs), null),
          (transaction) =>
            bindNewDurableCustodyProofOperation(transaction, record, {
              requestBody: authority.exactRequest,
              output: authority.exactOutput,
              privateMaterial: authority.exactAuthority,
            }),
        )
        if (receipt !== undefined)
          new NativePaymentRequestReceiptSqlite(database).bindRegular(
            receipt,
            record.operation.operationId,
            operation,
          )
        return {
          custodyOperationId: record.operation.operationId,
          operationId: operation.operationId,
          mode: 'execute' as const,
        }
      },
    }
  }

  async #bind(
    prepared: PreparedDaemonWalletReceive,
    wallet: CashuWalletLike,
    receipt?: NativePaymentRequestReceiptBinding,
    existingOnly = false,
  ): Promise<{ custodyOperationId: string; operationId: string; mode: 'execute' | 'recover' }> {
    const plan = this.#plan(prepared, wallet, undefined, receipt, existingOnly)
    const observedAtMs = this.#now()
    const fence = this.#getFence()
    return withDurableCustodyUnitOfWork(
      this.#storage,
      fence,
      observedAtMs,
      (db) => plan.bind(db, observedAtMs),
      existingOnly ? {} : this.#transactionOptions(),
    )
  }

  async #run(
    mode: 'execute' | 'recover',
    operationId: string,
    custodyOperationId: string,
    wallet: CashuWalletLike,
  ) {
    if (!wallet.checkProofsStates) {
      throw new Error('cashu wallet does not support durable receive recovery')
    }
    const input: DurableWalletReceiveExecutionInput = {
      mode,
      settle: 'receive',
      operationId,
      wallet: {
        completeSwap: (preview) => wallet.completeSwap!(preview),
        completeConditionalSwap: async (preview) => {
          await wallet.keyChain?.loadConditionalKeyset(preview.keysetId)
          return wallet.completeConditionalSwap!(preview)
        },
        checkProofsStates: wallet.checkProofsStates.bind(wallet),
      },
      store: {
        loadOperation: () => this.#loadSnapshot(custodyOperationId),
        persistCompletedResult: ({ operation, result }) =>
          this.#persistResult(custodyOperationId, operation, result),
      },
      restoreExactOutputs: ({ mintUrl, outputs }) =>
        this.#restoreExactOutputs(mintUrl, { receive: outputs.map(toLegacyStoredOutput) }, true),
    }
    const result = await runDurableWalletReceiveOperation(input)
    if (isReceiveAbort(result)) {
      const fence = this.#getFence()
      const nowMs = this.#now()
      await withDurableCustodyUnitOfWork(
        this.#storage,
        fence,
        nowMs,
        (database) =>
          abortSpentReceive(
            database,
            fence,
            nowMs,
            new DurableCustodySqliteStore(database).getOperation(custodyOperationId),
            result.state,
          ),
        this.#transactionOptions(),
      )
    }
    return result
  }

  async #loadSnapshot(
    custodyOperationId: string,
  ): Promise<DurableWalletReceiveOperationSnapshot | null> {
    const loaded = await this.#loadRecord(custodyOperationId)
    if (loaded === null) return null
    const operation = this.#operationFromRecord(loaded.record, loaded.exactAuthority)
    if (loaded.record.operation.state === 'aborted')
      throw new SpentTokenError(refusalText(loaded.reason))
    switch (loaded.record.operation.result.state) {
      case 'none':
        return { operation, state: 'prepared' as const, result: null }
      case 'verified-staged':
        await this.#applyStaged(custodyOperationId)
        return this.#loadSnapshot(custodyOperationId)
      case 'applied':
        return {
          operation,
          state: 'completed' as const,
          result: {
            receive: this.#verifiedProofs(loaded.record, loaded.exactAuthority, loaded.exactResult),
          },
        }
      default:
        throw new Error('daemon wallet receive result state is invalid')
    }
  }

  async #persistResult(
    custodyOperationId: string,
    _operation: DurableWalletReceiveOperation,
    result: { readonly receive: readonly Proof[] },
  ): Promise<'completed'> {
    const loaded = await this.#loadRecord(custodyOperationId)
    if (loaded === null) throw new Error('daemon wallet receive operation is missing')
    const prepared = prepareDurableCustodyVerifiedMintResult({
      record: loaded.record,
      exactAuthority: loaded.exactAuthority,
      result,
    })
    if (loaded.record.operation.result.state === 'none') {
      const observedAtMs = this.#now()
      const fence = this.#getFence()
      await withDurableCustodyUnitOfWork(
        this.#storage,
        fence,
        observedAtMs,
        (database) => {
          const store = new DurableCustodySqliteStore(database)
          const current = requiredRecord(store, custodyOperationId)
          if (current.operation.result.state !== 'none') return
          const transaction = new DurableCustodyTransactionSqlite(
            database,
            fence.scopeId,
            observedAtMs,
            [current],
          )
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
        },
        this.#transactionOptions(),
      )
    }
    await this.#applyStaged(custodyOperationId)
    return 'completed'
  }

  async #applyStaged(custodyOperationId: string): Promise<void> {
    const loaded = await this.#loadRecord(custodyOperationId)
    if (loaded === null) throw new Error('daemon wallet receive operation is missing')
    if (loaded.record.operation.result.state === 'applied') return
    if (loaded.record.operation.result.state !== 'verified-staged') {
      throw new Error('daemon wallet receive result is not staged')
    }
    const { record, exactAuthority } = loaded
    const { identity } = assertDurableCustodyMintOperationAuthority(record, exactAuthority)
      .keysets[0]!
    const outcome =
      identity.kind === 'conditional'
        ? { conditionId: identity.conditionId, outcomeSetId: identity.outcomeCollection }
        : null
    const verified = readDurableCustodyVerifiedMintResult({
      record: loaded.record,
      exactAuthority: loaded.exactAuthority,
      exactResult: requiredLoadedResult(loaded),
    })
    const observedAtMs = this.#now()
    const fence = this.#getFence()
    await withDurableCustodyUnitOfWork(
      this.#storage,
      fence,
      observedAtMs,
      (database) => {
        const store = new DurableCustodySqliteStore(database)
        const current = requiredRecord(store, custodyOperationId)
        if (current.operation.result.state === 'applied') return
        const successors = verified.proofs.map(({ material, dleqState }) => ({
          proof: createCustodyProofSqliteRowFromMaterial({
            scopeId: current.scope.scopeId,
            normalizedMint: current.operation.custodyContext.normalizedMint,
            unit: receiveUnitFromRecord(current),
            material,
            baseAsset: 'sat',
            conditionId: outcome?.conditionId ?? null,
            outcomeSetId: outcome?.outcomeSetId ?? null,
            productBinding: null,
            signatureVerified: true,
            dleqState,
            nut07State: 'UNSPENT',
            selectability: outcome ? 'selectable' : 'retained',
            storageClass: current.operation.proofStorage.storageClass,
            reservationOperationId: null,
            revision: 0,
            nowMs: observedAtMs,
          }),
          expectedRevision: null,
        }))
        const authorization = owner(fence, observedAtMs)
        const transaction = new DurableCustodyTransactionSqlite(
          database,
          fence.scopeId,
          observedAtMs,
          [current],
        )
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
                admissionId: `wallet-receive:${requiredText(current.operation.result.resultFingerprint)}`,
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
          operationRows: [
            { operationId: custodyOperationId, expectedRevision: current.revision + 1 },
          ],
        })
        for (const { proof } of verified.proofs) {
          admitExactAvailableWalletProofsFromDatabase(database, {
            mintUrl: current.operation.custodyContext.normalizedMint,
            proofs: [proof],
            asset: outcome
              ? { kind: 'Outcome', ...outcome, unit: 'msat', baseAsset: 'sat' }
              : { kind: 'sats', baseAsset: 'sat', unit: receiveUnitFromRecord(current) },
            nowMs: observedAtMs,
          })
        }
        if (isReceiveRecord(current)) {
          writeNativeCompletedActivity(database, {
            scopeId: current.scope.scopeId,
            sourceKind: 'wallet-receive',
            sourceId: current.operation.retainedOperationKey,
            type: 'deposit',
            amountMsat: creditedProofAmountMsat(
              verified.proofs.map(({ proof }) => proof),
              receiveUnitFromRecord(current),
            ),
            completedAtMs: observedAtMs,
            txId: current.operation.retainedOperationKey,
          })
        }
      },
      this.#transactionOptions(),
    )
  }

  #transactionOptions() {
    return this.#injectFault === undefined ? {} : { injectFault: this.#injectFault }
  }

  async #loadRecord(custodyOperationId: string) {
    const fence = this.#getFence()
    return withDurableCustodyFencedRead(this.#storage, fence, this.#now(), (database) => {
      const store = new DurableCustodySqliteStore(database)
      const record = store.getOperation(custodyOperationId)
      if (record === null) return null
      const exactAuthority = requiredAuthorityArtifact(record, store)
      const exactResult =
        record.operation.result.exactResult === null ? null : requiredResultArtifact(record, store)
      const sql = 'SELECT abort_reason FROM custody_operations WHERE operation_id=?'
      const reason =
        record.operation.state === 'aborted'
          ? database.prepare(sql).get(custodyOperationId)?.abort_reason
          : null
      return { record, exactAuthority, exactResult, reason: reason as ReceiveAbortReason }
    })
  }

  async #activePage() {
    const fence = this.#getFence()
    return withDurableCustodyFencedRead(this.#storage, fence, this.#now(), (database) => {
      const store = new DurableCustodySqliteStore(database)
      const cursor = store.getWalletReceiveRecoveryCursor(fence.scopeId)
      const page = store.listWalletReceiveActiveWorkPage(fence.scopeId, cursor)
      if (page.rows.length !== 0 || cursor === null) return page
      return store.listWalletReceiveActiveWorkPage(fence.scopeId)
    })
  }

  async #advanceRecoveryCursor(cursor: string | null): Promise<void> {
    const fence = this.#getFence()
    await withDurableCustodyUnitOfWork(this.#storage, fence, this.#now(), (database) => {
      new DurableCustodySqliteStore(database).setWalletReceiveRecoveryCursor(fence.scopeId, cursor)
    })
  }

  async #activeReceiveCount(): Promise<number> {
    const fence = this.#getFence()
    return withDurableCustodyFencedRead(this.#storage, fence, this.#now(), (database) =>
      new DurableCustodySqliteStore(database).countWalletReceiveActiveWork(fence.scopeId),
    )
  }

  #operationFromRecord(
    record: DurableCustodyRecord,
    exactAuthority: ReturnType<typeof requiredAuthorityArtifact>,
  ): DurableWalletReceiveOperation {
    const authority = assertDurableCustodyMintOperationAuthority(record, exactAuthority)
    const operation = requireDurableWalletOperationFromCustody(authority.operation)
    if (
      !isReceiveRecord(record) ||
      operation.operationId !== record.operation.retainedOperationKey ||
      operation.mintUrl !== record.operation.custodyContext.normalizedMint
    ) {
      throw new Error('daemon wallet receive authority is foreign')
    }
    if (operation.kind !== 'wallet-receive')
      throw new Error('daemon wallet receive kind is foreign')
    return operation
  }

  #verifiedProofs(
    record: DurableCustodyRecord,
    exactAuthority: ReturnType<typeof requiredAuthorityArtifact>,
    exactResult: ReturnType<typeof requiredResultArtifact> | null,
  ): Proof[] {
    return readDurableCustodyVerifiedMintResult({
      record,
      exactAuthority,
      exactResult:
        exactResult ??
        (() => {
          throw new Error('daemon wallet receive result artifact is missing')
        })(),
    }).proofs.map(({ proof }) => proof)
  }
}

function receiveKeysets(
  operation: ReturnType<typeof toDurableCustodyProofOperationInput>,
  wallet: CashuWalletLike,
) {
  const ids = new Set([
    ...operation.inputs.map(({ id }) => id),
    ...Object.values(operation.outputs).flatMap((outputs) =>
      outputs.map(({ blindedMessage }) => blindedMessage.id),
    ),
  ])
  return [...ids].map((id) => {
    if (!isV2KeysetId(id)) throw new Error('daemon wallet receive supports only V2 keysets')
    const keyset = wallet.getKeyset?.(id) as unknown as {
      id: string
      unit?: string
      keys: Record<string, string> | Record<number, string>
      fee?: number
      expiry?: number
      conditional?: unknown
      verify?: () => boolean
    }
    if (
      !keyset ||
      keyset.id !== id ||
      keyset.unit !== operation.metadata?.unit ||
      keyset.verify?.() !== true ||
      keyset.conditional !== undefined
    ) {
      throw new Error('daemon wallet receive keyset is invalid')
    }
    return {
      canonicalMintUrl: operation.mintUrl,
      id,
      unit: keyset.unit!,
      keys: Object.fromEntries(Object.entries(keyset.keys)),
      inputFeePpk: keyset.fee ?? 0,
      finalExpiry: keyset.expiry ?? null,
      identity: { kind: 'regular' as const },
    }
  })
}

function walletScope(fence: CustodyScopeFence): DurableCustodyScope {
  if (!fence.scopeId.startsWith('custody:wallet:'))
    throw new Error('daemon wallet receive scope is foreign')
  return {
    scopeKind: 'wallet',
    scopeId: fence.scopeId,
    walletId: fence.scopeId.slice('custody:wallet:'.length),
  }
}

function owner(fence: CustodyScopeFence, observedAtMs: number): DurableCustodyOwnerAuthorization {
  return { incarnationId: fence.incarnationId, fencingEpoch: fence.fencingEpoch, observedAtMs }
}

function selection(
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

function requiredAuthorityArtifact(record: DurableCustodyRecord, store: DurableCustodySqliteStore) {
  const row = store.getArtifact({
    scopeId: record.scope.scopeId,
    operationId: record.operation.operationId,
    expectedOperationRevision: record.revision,
    reference: record.operation.privateMaterial.exactPrivateMaterial,
  })
  if (row === null) throw new Error('daemon wallet receive private authority is missing')
  return row.artifact
}

function requiredResultArtifact(record: DurableCustodyRecord, store: DurableCustodySqliteStore) {
  const reference = record.operation.result.exactResult
  if (reference === null) throw new Error('daemon wallet receive result authority is missing')
  const row = store.getArtifact({
    scopeId: record.scope.scopeId,
    operationId: record.operation.operationId,
    expectedOperationRevision: record.revision,
    reference,
  })
  if (row === null) throw new Error('daemon wallet receive result artifact is missing')
  return row.artifact
}

function requiredLoadedResult(input: {
  readonly exactResult: ReturnType<typeof requiredResultArtifact> | null
}): ReturnType<typeof requiredResultArtifact> {
  if (input.exactResult === null)
    throw new Error('daemon wallet receive result artifact is missing')
  return input.exactResult
}

function requiredRecord(
  store: DurableCustodySqliteStore,
  operationId: string,
): DurableCustodyRecord {
  const record = store.getOperation(operationId)
  if (record === null) throw new Error('daemon wallet receive operation is missing')
  return record
}

function receiveUnit(operation: DurableWalletReceiveOperation): 'sat' | 'msat' {
  if (operation.unit !== 'sat' && operation.unit !== 'msat')
    throw new Error('daemon wallet receive unit is invalid')
  return operation.unit
}

function receiveUnitFromRecord(record: DurableCustodyRecord): 'sat' | 'msat' {
  if (
    record.operation.custodyContext.unit !== 'sat' &&
    record.operation.custodyContext.unit !== 'msat'
  )
    throw new Error('daemon wallet receive unit is invalid')
  return record.operation.custodyContext.unit
}

function isReceiveRecord(record: DurableCustodyRecord): boolean {
  return (
    record.operation.semanticKind === 'generic-receive' &&
    record.operation.retainedOperationKey.startsWith('wallet-receive:')
  )
}

interface StoredReceiveOutput {
  blindedMessage: { amount: number; id: string; B_: string }
  blindingFactor: string
  secret: string
  ephemeralE?: string
}

function toLegacyStoredOutput(
  output: DurableWalletReceiveOperation['preview']['keepOutputs'][number],
): StoredReceiveOutput {
  return {
    blindedMessage: {
      ...output.blindedMessage,
      amount: amountToNumber(output.blindedMessage.amount),
    },
    blindingFactor: BigInt(output.blindingFactor).toString(16),
    secret: Buffer.from(output.secret, 'utf8').toString('hex'),
    ...(output.ephemeralE === null ? {} : { ephemeralE: output.ephemeralE }),
  }
}

function isV2KeysetId(id: unknown): id is string {
  return typeof id === 'string' && /^01[0-9a-f]{64}$/.test(id)
}

function requiredText(value: string | null): string {
  if (value === null || value.length === 0)
    throw new Error('daemon wallet receive result authority is incomplete')
  return value
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
