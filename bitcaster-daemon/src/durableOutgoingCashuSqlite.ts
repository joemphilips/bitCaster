import type { DatabaseSync } from 'node:sqlite'
import { mapOutgoingCashuWithdrawalActivity } from '@bitcaster-market/client-sdk/outgoingCashuActivity'
import { NativeActivitySqlite } from './nativeActivitySqlite.ts'
import {
  decodeDurableOutgoingCashuTransfer,
  DURABLE_OUTGOING_CASHU_RECOVERY_BYTES_MAX,
  DURABLE_OUTGOING_CASHU_RECOVERY_PAGE_LIMIT_MAX,
  type DurableOutgoingCashuDuePage,
  type DurableOutgoingCashuRecoveryCursor,
  type DurableOutgoingCashuTransfer,
} from '@bitcaster-market/client-sdk/durableOutgoingCashuTransfer'
import {
  deriveDurableCustodyArtifactFingerprint,
  encodeBoundedDurableArtifact,
} from '@bitcaster-market/client-sdk/durableCustody'
import { createParticipationScoreDeliveryMetadata } from '@bitcaster-market/client-sdk/participationScoreDelivery'
import {
  createMarketFundingDeliveryMetadata,
  deriveMarketFundingProductBinding,
  assertMarketFundingOutcomeTransition,
  requireResolvedFundingRejection,
  type MarketFundingDeliveryInput,
} from '@bitcaster-market/client-sdk/marketFundingDelivery'

const TRANSFER_BYTES_MAX = DURABLE_OUTGOING_CASHU_RECOVERY_BYTES_MAX

export type MarketFundingProduct = Omit<
  MarketFundingDeliveryInput,
  'deliveryId' | 'requestedAmount'
>

export interface MarketFundingHead {
  readonly amountMsat: number
  readonly deliveryState: DurableOutgoingCashuTransfer['deliveryState']
  readonly createdAtMs: number
  readonly scopeId: string
  readonly recipientBinding: string
  readonly transferId: string
  readonly revision: number
  readonly accountSubject: string
  readonly conditionId: string
  readonly divisibility: number
  readonly mintUrl: string
  readonly unit: 'msat'
}

/** SQLite authority for one exact ordinary outgoing Cashu transfer. */
export class DurableOutgoingCashuSqliteStore {
  readonly #database: DatabaseSync

  constructor(database: DatabaseSync) {
    this.#database = database
  }

  put(input: {
    readonly scopeId: string
    readonly custodyOperationId: string
    readonly transfer: DurableOutgoingCashuTransfer
    readonly nowMs: number
  }): void {
    this.#put(input, false)
  }

  #put(
    input: {
      readonly scopeId: string
      readonly custodyOperationId: string
      readonly transfer: DurableOutgoingCashuTransfer
      readonly nowMs: number
    },
    admitNewFundingSequence: boolean,
  ): void {
    const transfer = decodeDurableOutgoingCashuTransfer(input.transfer)
    if (transfer.walletScopeId !== input.scopeId)
      throw new Error('outgoing transfer scope is foreign')
    if (!this.#hasWalletSendCustodyOperation(input))
      throw new Error('outgoing transfer custody operation is foreign')
    const body = encodeBoundedDurableArtifact(transfer, TRANSFER_BYTES_MAX)
    const fingerprint = deriveDurableCustodyArtifactFingerprint(transfer)
    const existing = this.get(input.scopeId, transfer.transferId)
    const previous = existing?.transfer
    if (
      (previous &&
        ['bearer-spent', 'reclaimed', 'refused', 'recipient-acknowledged'].includes(
          previous.deliveryState,
        ) &&
        previous.deliveryState !== transfer.deliveryState) ||
      (previous?.deliveryState === 'reclaim-prepared' &&
        !(
          ['delivery-pending', 'recipient-rejected', 'bearer-partial', 'bearer-spent'].includes(
            transfer.deliveryState,
          ) &&
          this.#database
            .prepare(
              "SELECT 1 FROM custody_operations WHERE scope_id=? AND retained_operation_key=? AND operation_state='aborted'",
            )
            .get(input.scopeId, previous.reclaim!.reclaimId)
        ) &&
        (!transfer.reclaim ||
          deriveDurableCustodyArtifactFingerprint(previous.reclaim) !==
            deriveDurableCustodyArtifactFingerprint({
              ...transfer.reclaim,
              completionEvidence: null,
            }))) ||
      (transfer.deliveryState === 'bearer-spent' && transfer.token?.unspentProofs?.length)
    )
      throw new Error('outgoing transfer integrity conflict')
    if (existing === null) {
      if (transfer.recipientSequence !== null && !admitNewFundingSequence) {
        throw new Error('market funding transfer requires its funding head CAS')
      }
      this.#putArtifact(input.scopeId, fingerprint, body, input.nowMs)
      this.#insert(input, transfer, fingerprint)
      this.#writeWithdrawalActivity(input.scopeId, transfer)
      return
    }
    if (
      existing.transfer.recipientSequence?.predecessorTransferId !==
      transfer.recipientSequence?.predecessorTransferId
    ) {
      throw new Error('outgoing transfer funding sequence conflicts')
    }
    if (
      existing.transfer.recipientSequence !== null &&
      (existing.transfer.deliveryIntent.policy !== 'durable-recipient-ack' ||
        transfer.deliveryIntent.policy !== 'durable-recipient-ack' ||
        existing.transfer.deliveryIntent.expectedSubject !==
          transfer.deliveryIntent.expectedSubject ||
        existing.transfer.deliveryIntent.opaqueProductBinding !==
          transfer.deliveryIntent.opaqueProductBinding ||
        existing.transfer.mintUrl !== transfer.mintUrl ||
        existing.transfer.unit !== transfer.unit ||
        existing.transfer.requestedAmount !== transfer.requestedAmount)
    ) {
      throw new Error('outgoing transfer funding authority conflicts')
    }
    if (existing.transfer.recipientSequence)
      assertMarketFundingOutcomeTransition(existing.transfer, transfer)
    if (existing.transfer.revision >= transfer.revision) {
      if (
        existing.custodyOperationId !== input.custodyOperationId ||
        existing.transfer.revision !== transfer.revision ||
        deriveDurableCustodyArtifactFingerprint(existing.transfer) !== fingerprint
      ) {
        throw new Error('outgoing transfer revision conflicts')
      }
      return
    }
    if (existing.transfer.revision + 1 !== transfer.revision) {
      throw new Error('outgoing transfer revision does not advance exactly')
    }
    this.#putArtifact(input.scopeId, fingerprint, body, input.nowMs)
    this.#update(input, transfer, fingerprint, existing.transfer.revision)
    this.#deleteUnreferencedArtifact(input.scopeId, existing.artifactId)
    this.#writeWithdrawalActivity(input.scopeId, transfer)
  }

  #writeWithdrawalActivity(scopeId: string, transfer: DurableOutgoingCashuTransfer): void {
    switch (transfer.deliveryIntent.policy) {
      case 'durable-recipient-ack':
        return
      case 'bearer-spend-classification':
        break
      default:
        throw new Error('outgoing transfer Activity policy is invalid')
    }
    const row = this.#database
      .prepare(
        `SELECT created_at_ms AS createdAtMs FROM daemon_outgoing_cashu_transfers
         WHERE scope_id = ? AND transfer_id = ?`,
      )
      .get(scopeId, transfer.transferId) as { createdAtMs: number } | undefined
    if (row === undefined) throw new Error('outgoing transfer Activity source is missing')
    const walletId = scopeId.slice('custody:wallet:'.length)
    const item = mapOutgoingCashuWithdrawalActivity({
      walletId,
      transfer,
      createdAtMs: row.createdAtMs,
    })
    if (item === null) throw new Error('outgoing transfer Activity is missing')
    new NativeActivitySqlite(this.#database).upsert({
      walletId,
      item,
      origin: 'native',
      sourceId: item.id,
    })
  }

  /** Read and validate one funding head without loading bearer material into the head. */
  readMarketFundingHead(input: {
    readonly scopeId: string
    readonly product: MarketFundingProduct
  }): MarketFundingHead | null {
    const recipientBinding = deriveMarketFundingProductBinding(input.product)
    const row = this.#database
      .prepare(
        `SELECT scope_id AS scopeId, recipient_binding AS recipientBinding,
           transfer_id AS transferId, revision, account_subject AS accountSubject,
           condition_id AS conditionId, divisibility, normalized_mint AS mintUrl, unit,
           (SELECT created_at_ms FROM daemon_outgoing_cashu_transfers AS t
            WHERE t.scope_id = h.scope_id AND t.transfer_id = h.transfer_id) AS createdAtMs
         FROM daemon_market_funding_heads AS h
         WHERE scope_id = ? AND recipient_binding = ?`,
      )
      .get(input.scopeId, recipientBinding) as
      | Omit<MarketFundingHead, 'deliveryState' | 'amountMsat'>
      | undefined
    if (row === undefined) return null
    const current = this.get(input.scopeId, row.transferId)?.transfer
    if (current === undefined) throw new Error('market funding head transfer is missing')
    const metadata = this.#assertFundingTransfer(input.product, current)
    if (
      row.scopeId !== input.scopeId ||
      row.recipientBinding !== recipientBinding ||
      row.accountSubject !== input.product.accountSubject ||
      row.conditionId !== input.product.conditionId ||
      row.divisibility !== input.product.divisibility ||
      row.mintUrl !== metadata.mintUrl ||
      row.unit !== input.product.unit ||
      !Number.isSafeInteger(row.revision) ||
      row.revision < 1
    ) {
      throw new Error('market funding head authority conflicts')
    }
    const amountMsat = Number(current.requestedAmount)
    if (!Number.isSafeInteger(amountMsat) || amountMsat < 1)
      throw new Error('Invalid payment amount')
    return { ...row, deliveryState: current.deliveryState, amountMsat }
  }

  /** Recover product metadata for a current or historical funding transfer. */
  readMarketFundingProductForTransfer(input: {
    readonly scopeId: string
    readonly transferId: string
  }): MarketFundingProduct | null {
    const transfer = this.get(input.scopeId, input.transferId)?.transfer
    if (transfer === undefined) return null
    if (transfer.recipientSequence === null) return null
    if (transfer.deliveryIntent.policy !== 'durable-recipient-ack') {
      throw new Error('market funding transfer authority conflicts')
    }
    const row = this.#database
      .prepare(
        `SELECT account_subject AS accountSubject, condition_id AS conditionId,
         divisibility, normalized_mint AS mintUrl, unit
       FROM daemon_market_funding_heads
       WHERE scope_id = ? AND recipient_binding = ?`,
      )
      .get(input.scopeId, transfer.deliveryIntent.opaqueProductBinding) as
      | MarketFundingProduct
      | undefined
    if (row === undefined) throw new Error('market funding head is missing')
    const product: MarketFundingProduct = { ...row }
    this.readMarketFundingHead({ scopeId: input.scopeId, product })
    this.#assertFundingTransfer(product, transfer)
    return product
  }

  /** Resolve the one exact indexed successor for a predecessor, including the initial null head. */
  findMarketFundingSuccessor(input: {
    readonly scopeId: string
    readonly product: MarketFundingProduct
    readonly predecessorTransferId: string | null
  }): DurableOutgoingCashuTransfer | null {
    const recipientBinding = deriveMarketFundingProductBinding(input.product)
    const row = this.#database
      .prepare(
        `SELECT transfer_id AS transferId
         FROM daemon_outgoing_cashu_transfers
         WHERE scope_id = ? AND recipient_binding = ? AND funding_sequence = 1
           AND funding_predecessor_transfer_id IS ?`,
      )
      .get(input.scopeId, recipientBinding, input.predecessorTransferId) as
      | { transferId: string }
      | undefined
    if (row === undefined) return null
    const transfer = this.get(input.scopeId, row.transferId)?.transfer
    if (transfer === undefined) throw new Error('market funding successor transfer is missing')
    this.#assertFundingTransfer(input.product, transfer)
    if (transfer.recipientSequence?.predecessorTransferId !== input.predecessorTransferId) {
      throw new Error('market funding successor sequence conflicts')
    }
    return transfer
  }

  /** Call inside the caller's custody unit of work after a fenced predecessor credit check. */
  putMarketFunding(input: {
    readonly scopeId: string
    readonly custodyOperationId: string
    readonly transfer: DurableOutgoingCashuTransfer
    readonly product: MarketFundingProduct
    readonly expectedPreviousTransferId: string | null
    readonly nowMs: number
  }): DurableOutgoingCashuTransfer {
    const transfer = decodeDurableOutgoingCashuTransfer(input.transfer)
    const metadata = this.#assertFundingTransfer(input.product, transfer)
    if (transfer.walletScopeId !== input.scopeId) throw new Error('market funding scope is foreign')
    if (transfer.recipientSequence?.predecessorTransferId !== input.expectedPreviousTransferId) {
      throw new Error('market funding sequence conflicts')
    }
    this.#database.exec('SAVEPOINT daemon_market_funding_put')
    try {
      const indexed = this.findMarketFundingSuccessor({
        scopeId: input.scopeId,
        product: input.product,
        predecessorTransferId: input.expectedPreviousTransferId,
      })
      if (indexed !== null) {
        const persisted = this.get(input.scopeId, indexed.transferId)
        if (
          persisted === null ||
          indexed.transferId !== transfer.transferId ||
          persisted.custodyOperationId !== input.custodyOperationId ||
          indexed.requestedAmount !== transfer.requestedAmount ||
          indexed.mintUrl !== transfer.mintUrl ||
          indexed.unit !== transfer.unit ||
          deriveDurableCustodyArtifactFingerprint(indexed.walletSendOperation) !==
            deriveDurableCustodyArtifactFingerprint(transfer.walletSendOperation) ||
          deriveDurableCustodyArtifactFingerprint(indexed.deliveryIntent) !==
            deriveDurableCustodyArtifactFingerprint(transfer.deliveryIntent)
        ) {
          throw new Error('market funding successor preparation conflicts')
        }
        this.#database.exec('RELEASE SAVEPOINT daemon_market_funding_put')
        return indexed
      }
      const head = this.readMarketFundingHead({ scopeId: input.scopeId, product: input.product })
      if ((head?.transferId ?? null) !== input.expectedPreviousTransferId) {
        throw new Error('market funding head changed')
      }
      if (head) {
        const previous = this.get(input.scopeId, head.transferId)?.transfer
        if (!previous) throw new Error('market funding predecessor is missing')
        requireResolvedFundingRejection(previous)
      }
      this.#put(input, true)
      const recipientBinding = deriveMarketFundingProductBinding(input.product)
      const result =
        head === null
          ? this.#database
              .prepare(
                `INSERT INTO daemon_market_funding_heads (
               scope_id, recipient_binding, transfer_id, revision, account_subject,
               condition_id, divisibility, normalized_mint, unit
             ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)`,
              )
              .run(
                input.scopeId,
                recipientBinding,
                transfer.transferId,
                input.product.accountSubject,
                input.product.conditionId,
                input.product.divisibility,
                metadata.mintUrl,
                input.product.unit,
              )
          : this.#database
              .prepare(
                `UPDATE daemon_market_funding_heads SET transfer_id = ?, revision = revision + 1
             WHERE scope_id = ? AND recipient_binding = ? AND transfer_id = ? AND revision = ?
               AND account_subject = ? AND condition_id = ? AND divisibility = ?
               AND normalized_mint = ? AND unit = ?`,
              )
              .run(
                transfer.transferId,
                input.scopeId,
                recipientBinding,
                head.transferId,
                head.revision,
                input.product.accountSubject,
                input.product.conditionId,
                input.product.divisibility,
                metadata.mintUrl,
                input.product.unit,
              )
      if (result.changes !== 1) throw new Error('market funding head CAS lost')
      this.#database.exec('RELEASE SAVEPOINT daemon_market_funding_put')
      return transfer
    } catch (error) {
      this.#database.exec('ROLLBACK TO SAVEPOINT daemon_market_funding_put')
      this.#database.exec('RELEASE SAVEPOINT daemon_market_funding_put')
      throw error
    }
  }

  #assertFundingTransfer(
    product: MarketFundingProduct,
    transfer: DurableOutgoingCashuTransfer,
  ): ReturnType<typeof createMarketFundingDeliveryMetadata> {
    const metadata = createMarketFundingDeliveryMetadata({
      ...product,
      deliveryId: transfer.transferId,
      requestedAmount: transfer.requestedAmount,
    })
    if (
      transfer.recipientSequence === null ||
      transfer.deliveryIntent.policy !== 'durable-recipient-ack' ||
      transfer.deliveryIntent.expectedSubject !== metadata.accountSubject ||
      transfer.deliveryIntent.opaqueProductBinding !== metadata.productBindingSha256 ||
      transfer.mintUrl !== metadata.mintUrl ||
      transfer.unit !== metadata.unit
    ) {
      throw new Error('market funding transfer authority conflicts')
    }
    return metadata
  }

  get(
    scopeId: string,
    transferId: string,
  ): {
    custodyOperationId: string
    artifactId: string
    transfer: DurableOutgoingCashuTransfer
  } | null {
    const row = this.#database
      .prepare(
        `SELECT transfer.custody_operation_id AS custodyOperationId,
           transfer.transfer_artifact_id AS artifactId,
           artifact.body AS transferBody, artifact.artifact_kind AS artifactKind,
           artifact.fingerprint AS artifactFingerprint, transfer.transfer_fingerprint AS transferFingerprint,
           transfer.normalized_mint AS normalizedMint,
           unit, requested_amount AS requestedAmount, delivery_state AS deliveryState,
           delivery_policy AS deliveryPolicy, recipient_binding AS recipientBinding,
           funding_sequence AS fundingSequence,
           funding_predecessor_transfer_id AS fundingPredecessorTransferId,
           due_at_ms AS dueAtMs, attempt_count AS attemptCount, transfer.revision AS revision
         FROM daemon_outgoing_cashu_transfers AS transfer
         JOIN custody_artifacts AS artifact
           ON artifact.scope_id = transfer.scope_id
          AND artifact.artifact_id = transfer.transfer_artifact_id
         WHERE transfer.scope_id = ? AND transfer.transfer_id = ?`,
      )
      .get(scopeId, transferId) as TransferRow | undefined
    return row === undefined ? null : decodeRow(scopeId, transferId, row)
  }

  listDue(input: {
    readonly scopeId: string
    readonly mintUrl: string | null
    readonly dueBeforeMs: number
    readonly cursor: DurableOutgoingCashuRecoveryCursor | null
    readonly limit: number
    readonly maximumBytes: number
  }): DurableOutgoingCashuDuePage {
    validatePage(input.limit, input.maximumBytes)
    const rows = this.#database
      .prepare(
        `SELECT transfer.transfer_id AS transferId,
           transfer.custody_operation_id AS custodyOperationId,
           transfer.transfer_artifact_id AS artifactId, artifact.body AS transferBody,
           artifact.artifact_kind AS artifactKind, artifact.fingerprint AS artifactFingerprint,
           transfer.transfer_fingerprint AS transferFingerprint,
           transfer.normalized_mint AS normalizedMint, transfer.unit,
           transfer.requested_amount AS requestedAmount, transfer.delivery_state AS deliveryState,
           transfer.delivery_policy AS deliveryPolicy, transfer.recipient_binding AS recipientBinding,
           transfer.funding_sequence AS fundingSequence,
           transfer.funding_predecessor_transfer_id AS fundingPredecessorTransferId,
           transfer.due_at_ms AS dueAtMs, transfer.attempt_count AS attemptCount,
           transfer.revision AS revision
         FROM daemon_outgoing_cashu_transfers AS transfer
         JOIN custody_artifacts AS artifact
           ON artifact.scope_id = transfer.scope_id
          AND artifact.artifact_id = transfer.transfer_artifact_id
         WHERE transfer.scope_id = ? AND (? IS NULL OR transfer.normalized_mint = ?) AND transfer.due_at_ms <= ?
           AND transfer.delivery_state IN ('prepared', 'delivery-pending', 'bearer-partial', 'reclaim-prepared')
           AND (? IS NULL OR transfer.due_at_ms > ? OR (transfer.due_at_ms = ? AND transfer.transfer_id > ?))
         ORDER BY transfer.due_at_ms, transfer.transfer_id LIMIT ?`,
      )
      .all(
        input.scopeId,
        input.mintUrl,
        input.mintUrl,
        input.dueBeforeMs,
        input.cursor?.dueAtMs ?? null,
        input.cursor?.dueAtMs ?? 0,
        input.cursor?.dueAtMs ?? 0,
        input.cursor?.transferId ?? '',
        input.limit + 1,
      ) as unknown as TransferPageRow[]
    let storedBytes = 0
    const transfers: DurableOutgoingCashuTransfer[] = []
    let hasMore = rows.length > input.limit
    for (const row of rows.slice(0, input.limit)) {
      if (row.transferBody.byteLength > input.maximumBytes && transfers.length === 0) {
        throw new Error('outgoing transfer exceeds its recovery byte budget')
      }
      if (storedBytes + row.transferBody.byteLength > input.maximumBytes) {
        hasMore = true
        break
      }
      transfers.push(decodeRow(input.scopeId, row.transferId, row).transfer)
      storedBytes += row.transferBody.byteLength
    }
    const last = transfers.at(-1)
    return {
      storedBytes,
      transfers,
      nextCursor:
        hasMore && last ? { dueAtMs: last.recovery.dueAtMs, transferId: last.transferId } : null,
    }
  }

  activeSummary(scopeId: string): { hasPending: boolean; hasBlockingPending: boolean } {
    const row = this.#database
      .prepare(
        `SELECT
           EXISTS (
             SELECT 1
             FROM daemon_outgoing_cashu_transfers
             WHERE scope_id = ?
               AND delivery_state IN ('prepared', 'delivery-pending', 'bearer-partial', 'reclaim-prepared')
           ) AS hasPending,
           EXISTS (
             SELECT 1
             FROM daemon_outgoing_cashu_transfers
             WHERE scope_id = ?
               AND delivery_state IN ('prepared', 'reclaim-prepared')
           ) AS hasBlockingPending`,
      )
      .get(scopeId, scopeId) as { hasPending: number; hasBlockingPending: number }
    return {
      hasPending: row.hasPending === 1,
      hasBlockingPending: row.hasBlockingPending === 1,
    }
  }

  /** Reserve one Score delivery or retire an observed credited predecessor. */
  preflightParticipationScoreDelivery(input: {
    readonly scopeId: string
    readonly transferId: string
    readonly amountMsat: number
    readonly purchasedTotal: number
    readonly accountSubject: string
    readonly mintUrl: string
    readonly nowMs: number
    readonly requireExactRequest?: boolean
  }): {
    readonly transferId: string
    readonly amountMsat: number
    readonly purchasedTotalEpoch: number
  } {
    return this.#selectParticipationScoreDelivery(input, true)
  }

  resolveParticipationScoreDelivery(input: {
    readonly scopeId: string
    readonly transferId: string
    readonly amountMsat: number
    readonly purchasedTotal: number
    readonly accountSubject: string
    readonly mintUrl: string
    readonly nowMs: number
    readonly requireExactRequest?: boolean
  }): {
    readonly transferId: string
    readonly amountMsat: number
    readonly purchasedTotalEpoch: number
  } {
    return this.#selectParticipationScoreDelivery(input, false)
  }

  #selectParticipationScoreDelivery(
    input: {
      readonly scopeId: string
      readonly transferId: string
      readonly amountMsat: number
      readonly purchasedTotal: number
      readonly accountSubject: string
      readonly mintUrl: string
      readonly nowMs: number
      readonly requireExactRequest?: boolean
    },
    commit: boolean,
  ): {
    readonly transferId: string
    readonly amountMsat: number
    readonly purchasedTotalEpoch: number
  } {
    assertPurchasedTotal(input.purchasedTotal)
    assertTransferId(input.transferId)
    assertParticipationScoreAmount(input.amountMsat)
    const pointer = this.#readParticipationScorePointer(input.scopeId)
    if (pointer !== null) {
      const current = this.get(input.scopeId, pointer.transferId)
      if (current !== null)
        this.#assertParticipationScorePointerTransfer({ pointer, current, input })
      const exactRequest =
        pointer.transferId === input.transferId &&
        pointer.amountMsat === input.amountMsat &&
        pointer.purchasedTotalEpoch === input.purchasedTotal
      const safelyRetirable =
        current?.transfer.deliveryState === 'recipient-acknowledged' &&
        input.purchasedTotal > pointer.purchasedTotalEpoch
      if (input.requireExactRequest === true && !exactRequest && !safelyRetirable) {
        throw new Error('Participation Score purchase conflicts with the active delivery')
      }
      if (current === null) {
        if (input.purchasedTotal <= pointer.purchasedTotalEpoch) return pointer
        if (commit) this.#deleteParticipationScorePointer(input.scopeId, pointer)
      } else {
        if (current.transfer.deliveryState !== 'recipient-acknowledged') return pointer
        if (input.purchasedTotal <= pointer.purchasedTotalEpoch) return pointer
        if (commit) this.#retireParticipationScorePointer(input.scopeId, pointer, current)
      }
    } else if (input.requireExactRequest === true) {
      const current = this.get(input.scopeId, input.transferId)
      if (current !== null) {
        this.#assertParticipationScorePointerTransfer({
          pointer: {
            transferId: input.transferId,
            amountMsat: input.amountMsat,
            purchasedTotalEpoch: input.purchasedTotal,
          },
          current,
          input,
        })
      }
    }
    if (!commit)
      return {
        transferId: input.transferId,
        amountMsat: input.amountMsat,
        purchasedTotalEpoch: input.purchasedTotal,
      }
    const inserted = this.#database
      .prepare(
        `INSERT INTO daemon_participation_score_delivery_pointers (
           scope_id, transfer_id, amount_msat, purchased_total_epoch, created_at_ms
         ) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(input.scopeId, input.transferId, input.amountMsat, input.purchasedTotal, input.nowMs)
    if (inserted.changes !== 1) throw new Error('Participation Score delivery pointer CAS lost')
    return {
      transferId: input.transferId,
      amountMsat: input.amountMsat,
      purchasedTotalEpoch: input.purchasedTotal,
    }
  }

  #readParticipationScorePointer(scopeId: string): {
    readonly transferId: string
    readonly amountMsat: number
    readonly purchasedTotalEpoch: number
  } | null {
    const row = this.#database
      .prepare(
        `SELECT transfer_id AS transferId, amount_msat AS amountMsat,
           purchased_total_epoch AS purchasedTotalEpoch
           FROM daemon_participation_score_delivery_pointers WHERE scope_id = ?`,
      )
      .get(scopeId) as
      | { transferId: string; amountMsat: number; purchasedTotalEpoch: number }
      | undefined
    if (row === undefined) return null
    assertTransferId(row.transferId)
    assertParticipationScoreAmount(row.amountMsat)
    assertPurchasedTotal(row.purchasedTotalEpoch)
    return row
  }

  #retireParticipationScorePointer(
    scopeId: string,
    pointer: {
      readonly transferId: string
      readonly amountMsat: number
      readonly purchasedTotalEpoch: number
    },
    current: {
      readonly custodyOperationId: string
      readonly artifactId: string
      readonly transfer: DurableOutgoingCashuTransfer
    },
  ): void {
    if (current.transfer.deliveryState !== 'recipient-acknowledged') {
      throw new Error('Participation Score delivery pointer is not acknowledged')
    }
    this.#deleteParticipationScorePointer(scopeId, pointer)
    this.#retireAcknowledgedParticipationScoreTransfer(scopeId, current)
  }

  #deleteParticipationScorePointer(
    scopeId: string,
    pointer: {
      readonly transferId: string
      readonly amountMsat: number
      readonly purchasedTotalEpoch: number
    },
  ): void {
    const pointerDeleted = this.#database
      .prepare(
        `DELETE FROM daemon_participation_score_delivery_pointers
         WHERE scope_id = ? AND transfer_id = ? AND amount_msat = ? AND purchased_total_epoch = ?`,
      )
      .run(scopeId, pointer.transferId, pointer.amountMsat, pointer.purchasedTotalEpoch)
    if (pointerDeleted.changes !== 1)
      throw new Error('Participation Score delivery pointer CAS lost')
  }

  #retireAcknowledgedParticipationScoreTransfer(
    scopeId: string,
    current: {
      readonly custodyOperationId: string
      readonly artifactId: string
      readonly transfer: DurableOutgoingCashuTransfer
    },
  ): void {
    const deleted = this.#database
      .prepare(
        `DELETE FROM daemon_outgoing_cashu_transfers
         WHERE scope_id = ? AND transfer_id = ? AND revision = ?
           AND delivery_state = 'recipient-acknowledged'
           AND delivery_policy = 'durable-recipient-ack' AND funding_sequence = 0`,
      )
      .run(scopeId, current.transfer.transferId, current.transfer.revision)
    if (deleted.changes !== 1) throw new Error('Participation Score delivery retirement CAS lost')
    this.#deleteUnreferencedArtifact(scopeId, current.artifactId)
  }

  #assertParticipationScorePointerTransfer(input: {
    readonly pointer: {
      readonly transferId: string
      readonly amountMsat: number
      readonly purchasedTotalEpoch: number
    }
    readonly current: {
      readonly custodyOperationId: string
      readonly artifactId: string
      readonly transfer: DurableOutgoingCashuTransfer
    }
    readonly input: {
      readonly accountSubject: string
      readonly mintUrl: string
    }
  }): void {
    const expected = createParticipationScoreDeliveryMetadata({
      deliveryId: input.pointer.transferId,
      accountSubject: input.input.accountSubject,
      mintUrl: input.input.mintUrl,
      requestedAmount: String(input.pointer.amountMsat),
    })
    const transfer = input.current.transfer
    if (
      transfer.transferId !== input.pointer.transferId ||
      transfer.requestedAmount !== expected.requestedAmount ||
      transfer.mintUrl !== expected.mintUrl ||
      transfer.unit !== 'msat' ||
      transfer.deliveryIntent.policy !== 'durable-recipient-ack' ||
      transfer.deliveryIntent.expectedSubject !== expected.accountSubject ||
      transfer.deliveryIntent.opaqueProductBinding !== expected.productBindingSha256 ||
      transfer.recipientSequence !== null
    ) {
      throw new Error('Participation Score delivery pointer authority conflicts')
    }
  }

  #hasWalletSendCustodyOperation(input: {
    readonly scopeId: string
    readonly custodyOperationId: string
    readonly transfer: DurableOutgoingCashuTransfer
  }): boolean {
    const row = this.#database
      .prepare(
        `SELECT 1 AS found
         FROM custody_operations
         WHERE scope_id = ?
           AND operation_id = ?
           AND retained_operation_key = ?
           AND semantic_kind = 'wallet-send'
           AND wallet_stage = 'send'`,
      )
      .get(
        input.scopeId,
        input.custodyOperationId,
        input.transfer.walletSendOperation.operationId,
      ) as { found: number } | undefined
    return row?.found === 1
  }

  #insert(
    input: { scopeId: string; custodyOperationId: string; nowMs: number },
    transfer: DurableOutgoingCashuTransfer,
    fingerprint: string,
  ): void {
    const result = this.#database
      .prepare(
        `INSERT INTO daemon_outgoing_cashu_transfers (
           scope_id, transfer_id, custody_operation_id, normalized_mint, unit,
           requested_amount, delivery_state, delivery_policy, recipient_binding,
           funding_sequence, funding_predecessor_transfer_id,
           due_at_ms, attempt_count, revision,
           transfer_artifact_id, transfer_fingerprint, created_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.scopeId,
        transfer.transferId,
        input.custodyOperationId,
        transfer.mintUrl,
        transfer.unit,
        transfer.requestedAmount,
        transfer.deliveryState,
        transfer.deliveryIntent.policy,
        recipientBinding(transfer),
        transfer.recipientSequence === null ? 0 : 1,
        transfer.recipientSequence?.predecessorTransferId ?? null,
        transfer.recovery.dueAtMs,
        transfer.recovery.attemptCount,
        transfer.revision,
        fingerprint,
        fingerprint,
        input.nowMs,
        input.nowMs,
      )
    if (result.changes !== 1) throw new Error('outgoing transfer insertion CAS lost')
  }

  #update(
    input: { scopeId: string; custodyOperationId: string; nowMs: number },
    transfer: DurableOutgoingCashuTransfer,
    fingerprint: string,
    expectedRevision: number,
  ): void {
    const result = this.#database
      .prepare(
        `UPDATE daemon_outgoing_cashu_transfers SET
           normalized_mint = ?, unit = ?, requested_amount = ?, delivery_state = ?, delivery_policy = ?, recipient_binding = ?,
           due_at_ms = ?, attempt_count = ?, revision = ?, transfer_artifact_id = ?,
           transfer_fingerprint = ?, updated_at_ms = MAX(created_at_ms, ?)
         WHERE scope_id = ? AND transfer_id = ? AND custody_operation_id = ? AND revision = ?`,
      )
      .run(
        transfer.mintUrl,
        transfer.unit,
        transfer.requestedAmount,
        transfer.deliveryState,
        transfer.deliveryIntent.policy,
        recipientBinding(transfer),
        transfer.recovery.dueAtMs,
        transfer.recovery.attemptCount,
        transfer.revision,
        fingerprint,
        fingerprint,
        input.nowMs,
        input.scopeId,
        transfer.transferId,
        input.custodyOperationId,
        expectedRevision,
      )
    if (result.changes !== 1) throw new Error('outgoing transfer update CAS lost')
  }

  #deleteUnreferencedArtifact(scopeId: string, artifactId: string): void {
    this.#database
      .prepare(
        `DELETE FROM custody_artifacts
         WHERE scope_id = ? AND artifact_id = ? AND artifact_kind = 'outgoing-transfer'
           AND NOT EXISTS (
             SELECT 1 FROM daemon_outgoing_cashu_transfers
             WHERE scope_id = ? AND transfer_artifact_id = ?
           )
           AND NOT EXISTS (
             SELECT 1 FROM custody_operation_artifact_links
             WHERE scope_id = ? AND artifact_id = ?
           )`,
      )
      .run(scopeId, artifactId, scopeId, artifactId, scopeId, artifactId)
  }

  #putArtifact(scopeId: string, artifactId: string, body: Uint8Array, nowMs: number): void {
    const result = this.#database
      .prepare(
        `INSERT INTO custody_artifacts (
           artifact_id, scope_id, artifact_kind, encoding, body, fingerprint,
           revision, private_material, created_at_ms
         ) VALUES (?, ?, 'outgoing-transfer', 'canonical-json', ?, ?, 0, 1, ?)
         ON CONFLICT(scope_id, artifact_id) DO NOTHING`,
      )
      .run(artifactId, scopeId, body, artifactId, nowMs)
    if (result.changes !== 0 && result.changes !== 1)
      throw new Error('outgoing transfer artifact CAS lost')
  }
}

interface TransferRow {
  readonly custodyOperationId: string
  readonly artifactId: string
  readonly transferBody: Uint8Array
  readonly artifactKind: string
  readonly artifactFingerprint: string
  readonly transferFingerprint: string
  readonly normalizedMint: string
  readonly unit: string
  readonly requestedAmount: string
  readonly deliveryState: string
  readonly deliveryPolicy: string
  readonly recipientBinding: string | null
  readonly fundingSequence: number
  readonly fundingPredecessorTransferId: string | null
  readonly dueAtMs: number
  readonly attemptCount: number
  readonly revision: number
}

interface TransferPageRow extends TransferRow {
  readonly transferId: string
}

function decodeRow(
  scopeId: string,
  transferId: string,
  row: TransferRow,
): { custodyOperationId: string; artifactId: string; transfer: DurableOutgoingCashuTransfer } {
  let decoded: unknown
  try {
    decoded = JSON.parse(new TextDecoder().decode(row.transferBody))
  } catch {
    throw new Error('outgoing transfer artifact is invalid')
  }
  const transfer = decodeDurableOutgoingCashuTransfer(decoded)
  if (
    transfer.walletScopeId !== scopeId ||
    transfer.transferId !== transferId ||
    transfer.mintUrl !== row.normalizedMint ||
    transfer.unit !== row.unit ||
    transfer.requestedAmount !== row.requestedAmount ||
    transfer.deliveryState !== row.deliveryState ||
    transfer.deliveryIntent.policy !== row.deliveryPolicy ||
    recipientBinding(transfer) !== row.recipientBinding ||
    (transfer.recipientSequence === null ? 0 : 1) !== row.fundingSequence ||
    (transfer.recipientSequence?.predecessorTransferId ?? null) !==
      row.fundingPredecessorTransferId ||
    transfer.recovery.dueAtMs !== row.dueAtMs ||
    transfer.recovery.attemptCount !== row.attemptCount ||
    transfer.revision !== row.revision ||
    row.artifactKind !== 'outgoing-transfer' ||
    row.artifactFingerprint !== row.transferFingerprint ||
    deriveDurableCustodyArtifactFingerprint(transfer) !== row.transferFingerprint
  ) {
    throw new Error('outgoing transfer row is foreign')
  }
  return { custodyOperationId: row.custodyOperationId, artifactId: row.artifactId, transfer }
}

function recipientBinding(transfer: DurableOutgoingCashuTransfer): string | null {
  return transfer.deliveryIntent.policy === 'durable-recipient-ack'
    ? transfer.deliveryIntent.opaqueProductBinding
    : null
}

function validatePage(limit: number, maximumBytes: number): void {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > DURABLE_OUTGOING_CASHU_RECOVERY_PAGE_LIMIT_MAX
  ) {
    throw new Error('outgoing transfer recovery limit is invalid')
  }
  if (
    !Number.isSafeInteger(maximumBytes) ||
    maximumBytes < 1 ||
    maximumBytes > DURABLE_OUTGOING_CASHU_RECOVERY_BYTES_MAX
  ) {
    throw new Error('outgoing transfer recovery byte limit is invalid')
  }
}

function assertPurchasedTotal(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error('Participation Score purchased total is invalid')
  }
}

function assertParticipationScoreAmount(value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0 || value % 1_000 !== 0) {
    throw new Error('Participation Score delivery amount is invalid')
  }
}

function assertTransferId(value: string): void {
  if (value.length < 1 || value.length > 16_384) {
    throw new Error('Participation Score delivery transfer identity is invalid')
  }
}
