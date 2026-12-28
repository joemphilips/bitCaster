import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import {
  applyDurableCustodyTransaction,
  createDurableCustodyArtifactReference,
  deriveDurableCustodyArtifactFingerprint,
  prepareDurableCustodyExactArtifact,
} from '@bitcaster-market/client-sdk/durableCustody'
import {
  assertDurableCustodyMintOperationAuthority,
  prepareDurableCustodyMintOperationAuthority,
  prepareDurableCustodyVerifiedMintResult,
} from '@bitcaster-market/client-sdk/durableCustodyMintResult'
import {
  bindNewDurableCustodyProofOperation,
  createDurableCustodyProofOperation,
} from '@bitcaster-market/client-sdk/durableCustodyProofOperationRecord'
import {
  requireDurableWalletOperationFromCustody,
  toDurableCustodyProofOperationInput,
  type DurableFunderShareOperation,
} from '@bitcaster-market/client-sdk/durableWalletOperation'
import {
  shareOutputs,
  type FunderShareScope,
  type FunderShareStore,
} from '@bitcaster-market/client-sdk/funderShareCashOut'
import { DurableCustodySqliteStore } from './durableCustodySqliteStore.ts'
import { DurableCustodyTransactionSqlite } from './durableCustodyTransactionSqlite.ts'
import {
  withDurableCustodyFencedRead,
  withDurableCustodyUnitOfWork,
} from './durableCustodyUnitOfWork.ts'
import {
  admitVerifiedReceive,
  owner,
  requiredAuthorityArtifact,
  requiredRecord,
  selection,
  stageVerifiedReceive,
  walletScope,
} from './nativeBolt11MintQuoteCoordinator.ts'
import { writeNativeCompletedActivity } from './nativeCompletedActivity.ts'
import type { CustodyScopeFence } from './profileFencing.ts'
import { commitDaemonCounterTranscript, readDaemonCounterSnapshots } from './state.ts'
import type { DaemonStateSqliteSession } from './stateSqlite.ts'

// The SDK retained key identifies the exact attempt. The indexed reservation key
// orders all attempts for one account, mint and condition, even across key rotation.
function group(scope: FunderShareScope) {
  return 'funder-share:' + deriveDurableCustodyArtifactFingerprint(scope) + ':'
}

function scopeOf({ preview, mintUrl }: DurableFunderShareOperation): FunderShareScope {
  const { amountMsat, plan, ...scope } = preview
  return { ...scope, mintUrl }
}

function readAttempt(store: DurableCustodySqliteStore, id: string) {
  const record = requiredRecord(store, id)
  const exactAuthority = requiredAuthorityArtifact(record, store)
  const authority = assertDurableCustodyMintOperationAuthority(record, exactAuthority)
  const plan = requireDurableWalletOperationFromCustody(authority.operation)
  if (
    plan.kind !== 'funder-share' ||
    record.operation.semanticKind !== 'generic-receive' ||
    record.operation.reservation.inputs.length !== 0 ||
    record.operation.custodyContext.unit !== 'msat' ||
    record.operation.custodyContext.normalizedMint !== plan.mintUrl ||
    record.scope.scopeKind !== 'wallet' ||
    record.scope.walletId !== plan.preview.walletId ||
    !record.operation.reservation.reservationId.startsWith(group(scopeOf(plan)))
  )
    throw new Error('Foreign funder share authority')
  return { record, plan, exactAuthority }
}

function* readShares(db: DatabaseSync, scopeId: string, accountSubject?: string) {
  const store = new DurableCustodySqliteStore(db)
  for (const row of db
    .prepare(
      `SELECT operation_id, operation_state FROM custody_operations WHERE scope_id = ?
     AND retained_operation_key GLOB 'funder-share:*'
     AND request_path NOT LIKE '%/allocation/return'
     AND operation_state IN ('dispatch-intent', 'transport-attempted', 'reconciled')`,
    )
    .iterate(scopeId)) {
    const { plan } = readAttempt(store, String(row.operation_id))
    if (accountSubject !== undefined && plan.preview.accountSubject !== accountSubject) continue
    yield { plan, paid: row.operation_state === 'reconciled' }
  }
}

/** The mint of the open or paid plans, or null before the first plan. */
export function funderShareMint(
  db: DatabaseSync,
  scopeId: string,
  accountSubject: string,
  conditionId: string,
) {
  for (const { plan } of readShares(db, scopeId, accountSubject))
    if (plan.preview.conditionId === conditionId) return plan.mintUrl
  return null
}

export function unfinishedFunderShares(db: DatabaseSync, scopeId: string, accountSubject?: string) {
  const shares = new Map<string, { conditionId: string; amountMsat: number; mintUrl: string }>()
  for (const { plan, paid } of readShares(db, scopeId, accountSubject)) {
    if (paid) continue
    const { conditionId, amountMsat } = plan.preview
    shares.set(group(scopeOf(plan)), { conditionId, amountMsat, mintUrl: plan.mintUrl })
  }
  return [...shares.values()]
}

// An aborted receive has no successor result. Retain the engine's terminal
// disposition separately from proof admission, only for a verified foreign payment.
function elsewhereReceipt(scopeId: string, operationId: string, expectedOperationRevision: number) {
  const artifact = prepareDurableCustodyExactArtifact({ operationId, state: 'paid-elsewhere' })
  return {
    scopeId,
    operationId,
    expectedOperationRevision,
    artifact,
    reference: createDurableCustodyArtifactReference(`artifact:${operationId}:result`, artifact),
  }
}

function returnPath(conditionId: string) {
  return `/api/v1/markets/${conditionId}/allocation/return`
}

export function numericPages(db: DatabaseSync, scopeId: string, scope: FunderShareScope) {
  if (scopeId !== 'custody:wallet:' + scope.walletId) throw new Error('Foreign wallet')
  const plans: DurableFunderShareOperation[] = []
  let paid: number | undefined
  let openPage: { page: number; createdAtMs: number } | null = null
  const unknownPages: number[] = []
  const store = new DurableCustodySqliteStore(db)
  for (const row of db
    .prepare(
      `SELECT operation_id, operation_state, revision, created_at_ms FROM custody_operations
       WHERE scope_id = ? AND request_path = ? ORDER BY reservation_id`,
    )
    .iterate(scopeId, returnPath(scope.conditionId))) {
    const id = String(row.operation_id)
    const { plan } = readAttempt(store, id)
    const { page } = plan.preview
    if (page === undefined || !isDeepStrictEqual(scopeOf(plan), { ...scope, page }))
      throw new Error('Foreign numeric page')
    if (row.operation_state === 'aborted') {
      if (store.getArtifact(elsewhereReceipt(scopeId, id, Number(row.revision))))
        unknownPages.push(page)
    } else if (row.operation_state === 'reconciled') {
      if (page === scope.page) paid = plan.preview.amountMsat
    } else {
      if (page === scope.page) plans.push(plan)
      openPage ??= { page, createdAtMs: Number(row.created_at_ms) }
    }
  }
  return { openPage, unknownPages: unknownPages.sort((a, b) => a - b), plans, paid }
}

function attempts(db: DatabaseSync, scopeId: string, scope: FunderShareScope) {
  if (scopeId !== 'custody:wallet:' + scope.walletId) throw new Error('Foreign share wallet')
  const store = new DurableCustodySqliteStore(db)
  const open: ReturnType<typeof readAttempt>[] = []
  const prefix = group(scope)
  let ordinal = 0
  for (const row of db
    .prepare(
      `SELECT operation_id, operation_state, revision FROM custody_operations
     WHERE scope_id = ? AND reservation_id GLOB ? ORDER BY reservation_id`,
    )
    .iterate(scopeId, prefix + '*')) {
    ordinal++
    const id = String(row.operation_id)
    if (
      row.operation_state === 'aborted' &&
      !store.getArtifact(elsewhereReceipt(scopeId, id, Number(row.revision)))
    )
      continue
    const attempt = readAttempt(store, id)
    const amountMsat = attempt.plan.preview.amountMsat
    if (row.operation_state === 'reconciled') return { state: 'paid' as const, amountMsat }
    if (row.operation_state === 'aborted') return { state: 'paid-elsewhere' as const, amountMsat }
    open.push(attempt)
  }
  return { state: 'open' as const, open, prefix, ordinal }
}

export function createNativeFunderShareStore(
  storage: DaemonStateSqliteSession,
  fence: CustodyScopeFence,
) {
  const { scopeId } = fence
  return {
    async load(scope) {
      return withDurableCustodyFencedRead(
        storage,
        fence,
        Date.now(),
        (db) => {
          const saved = attempts(db, scopeId, scope)
          if (saved.state !== 'open') return saved
          return { state: saved.state, plans: saved.open.map(({ plan }) => plan) }
        },
        { snapshot: true },
      )
    },
    async readCounter(scope, keysetId) {
      if (scopeId !== 'custody:wallet:' + scope.walletId) throw new Error('Foreign share wallet')
      const [snapshot] = await readDaemonCounterSnapshots({
        storage,
        mutation: { fence, observedAtMs: Date.now() },
        keysetIds: [keysetId],
        binding: { normalizedMint: scope.mintUrl, unit: 'msat' },
      })
      return snapshot.nextCounter
    },
    async append(scope, previousId, plan, change, keyset) {
      const { keysetId, counterStart, counterCount } = plan.preview.plan
      if (
        !isDeepStrictEqual(scopeOf(plan), scope) ||
        keyset.id !== keysetId ||
        keyset.unit !== 'msat' ||
        change.keysetId !== keysetId ||
        counterStart !== (change.expectedNextCounter ?? 0) ||
        counterStart + counterCount !== change.nextCounter
      )
        throw new Error('Foreign funder share reservation')
      const operation = toDurableCustodyProofOperationInput(plan)
      const authority = prepareDurableCustodyMintOperationAuthority({
        operation,
        exactTransportRequest:
          scope.page === undefined
            ? undefined
            : prepareDurableCustodyExactArtifact({ page: scope.page, outputs: shareOutputs(plan) }),
        keysets: [
          {
            canonicalMintUrl: scope.mintUrl,
            id: keysetId,
            unit: keyset.unit,
            keys: keyset.keys,
            inputFeePpk: keyset.input_fee_ppk ?? 0,
            finalExpiry: keyset.final_expiry ?? null,
            identity: { kind: 'regular' },
          },
        ],
      })
      const now = Date.now()
      await withDurableCustodyUnitOfWork(storage, fence, now, (db) => {
        const saved = attempts(db, scopeId, scope)
        if (
          saved.state !== 'open' ||
          (saved.open.at(-1)?.plan.operationId ?? null) !== previousId ||
          (scope.page === undefined &&
            saved.open.some((a) => a.plan.preview.amountMsat !== plan.preview.amountMsat))
        )
          throw new Error('Stale funder share plan')
        const artifacts = {
          requestBody: authority.exactRequest,
          output: authority.exactOutput,
          privateMaterial: authority.exactAuthority,
        }
        const record = createDurableCustodyProofOperation({
          scope: walletScope(fence),
          operation,
          facts: authority.facts,
          inventoryAccountId: null,
          reservationId: saved.prefix + String(saved.ordinal).padStart(16, '0'),
          exactBoundary: {
            method: 'POST',
            path:
              scope.page !== undefined
                ? returnPath(scope.conditionId)
                : `/api/v1/markets/${scope.conditionId}/funder-share/payment`,
            idempotencyKey: plan.operationId,
            ...artifacts,
          },
        })
        commitDaemonCounterTranscript(
          db,
          scopeId,
          { normalizedMint: scope.mintUrl, unit: 'msat' },
          {
            snapshots: () => [{ keysetId, nextCounter: change.expectedNextCounter }],
            changes: () => [change],
          },
          now,
        )
        applyDurableCustodyTransaction(
          new DurableCustodyTransactionSqlite(db, scopeId, now),
          selection(record, owner(fence, now), null),
          (selected) => bindNewDurableCustodyProofOperation(selected, record, artifacts),
        )
      })
    },
    async close(scope, plans, result) {
      const now = Date.now()
      await withDurableCustodyUnitOfWork(storage, fence, now, (db) => {
        const saved = attempts(db, scopeId, scope)
        if (
          saved.state !== 'open' ||
          !plans.length ||
          !isDeepStrictEqual(
            saved.open.map((a) => a.plan),
            plans,
          )
        )
          throw new Error('Stale funder share completion')
        const store = new DurableCustodySqliteStore(db)
        const authorization = owner(fence, now)
        const winner =
          result.state === 'paid'
            ? saved.open.find((a) => a.plan.operationId === result.operationId)
            : undefined
        if (result.state === 'paid') {
          if (!winner) throw new Error('Unknown funder share winner')
          const { record, exactAuthority, plan } = winner
          const verified = prepareDurableCustodyVerifiedMintResult({
            record,
            exactAuthority,
            result: { receive: result.proofs },
          })
          stageVerifiedReceive(db, fence, now, record, verified)
          admitVerifiedReceive(
            db,
            fence,
            now,
            requiredRecord(store, record.operation.operationId),
            verified,
          )
          writeNativeCompletedActivity(db, {
            scopeId,
            sourceKind: 'funder-share',
            sourceId: deriveDurableCustodyArtifactFingerprint(scope),
            type: 'payout_claimed',
            amountMsat: plan.preview.amountMsat,
            completedAtMs: now,
          })
        }
        for (const attempt of saved.open) {
          if (attempt === winner) continue
          // readAttempt requires an output-only share. There are no inputs
          // to release and no evidence of unspent predecessors is implied.
          const { record } = attempt
          const { operationId } = record.operation
          const expectedRevision = record.revision
          const transaction = new DurableCustodyTransactionSqlite(db, scopeId, now, [record])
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
          if (result.state === 'paid-elsewhere' && attempt === saved.open[0]) {
            const receipt = elsewhereReceipt(scopeId, operationId, expectedRevision + 1)
            store.putArtifact({
              ...receipt,
              expectedArtifactRevision: null,
              createdAtMs: now,
            })
            db.prepare(
              `INSERT INTO custody_operation_artifact_links
                 (scope_id, operation_id, link_kind, position, artifact_id)
               VALUES (?, ?, 'result', 0, ?)`,
            ).run(scopeId, operationId, receipt.reference.artifactId)
          }
        }
      })
    },
  } satisfies FunderShareStore
}
