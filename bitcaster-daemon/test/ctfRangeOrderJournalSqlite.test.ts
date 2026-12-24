import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import {
  appendRangePreparationConsolidation,
  bindRangePreparationAdmission,
  decodeCanonicalRangePreparation,
  encodeCanonicalRangePreparation,
  insertRangePreparation,
  linkRangePreparationSource,
  pageActiveRangePreparations,
  readActiveRangePreparationByClientOrderId,
  readRangePreparation,
  readRangePreparationOperationLinks,
  transitionRangePreparation,
} from '../src/ctfRangeOrderJournalSqlite.ts'
import { FINAL_PROFILE_SCHEMA_SQL } from '../src/profileSchemaManifest.ts'
import { configureDaemonStateSqlite } from '../src/stateSqlite.ts'
import { encodeCtfRangeOrderFeeConsentArtifact } from '@bitcaster-market/client-sdk/ctfRangeOrderJournal'

const SCOPE_ID = `custody:wallet:${'11'.repeat(32)}`
const MINT_URL = 'https://mint.example'
const CAPABILITY = {
  artifactId: '11111111-1111-4111-8111-111111111111',
  bindingDigest: '22'.repeat(32),
  artifactDigest: '33'.repeat(32),
  orderId: '44444444-4444-4444-8444-444444444444',
} as const

test('range preparation insert is exact and canonical bytes fail closed', (t) => {
  const database = createDatabase()
  t.after(() => database.close())
  seedProofOperation(database, 'source-1', 'reservation-source-1', 'source')
  const input = preparationInput('range-1', 'source-1', 'client-1', 10)

  const inserted = insertRangePreparation(database, input)
  const replayed = insertRangePreparation(database, input)
  const restored = readRangePreparation(database, SCOPE_ID, input.rangeOperationId)

  assert.equal(inserted.rangeOperationId, input.rangeOperationId)
  assert.equal(replayed.revision, 0)
  assert.equal(restored?.clientOrderId, input.clientOrderId)
  assert.equal(restored?.consolidateProofs, false)
  assert.equal(restored?.feeConsentBytes, null)
  assert.equal(
    Buffer.from(restored?.preparationBytes ?? []).toString('utf8'),
    '{"authorizationId":"authorization-range-1","rangeOperationId":"range-1"}',
  )
  assert.throws(
    () =>
      insertRangePreparation(database, {
        ...input,
        amountSubunits: input.amountSubunits * 2,
      }),
    /conflicts with its persisted authority/,
  )
  assert.throws(
    () =>
      insertRangePreparation(database, {
        ...input,
        consolidateProofs: true,
      }),
    /conflicts with its persisted authority/,
  )
  const feeConsentBytes = encodeCtfRangeOrderFeeConsentArtifact({
    settlementInputFeeSubunits: '1',
    sourcePreparationFeeSubunits: '1',
    consolidationFeeSubunits: '0',
    settlementAsset: { kind: 'regular', unit: 'msat' },
    sourcePreparationAsset: { kind: 'regular', unit: 'msat' },
    consolidationAsset: { kind: 'regular', unit: 'msat' },
    sourceMode: 'wallet-send',
  })
  assert.throws(
    () => insertRangePreparation(database, { ...input, feeConsentBytes }),
    /conflicts with its persisted authority/,
  )
  seedProofOperation(database, 'source-with-consent', 'reservation-with-consent', 'source')
  const withConsent = insertRangePreparation(database, {
    ...preparationInput('range-with-consent', 'source-with-consent', 'client-with-consent', 11),
    feeConsentBytes,
  })
  assert.deepEqual(withConsent.feeConsentBytes, feeConsentBytes)
  assert.throws(
    () =>
      insertRangePreparation(database, {
        ...preparationInput('range-foreign', 'source-foreign', 'client-foreign', 11),
        preparationBytes: Buffer.from('{"z":1, "a":2}'),
      }),
    /canonical/,
  )
  assert.throws(
    () =>
      insertRangePreparation(database, {
        ...preparationInput(
          'range-foreign-route',
          'source-foreign-route',
          'client-foreign-route',
          12,
        ),
        orderRouteId: 'condition-2-YES',
      }),
    /foreign condition/,
  )

  database
    .prepare(
      `UPDATE daemon_ctf_range_preparations
       SET preparation_body = ?
       WHERE scope_id = ? AND range_operation_id = ?`,
    )
    .run(Buffer.from('{"z":1,"a":2}'), SCOPE_ID, input.rangeOperationId)
  assert.throws(() => readRangePreparation(database, SCOPE_ID, input.rangeOperationId), /canonical/)
})

test('range preparation schema rejects partial capability and loose authority', (t) => {
  const database = createDatabase()
  t.after(() => database.close())
  const input = preparationInput('range-constraints', 'source-constraints', 'client-constraints', 1)
  const values = preparationValues(input)
  const statement = database.prepare(
    `INSERT INTO daemon_ctf_range_preparations (
       scope_id, range_operation_id, source_operation_id, authorization_id,
       client_order_id, order_route_id, normalized_mint, condition_id, unit,
       token_side, side, price_subunits, amount_subunits,
       minimum_fill_amount_subunits, consolidate_proofs, divisibility,
       authorization_expires_at_unix_seconds, preparation_body, lifecycle_state, revision,
       capability_artifact_id, capability_binding_digest, capability_artifact_digest,
       engine_order_id, created_at_ms, updated_at_ms
     ) VALUES (
       ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
     )`,
  )
  const insertPrepared = (candidate: ReturnType<typeof preparationInput>) =>
    statement.run(
      ...preparationValues(candidate),
      'prepared',
      0,
      null,
      null,
      null,
      null,
      candidate.createdAtMs,
      candidate.createdAtMs,
    )

  assert.throws(
    () =>
      statement.run(
        ...values.slice(0, 8),
        'sat',
        ...values.slice(9),
        'prepared',
        0,
        null,
        null,
        null,
        null,
        input.createdAtMs,
        input.createdAtMs,
      ),
    /constraint/,
  )
  assert.throws(
    () =>
      statement.run(
        ...values,
        'capability-bound',
        0,
        CAPABILITY.artifactId,
        null,
        CAPABILITY.artifactDigest,
        CAPABILITY.orderId,
        input.createdAtMs,
        input.createdAtMs,
      ),
    /constraint/,
  )

  for (const lifecycleState of ['order-requested', 'order-request-rejected']) {
    assert.throws(
      () =>
        statement.run(
          ...values,
          lifecycleState,
          1,
          CAPABILITY.artifactId,
          CAPABILITY.bindingDigest,
          CAPABILITY.artifactDigest,
          CAPABILITY.orderId,
          input.createdAtMs,
          input.createdAtMs,
        ),
      /constraint/,
    )
  }
  assert.throws(
    () => seedWalletProof(database, 'available', 'unexpected-reservation'),
    /constraint/,
  )
  for (const candidate of [
    { ...input, amountSubunits: 1_500 },
    { ...input, minimumFillAmountSubunits: 500 },
    { ...input, minimumFillAmountSubunits: 2_000 },
  ]) {
    assert.throws(() => insertPrepared(candidate), /constraint/)
  }
  assert.throws(
    () =>
      insertRangePreparation(database, {
        ...preparationInput('range-full-price', 'source-full-price', 'client-full-price', 2),
        priceSubunits: 1_000,
      }),
    /price/,
  )
  for (const [suffix, orderRouteId, conditionId] of [
    ['foreign', 'condition-2-YES', 'condition-1'],
    ['empty-suffix', 'condition-1-', 'condition-1'],
    ['nested-suffix', 'condition-1-YES-extra', 'condition-1'],
    ['pipe', 'condition-1|YES', 'condition-1'],
    ['route-leading-space', ' condition-1-YES', 'condition-1'],
    ['route-trailing-tab', 'condition-1-YES\t', 'condition-1'],
    ['condition-trailing-space', 'condition-1 -YES', 'condition-1 '],
  ] as const) {
    const candidate = {
      ...preparationInput(
        `range-raw-${suffix}`,
        `source-raw-${suffix}`,
        `client-raw-${suffix}`,
        10,
      ),
      orderRouteId,
      conditionId,
    }
    assert.throws(() => insertPrepared(candidate), /constraint/)
  }
})

test('source and consolidation links are exact, idempotent, and ordered', (t) => {
  const database = createDatabase()
  t.after(() => database.close())
  seedProofOperation(database, 'source-links', null, 'source')
  seedProofOperation(database, 'consolidation-0', null, 'consolidation')
  seedProofOperation(database, 'consolidation-1', null, 'consolidation')
  const input = preparationInput('range-links', 'source-links', 'client-links', 2)
  insertRangePreparation(database, input)

  const source = {
    scopeId: SCOPE_ID,
    rangeOperationId: input.rangeOperationId,
    sourceOperationId: input.sourceOperationId,
    reservationId: 'reservation-source-links',
  }
  linkRangePreparationSource(database, source)
  linkRangePreparationSource(database, source)
  appendRangePreparationConsolidation(database, {
    scopeId: SCOPE_ID,
    rangeOperationId: input.rangeOperationId,
    round: 1,
    operationId: 'consolidation-1',
    reservationId: 'reservation-consolidation-1',
  })
  appendRangePreparationConsolidation(database, {
    scopeId: SCOPE_ID,
    rangeOperationId: input.rangeOperationId,
    round: 0,
    operationId: 'consolidation-0',
    reservationId: 'reservation-consolidation-0',
  })

  const links = readRangePreparationOperationLinks(database, SCOPE_ID, input.rangeOperationId)
  assert.equal(links.source?.reservationId, source.reservationId)
  assert.equal(links.consolidations.length, 2)
  assert.equal(links.consolidations[0]?.round, 0)
  assert.equal(links.consolidations[1]?.round, 1)
  assert.throws(
    () =>
      appendRangePreparationConsolidation(database, {
        scopeId: SCOPE_ID,
        rangeOperationId: input.rangeOperationId,
        round: 0,
        operationId: 'consolidation-1',
        reservationId: 'reservation-consolidation-1',
      }),
    /conflicts with its persisted link/,
  )
  assert.throws(
    () =>
      database
        .prepare(
          `INSERT INTO daemon_ctf_range_consolidations (
             scope_id, range_operation_id, round, operation_id,
             reservation_id, operation_purpose
           ) VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          SCOPE_ID,
          input.rangeOperationId,
          2,
          'missing-operation',
          'reservation-missing',
          'ctf-range-authorization-consolidation',
        ),
    /FOREIGN KEY/,
  )
})

test('recovery reads a newer preparation row with an extra column', (t) => {
  const database = createDatabase()
  t.after(() => database.close())
  const input = preparationInput('range-a', 'source-a', 'client-a', 10)
  const original = insertRangePreparation(database, input)
  database.exec(`
    ALTER TABLE daemon_ctf_range_preparations ADD COLUMN future_metadata TEXT;
    UPDATE daemon_ctf_range_preparations SET future_metadata = 'opaque';
  `)

  const page = pageActiveRangePreparations(database, { scopeId: SCOPE_ID, limit: 10 })
  assert.equal(page.preparations.length, 1)
  assert.equal(page.preparations[0].clientOrderId, original.clientOrderId)
  assert.equal(page.preparations[0].revision, original.revision)
  assert.ok(Buffer.from(page.preparations[0].preparationBytes).equals(original.preparationBytes))
})

test('active recovery pages use lifecycle and retain submitted orders until terminal', (t) => {
  const database = createDatabase()
  t.after(() => database.close())
  for (const [index, suffix] of ['a', 'b', 'c', 'd'].entries()) {
    insertRangePreparation(
      database,
      preparationInput(`range-${suffix}`, `source-${suffix}`, `client-${suffix}`, 20 + index),
    )
  }
  transitionRangePreparation(database, {
    scopeId: SCOPE_ID,
    rangeOperationId: 'range-b',
    expectedRevision: 0,
    from: 'prepared',
    to: 'order-requested',
    updatedAtMs: 29,
  })
  bindRangePreparationAdmission(database, {
    scopeId: SCOPE_ID,
    rangeOperationId: 'range-b',
    expectedRevision: 1,
    capability: CAPABILITY,
    updatedAtMs: 30,
  })
  transitionRangePreparation(database, {
    scopeId: SCOPE_ID,
    rangeOperationId: 'range-c',
    expectedRevision: 0,
    from: 'prepared',
    to: 'terminal',
    updatedAtMs: 31,
  })
  insertSubmittedOrder(database, 'client-d')

  const page = pageActiveRangePreparations(database, {
    scopeId: SCOPE_ID,
    limit: 10,
  })
  assert.deepEqual(
    page.preparations.map(({ rangeOperationId }) => rangeOperationId),
    ['range-a', 'range-b', 'range-d'],
  )
  assert.equal(page.nextCursor, null)
  assert.equal(
    readActiveRangePreparationByClientOrderId(database, SCOPE_ID, 'client-d')?.rangeOperationId,
    'range-d',
  )
})

test('active recovery exposes bounded 256 and 257 preparation pages', (t) => {
  const database = createDatabase()
  t.after(() => database.close())
  for (let index = 0; index < 257; index += 1) {
    const suffix = index.toString().padStart(3, '0')
    insertRangePreparation(
      database,
      preparationInput(`range-${suffix}`, `source-${suffix}`, `client-${suffix}`, index),
    )
  }

  const first = pageActiveRangePreparations(database, { scopeId: SCOPE_ID, limit: 256 })
  assert.equal(first.preparations.length, 256)
  assert.equal(first.deferredCount, 1)
  assert.notEqual(first.nextCursor, null)
  const second = pageActiveRangePreparations(database, {
    scopeId: SCOPE_ID,
    limit: 256,
    after: first.nextCursor!,
  })
  assert.equal(second.preparations.length, 1)
  assert.equal(second.deferredCount, 0)
  assert.equal(second.nextCursor, null)
})

test('one-step lifecycle transitions and the admission binding use revision CAS', (t) => {
  const database = createDatabase()
  t.after(() => database.close())
  const input = preparationInput('range-transition', 'source-transition', 'client-transition', 5)
  insertRangePreparation(database, input)
  // The one-step path never writes capability-requested.
  assert.throws(
    () =>
      transitionRangePreparation(database, {
        scopeId: SCOPE_ID,
        rangeOperationId: input.rangeOperationId,
        expectedRevision: 0,
        from: 'prepared',
        to: 'capability-requested',
        updatedAtMs: 4,
      }),
    /transition is invalid/,
  )
  const requested = transitionRangePreparation(database, {
    scopeId: SCOPE_ID,
    rangeOperationId: input.rangeOperationId,
    expectedRevision: 0,
    from: 'prepared',
    to: 'order-requested',
    updatedAtMs: 4,
  })
  assert.equal(requested.updatedAtMs, input.createdAtMs)
  assert.equal(requested.capability, null)
  const submitted = bindRangePreparationAdmission(database, {
    scopeId: SCOPE_ID,
    rangeOperationId: input.rangeOperationId,
    expectedRevision: 1,
    capability: CAPABILITY,
    updatedAtMs: 6,
  })
  assert.equal(submitted.lifecycleState, 'order-submitted')
  assert.equal(submitted.revision, 2)
  assert.equal(submitted.capability?.orderId, CAPABILITY.orderId)
  assert.equal(insertRangePreparation(database, input).revision, 2)
  assert.equal(
    bindRangePreparationAdmission(database, {
      scopeId: SCOPE_ID,
      rangeOperationId: input.rangeOperationId,
      expectedRevision: 1,
      capability: CAPABILITY,
      updatedAtMs: 7,
    }).revision,
    2,
  )

  const rejectedInput = preparationInput('range-rejected', 'source-rejected', 'client-rejected', 9)
  insertRangePreparation(database, rejectedInput)
  transitionRangePreparation(database, {
    scopeId: SCOPE_ID,
    rangeOperationId: rejectedInput.rangeOperationId,
    expectedRevision: 0,
    from: 'prepared',
    to: 'order-requested',
    updatedAtMs: 9,
  })
  const rejected = transitionRangePreparation(database, {
    scopeId: SCOPE_ID,
    rangeOperationId: rejectedInput.rangeOperationId,
    expectedRevision: 1,
    from: 'order-requested',
    to: 'order-request-rejected',
    updatedAtMs: 10,
  })
  assert.equal(rejected.lifecycleState, 'order-request-rejected')
  assert.equal(rejected.capability, null)
  const terminal = transitionRangePreparation(database, {
    scopeId: SCOPE_ID,
    rangeOperationId: rejectedInput.rangeOperationId,
    expectedRevision: 2,
    from: 'order-request-rejected',
    to: 'terminal',
    updatedAtMs: 11,
  })
  assert.equal(terminal.lifecycleState, 'terminal')
})

test('a release 4 record keeps the transitions that end it', (t) => {
  const database = createDatabase()
  t.after(() => database.close())
  const input = preparationInput('range-release4', 'source-release4', 'client-release4', 5)
  insertRangePreparation(database, input)
  // Only the release 4 writer produced capability-bound. Recovery finds its
  // order or refunds it.
  database
    .prepare(
      `UPDATE daemon_ctf_range_preparations
       SET lifecycle_state = 'capability-bound', revision = 2,
           capability_artifact_id = ?, capability_binding_digest = ?,
           capability_artifact_digest = ?, engine_order_id = ?
       WHERE range_operation_id = ?`,
    )
    .run(
      CAPABILITY.artifactId,
      CAPABILITY.bindingDigest,
      CAPABILITY.artifactDigest,
      CAPABILITY.orderId,
      input.rangeOperationId,
    )
  assert.throws(
    () =>
      bindRangePreparationAdmission(database, {
        scopeId: SCOPE_ID,
        rangeOperationId: input.rangeOperationId,
        expectedRevision: 2,
        capability: { ...CAPABILITY, bindingDigest: '55'.repeat(32) },
        updatedAtMs: 7,
      }),
    /revision or lifecycle changed/,
  )
  const submitted = transitionRangePreparation(database, {
    scopeId: SCOPE_ID,
    rangeOperationId: input.rangeOperationId,
    expectedRevision: 2,
    from: 'capability-bound',
    to: 'order-submitted',
    updatedAtMs: 7,
  })
  assert.equal(submitted.revision, 3)
  assert.throws(
    () =>
      transitionRangePreparation(database, {
        scopeId: SCOPE_ID,
        rangeOperationId: input.rangeOperationId,
        expectedRevision: 2,
        from: 'capability-bound',
        to: 'submission-rejected',
        updatedAtMs: 8,
      }),
    /transition is invalid/,
  )
  assert.equal(
    transitionRangePreparation(database, {
      scopeId: SCOPE_ID,
      rangeOperationId: input.rangeOperationId,
      expectedRevision: 3,
      from: 'order-submitted',
      to: 'terminal',
      updatedAtMs: 9,
    }).lifecycleState,
    'terminal',
  )
})

function createDatabase(): DatabaseSync {
  const database = new DatabaseSync(':memory:')
  configureDaemonStateSqlite(database)
  database.exec(FINAL_PROFILE_SCHEMA_SQL.join(';\n'))
  database
    .prepare(
      `INSERT INTO custody_scopes (
         scope_id, scope_kind, wallet_id, wallet_seed_digest, created_at_ms
       ) VALUES (?, 'wallet', ?, ?, 0)`,
    )
    .run(SCOPE_ID, '11'.repeat(32), '22'.repeat(32))
  return database
}

function preparationInput(
  rangeOperationId: string,
  sourceOperationId: string,
  clientOrderId: string,
  createdAtMs: number,
) {
  return {
    scopeId: SCOPE_ID,
    rangeOperationId,
    sourceOperationId,
    authorizationId: `authorization-${rangeOperationId}`,
    clientOrderId,
    orderRouteId: 'condition-1-YES',
    normalizedMint: MINT_URL,
    conditionId: 'condition-1',
    unit: 'msat' as const,
    tokenSide: 'Outcome' as const,
    side: 'Buy' as const,
    priceSubunits: 500,
    amountSubunits: 1_000,
    minimumFillAmountSubunits: 1_000,
    consolidateProofs: false,
    divisibility: 1_000,
    authorizationExpiresAtUnixSeconds: 2_000_000_000,
    preparationBytes: encodeCanonicalRangePreparation({
      rangeOperationId,
      authorizationId: `authorization-${rangeOperationId}`,
    }),
    feeConsentBytes: null,
    createdAtMs,
  }
}

function preparationValues(input: ReturnType<typeof preparationInput>): unknown[] {
  decodeCanonicalRangePreparation(input.preparationBytes)
  return [
    input.scopeId,
    input.rangeOperationId,
    input.sourceOperationId,
    input.authorizationId,
    input.clientOrderId,
    input.orderRouteId,
    input.normalizedMint,
    input.conditionId,
    input.unit,
    input.tokenSide,
    input.side,
    input.priceSubunits,
    input.amountSubunits,
    input.minimumFillAmountSubunits,
    input.consolidateProofs ? 1 : 0,
    input.divisibility,
    input.authorizationExpiresAtUnixSeconds,
    input.preparationBytes,
  ]
}

let artifactSequence = 1

function seedProofOperation(
  database: DatabaseSync,
  operationId: string,
  reservationId: string | null,
  purpose: 'source' | 'consolidation',
): void {
  const requestArtifactId = testArtifactId()
  const outputArtifactId = testArtifactId()
  insertArtifact(database, requestArtifactId, 'exact-request')
  insertArtifact(database, outputArtifactId, 'output-plan')
  database
    .prepare(
      `INSERT INTO target_proof_operations (
         operation_id, scope_id, kind, purpose, state, normalized_mint,
         request_artifact_id, output_artifact_id, result_artifact_id,
         result_proofs_digest, input_count, input_amount, last_error,
         reservation_id, created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, 'prepared', ?, ?, ?, NULL, NULL, 0, 0, NULL, ?, 0, 0)`,
    )
    .run(
      operationId,
      SCOPE_ID,
      purpose === 'source' ? 'wallet-send' : 'proof-consolidation',
      purpose === 'source'
        ? 'ctf-range-authorization-source'
        : 'ctf-range-authorization-consolidation',
      MINT_URL,
      requestArtifactId,
      outputArtifactId,
      reservationId,
    )
}

function insertArtifact(
  database: DatabaseSync,
  artifactId: string,
  kind: 'exact-request' | 'output-plan',
): void {
  database
    .prepare(
      `INSERT INTO custody_artifacts (
         artifact_id, scope_id, artifact_kind, encoding, body, fingerprint,
         revision, private_material, created_at_ms
       ) VALUES (?, ?, ?, 'canonical-json', ?, ?, 0, 0, 0)`,
    )
    .run(artifactId, SCOPE_ID, kind, Buffer.from('{}'), 'aa'.repeat(32))
}

function testArtifactId(): string {
  const id = artifactSequence.toString(16).padStart(64, '0')
  artifactSequence += 1
  return id
}

function insertSubmittedOrder(database: DatabaseSync, clientOrderId: string): void {
  database
    .prepare(
      `INSERT INTO daemon_orders (
         order_id, scope_id, market_id, status, revision, client_order_id,
         base_asset, divisibility, engine_status_present, created_at_ms, updated_at_ms
       ) VALUES (?, ?, 'condition-1-YES', 'resting', 0, ?, 'sat', 1000, 0, 0, 0)`,
    )
    .run(`engine-${clientOrderId}`, SCOPE_ID, clientOrderId)
}

function seedWalletProof(
  database: DatabaseSync,
  state: 'available' | 'reserved',
  reservedBy: string | null,
): void {
  database
    .prepare(
      `INSERT INTO target_wallet_proofs (
         proof_id, scope_id, normalized_mint, unit, keyset_id, amount,
         secret, signature, proof_body, state, reserved_by, asset_kind,
         condition_id, outcome_set_id, base_asset, created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, 'msat', 'keyset', 1, 'secret', 'signature', ?,
         ?, ?, 'sats', NULL, NULL, 'sat', 0, 0)`,
    )
    .run('bb'.repeat(32), SCOPE_ID, MINT_URL, Buffer.from('{}'), state, reservedBy)
}
