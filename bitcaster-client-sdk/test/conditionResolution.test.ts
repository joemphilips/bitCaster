import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { deriveDlcConditionId } from '../src/managedConditionInventory.ts'
import { deriveDurableCustodyScopeId } from '../src/durableCustody.ts'
import {
  decodeCtfEnumAttestation,
  verifyCtfEnumAnnouncement,
} from '../src/ctfConditionRegistration.ts'
import {
  MintConditionAttestationRefusedError,
  ORACLE_ATTESTATION_RELAY_READ_TIMEOUT_MS,
  conditionClaimResult,
  conditionRecordHoldsSignatures,
  createMintAttestationSubmission,
  oracleAttestationRelayFilter,
  readMintConditionResolution,
  resolveConditionResult,
  selectRelayConditionAttestation,
  submitConditionAttestation,
  type ConditionOracleWitness,
  type ConditionResolution,
  type OracleAttestationRelayFilter,
  type OracleAttestationRelays,
} from '../src/conditionResolution.ts'
import {
  attestableCtfConditionFixture,
  fixtureOracleKey,
  nip01RelayAnswerFixture,
  otherCtfAttestationEventsFixture,
  signFixtureOutcome,
  signedCtfAttestationEventFixture,
} from './support/ctfAnnouncementFixture.ts'

const MINT = 'https://mint.example'
const RELAY = 'wss://relay.example'
const MATURITY = 1_900_000_000
// Real bytes from the kormir native helper: create-enum, then sign-enum for YES.
const kormir = JSON.parse(
  readFileSync(new URL('./fixtures/kormir-enum-attestation.json', import.meta.url), 'utf8'),
) as {
  eventId: string
  outcomes: string[]
  eventMaturityEpoch: number
  oraclePublicKey: string
  announcementTlvHex: string
  attestedOutcome: string
  attestationHex: string
  attestationEvent: Record<string, unknown>
}

function condition(attestation?: unknown) {
  const fixture = attestableCtfConditionFixture({
    outcomes: ['YES', 'NO'],
    eventId: 'mint-first-resolution',
    winner: 'YES',
    maturityEpoch: MATURITY,
  })
  return {
    ...fixture,
    info: {
      ...fixture.registration,
      registered_at: 1_800_000_000,
      keysets: {},
      ...(attestation === undefined ? {} : { attestation }),
    },
  }
}

/** A mint that records each submitted result and answers its condition info (NUT-CTF). */
function recordingMint(info: Record<string, unknown>) {
  const submissions: ConditionOracleWitness[] = []
  return {
    submissions,
    submit: async (witness: ConditionOracleWitness) => {
      submissions.push(witness)
      return {
        ...info,
        attestation: {
          status: 'attested',
          winning_outcome: witness.oracle_sigs[0]!.outcome,
          oracle_sigs: witness.oracle_sigs,
        },
      }
    },
  }
}

function read(info: unknown, conditionId: string): ConditionResolution {
  return readMintConditionResolution({
    condition: info,
    mintUrl: MINT,
    conditionId,
    allowInsecureLoopbackHttp: false,
  })
}

test('the real kormir attestation body decodes and verifies against its own announcement', () => {
  const announcement = verifyCtfEnumAnnouncement(kormir.announcementTlvHex)
  assert.equal(announcement.eventMaturityEpoch, kormir.eventMaturityEpoch)
  const decoded = decodeCtfEnumAttestation(kormir.attestationHex)
  assert.deepEqual(decoded, {
    eventId: kormir.eventId,
    oraclePublicKey: kormir.oraclePublicKey,
    signature: decoded.signature,
    outcome: 'YES',
  })
  assert.equal(decoded.signature.slice(0, 64), announcement.noncePoint)
  const conditionId = deriveDlcConditionId({
    eventId: kormir.eventId,
    outcomeCount: 2,
    oraclePublicKeys: [kormir.oraclePublicKey],
  })
  const pending = read(
    {
      condition_id: conditionId,
      threshold: 1,
      collateral: 'msat',
      announcements: [kormir.announcementTlvHex],
    },
    conditionId,
  )
  assert.equal(pending.state.status, 'pending')
  assert.equal(pending.maturityEpoch, kormir.eventMaturityEpoch)
  assert.deepEqual(
    selectRelayConditionAttestation({
      registeredAuthority: pending.registeredAuthority,
      events: [kormir.attestationEvent],
    }),
    {
      attestedOutcome: 'YES',
      oracleWitness: {
        oracle_sigs: [
          { oracle_pubkey: kormir.oraclePublicKey, oracle_sig: decoded.signature, outcome: 'YES' },
        ],
      },
    },
  )
})

test('strict attestation decoding refuses suffixes, truncation and several outcomes', () => {
  for (const raw of [
    kormir.attestationHex + '00',
    kormir.attestationHex.slice(0, -2),
    kormir.attestationHex.replace(/000103594553$/, '0002035945530159'),
    'zz',
    '00'.repeat(20_000),
  ])
    assert.throws(() => decodeCtfEnumAttestation(raw))
})

test('a mint record with verified oracle signatures resolves the condition', () => {
  const fixture = condition()
  const oracleSig = {
    oracle_pubkey: fixture.oraclePublicKey,
    oracle_sig: fixture.signature,
    outcome: 'YES',
  }
  const resolved = read(
    {
      ...fixture.info,
      attestation: { status: 'attested', winning_outcome: 'YES', oracle_sigs: [oracleSig] },
    },
    fixture.registration.condition_id,
  )
  assert.deepEqual(resolved.state, {
    status: 'resolved',
    attestedOutcome: 'YES',
    oracleWitness: { oracle_sigs: [oracleSig] },
  })
  assert.deepEqual(resolved.registeredAuthority, {
    eventId: 'mint-first-resolution',
    outcomes: ['YES', 'NO'],
    threshold: 1,
    oracles: [
      {
        oraclePublicKey: fixture.oraclePublicKey,
        noncePoint: fixture.signature.slice(0, 64),
        announcementIdentity: resolved.registeredAuthority.oracles[0]!.announcementIdentity,
      },
    ],
  })
  assert.equal(resolved.maturityEpoch, MATURITY)
})

test('a release 6 mint record with uppercase signature hex resolves to the canonical witness', () => {
  const fixture = condition()
  const oracleSig = {
    oracle_pubkey: fixture.oraclePublicKey,
    oracle_sig: fixture.signature,
    outcome: 'YES',
  }
  const upper = {
    ...oracleSig,
    oracle_pubkey: oracleSig.oracle_pubkey.toUpperCase(),
    oracle_sig: oracleSig.oracle_sig.toUpperCase(),
  }
  assert.deepEqual(
    read(
      {
        ...fixture.info,
        attestation: { status: 'attested', winning_outcome: 'YES', oracle_sigs: [upper] },
      },
      fixture.registration.condition_id,
    ).state,
    { status: 'resolved', attestedOutcome: 'YES', oracleWitness: { oracle_sigs: [oracleSig] } },
  )
})

test('a mint record maps each attestation status and refuses an unknown status', () => {
  const fixture = condition()
  const id = fixture.registration.condition_id
  assert.equal(read(fixture.info, id).state.status, 'pending')
  assert.equal(
    read({ ...fixture.info, attestation: { status: 'pending' } }, id).state.status,
    'pending',
  )
  for (const status of ['expired', 'violation'] as const)
    assert.deepEqual(read({ ...fixture.info, attestation: { status } }, id).state, {
      status: 'refused',
      mintStatus: status,
    })
  assert.deepEqual(
    read({ ...fixture.info, attestation: { status: 'attested', winning_outcome: 'YES' } }, id)
      .state,
    { status: 'unverified', reportedOutcome: 'YES', reason: 'missing' },
  )
  // A signature for another outcome does not authenticate the reported outcome.
  const foreign = {
    oracle_pubkey: fixture.oraclePublicKey,
    oracle_sig: signFixtureOutcome('NO'),
    outcome: 'YES',
  }
  assert.deepEqual(
    read(
      {
        ...fixture.info,
        attestation: { status: 'attested', winning_outcome: 'YES', oracle_sigs: [foreign] },
      },
      id,
    ).state,
    { status: 'unverified', reportedOutcome: 'YES', reason: 'invalid' },
  )
  for (const attestation of [
    { status: 'resolved' },
    { status: 'attested', winning_outcome: 'MAYBE' },
    'attested',
  ])
    assert.throws(() => read({ ...fixture.info, attestation }, id))
  // The registration must belong to the requested condition.
  assert.throws(() => read(fixture.info, 'ab'.repeat(32)))
})

test('a claim continues only with a mint record and proves a loss only with verified evidence', () => {
  const fixture = condition()
  const id = fixture.registration.condition_id
  const binding = {
    scopeId: deriveDurableCustodyScopeId({ scopeKind: 'wallet', walletId: '11'.repeat(32) }),
    normalizedMint: MINT,
    unit: 'msat',
    conditionId: id,
    canonicalParentCollectionId: null,
  }
  const claim = (attestation: unknown, outcomeCollection = 'YES') =>
    conditionClaimResult({
      binding,
      outcomeCollection,
      record: read({ ...fixture.info, attestation }, id),
    })
  const oracleSig = {
    oracle_pubkey: fixture.oraclePublicKey,
    oracle_sig: fixture.signature,
    outcome: 'YES',
  }
  // Verified evidence of the record can prove that a NO holding lost.
  const verified = claim(
    { status: 'attested', winning_outcome: 'YES', oracle_sigs: [oracleSig] },
    'NO',
  )
  assert.equal(verified.status, 'recorded')
  if (verified.status !== 'recorded' || verified.evidence.status !== 'verified')
    throw new Error('the record evidence must verify')
  assert.equal(verified.resolvedOutcome, 'YES')
  assert.equal(verified.evidence.context.registered.conditionId, id)
  assert.equal(verified.evidence.context.registered.scopeId, binding.scopeId)
  assert.deepEqual(JSON.parse(verified.evidence.canonicalOracleWitness), {
    oracle_sigs: [oracleSig],
  })

  assert.deepEqual(claim(undefined), { status: 'unrecorded' })
  assert.deepEqual(claim({ status: 'pending' }), { status: 'unrecorded' })
  assert.deepEqual(claim({ status: 'expired' }), { status: 'refused', mintStatus: 'expired' })
  assert.deepEqual(claim({ status: 'violation' }), { status: 'refused', mintStatus: 'violation' })
  // The mint redeems a holding of its recorded outcome without verified evidence.
  const unverified = claim({ status: 'attested', winning_outcome: 'YES' }, 'YES')
  assert.equal(unverified.status, 'recorded')
  if (unverified.status !== 'recorded' || unverified.evidence.status !== 'unverified')
    throw new Error('the record evidence must stay unverified')
  assert.equal(unverified.resolvedOutcome, 'YES')
  assert.equal(unverified.evidence.reason, 'missing')
  // A holding of another outcome cannot prove its loss without verified evidence.
  assert.deepEqual(claim({ status: 'attested', winning_outcome: 'YES' }, 'NO'), {
    status: 'unprovable',
  })
})

test('the relay filter names the registered oracle keys and a bounded event count', () => {
  const fixture = condition()
  const pending = read(fixture.info, fixture.registration.condition_id)
  assert.deepEqual(oracleAttestationRelayFilter(pending.registeredAuthority), {
    kinds: [89],
    authors: [fixture.oraclePublicKey],
    limit: 16,
  })
  // A later page asks for older events.
  assert.deepEqual(oracleAttestationRelayFilter(pending.registeredAuthority, 1_900_000_050), {
    kinds: [89],
    authors: [fixture.oraclePublicKey],
    limit: 16,
    until: 1_900_000_050,
  })
})

test('a relay attestation needs a valid oracle signature on the announced nonce', () => {
  const fixture = condition()
  const { registeredAuthority } = read(fixture.info, fixture.registration.condition_id)
  const select = (events: unknown[]) =>
    selectRelayConditionAttestation({ registeredAuthority, events })
  const valid = signedCtfAttestationEventFixture({
    eventId: 'mint-first-resolution',
    outcome: 'YES',
    signature: fixture.signature,
  })
  const otherKey = fixtureOracleKey(9)
  const refused = [
    // Another key signs the same outcome.
    signedCtfAttestationEventFixture({
      eventId: 'mint-first-resolution',
      outcome: 'YES',
      signature: signFixtureOutcome('YES', otherKey),
      attestationKey: otherKey,
    }),
    // The event names NO but carries the signature of YES.
    signedCtfAttestationEventFixture({
      eventId: 'mint-first-resolution',
      outcome: 'NO',
      signature: fixture.signature,
    }),
    // A valid oracle signature on another nonce is not the announced attestation.
    signedCtfAttestationEventFixture({
      eventId: 'mint-first-resolution',
      outcome: 'NO',
      signature: signFixtureOutcome('NO'),
    }),
    // The attestation of another event.
    signedCtfAttestationEventFixture({
      eventId: 'other-event',
      outcome: 'YES',
      signature: fixture.signature,
    }),
    // A changed Nostr envelope fails its event signature.
    { ...valid, created_at: valid.created_at + 1 },
    'not an event',
  ]
  assert.equal(select(refused), null)
  assert.deepEqual(select([...refused, valid]), {
    attestedOutcome: 'YES',
    oracleWitness: {
      oracle_sigs: [
        { oracle_pubkey: fixture.oraclePublicKey, oracle_sig: fixture.signature, outcome: 'YES' },
      ],
    },
  })
})

test('the resolution reads the mint first and submits a relay result before it returns the mint record', async () => {
  const fixture = condition()
  const id = fixture.registration.condition_id
  const event = signedCtfAttestationEventFixture({
    eventId: 'mint-first-resolution',
    outcome: 'YES',
    signature: fixture.signature,
  })
  const relayReads: unknown[] = []
  const mint = recordingMint(fixture.info)
  const resolve = (info: unknown, allowed: boolean, events: unknown[] = [event]) =>
    resolveConditionResult({
      conditionId: id,
      mintUrl: MINT,
      allowInsecureLoopbackHttp: false,
      readMintCondition: async () => info,
      submitMintAttestation: mint.submit,
      relays: {
        when: (maturityEpoch) => {
          assert.equal(maturityEpoch, MATURITY)
          return allowed
        },
        urls: async () => [RELAY],
        query: async (url, filter) => {
          assert.equal(url, RELAY)
          relayReads.push(filter)
          return events
        },
      },
    })
  const oracleSig = {
    oracle_pubkey: fixture.oraclePublicKey,
    oracle_sig: fixture.signature,
    outcome: 'YES',
  }
  const minted = await resolve(
    {
      ...fixture.info,
      attestation: { status: 'attested', winning_outcome: 'YES', oracle_sigs: [oracleSig] },
    },
    true,
  )
  assert.equal(minted.state.status, 'resolved')
  assert.equal(relayReads.length, 0)
  // Before the announced maturity the caller can skip the relays.
  assert.equal((await resolve(fixture.info, false)).state.status, 'pending')
  assert.equal(relayReads.length, 0)
  assert.equal(mint.submissions.length, 0)
  // A verified relay result goes to the mint. The answer is the mint record.
  assert.deepEqual((await resolve(fixture.info, true)).state, {
    status: 'resolved',
    attestedOutcome: 'YES',
    oracleWitness: { oracle_sigs: [oracleSig] },
  })
  assert.equal(relayReads.length, 1)
  assert.deepEqual(mint.submissions, [{ oracle_sigs: [oracleSig] }])
  // A relay failure or an unreadable relay list leaves the mint state.
  for (const relays of [
    {
      urls: async () => [RELAY],
      query: async () => {
        throw new Error('relay unavailable')
      },
    },
    {
      urls: async () => {
        throw new Error('relay list unavailable')
      },
      query: async () => [event],
    },
  ]) {
    const failing = await resolveConditionResult({
      conditionId: id,
      mintUrl: MINT,
      allowInsecureLoopbackHttp: false,
      readMintCondition: async () => fixture.info,
      submitMintAttestation: mint.submit,
      relays: { when: () => true, ...relays },
    })
    assert.equal(failing.state.status, 'pending')
  }
  // A mint result without evidence is still the mint record. The relays are not read.
  const reported = await resolve(
    { ...fixture.info, attestation: { status: 'attested', winning_outcome: 'YES' } },
    true,
  )
  assert.deepEqual(reported.state, {
    status: 'unverified',
    reportedOutcome: 'YES',
    reason: 'missing',
  })
  assert.equal(relayReads.length, 1)
  // A mint that refuses the submission does not give a result.
  await assert.rejects(
    resolveConditionResult({
      conditionId: id,
      mintUrl: MINT,
      allowInsecureLoopbackHttp: false,
      readMintCondition: async () => fixture.info,
      submitMintAttestation: async () => {
        throw new MintConditionAttestationRefusedError(13050)
      },
      relays: { when: () => true, urls: async () => [RELAY], query: async () => [event] },
    }),
    MintConditionAttestationRefusedError,
  )
  // A mint read failure is not hidden.
  await assert.rejects(
    resolveConditionResult({
      conditionId: id,
      mintUrl: MINT,
      allowInsecureLoopbackHttp: false,
      readMintCondition: async () => {
        throw new Error('mint unavailable')
      },
      submitMintAttestation: mint.submit,
    }),
    /mint unavailable/,
  )
})

test('the attestation submission posts the oracle signatures and returns the verified mint record', async () => {
  const fixture = condition()
  const id = fixture.registration.condition_id
  const oracleSig = {
    oracle_pubkey: fixture.oraclePublicKey,
    oracle_sig: fixture.signature,
    outcome: 'YES',
  }
  const requests: Array<{ url: string; method?: string; body: unknown }> = []
  const answer = (status: number, body: unknown) =>
    (async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({
        url: String(url),
        method: init?.method,
        body: JSON.parse(String(init?.body)),
      })
      return new Response(JSON.stringify(body), { status })
    }) as typeof fetch
  const submit = (fetchImpl: typeof fetch) =>
    submitConditionAttestation({
      conditionId: id,
      mintUrl: MINT,
      allowInsecureLoopbackHttp: false,
      oracleWitness: { oracle_sigs: [oracleSig] },
      submit: createMintAttestationSubmission({
        mintUrl: `${MINT}/`,
        conditionId: id,
        fetch: fetchImpl,
      }),
    })
  const recorded = await submit(
    answer(200, {
      ...fixture.info,
      attestation: { status: 'attested', winning_outcome: 'YES', oracle_sigs: [oracleSig] },
    }),
  )
  assert.deepEqual(requests, [
    {
      url: `${MINT}/v1/conditions/${id}/attestation`,
      method: 'POST',
      body: { oracle_sigs: [oracleSig] },
    },
  ])
  assert.equal(recorded.state.status, 'resolved')
  assert.equal(recorded.conditionId, id)
  // A coded refusal keeps its NUT-CTF code.
  await assert.rejects(submit(answer(400, { code: 13049, detail: 'conflict' })), (error) => {
    assert.ok(error instanceof MintConditionAttestationRefusedError)
    assert.equal(error.code, 13049)
    return true
  })
  await assert.rejects(submit(answer(503, { detail: 'unavailable' })), /HTTP 503/)
  // Another coded answer, such as an internal mint error, is not a definite refusal.
  await assert.rejects(submit(answer(400, { code: 10000, detail: 'internal' })), (error) => {
    assert.ok(!(error instanceof MintConditionAttestationRefusedError))
    assert.match(String(error), /HTTP 400/)
    return true
  })
  // A success that does not hold the submitted result is not a record of it.
  await assert.rejects(submit(answer(200, fixture.info)), /does not hold the submitted result/)
  await assert.rejects(
    submit(
      answer(200, {
        ...fixture.info,
        attestation: { status: 'attested', winning_outcome: 'NO', oracle_sigs: [oracleSig] },
      }),
    ),
    /does not hold the submitted result/,
  )
})

test('a record holds a signature when the decoded bytes are equal, not the hex text', () => {
  const fixture = condition()
  const oracleSig = {
    oracle_pubkey: fixture.oraclePublicKey,
    oracle_sig: fixture.signature,
    outcome: 'YES',
  }
  const state = {
    status: 'resolved' as const,
    attestedOutcome: 'YES',
    oracleWitness: { oracle_sigs: [oracleSig] },
  }
  const upper = {
    ...oracleSig,
    oracle_pubkey: oracleSig.oracle_pubkey.toUpperCase(),
    oracle_sig: oracleSig.oracle_sig.toUpperCase(),
  }
  assert.equal(conditionRecordHoldsSignatures(state, { oracle_sigs: [upper] }), true)
  assert.equal(
    conditionRecordHoldsSignatures(state, {
      oracle_sigs: [{ ...oracleSig, oracle_sig: signFixtureOutcome('NO') }],
    }),
    false,
  )
  assert.equal(
    conditionRecordHoldsSignatures(state, { oracle_sigs: [{ ...oracleSig, outcome: 'NO' }] }),
    false,
  )
  assert.equal(
    conditionRecordHoldsSignatures(state, { oracle_sigs: [{ ...oracleSig, oracle_sig: 'zz' }] }),
    false,
  )
  assert.equal(
    conditionRecordHoldsSignatures({ status: 'pending' }, { oracle_sigs: [oracleSig] }),
    false,
  )
})

function relayResolution(
  info: Record<string, unknown>,
  conditionId: string,
  relays: Omit<OracleAttestationRelays, 'when'>,
): Promise<ConditionResolution> {
  return resolveConditionResult({
    conditionId,
    mintUrl: MINT,
    allowInsecureLoopbackHttp: false,
    readMintCondition: async () => info,
    submitMintAttestation: recordingMint(info).submit,
    relays: { when: () => true, ...relays },
  })
}

test('one relay pages until distinct verified oracle keys reach the threshold', async () => {
  const eventId = 'two-oracles'
  const oracles = [7, 8].map((key) =>
    attestableCtfConditionFixture({
      eventId,
      outcomes: ['YES', 'NO'],
      winner: 'YES',
      privateKey: fixtureOracleKey(key),
    }),
  )
  const id = deriveDlcConditionId({
    eventId,
    outcomeCount: 2,
    oraclePublicKeys: oracles.map((o) => o.oraclePublicKey),
  })
  const events = [0, 0, 1].map((index, i) =>
    signedCtfAttestationEventFixture({
      eventId,
      outcome: 'YES',
      signature: oracles[index]!.signature,
      attestationKey: oracles[index]!.privateKey,
      createdAt: 40 - i * 9,
    }),
  )
  events.push(...otherCtfAttestationEventsFixture(37, 0))
  let pages = 0
  const result = await relayResolution(
    {
      ...oracles[0]!.registration,
      condition_id: id,
      threshold: 2,
      announcements: oracles.flatMap((o) => o.registration.announcements),
    },
    id,
    {
      urls: async () => [RELAY],
      query: async (_, filter) => {
        pages++
        return nip01RelayAnswerFixture(events, filter)
      },
    },
  )
  assert.equal(result.state.status, 'resolved')
  assert.equal(pages, 2)
})

test('the relay read pages back from the newest event, at most 8 pages of 16 events', async () => {
  const fixture = condition()
  const id = fixture.registration.condition_id
  const attestation = signedCtfAttestationEventFixture({
    eventId: 'mint-first-resolution',
    outcome: 'YES',
    signature: fixture.signature,
  })
  const read = async (newer: number) => {
    const events = [attestation, ...otherCtfAttestationEventsFixture(newer, attestation.created_at)]
    const filters: OracleAttestationRelayFilter[] = []
    const resolution = await relayResolution(fixture.info, id, {
      urls: async () => [RELAY],
      query: async (_url, filter) => {
        filters.push(filter)
        return nip01RelayAnswerFixture(events, filter)
      },
    })
    return { state: resolution.state.status, filters }
  }
  // The newest page holds the attestation. The read stops there.
  assert.equal((await read(15)).filters.length, 1)
  // 120 newer events: each page ends at the oldest event of the page before it.
  const paged = await read(120)
  assert.equal(paged.state, 'resolved')
  assert.equal(paged.filters.length, 8)
  assert.equal(paged.filters[0]!.until, undefined)
  assert.deepEqual(
    paged.filters.slice(1).map((filter) => attestation.created_at + 1 + 120 - filter.until!),
    [16, 31, 46, 61, 76, 91, 106],
  )
  // Each later page repeats the oldest event of the page before it. Thus 8 pages reach the
  // 121 newest events. Beyond them the attestation stays hidden, and the condition fails closed.
  const hidden = await read(121)
  assert.equal(hidden.state, 'pending')
  assert.equal(hidden.filters.length, 8)
  // A relay that ignores `until` and `limit` repeats its page. The first repeated page moves
  // `until` one second back. The second repeated page brings no new event and ends the read.
  let repeats = 0
  const flood = otherCtfAttestationEventsFixture(20, attestation.created_at)
  const repeated = await relayResolution(fixture.info, id, {
    urls: async () => [RELAY],
    query: async () => {
      repeats += 1
      return flood
    },
  })
  assert.equal(repeated.state.status, 'pending')
  assert.equal(repeats, 3)
})

test('a full page of events in the second of its until moves the read one second back', async () => {
  const fixture = condition()
  const id = fixture.registration.condition_id
  const attestation = signedCtfAttestationEventFixture({
    eventId: 'mint-first-resolution',
    outcome: 'YES',
    signature: fixture.signature,
  })
  // More events than one page share one second. An inclusive `until` repeats them.
  const sameSecond = Array.from({ length: 20 }, (_, index) =>
    signedCtfAttestationEventFixture({
      eventId: `same-second-${index}`,
      outcome: 'YES',
      signature: signFixtureOutcome('YES'),
      createdAt: attestation.created_at + 1,
    }),
  )
  const filters: OracleAttestationRelayFilter[] = []
  const resolution = await relayResolution(fixture.info, id, {
    urls: async () => [RELAY],
    query: async (_url, filter) => {
      filters.push(filter)
      return nip01RelayAnswerFixture([attestation, ...sameSecond], filter)
    },
  })
  assert.equal(resolution.state.status, 'resolved')
  // The second page brings no new event, so the third page asks for the second before.
  assert.deepEqual(
    filters.map((filter) => filter.until),
    [undefined, attestation.created_at + 1, attestation.created_at],
  )
})

test('a relay that stalls ends its read at its deadline, and another relay still resolves', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const fixture = condition()
  const id = fixture.registration.condition_id
  const attestation = signedCtfAttestationEventFixture({
    eventId: 'mint-first-resolution',
    outcome: 'YES',
    signature: fixture.signature,
  })
  const flood = otherCtfAttestationEventsFixture(20, attestation.created_at)
  let stallPages = 0
  let stalled!: () => void
  const stall = new Promise<void>((resolve) => (stalled = resolve))
  const resolution = relayResolution(fixture.info, id, {
    urls: async () => ['wss://stall.example', RELAY],
    query: async (url, filter) => {
      if (url === RELAY) return nip01RelayAnswerFixture([attestation], filter)
      stallPages += 1
      if (stallPages === 1) return nip01RelayAnswerFixture(flood, filter)
      // The second page never answers and ignores its signal.
      stalled()
      return new Promise<never>(() => {})
    },
  })
  await stall
  t.mock.timers.tick(ORACLE_ATTESTATION_RELAY_READ_TIMEOUT_MS)
  assert.equal((await resolution).state.status, 'resolved')
  assert.equal(stallPages, 2)
})
