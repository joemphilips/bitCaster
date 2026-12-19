import assert from 'node:assert/strict'
import { test } from 'node:test'
import { finalizeEvent } from 'nostr-tools/pure'
import { bytesToHex } from '@noble/hashes/utils.js'
import { readMintConditionResolution, recordedConditionResult } from '../src/conditionResolution.ts'
import {
  assertOracleFirstSigningAllowed,
  mintRecordPublicationEvidence,
  OracleFirstSigningRefusedError,
  OraclePublicationConflictError,
  savedAttestationWitness,
  oraclePublicationDeliveryPending,
  oraclePublicationState,
  oraclePublicationTerminal,
  publishOracleOutcome,
  retryOraclePublication,
  snapshotOraclePublicationRecord,
  startOraclePublication,
  mergeOraclePublicationRecords,
  type OraclePublicationAdapters,
  type OraclePublicationFailureStage,
  type OraclePublicationRecord,
  type VerifiedOraclePublicationEvidence,
} from '../src/oraclePublication.ts'
import {
  oracleFixture,
  oracleTestKey,
  otherOracleTestKey,
  signedExplanation,
} from './fixtures/oraclePublication.ts'
import {
  attestableCtfConditionFixture,
  fixtureOracleKey,
  signedCtfAttestationEventFixture,
} from './support/ctfAnnouncementFixture.ts'

/** A native oracle publication of YES whose condition the mint registered. */
function mintRecordedPublication() {
  const eventId = 'mint-recorded-publication'
  const oracle = attestableCtfConditionFixture({ outcomes: ['YES', 'NO'], eventId, winner: 'YES' })
  const key = fixtureOracleKey()
  const announcement = finalizeEvent(
    { kind: 88, created_at: 1_700_000_000, tags: [], content: 'announcement' },
    key,
  )
  const content = signedCtfAttestationEventFixture({
    eventId,
    outcome: 'YES',
    signature: oracle.signature,
  }).content
  const attestation = finalizeEvent(
    { kind: 89, created_at: 1_700_000_001, tags: [['e', announcement.id]], content },
    key,
  )
  const binding = {
    conditionId: oracle.registration.condition_id,
    oracleEventId: eventId,
    oraclePubkey: oracle.oraclePublicKey,
    outcomes: ['YES', 'NO'],
    announcementEventJson: JSON.stringify(announcement),
  }
  const artifact = {
    attestationHex: bytesToHex(Uint8Array.from(atob(content), (char) => char.charCodeAt(0))),
    eventJson: JSON.stringify(attestation),
  }
  const oracleSig = {
    oracle_pubkey: oracle.oraclePublicKey,
    oracle_sig: oracle.signature,
    outcome: 'YES',
  }
  const record = (attestationRecord?: unknown) =>
    readMintConditionResolution({
      condition: {
        ...oracle.registration,
        registered_at: 1_700_000_000,
        keysets: {},
        ...(attestationRecord === undefined ? {} : { attestation: attestationRecord }),
      },
      mintUrl: 'https://mint.example',
      conditionId: binding.conditionId,
      allowInsecureLoopbackHttp: false,
    })
  return { binding, artifact, announcement, attestation, oracleSig, record }
}

test('a saved attestation becomes the NUT-CTF witness of its decoded oracle signature', () => {
  const { binding, artifact, oracleSig } = mintRecordedPublication()
  assert.deepEqual(savedAttestationWitness(binding, artifact, 'YES'), { oracle_sigs: [oracleSig] })
  // The saved event attests YES. It is not evidence for another outcome.
  assert.throws(() => savedAttestationWitness(binding, artifact, 'NO'), /saved attestation/)
})

test('mint record evidence publishes only a record that holds the saved signature', () => {
  const { binding, artifact, announcement, attestation, oracleSig, record } =
    mintRecordedPublication()
  const recorded = record({ status: 'attested', winning_outcome: 'YES', oracle_sigs: [oracleSig] })
  assert.deepEqual(mintRecordPublicationEvidence(binding, artifact, 'YES', recorded), {
    conditionId: binding.conditionId,
    oracleEventId: binding.oracleEventId,
    oraclePubkey: binding.oraclePubkey,
    outcome: 'YES',
    announcementEventId: announcement.id,
    attestationEventId: attestation.id,
  })
  for (const refused of [
    record(),
    // The mint reports YES, but without signatures it does not hold the saved one.
    record({ status: 'attested', winning_outcome: 'YES' }),
    record({ status: 'expired' }),
  ])
    assert.throws(
      () => mintRecordPublicationEvidence(binding, artifact, 'YES', refused),
      /does not hold the saved attestation/,
    )
  assert.throws(() => mintRecordPublicationEvidence(binding, artifact, 'NO', recorded))
  // The first signature needs a condition without a mint result.
  assert.equal(recordedConditionResult(record()), null)
  assert.equal(recordedConditionResult(recorded)?.status, 'resolved')
  assert.equal(recordedConditionResult(record({ status: 'violation' }))?.status, 'refused')
})

test('first signing accepts only an explicit absent result and masks read errors', async () => {
  await assertOracleFirstSigningAllowed(async () => null)
  for (const observed of [undefined, {}, { attestedOutcome: 'YES' }, { attestedOutcome: 'NO' }])
    await assert.rejects(
      assertOracleFirstSigningAllowed(async () => observed),
      OracleFirstSigningRefusedError,
    )
  await assert.rejects(
    assertOracleFirstSigningAllowed(async () => {
      throw new Error('private transport details')
    }),
    (error: unknown) => {
      assert.ok(error instanceof OracleFirstSigningRefusedError)
      assert.equal(error.name, 'OracleFirstSigningRefusedError')
      assert.equal(error.cause, undefined)
      assert.equal(
        (error as Error).message,
        'The mint shows a result or is unavailable. No new outcome was signed.',
      )
      return true
    },
  )
})

test('restore merges complementary delivery evidence and preserves exact artifacts', () => {
  const fixture = oracleFixture()
  const signed: OraclePublicationRecord = {
    binding: fixture.binding,
    chosenOutcome: 'YES',
    attestation: fixture.artifact,
    relayPublished: false,
    engineEvidence: null,
    explanationEventJson: null,
    explanationRelayPublished: false,
  }
  const relay = { ...signed, relayPublished: true }
  const engine = { ...signed, engineEvidence: fixture.evidence }
  const merged = mergeOraclePublicationRecords(relay, engine)!
  assert.equal(merged.relayPublished, true)
  assert.deepEqual(merged.engineEvidence, fixture.evidence)
  assert.equal(merged.attestation!.eventJson, fixture.artifact.eventJson)
  assert.deepEqual(mergeOraclePublicationRecords(merged, signed), merged)
  assert.deepEqual(mergeOraclePublicationRecords(merged, null), merged)
  assert.deepEqual(mergeOraclePublicationRecords(null, merged), merged)
  assert.equal(mergeOraclePublicationRecords(null, null), null)
  assert.notEqual(merged, relay)
  assert.equal(relay.engineEvidence, null)
})

test('restore retains a saved choice and artifact when the incoming record is unsigned', () => {
  const fixture = oracleFixture()
  const signed: OraclePublicationRecord = {
    binding: fixture.binding,
    chosenOutcome: 'YES',
    attestation: fixture.artifact,
    relayPublished: true,
    engineEvidence: null,
    explanationEventJson: null,
    explanationRelayPublished: false,
  }
  const unsigned = { ...signed, attestation: null, relayPublished: false }
  assert.deepEqual(mergeOraclePublicationRecords(signed, unsigned), signed)
  assert.throws(
    () => mergeOraclePublicationRecords(signed, { ...unsigned, chosenOutcome: 'NO' }),
    /authority conflicts/,
  )
  assert.throws(
    () =>
      mergeOraclePublicationRecords(signed, {
        ...signed,
        attestation: { ...fixture.artifact, eventJson: ` ${fixture.artifact.eventJson}` },
      }),
    /artifact conflicts/,
  )
})

test('restore accepts reordered metadata while retaining the exact signed event bytes', () => {
  const fixture = oracleFixture()
  const previous: OraclePublicationRecord = {
    binding: fixture.binding,
    chosenOutcome: 'YES',
    attestation: fixture.artifact,
    relayPublished: true,
    engineEvidence: fixture.evidence,
    explanationEventJson: null,
    explanationRelayPublished: false,
  }
  const incoming = {
    ...previous,
    attestation: {
      eventJson: fixture.artifact.eventJson,
      attestationHex: fixture.artifact.attestationHex,
    },
    engineEvidence: Object.fromEntries(Object.entries(fixture.evidence).reverse()),
  } as OraclePublicationRecord
  assert.deepEqual(mergeOraclePublicationRecords(previous, incoming), previous)
})

function harness() {
  const fixture = oracleFixture()
  let saved: OraclePublicationRecord | null = null
  const calls: string[] = []
  const sent: string[] = []
  function retain(record: OraclePublicationRecord) {
    saved = structuredClone(record)
    return structuredClone(record)
  }
  const adapters: OraclePublicationAdapters = {
    store: {
      async read() {
        return structuredClone(saved)
      },
      async saveChoice(binding, outcome) {
        calls.push('save-choice')
        return retain({
          binding,
          chosenOutcome: outcome,
          attestation: null,
          relayPublished: false,
          engineEvidence: null,
          explanationEventJson: null,
          explanationRelayPublished: false,
        })
      },
      async saveAttestation(_, artifact) {
        calls.push('save-attestation')
        return retain({ ...saved!, attestation: artifact })
      },
      async saveExplanation(_, eventJson) {
        calls.push('save-explanation')
        return retain({ ...saved!, explanationEventJson: eventJson })
      },
      async confirmRelay() {
        calls.push('save-relay')
        return retain({ ...saved!, relayPublished: true })
      },
      async confirmEngine(_, evidence) {
        calls.push('save-engine')
        return retain({ ...saved!, engineEvidence: evidence })
      },
      async confirmExplanationRelay() {
        calls.push('save-explanation-relay')
        return retain({ ...saved!, explanationRelayPublished: true })
      },
    },
    async prepareAttestation() {
      calls.push('prepare')
      return fixture.artifact
    },
    async verifyAttestation() {
      calls.push('verify')
      return fixture.evidence
    },
    async publishRelay(json) {
      const event = JSON.parse(json)
      calls.push(event.kind === 1111 ? 'explanation-relay' : 'relay')
      sent.push(json)
      return { eventId: event.id }
    },
    async submitEngine(_, json) {
      calls.push('engine')
      sent.push(json)
      return fixture.evidence
    },
    async prepareExplanation(context, content) {
      calls.push('prepare-explanation')
      return signedExplanation(context, content)
    },
  }
  return {
    ...fixture,
    adapters,
    calls,
    sent,
    reload: () => structuredClone(saved),
    retain,
  }
}

test('choice and exact signed events are saved before any delivery', async () => {
  const h = harness()
  const result = await publishOracleOutcome(h.adapters, h.binding, 'YES', 'The result is YES.')
  // A fresh signature is verified once, before it is saved.
  const preparation = [
    'save-choice',
    'prepare',
    'verify',
    'save-attestation',
    'prepare-explanation',
    'save-explanation',
  ]
  assert.deepEqual(h.calls.slice(0, preparation.length), preparation)
  const delivery = h.calls.slice(preparation.length)
  assert.deepEqual([...delivery].sort(), [
    'engine',
    'explanation-relay',
    'relay',
    'save-engine',
    'save-explanation-relay',
    'save-relay',
  ])
  // The mint stage and the relay stages run concurrently. Each keeps its own order.
  for (const [before, after] of [
    ['engine', 'save-engine'],
    ['relay', 'save-relay'],
    ['save-relay', 'explanation-relay'],
    ['explanation-relay', 'save-explanation-relay'],
  ] as const)
    assert.ok(delivery.indexOf(before) < delivery.indexOf(after), `${before} before ${after}`)
  assert.deepEqual(result.failures, [])
  assert.equal(h.sent[0], h.artifact.eventJson)
  assert.equal(h.sent[1], h.artifact.eventJson)
  assert.equal(h.sent[2], result.record.explanationEventJson)
  assert.equal(result.record.engineEvidence?.attestationEventId, h.evidence.attestationEventId)
})

test('choice save and attestation save failures prevent all external effects', async () => {
  for (const stage of ['saveChoice', 'saveAttestation'] as const) {
    const h = harness()
    h.adapters.store[stage] = async () => {
      h.calls.push('failed-save')
      throw new Error('Store unavailable')
    }
    await assert.rejects(publishOracleOutcome(h.adapters, h.binding, 'YES'), /Store unavailable/)
    assert.equal(h.sent.length, 0)
    assert.equal(h.calls.includes('engine'), false)
    if (stage === 'saveChoice') assert.equal(h.calls.includes('prepare'), false)
    else assert.equal(h.reload()?.chosenOutcome, 'YES')
  }
})

test('a false successful attestation save also prevents delivery', async () => {
  const h = harness()
  h.adapters.store.saveAttestation = async () => h.reload()!
  await assert.rejects(publishOracleOutcome(h.adapters, h.binding, 'YES'), /not saved/)
  assert.equal(h.sent.length, 0)
})

test('immutable outcome choice survives interrupted preparation', async () => {
  const h = harness()
  h.adapters.prepareAttestation = async () => {
    throw new Error('Interrupted local signing')
  }
  await assert.rejects(publishOracleOutcome(h.adapters, h.binding, 'YES'), /Interrupted/)
  assert.equal(h.reload()?.chosenOutcome, 'YES')
  await assert.rejects(publishOracleOutcome(h.adapters, h.binding, 'NO'), /conflicts/)
  assert.equal(h.sent.length, 0)
})

test('relay failure does not prevent engine success or lose signed artifacts', async () => {
  const h = harness()
  h.adapters.publishRelay = async () => {
    h.calls.push('relay-failed')
    throw new Error('Relay unavailable')
  }
  const result = await publishOracleOutcome(h.adapters, h.binding, 'YES')
  assert.deepEqual(result.failures, ['relay'])
  assert.equal(result.record.relayPublished, false)
  assert.equal(result.record.engineEvidence?.outcome, 'YES')
  assert.equal(h.reload()?.attestation?.eventJson, h.artifact.eventJson)
  assert.equal(h.calls.includes('engine'), true)
})

test('engine failure retains relay success and reload retries the exact saved event', async () => {
  const h = harness()
  h.adapters.submitEngine = async (_, json) => {
    h.sent.push(json)
    h.calls.push('engine-failed')
    throw new Error('Engine unavailable')
  }
  const first = await publishOracleOutcome(h.adapters, h.binding, 'YES')
  assert.deepEqual(first.failures, ['engine'])
  assert.equal(first.record.relayPublished, true)
  assert.equal(first.record.engineEvidence, null)
  const persisted = JSON.parse(JSON.stringify(h.reload())) as OraclePublicationRecord
  h.retain(persisted)
  h.adapters.prepareAttestation = async () => {
    throw new Error('Retry must not sign')
  }
  h.adapters.submitEngine = async (_, json) => {
    h.sent.push(json)
    return h.evidence
  }
  const retried = await retryOraclePublication(h.adapters, h.binding)
  assert.deepEqual(retried.failures, [])
  assert.equal(retried.record.engineEvidence?.attestationEventId, h.evidence.attestationEventId)
  assert.equal(h.sent.length, 3)
  assert.equal(
    h.sent.every((json) => json === h.artifact.eventJson),
    true,
  )
  assert.equal(h.calls.filter((call) => call === 'prepare').length, 1)
  assert.equal(h.calls.filter((call) => call === 'relay').length, 1)
})

test('generic engine success and matching HTTP shape are not verified evidence', async () => {
  for (const evidence of [
    { result: 'Closed' },
    { ...oracleFixture().evidence, outcome: 'NO' },
    { ...oracleFixture().evidence, attestationEventId: 'f'.repeat(64) },
  ]) {
    const h = harness()
    h.adapters.submitEngine = async () => evidence as never
    const result = await publishOracleOutcome(h.adapters, h.binding, 'YES')
    assert.deepEqual(result.failures, ['engine'])
    assert.equal(result.record.engineEvidence, null)
    assert.equal(h.reload()?.relayPublished, true)
  }
})

test('foreign signer, outcome evidence, parent, or artifact body is rejected before saving', async () => {
  for (const change of ['signer', 'outcome', 'parent', 'body'] as const) {
    const h = harness()
    if (change === 'outcome')
      h.adapters.verifyAttestation = async () => ({
        ...h.evidence,
        outcome: 'NO',
      })
    else
      h.adapters.prepareAttestation = async () => ({
        attestationHex: h.artifact.attestationHex,
        eventJson: JSON.stringify(
          finalizeEvent(
            {
              kind: 89,
              created_at: 1_700_000_001,
              tags: [['e', change === 'parent' ? 'f'.repeat(64) : h.announcement.id]],
              content: change === 'body' ? 'AA==' : h.attestation.content,
            },
            change === 'signer' ? otherOracleTestKey : oracleTestKey,
          ),
        ),
      })
    await assert.rejects(publishOracleOutcome(h.adapters, h.binding, 'YES'), /foreign|binding|body/)
    assert.equal(h.calls.includes('save-attestation'), false)
    assert.equal(h.sent.length, 0)
  }
})

test('a different announcement or registered condition cannot replace the saved binding', async () => {
  const h = harness()
  await publishOracleOutcome(h.adapters, h.binding, 'YES')
  const announcement = finalizeEvent(
    { kind: 88, created_at: 9, tags: [], content: h.announcement.content },
    oracleTestKey,
  )
  await assert.rejects(
    publishOracleOutcome(
      h.adapters,
      { ...h.binding, announcementEventJson: JSON.stringify(announcement) },
      'YES',
    ),
    /conflicts/,
  )
  await assert.rejects(
    publishOracleOutcome(h.adapters, { ...h.binding, conditionId: 'f'.repeat(64) }, 'YES'),
    /binding/,
  )
})

test('companion preparation or save failure leaves resolution valid and sends no unsaved companion', async () => {
  for (const change of ['sign', 'save', 'text', 'signer'] as const) {
    const h = harness()
    if (change === 'sign')
      h.adapters.prepareExplanation = async () => {
        throw new Error('Companion signing unavailable')
      }
    if (change === 'save')
      h.adapters.store.saveExplanation = async () => {
        throw new Error('Companion store unavailable')
      }
    if (change === 'signer')
      h.adapters.prepareExplanation = async (context, content) => {
        const event = JSON.parse(signedExplanation(context, content))
        return JSON.stringify(finalizeEvent(event, otherOracleTestKey))
      }
    const result = await publishOracleOutcome(
      h.adapters,
      h.binding,
      'YES',
      change === 'text' ? '界'.repeat(1_366) : 'Result explanation',
    )
    assert.deepEqual(result.failures, ['explanation-preparation'])
    assert.equal(result.record.engineEvidence?.outcome, 'YES')
    assert.equal(result.record.relayPublished, true)
    assert.equal(result.record.explanationEventJson, null)
    assert.equal(h.sent.length, 2)
  }
})

test('companion publication failure and exact companion retry do not alter accepted resolution', async () => {
  const h = harness()
  const publish = h.adapters.publishRelay
  h.adapters.publishRelay = async (json) => {
    if (JSON.parse(json).kind === 1111) {
      h.sent.push(json)
      throw new Error('Companion relay unavailable')
    }
    return publish(json)
  }
  const first = await publishOracleOutcome(h.adapters, h.binding, 'YES', 'Result explanation')
  assert.deepEqual(first.failures, ['explanation-relay'])
  assert.equal(first.record.engineEvidence?.outcome, 'YES')
  assert.equal(first.record.explanationRelayPublished, false)
  h.adapters.prepareExplanation = async () => {
    throw new Error('Retry must not sign companion')
  }
  h.adapters.publishRelay = publish
  const retried = await retryOraclePublication(h.adapters, h.binding)
  assert.deepEqual(retried.failures, [])
  assert.equal(retried.record.explanationRelayPublished, true)
  assert.equal(retried.record.explanationEventJson, first.record.explanationEventJson)
  assert.equal(h.sent[2], h.sent[3])
  const changed = await publishOracleOutcome(h.adapters, h.binding, 'YES', 'Changed explanation')
  assert.deepEqual(changed.failures, ['explanation-preparation'])
  assert.equal(changed.record.explanationEventJson, first.record.explanationEventJson)
})

test('delivery confirmation save failures do not block the other destination', async () => {
  const h = harness()
  h.adapters.store.confirmRelay = async () => {
    throw new Error('Progress store unavailable')
  }
  const result = await publishOracleOutcome(h.adapters, h.binding, 'YES')
  assert.deepEqual(result.failures, ['relay'])
  assert.equal(result.record.engineEvidence?.outcome, 'YES')
  assert.equal(result.record.attestation?.eventJson, h.artifact.eventJson)
})

test('tampered saved artifacts fail validation on reload before any retry effect', async () => {
  const h = harness()
  await publishOracleOutcome(h.adapters, h.binding, 'YES')
  const stored = h.reload()!
  h.retain({
    ...stored,
    attestation: { ...stored.attestation!, attestationHex: 'aacc' },
  })
  h.sent.length = 0
  await assert.rejects(retryOraclePublication(h.adapters, h.binding), /body/)
  assert.equal(h.sent.length, 0)
})

test('loaded records retain their immutable binding regardless of object property order', async () => {
  const h = harness()
  await publishOracleOutcome(h.adapters, h.binding, 'YES')
  const stored = h.reload()!
  h.retain({
    ...stored,
    binding: {
      outcomes: [...h.binding.outcomes],
      oraclePubkey: h.binding.oraclePubkey,
      oracleEventId: h.binding.oracleEventId,
      announcementEventJson: h.binding.announcementEventJson,
      conditionId: h.binding.conditionId,
    },
  })
  const snapshot = snapshotOraclePublicationRecord(h.reload()!)
  assert.equal(snapshot.attestation?.eventJson, h.artifact.eventJson)
  const result = await retryOraclePublication(h.adapters, h.binding)
  assert.deepEqual(result.failures, [])
  assert.equal(h.sent.length, 2)
})

test('a false choice save or regressing confirmation cannot authorize delivery progress', async () => {
  const h = harness()
  const saveChoice = h.adapters.store.saveChoice
  h.adapters.store.saveChoice = async (binding, outcome) => ({
    ...(await saveChoice(binding, outcome)),
    chosenOutcome: 'NO',
  })
  await assert.rejects(publishOracleOutcome(h.adapters, h.binding, 'YES'), /conflicts/)
  assert.equal(h.calls.includes('prepare'), false)
  // The mint answers after the relay confirmation is saved. A save that drops it is refused.
  const other = harness()
  const relaySaved = barrier()
  const confirmRelay = other.adapters.store.confirmRelay
  other.adapters.store.confirmRelay = async (id, eventId) => {
    const saved = await confirmRelay(id, eventId)
    relaySaved.resolve()
    return saved
  }
  const submitEngine = other.adapters.submitEngine
  other.adapters.submitEngine = async (binding, json) => {
    await relaySaved.promise
    return submitEngine(binding, json)
  }
  other.adapters.store.confirmEngine = async () => ({
    ...other.reload()!,
    relayPublished: false,
    engineEvidence: other.evidence,
  })
  const result = await publishOracleOutcome(other.adapters, other.binding, 'YES')
  assert.deepEqual(result.failures, ['engine'])
  assert.equal(result.record.relayPublished, true)
  assert.equal(result.record.engineEvidence, null)
})

test('wrong relay acknowledgment cannot confirm publication but engine still runs', async () => {
  const h = harness()
  h.adapters.publishRelay = async () => ({ eventId: 'f'.repeat(64) })
  const result = await publishOracleOutcome(h.adapters, h.binding, 'YES')
  assert.deepEqual(result.failures, ['relay'])
  assert.equal(result.record.relayPublished, false)
  assert.equal(result.record.engineEvidence?.outcome, 'YES')
  assert.equal(h.calls.includes('save-relay'), false)
})

test('false companion save cannot publish an unsaved event or block accepted resolution', async () => {
  const h = harness()
  h.adapters.store.saveExplanation = async () => h.reload()!
  const result = await publishOracleOutcome(h.adapters, h.binding, 'YES', 'Result explanation')
  assert.deepEqual(result.failures, ['explanation-preparation'])
  assert.equal(result.record.engineEvidence?.outcome, 'YES')
  assert.equal(h.sent.length, 2)
})

test('all verified preparation evidence fields must match the immutable publication', async () => {
  for (const name of [
    'conditionId',
    'oracleEventId',
    'oraclePubkey',
    'outcome',
    'announcementEventId',
    'attestationEventId',
  ] as const) {
    const h = harness()
    h.adapters.verifyAttestation = async () => ({
      ...h.evidence,
      [name]: 'foreign',
    })
    await assert.rejects(publishOracleOutcome(h.adapters, h.binding, 'YES'), /foreign/)
    assert.equal(h.sent.length, 0)
    assert.equal(h.calls.includes('save-attestation'), false)
  }
})

test('companion delivery remains independent when both resolution destinations fail', async () => {
  const h = harness()
  const publish = h.adapters.publishRelay
  h.adapters.publishRelay = async (json) => {
    if (JSON.parse(json).kind === 89) throw new Error('Attestation relay unavailable')
    return publish(json)
  }
  h.adapters.submitEngine = async () => {
    throw new Error('Engine unavailable')
  }
  const result = await publishOracleOutcome(h.adapters, h.binding, 'YES', 'Result explanation')
  assert.deepEqual(result.failures, ['relay', 'engine'])
  assert.equal(result.record.relayPublished, false)
  assert.equal(result.record.engineEvidence, null)
  assert.equal(result.record.explanationRelayPublished, true)
  assert.equal(result.record.attestation?.eventJson, h.artifact.eventJson)
})

test('explicit saved attestation republication sends identical bytes again without signing or preparation', async () => {
  const h = harness()
  const first = await publishOracleOutcome(h.adapters, h.binding, 'YES')
  assert.equal(first.record.relayPublished, true)
  assert.notEqual(first.record.engineEvidence, null)
  h.calls.length = 0
  h.sent.length = 0
  h.adapters.prepareAttestation = async () => {
    throw new Error('Signer unavailable.')
  }
  h.adapters.verifyAttestation = async () => {
    throw new Error('Private core unavailable.')
  }
  h.adapters.prepareExplanation = async () => {
    throw new Error('Preparation unavailable.')
  }
  h.adapters.submitEngine = async () => {
    throw new Error('Engine must not run.')
  }
  for (let i = 0; i < 2; i++) {
    const repeated = await retryOraclePublication(h.adapters, h.binding, {
      republishAttestation: true,
    })
    assert.equal(repeated.failures.length, 0)
    assert.equal(repeated.record.relayPublished, true)
    assert.equal(
      repeated.record.attestation!.eventJson === first.record.attestation!.eventJson,
      true,
      'Exact bytes changed.',
    )
  }
  assert.equal(h.sent.length, 2)
  assert.equal(
    h.sent.every((json) => json === h.artifact.eventJson),
    true,
    'Repeated event changed.',
  )
  assert.equal(
    h.sent.every((json) => JSON.parse(json).id === h.attestation.id),
    true,
  )
  assert.equal(h.calls.filter((call) => call === 'relay').length, 2)
  assert.equal(h.calls.includes('prepare'), false)
  assert.equal(h.calls.includes('engine'), false)
  h.calls.length = 0
  h.adapters.verifyAttestation = async () => {
    h.calls.push('verify')
    return h.evidence
  }
  await retryOraclePublication(h.adapters, h.binding)
  assert.equal(h.calls.includes('relay'), false)
})

test('republication requires saved attestation before choice or preparation and checks binding', async () => {
  const h = harness()
  await assert.rejects(
    publishOracleOutcome(h.adapters, h.binding, 'YES', undefined, {
      republishAttestation: true,
    }),
    /Signed oracle publication is unavailable/,
  )
  assert.equal(h.calls.length, 0)
  h.retain({
    binding: h.binding,
    chosenOutcome: 'YES',
    attestation: null,
    relayPublished: false,
    engineEvidence: null,
    explanationEventJson: null,
    explanationRelayPublished: false,
  })
  await assert.rejects(
    publishOracleOutcome(h.adapters, h.binding, 'YES', undefined, {
      republishAttestation: true,
    }),
    /Signed oracle publication is unavailable/,
  )
  assert.equal(h.calls.length, 0)
  h.retain({ ...h.reload()!, attestation: h.artifact, relayPublished: true })
  await assert.rejects(
    retryOraclePublication(
      h.adapters,
      { ...h.binding, oracleEventId: 'foreign' },
      { republishAttestation: true },
    ),
  )
  assert.equal(h.calls.length, 0)
})

test('republication failure and foreign acknowledgment retain terminal delivery and engine progress', async () => {
  const h = harness()
  await publishOracleOutcome(h.adapters, h.binding, 'YES')
  const saved = h.reload()!
  h.calls.length = 0
  h.adapters.verifyAttestation = async () => {
    throw new Error('Private core unavailable.')
  }
  for (const publishRelay of [
    async () => {
      throw new Error('PRIVATE TRANSPORT ERROR')
    },
    async () => ({ eventId: '00'.repeat(32) }),
  ]) {
    h.adapters.publishRelay = publishRelay
    const repeated = await retryOraclePublication(h.adapters, h.binding, {
      republishAttestation: true,
    })
    assert.equal(repeated.failures.join(','), 'relay')
    assert.equal(repeated.record.relayPublished, true)
    assert.equal(
      repeated.record.engineEvidence!.attestationEventId,
      saved.engineEvidence!.attestationEventId,
    )
    assert.equal(
      repeated.record.attestation!.eventJson === saved.attestation!.eventJson,
      true,
      'Saved event changed.',
    )
    assert.equal(JSON.stringify(repeated.failures).includes('PRIVATE'), false)
  }
  assert.equal(h.calls.includes('engine'), false)
  assert.equal(h.calls.includes('save-relay'), false)
})

test('retry signs an interrupted saved choice once with its saved outcome', async () => {
  const h = harness()
  h.adapters.prepareAttestation = async () => {
    throw new Error('Interrupted local signing')
  }
  await assert.rejects(publishOracleOutcome(h.adapters, h.binding, 'YES'), /Interrupted/)
  assert.equal(h.reload()?.attestation, null)
  const signed: string[] = []
  h.adapters.prepareAttestation = async (_binding, outcome) => {
    signed.push(outcome)
    return h.artifact
  }
  const resumed = await retryOraclePublication(h.adapters, h.binding)
  assert.deepEqual(signed, ['YES'])
  assert.equal(resumed.record.chosenOutcome, 'YES')
  assert.equal(resumed.record.attestation?.eventJson, h.artifact.eventJson)
  assert.deepEqual(resumed.failures, [])
  const repeated = await retryOraclePublication(h.adapters, h.binding)
  assert.deepEqual(signed, ['YES'], 'A saved signature must not be prepared again.')
  assert.equal(repeated.record.attestation?.eventJson, h.artifact.eventJson)
})

test('retry without a saved choice refuses before signing or delivery', async () => {
  const h = harness()
  await assert.rejects(retryOraclePublication(h.adapters, h.binding), /unavailable/)
  assert.deepEqual(h.calls, [])
})

test('a mint record of another outcome is a conflict stage, not a retryable failure', async () => {
  const h = harness()
  h.adapters.submitEngine = async () => {
    throw new OraclePublicationConflictError()
  }
  const result = await publishOracleOutcome(h.adapters, h.binding, 'YES')
  assert.deepEqual(result.failures, ['conflict'])
  assert.equal(result.record.engineEvidence, null)
  assert.equal(oraclePublicationState(result.record, result.failures), 'conflict')
})

test('engine evidence publishes the result while the relay copy stays pending', () => {
  const h = harness()
  const unsigned: OraclePublicationRecord = {
    binding: h.binding,
    chosenOutcome: 'YES',
    attestation: null,
    relayPublished: false,
    engineEvidence: null,
    explanationEventJson: null,
    explanationRelayPublished: false,
  }
  const signed = { ...unsigned, attestation: h.artifact }
  const relayed = { ...signed, relayPublished: true }
  const engine = { ...signed, engineEvidence: h.evidence }
  const complete = { ...engine, relayPublished: true }
  const companion = signedExplanation(h.context)
  assert.equal(oraclePublicationState(unsigned, []), 'publishing')
  assert.equal(oraclePublicationState(relayed, ['engine']), 'failed')
  assert.equal(oraclePublicationState(signed, ['relay']), 'publishing')
  assert.equal(oraclePublicationState(engine, ['relay']), 'published')
  assert.equal(oraclePublicationState(engine, ['engine']), 'published')
  assert.equal(oraclePublicationState(relayed, ['conflict']), 'conflict')
  for (const pending of [unsigned, signed, relayed, engine])
    assert.equal(oraclePublicationDeliveryPending(pending), true)
  assert.equal(oraclePublicationDeliveryPending(complete), false)
  assert.equal(
    oraclePublicationDeliveryPending({ ...complete, explanationEventJson: companion }),
    true,
  )
  assert.equal(
    oraclePublicationDeliveryPending({
      ...complete,
      explanationEventJson: companion,
      explanationRelayPublished: true,
    }),
    false,
  )
  assert.equal(oraclePublicationTerminal(unsigned), false)
  assert.equal(oraclePublicationTerminal(signed), false)
  assert.equal(oraclePublicationTerminal(relayed), true)
  assert.equal(oraclePublicationTerminal(engine), true)
})

/** A promise that the test settles. */
function barrier<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((settle, refuse) => {
    resolve = settle
    reject = refuse
  })
  return { promise, resolve, reject }
}

/** The harness with the relay answer and the mint answer held until the test releases them. */
function heldDelivery() {
  const h = harness()
  const relayAnswer = barrier<{ eventId: string }>()
  const mintAnswer = barrier<VerifiedOraclePublicationEvidence>()
  const relayStarted = barrier()
  const mintStarted = barrier()
  h.adapters.publishRelay = async (json) => {
    const event = JSON.parse(json)
    if (event.kind === 1111) {
      h.calls.push('explanation-relay')
      return { eventId: event.id }
    }
    h.calls.push('relay')
    relayStarted.resolve()
    return relayAnswer.promise
  }
  h.adapters.submitEngine = async () => {
    h.calls.push('engine')
    mintStarted.resolve()
    return mintAnswer.promise
  }
  return { ...h, relayAnswer, mintAnswer, relayStarted, mintStarted, eventId: h.attestation.id }
}

test('the mint stage starts before the relay acknowledges', { timeout: 5_000 }, async () => {
  const h = heldDelivery()
  const running = publishOracleOutcome(h.adapters, h.binding, 'YES')
  // The relay answer stays held. A flow that waits for it never reaches the mint stage.
  await h.mintStarted.promise
  assert.equal(h.calls.includes('save-relay'), false)
  h.mintAnswer.resolve(h.evidence)
  h.relayAnswer.resolve({ eventId: h.eventId })
  const result = await running
  assert.deepEqual(result.failures, [])
  assert.equal(result.record.relayPublished, true)
  assert.equal(result.record.engineEvidence?.outcome, 'YES')
})

test(
  'the close finishes at the mint record while the relay copy continues',
  { timeout: 5_000 },
  async () => {
    const h = heldDelivery()
    const delivery = await startOraclePublication(h.adapters, h.binding, 'YES')
    await h.relayStarted.promise
    h.mintAnswer.resolve(h.evidence)

    const recorded = await delivery.recorded
    assert.deepEqual(recorded.failures, [])
    assert.equal(recorded.record.engineEvidence?.outcome, 'YES')
    assert.equal(recorded.record.relayPublished, false)
    assert.notEqual(h.reload()!.engineEvidence, null)

    h.relayAnswer.resolve({ eventId: h.eventId })
    const completed = await delivery.completed
    assert.deepEqual(completed.failures, [])
    assert.equal(completed.record.relayPublished, true)
    assert.deepEqual(completed.record.engineEvidence, recorded.record.engineEvidence)
    assert.equal(h.reload()!.relayPublished, true)
    assert.equal(h.reload()!.attestation?.eventJson, h.artifact.eventJson)
  },
)

const INTERLEAVINGS: readonly {
  readonly name: string
  readonly first: 'relay' | 'mint'
  readonly relay: 'ack' | 'error'
  readonly mint: 'evidence' | 'error' | 'conflict'
  readonly recorded: readonly OraclePublicationFailureStage[]
  readonly recordedRelay: boolean
  readonly completed: readonly OraclePublicationFailureStage[]
  readonly relayPublished: boolean
  readonly mintRecorded: boolean
}[] = [
  {
    name: 'the relay acknowledges first',
    first: 'relay',
    relay: 'ack',
    mint: 'evidence',
    recorded: [],
    recordedRelay: true,
    completed: [],
    relayPublished: true,
    mintRecorded: true,
  },
  {
    name: 'the mint answers first',
    first: 'mint',
    relay: 'ack',
    mint: 'evidence',
    recorded: [],
    recordedRelay: false,
    completed: [],
    relayPublished: true,
    mintRecorded: true,
  },
  {
    name: 'the relay fails',
    first: 'relay',
    relay: 'error',
    mint: 'evidence',
    recorded: [],
    recordedRelay: false,
    completed: ['relay'],
    relayPublished: false,
    mintRecorded: true,
  },
  {
    name: 'the mint fails',
    first: 'mint',
    relay: 'ack',
    mint: 'error',
    recorded: ['engine'],
    recordedRelay: false,
    completed: ['engine'],
    relayPublished: true,
    mintRecorded: false,
  },
  {
    name: 'both fail',
    first: 'relay',
    relay: 'error',
    mint: 'error',
    recorded: ['engine'],
    recordedRelay: false,
    completed: ['relay', 'engine'],
    relayPublished: false,
    mintRecorded: false,
  },
  {
    name: 'the mint records another outcome',
    first: 'mint',
    relay: 'ack',
    mint: 'conflict',
    recorded: ['conflict'],
    recordedRelay: false,
    completed: ['conflict'],
    relayPublished: true,
    mintRecorded: false,
  },
]

for (const c of INTERLEAVINGS) {
  test(`delivery keeps the durable record when ${c.name}`, { timeout: 5_000 }, async () => {
    const h = heldDelivery()
    const relaySaved = barrier()
    const confirmRelay = h.adapters.store.confirmRelay
    h.adapters.store.confirmRelay = async (id, eventId) => {
      const saved = await confirmRelay(id, eventId)
      relaySaved.resolve()
      return saved
    }
    const delivery = await startOraclePublication(h.adapters, h.binding, 'YES')
    await Promise.all([h.relayStarted.promise, h.mintStarted.promise])
    const releaseRelay = () => {
      if (c.relay === 'ack') h.relayAnswer.resolve({ eventId: h.eventId })
      else h.relayAnswer.reject(new Error('Relay unavailable'))
    }
    const releaseMint = () => {
      if (c.mint === 'evidence') h.mintAnswer.resolve(h.evidence)
      else if (c.mint === 'conflict') h.mintAnswer.reject(new OraclePublicationConflictError())
      else h.mintAnswer.reject(new Error('Engine unavailable'))
    }

    let recorded
    if (c.first === 'relay') {
      releaseRelay()
      if (c.relay === 'ack') await relaySaved.promise
      releaseMint()
      recorded = await delivery.recorded
    } else {
      releaseMint()
      recorded = await delivery.recorded
      releaseRelay()
    }
    const completed = await delivery.completed

    assert.deepEqual(recorded.failures, c.recorded)
    assert.equal(recorded.record.relayPublished, c.recordedRelay)
    assert.equal(recorded.record.engineEvidence !== null, c.mintRecorded)
    assert.deepEqual(completed.failures, c.completed)
    assert.equal(completed.record.relayPublished, c.relayPublished)
    assert.equal(completed.record.engineEvidence !== null, c.mintRecorded)
    const durable = h.reload()!
    assert.equal(durable.relayPublished, c.relayPublished)
    assert.equal(durable.engineEvidence !== null, c.mintRecorded)
    assert.equal(durable.attestation?.eventJson, h.artifact.eventJson)
  })
}

for (const first of ['relay', 'engine'] as const) {
  test(
    `concurrent confirmations keep both when the ${first} save finishes first`,
    { timeout: 5_000 },
    async () => {
      const h = harness()
      const held = { relay: barrier(), engine: barrier() }
      const started = { relay: barrier(), engine: barrier() }
      const confirmRelay = h.adapters.store.confirmRelay
      const confirmEngine = h.adapters.store.confirmEngine
      h.adapters.store.confirmRelay = async (id, eventId) => {
        started.relay.resolve()
        await held.relay.promise
        return confirmRelay(id, eventId)
      }
      h.adapters.store.confirmEngine = async (id, evidence) => {
        started.engine.resolve()
        await held.engine.promise
        return confirmEngine(id, evidence)
      }
      const delivery = await startOraclePublication(h.adapters, h.binding, 'YES')
      // Both saves start before either one finishes.
      await Promise.all([started.relay.promise, started.engine.promise])
      held[first].resolve()
      held[first === 'relay' ? 'engine' : 'relay'].resolve()

      const completed = await delivery.completed
      assert.deepEqual(completed.failures, [])
      assert.equal(completed.record.relayPublished, true)
      assert.deepEqual(completed.record.engineEvidence, h.evidence)
      assert.equal(h.reload()!.relayPublished, true)
      assert.deepEqual(h.reload()!.engineEvidence, h.evidence)
    },
  )
}

test(
  'the explanation copy follows the attestation copy and does not wait for the mint',
  { timeout: 5_000 },
  async () => {
    const h = heldDelivery()
    const explanationSaved = barrier()
    const confirmExplanationRelay = h.adapters.store.confirmExplanationRelay
    h.adapters.store.confirmExplanationRelay = async (id, eventId) => {
      const saved = await confirmExplanationRelay(id, eventId)
      explanationSaved.resolve()
      return saved
    }
    const delivery = await startOraclePublication(
      h.adapters,
      h.binding,
      'YES',
      'The result is YES.',
    )
    await h.relayStarted.promise
    assert.equal(h.calls.includes('explanation-relay'), false)

    h.relayAnswer.resolve({ eventId: h.eventId })
    // The mint answer is still held.
    await explanationSaved.promise
    assert.equal(h.reload()!.engineEvidence, null)
    h.mintAnswer.resolve(h.evidence)

    const completed = await delivery.completed
    assert.deepEqual(completed.failures, [])
    assert.equal(completed.record.explanationRelayPublished, true)
    assert.notEqual(completed.record.engineEvidence, null)
  },
)
