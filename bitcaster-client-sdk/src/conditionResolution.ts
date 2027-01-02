import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { readAllocationBoundedJsonResponse } from './boundedJsonResponse.ts'
import {
  decodeCtfEnumAttestation,
  verifyCtfConditionRegistration,
  verifyCtfEnumAnnouncement,
} from './ctfConditionRegistration.ts'
import {
  verifyCtfNumericAttestation,
  verifyCtfNumericCondition,
  type VerifiedCtfNumericCondition,
} from './ctfNumericCondition.ts'
import {
  bindRegisteredDlcConditionAuthority,
  requireVerifiedConditionOracleEvidence,
  unverifiedConditionOracleEvidence,
  type ConditionOracleEvidence,
} from './conditionOracleEvidence.ts'
import {
  prepareDlcConditionResolutionEvidence,
  verifyDlcOracleResolution,
  type ManagedConditionInventoryBinding,
} from './managedConditionInventory.ts'
import { readSignedOracleEvent } from './oracleResolutionExplanation.ts'

/** The most kind-89 events that one relay page asks for. */
export const ORACLE_ATTESTATION_RELAY_EVENTS_MAX = 16
/**
 * The most pages that one relay read asks for. The oracle key of a creator
 * attests each of its markets, so newer attestations can fill the first page.
 * With distinct timestamps, eight full pages cover 121 events. When more than
 * 16 events share a second, `until` cannot reach the rest of that second.
 */
export const ORACLE_ATTESTATION_RELAY_PAGES_MAX = 8
/** The most relays that one resolution reads. */
export const ORACLE_ATTESTATION_RELAYS_MAX = 8
/** One relay read, with all of its pages, stops after this time. */
export const ORACLE_ATTESTATION_RELAY_READ_TIMEOUT_MS = 5_000
/** The most relay events that one resolution examines: each page of each relay. */
const RELAY_EVENTS_EXAMINED_MAX =
  ORACLE_ATTESTATION_RELAYS_MAX *
  ORACLE_ATTESTATION_RELAY_PAGES_MAX *
  ORACLE_ATTESTATION_RELAY_EVENTS_MAX
/** A kind-89 content holds at most an 8 KiB attestation body as base64. */
const ATTESTATION_CONTENT_CHARS_MAX = 11_000
/** The bound of one mint `ConditionInfo` body. */
const CONDITION_INFO_RESPONSE_BYTES_MAX = 2 * 1024 * 1024

/** The registered oracle facts that verify a result. The mint registration supplies them. */
export interface RegisteredConditionAuthority {
  readonly eventId: string
  readonly outcomes: readonly string[]
  readonly threshold: number
  readonly oracles: readonly {
    readonly oraclePublicKey: string
    readonly noncePoint: string
    readonly announcementIdentity: string
  }[]
}

/** The NUT-CTF redemption witness. */
export interface ConditionOracleWitness {
  readonly oracle_sigs: readonly {
    readonly oracle_pubkey: string
    readonly oracle_sig: string
    readonly outcome: string
  }[]
}

/** The witness of a numeric result: one signature of the one oracle for each digit. */
export interface NumericOracleWitness {
  readonly oracle_sigs: readonly [
    { readonly oracle_pubkey: string; readonly digit_sigs: readonly string[] },
  ]
}

export type ConditionResolutionState<Witness = ConditionOracleWitness> =
  /** A mint record whose oracle signatures the client verified against the registered announcements. */
  | {
      readonly status: 'resolved'
      readonly attestedOutcome: string
      readonly oracleWitness: Witness
    }
  /** No verified result yet. */
  | { readonly status: 'pending' }
  /** The mint reports a result, but no evidence for it verifies. */
  | {
      readonly status: 'unverified'
      readonly reportedOutcome: string
      readonly reason: 'missing' | 'invalid'
    }
  /** The mint does not redeem this condition by an oracle result. */
  | { readonly status: 'refused'; readonly mintStatus: 'expired' | 'violation' }

export interface ConditionResolution {
  readonly conditionId: string
  readonly registeredAuthority: RegisteredConditionAuthority
  /** The earliest announced event maturity, in Unix seconds. */
  readonly maturityEpoch: number
  readonly state: ConditionResolutionState
}

/**
 * The mint record of a numeric condition. Its result is a number, and
 * `attestedOutcome` is the decimal text of the mint record. Each side has a
 * payout by ratio.
 */
export interface NumericConditionResolution {
  readonly conditionId: string
  /** The verified registration: the oracle, its digit nonces and the range. */
  readonly numeric: VerifiedCtfNumericCondition
  readonly maturityEpoch: number
  readonly state: ConditionResolutionState<NumericOracleWitness>
}

export interface OracleAttestationRelayFilter {
  readonly kinds: readonly [89]
  readonly authors: readonly string[]
  readonly limit: number
  /** NIP-01: only events with `created_at <= until`. A later page uses it to read older events. */
  readonly until?: number
}

/** The oracle relays of one resolution. Each relay is read independently. */
export interface OracleAttestationRelays {
  /** Decide from the announced maturity whether a pending condition is worth a relay read. */
  readonly when: (maturityEpoch: number) => boolean
  /** The relays in order of preference. The read uses the first `ORACLE_ATTESTATION_RELAYS_MAX`. */
  readonly urls: () => Promise<readonly string[]>
  /** One page query to one relay. */
  readonly query: (
    url: string,
    filter: OracleAttestationRelayFilter,
    signal: AbortSignal,
  ) => Promise<readonly unknown[]>
  /** Stops each relay read. */
  readonly signal?: AbortSignal
}

type MintAttestationStatus = 'pending' | 'attested' | 'expired' | 'violation'

/**
 * Read the mint condition record (NUT-CTF "Condition Info"). The verified
 * announcements of the registration supply the oracle authority. A recorded
 * result counts only when its oracle signatures verify against them.
 */
export function readMintConditionResolution(input: {
  readonly condition: unknown
  readonly mintUrl: string
  readonly conditionId: string
  readonly allowInsecureLoopbackHttp: boolean
}): ConditionResolution {
  const registration = verifyCtfConditionRegistration(input)
  const info = input.condition as Record<string, unknown>
  const announcements = info.announcements as readonly string[]
  const base = {
    conditionId: registration.conditionId,
    registeredAuthority: {
      eventId: registration.eventId,
      outcomes: registration.outcomes,
      threshold: registration.threshold,
      oracles: registration.oracles,
    },
    maturityEpoch: Math.min(
      ...announcements.map(
        (announcement) => verifyCtfEnumAnnouncement(announcement).eventMaturityEpoch,
      ),
    ),
  }
  return {
    ...base,
    state: mintAttestationState(info, (attestation) =>
      mintRecordState(base.registeredAuthority, attestation),
    ),
  }
}

/**
 * Read the mint record of a numeric condition. A recorded result counts only
 * when the digit signatures give the reported number with the nonces of the
 * registered announcement.
 */
export function readMintNumericConditionResolution(input: {
  readonly condition: unknown
  readonly mintUrl: string
  readonly conditionId: string
  readonly allowInsecureLoopbackHttp: boolean
}): NumericConditionResolution {
  const numeric = verifyCtfNumericCondition(input)
  const state = mintAttestationState<NumericOracleWitness>(
    input.condition as Record<string, unknown>,
    ({ winning_outcome: reported, oracle_sigs: oracleSigs }) => {
      if (typeof reported !== 'string') throw new Error('mint condition result is foreign')
      if (oracleSigs === undefined || oracleSigs === null)
        return { status: 'unverified', reportedOutcome: reported, reason: 'missing' }
      try {
        if (String(verifyCtfNumericAttestation(numeric, oracleSigs)) !== reported)
          throw new Error('mint condition result differs from the signed number')
      } catch {
        return { status: 'unverified', reportedOutcome: reported, reason: 'invalid' }
      }
      const [{ digit_sigs }] = oracleSigs as NumericOracleWitness['oracle_sigs']
      return {
        status: 'resolved',
        attestedOutcome: reported,
        oracleWitness: {
          oracle_sigs: [{ oracle_pubkey: numeric.oraclePublicKey, digit_sigs: [...digit_sigs] }],
        },
      }
    },
  )
  return {
    conditionId: numeric.conditionId,
    numeric,
    maturityEpoch: numeric.eventMaturityEpoch,
    state,
  }
}

function mintAttestationState<Witness>(
  info: Record<string, unknown>,
  recorded: (attestation: Record<string, unknown>) => ConditionResolutionState<Witness>,
): ConditionResolutionState<Witness> {
  // NUT-CTF omits the attestation object until the mint records a result.
  if (info.attestation === undefined || info.attestation === null) return { status: 'pending' }
  if (typeof info.attestation !== 'object' || Array.isArray(info.attestation))
    throw new Error('mint condition attestation is invalid')
  const attestation = info.attestation as Record<string, unknown>
  const status = mintAttestationStatus(attestation.status)
  switch (status) {
    case 'pending':
      return { status: 'pending' }
    case 'expired':
    case 'violation':
      return { status: 'refused', mintStatus: status }
    case 'attested':
      return recorded(attestation)
    default:
      return assertNever(status)
  }
}

function mintRecordState(
  registered: RegisteredConditionAuthority,
  attestation: Record<string, unknown>,
): ConditionResolutionState {
  const outcome = attestation.winning_outcome
  if (typeof outcome !== 'string' || !registered.outcomes.includes(outcome))
    throw new Error('mint condition result is foreign')
  if (!Array.isArray(attestation.oracle_sigs))
    return { status: 'unverified', reportedOutcome: outcome, reason: 'missing' }
  try {
    // A release 6 mint kept the signatures as submitted. Hex case does not change the bytes.
    const oracleSigs = attestation.oracle_sigs.map((signature: unknown) =>
      typeof signature === 'object' && signature !== null
        ? Object.fromEntries(
            Object.entries(signature).map(([key, value]) => [
              key,
              (key === 'oracle_pubkey' || key === 'oracle_sig') && typeof value === 'string'
                ? value.toLowerCase()
                : value,
            ]),
          )
        : signature,
    )
    return { status: 'resolved', ...verifiedWitness(registered, outcome, oracleSigs) }
  } catch {
    return { status: 'unverified', reportedOutcome: outcome, reason: 'invalid' }
  }
}

function mintAttestationStatus(raw: unknown): MintAttestationStatus {
  switch (raw) {
    case 'pending':
    case 'attested':
    case 'expired':
    case 'violation':
      return raw
    default:
      throw new Error('mint condition attestation status is unknown')
  }
}

/**
 * Ask a relay for the kind-89 events of the registered oracle keys. A later
 * page sets `until` to the oldest event of the page before it.
 */
export function oracleAttestationRelayFilter(
  registered: RegisteredConditionAuthority,
  until?: number,
): OracleAttestationRelayFilter {
  return {
    kinds: [89],
    authors: registered.oracles.map((oracle) => oracle.oraclePublicKey),
    limit: ORACLE_ATTESTATION_RELAY_EVENTS_MAX,
    ...(until === undefined ? {} : { until }),
  }
}

/**
 * Select the oracle result from untrusted relay events. Each signature must
 * verify against the registered announcement and its nonce. A valid result
 * needs the registered threshold of distinct oracles. Valid signatures for two
 * outcomes are a conflict: the caller must not submit either.
 */
export function selectRelayConditionAttestation(input: {
  readonly registeredAuthority: RegisteredConditionAuthority
  readonly events: readonly unknown[]
}): { readonly attestedOutcome: string; readonly oracleWitness: ConditionOracleWitness } | null {
  const registered = input.registeredAuthority
  const signatures = new Map<string, Map<string, string>>()
  const seen = new Set<string>()
  for (const raw of input.events.slice(0, RELAY_EVENTS_EXAMINED_MAX)) {
    const attestation = verifiedRelayAttestation(registered, raw, seen)
    if (attestation === null) continue
    const byOracle = signatures.get(attestation.outcome) ?? new Map<string, string>()
    byOracle.set(attestation.oraclePublicKey, attestation.signature)
    signatures.set(attestation.outcome, byOracle)
  }
  if (signatures.size > 1) throw new Error('oracle attestations on the relays conflict')
  const [entry] = signatures
  if (entry === undefined) return null
  const [outcome, byOracle] = entry
  if (byOracle.size < registered.threshold) return null
  return verifiedWitness(
    registered,
    outcome,
    [...byOracle].map(([oraclePublicKey, signature]) => ({
      oracle_pubkey: oraclePublicKey,
      oracle_sig: signature,
      outcome,
    })),
  )
}

/**
 * Decode a relay event that names the registered event, before any signature
 * check. Most kind-89 events of a creator key attest its other markets, so this
 * check keeps a long read cheap. The result is not evidence.
 */
function registeredEventAttestation(
  registered: RegisteredConditionAuthority,
  raw: unknown,
): {
  readonly oracle: RegisteredConditionAuthority['oracles'][number]
  readonly decoded: ReturnType<typeof decodeCtfEnumAttestation>
} | null {
  const event = eventFields(raw)
  const oracle = registered.oracles.find((candidate) => candidate.oraclePublicKey === event.pubkey)
  if (
    event.kind !== 89 ||
    oracle === undefined ||
    typeof event.content !== 'string' ||
    event.content.length > ATTESTATION_CONTENT_CHARS_MAX
  )
    return null
  try {
    const decoded = decodeCtfEnumAttestation(base64ToHex(event.content))
    if (
      decoded.eventId !== registered.eventId ||
      decoded.oraclePublicKey !== oracle.oraclePublicKey ||
      !registered.outcomes.includes(decoded.outcome)
    )
      return null
    return { oracle, decoded }
  } catch {
    return null
  }
}

function verifiedRelayAttestation(
  registered: RegisteredConditionAuthority,
  raw: unknown,
  seen: Set<string>,
): {
  readonly oraclePublicKey: string
  readonly signature: string
  readonly outcome: string
} | null {
  const candidate = registeredEventAttestation(registered, raw)
  if (candidate === null) return null
  const { oracle, decoded } = candidate
  try {
    const event = readSignedOracleEvent(JSON.stringify(raw), 89)
    if (seen.has(event.id)) return null
    seen.add(event.id)
    // One signature on the announced nonce of this oracle.
    verifyDlcOracleResolution(
      { outcomes: registered.outcomes, threshold: 1, oracles: [oracle] },
      {
        schemaVersion: 1,
        source: 'dlc-oracle-attestation',
        attestations: [{ oraclePublicKey: oracle.oraclePublicKey, signature: decoded.signature }],
        resolvedOutcome: decoded.outcome,
      },
    )
    return {
      oraclePublicKey: oracle.oraclePublicKey,
      signature: decoded.signature,
      outcome: decoded.outcome,
    }
  } catch {
    // A forged, foreign or malformed event is not evidence.
    return null
  }
}

function verifiedWitness(
  registered: RegisteredConditionAuthority,
  outcome: string,
  oracleSigs: unknown,
): { readonly attestedOutcome: string; readonly oracleWitness: ConditionOracleWitness } {
  const prepared = prepareDlcConditionResolutionEvidence(outcome, { oracle_sigs: oracleSigs })
  verifyDlcOracleResolution(registered, prepared.evidence)
  return {
    attestedOutcome: prepared.evidence.resolvedOutcome,
    oracleWitness: JSON.parse(prepared.canonicalOracleWitness) as ConditionOracleWitness,
  }
}

/**
 * NUT-CTF `POST /v1/conditions/{condition_id}/attestation` with `{ oracle_sigs }`.
 * It answers the response body: the `ConditionInfo` of the condition with its
 * `oracle_sigs`. A coded refusal throws `MintConditionAttestationRefusedError`.
 */
export type MintAttestationSubmission = (witness: ConditionOracleWitness) => Promise<unknown>

/**
 * The NUT-CTF codes with which a mint definitely refuses an attestation
 * submission. Another coded answer, such as an internal mint error, can succeed later.
 */
export const MINT_ATTESTATION_REFUSAL_CODES: ReadonlySet<number> = new Set([
  13010, 13020, 13021, 13027, 13031, 13049, 13050,
])

/** The mint definitely refused an attestation submission with a NUT-CTF code, for example 13049. */
export class MintConditionAttestationRefusedError extends Error {
  readonly code: number
  constructor(code: number) {
    super(`the mint refused the attestation submission (${code})`)
    this.name = 'MintConditionAttestationRefusedError'
    this.code = code
  }
}

/** The attestation submission of one condition over HTTP. */
export function createMintAttestationSubmission(input: {
  readonly mintUrl: string
  readonly conditionId: string
  readonly fetch?: typeof globalThis.fetch
  readonly signal?: AbortSignal
}): MintAttestationSubmission {
  return async (witness) => {
    const response = await (input.fetch ?? globalThis.fetch)(
      `${input.mintUrl.replace(/\/$/, '')}/v1/conditions/${encodeURIComponent(input.conditionId)}/attestation`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ oracle_sigs: witness.oracle_sigs }),
        signal: input.signal,
      },
    )
    let body: unknown
    try {
      body = await readAllocationBoundedJsonResponse(response, CONDITION_INFO_RESPONSE_BYTES_MAX)
    } catch {
      body = undefined
    }
    if (response.ok && body !== undefined) return body
    const code =
      typeof body === 'object' && body !== null ? (body as { code?: unknown }).code : null
    if (response.status === 400 && MINT_ATTESTATION_REFUSAL_CODES.has(code as number))
      throw new MintConditionAttestationRefusedError(code as number)
    throw new Error(`the mint attestation submission failed: HTTP ${response.status}`)
  }
}

/**
 * Submit oracle signatures to the mint, which records the first valid result.
 * Return the mint record from the answer. It must hold the submitted outcome:
 * a record of another outcome is a conflict, and the mint record wins.
 */
export async function submitConditionAttestation(input: {
  readonly conditionId: string
  readonly mintUrl: string
  readonly allowInsecureLoopbackHttp: boolean
  readonly oracleWitness: ConditionOracleWitness
  readonly submit: MintAttestationSubmission
}): Promise<ConditionResolution> {
  const record = readMintConditionResolution({
    condition: await input.submit(input.oracleWitness),
    mintUrl: input.mintUrl,
    conditionId: input.conditionId,
    allowInsecureLoopbackHttp: input.allowInsecureLoopbackHttp,
  })
  const outcome = input.oracleWitness.oracle_sigs[0]?.outcome
  if (record.state.status !== 'resolved' || record.state.attestedOutcome !== outcome)
    throw new Error('the mint record does not hold the submitted result')
  return record
}

/**
 * True when a verified mint record holds each given signature for its outcome.
 * Hex text can differ in case, so the decoded bytes are compared.
 */
export function conditionRecordHoldsSignatures(
  state: ConditionResolutionState,
  witness: ConditionOracleWitness,
): boolean {
  if (state.status !== 'resolved' || witness.oracle_sigs.length === 0) return false
  try {
    const recorded = new Set(state.oracleWitness.oracle_sigs.map(decodedSignature))
    return witness.oracle_sigs.every(
      (signature) =>
        signature.outcome === state.attestedOutcome && recorded.has(decodedSignature(signature)),
    )
  } catch {
    return false
  }
}

/** One signature with its hex fields decoded to bytes and written as lowercase hex. Invalid hex throws. */
function decodedSignature(signature: ConditionOracleWitness['oracle_sigs'][number]): string {
  const bytes = (hex: string) => bytesToHex(hexToBytes(hex))
  return `${bytes(signature.oracle_pubkey)}:${bytes(signature.oracle_sig)}:${signature.outcome}`
}

/**
 * The recorded result of a mint record for a first-signature check. Only a
 * condition without a recorded result answers null, so only then can an
 * oracle sign a new outcome.
 */
export function recordedConditionResult(
  record: ConditionResolution,
): Exclude<ConditionResolutionState, { status: 'pending' }> | null {
  const state = record.state
  switch (state.status) {
    case 'pending':
      return null
    case 'resolved':
    case 'unverified':
    case 'refused':
      return state
    default:
      return assertNever(state)
  }
}

/** Bind verified result evidence to one custody binding, as a redemption context. */
export function verifiedConditionEvidence(
  binding: ManagedConditionInventoryBinding,
  registeredAuthority: RegisteredConditionAuthority,
  attestedOutcome: string,
  oracleWitness: ConditionOracleWitness,
): Extract<ConditionOracleEvidence, { status: 'verified' }> {
  return requireVerifiedConditionOracleEvidence({
    registered: bindRegisteredDlcConditionAuthority(binding, registeredAuthority),
    evidence: prepareDlcConditionResolutionEvidence(attestedOutcome, oracleWitness).evidence,
  })
}

/**
 * The result with which a claim can save a new redeem operation. The mint
 * redeems only by its recorded result, so only `recorded` permits a claim.
 * Verified evidence of the record can prove a losing leg.
 */
export type ConditionClaimResult =
  | {
      readonly status: 'recorded'
      readonly resolvedOutcome: string
      readonly evidence: ConditionOracleEvidence
    }
  /** The mint has no result yet. */
  | { readonly status: 'unrecorded' }
  /** The mint does not redeem this condition by an oracle result. */
  | { readonly status: 'refused'; readonly mintStatus: 'expired' | 'violation' }
  /**
   * The mint records another outcome without verified evidence. The mint must
   * refuse this collection, and an unverified refusal does not prove a loss.
   * Thus the claim could never finish.
   */
  | { readonly status: 'unprovable' }

/** Decide from a mint record whether a claim of one collection can save a redeem operation. */
export function conditionClaimResult(input: {
  readonly binding: ManagedConditionInventoryBinding
  readonly outcomeCollection: string
  readonly record: ConditionResolution
}): ConditionClaimResult {
  const state = input.record.state
  switch (state.status) {
    case 'resolved':
      try {
        return {
          status: 'recorded',
          resolvedOutcome: state.attestedOutcome,
          evidence: verifiedConditionEvidence(
            input.binding,
            input.record.registeredAuthority,
            state.attestedOutcome,
            state.oracleWitness,
          ),
        }
      } catch {
        // The evidence does not bind this claim. The mint still redeems by its record.
        return unverifiedClaimResult(input.outcomeCollection, state.attestedOutcome, 'invalid')
      }
    case 'unverified':
      return unverifiedClaimResult(input.outcomeCollection, state.reportedOutcome, state.reason)
    case 'pending':
      return { status: 'unrecorded' }
    case 'refused':
      return { status: 'refused', mintStatus: state.mintStatus }
    default:
      return assertNever(state)
  }
}

function unverifiedClaimResult(
  outcomeCollection: string,
  recordedOutcome: string,
  reason: 'missing' | 'invalid',
): ConditionClaimResult {
  if (!outcomeCollection.split('|').includes(recordedOutcome)) return { status: 'unprovable' }
  return {
    status: 'recorded',
    resolvedOutcome: recordedOutcome,
    evidence: unverifiedConditionOracleEvidence(reason),
  }
}

/**
 * Resolve one condition without the matching engine. Read the mint record
 * first. When the mint has no result, read the oracle attestation from the
 * relays and verify it locally. Submit a verified relay result to the mint.
 * The answer is always the mint record: a redemption needs that record.
 */
export async function resolveConditionResult(input: {
  readonly conditionId: string
  readonly mintUrl: string
  readonly allowInsecureLoopbackHttp: boolean
  /** `GET /v1/conditions/{condition_id}?include_oracle_sigs=true` */
  readonly readMintCondition: () => Promise<unknown>
  readonly submitMintAttestation: MintAttestationSubmission
  readonly relays?: OracleAttestationRelays
}): Promise<ConditionResolution | NumericConditionResolution> {
  const record = {
    condition: await input.readMintCondition(),
    mintUrl: input.mintUrl,
    conditionId: input.conditionId,
    allowInsecureLoopbackHttp: input.allowInsecureLoopbackHttp,
  }
  // The oracle of a numeric condition sends its result to the mint itself. No relay is read.
  if ((record.condition as { condition_type?: unknown } | null)?.condition_type === 'numeric')
    return readMintNumericConditionResolution(record)
  const mint = readMintConditionResolution(record)
  const state = mint.state
  switch (state.status) {
    case 'resolved':
    case 'unverified':
    case 'refused':
      return mint
    case 'pending': {
      if (input.relays === undefined || !input.relays.when(mint.maturityEpoch)) return mint
      const result = await readRelayResult(mint, input.relays)
      if (result === null) return mint
      return submitConditionAttestation({
        conditionId: input.conditionId,
        mintUrl: input.mintUrl,
        allowInsecureLoopbackHttp: input.allowInsecureLoopbackHttp,
        oracleWitness: result.oracleWitness,
        submit: input.submitMintAttestation,
      })
    }
    default:
      return assertNever(state)
  }
}

async function readRelayResult(
  mint: ConditionResolution,
  relays: OracleAttestationRelays,
): Promise<ReturnType<typeof selectRelayConditionAttestation>> {
  let urls: readonly string[]
  try {
    urls = (await relays.urls()).slice(0, ORACLE_ATTESTATION_RELAYS_MAX)
  } catch {
    // Without a relay list there is no relay evidence. The mint state stays.
    return null
  }
  // A relay that fails or stalls does not stop the reads of the others.
  const events = await Promise.all(
    urls.map((url) => readRelayAttestationEvents(relays, url, mint.registeredAuthority)),
  )
  return selectRelayConditionAttestation({
    registeredAuthority: mint.registeredAuthority,
    events: events.flat(),
  })
}

/**
 * Read one relay from its newest event backward. Each page asks for the events
 * at or before the oldest event of the page before it. The read stops at a
 * short page, at a page without a new event, at the distinct oracle threshold,
 * after `ORACLE_ATTESTATION_RELAY_PAGES_MAX` pages, or at its
 * deadline. A failed or late page ends the read. The earlier pages stay.
 *
 * An inclusive `until` repeats a full page of events that share its second.
 * Thus a page without a new event, whose oldest event has that second, moves
 * `until` one second back once. If that page also brings no new event, the
 * read stops.
 */
async function readRelayAttestationEvents(
  relays: OracleAttestationRelays,
  url: string,
  registered: RegisteredConditionAuthority,
): Promise<unknown[]> {
  const deadline = relayReadDeadline(relays.signal)
  const events: unknown[] = []
  const ids = new Set<string>()
  const attesters = new Set<string>()
  let until: number | undefined
  let movedBack = false
  try {
    for (let page = 0; page < ORACLE_ATTESTATION_RELAY_PAGES_MAX; page += 1) {
      const filter = oracleAttestationRelayFilter(registered, until)
      let received: readonly unknown[]
      try {
        received = await untilAborted(relays.query(url, filter, deadline.signal), deadline.signal)
      } catch {
        break
      }
      // A relay that ignores the limit cannot crowd out the other relays.
      const answer = Array.isArray(received) ? received.slice(0, filter.limit) : []
      let fresh = 0
      // The oldest new event, and the oldest event of the page with the repeated ones.
      let oldest: number | undefined
      let pageOldest: number | undefined
      for (const raw of answer) {
        const event = eventFields(raw)
        if (typeof event.id !== 'string') continue
        const createdAt = eventCreatedAt(event)
        if (createdAt !== undefined) pageOldest = Math.min(pageOldest ?? Infinity, createdAt)
        if (ids.has(event.id)) continue
        ids.add(event.id)
        fresh += 1
        events.push(raw)
        if (createdAt !== undefined) oldest = Math.min(oldest ?? Infinity, createdAt)
        if (attesters.size < registered.threshold) {
          const attestation = verifiedRelayAttestation(registered, raw, new Set())
          if (attestation) attesters.add(attestation.oraclePublicKey)
        }
      }
      if (answer.length < filter.limit || attesters.size >= registered.threshold) break
      if (fresh === 0) {
        if (movedBack || until === undefined || until === 0 || pageOldest !== until) break
        until -= 1
        movedBack = true
        continue
      }
      if (oldest === undefined) break
      until = oldest
      movedBack = false
    }
  } finally {
    deadline.dispose()
  }
  return events
}

/** The deadline of one relay read. The caller signal also stops it. */
function relayReadDeadline(caller: AbortSignal | undefined): {
  readonly signal: AbortSignal
  dispose(): void
} {
  const controller = new AbortController()
  const timer = setTimeout(
    () => controller.abort(new Error('oracle relay read timed out')),
    ORACLE_ATTESTATION_RELAY_READ_TIMEOUT_MS,
  )
  const stop = () => controller.abort(caller?.reason)
  if (caller?.aborted) stop()
  else caller?.addEventListener('abort', stop, { once: true })
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer)
      caller?.removeEventListener('abort', stop)
    },
  }
}

/** A query that ignores its signal still cannot hold the read. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return Promise.race([
    work,
    new Promise<never>((_resolve, reject) => {
      if (signal.aborted) reject(signal.reason)
      else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    }),
  ])
}

/** The fields of an untrusted relay event. A value that is not an object has none. */
function eventFields(raw: unknown): Readonly<Record<string, unknown>> {
  return typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}
}

/** The `created_at` second of an untrusted relay event. An invalid value has none. */
function eventCreatedAt(event: Readonly<Record<string, unknown>>): number | undefined {
  const createdAt = event.created_at
  return Number.isSafeInteger(createdAt) && (createdAt as number) >= 0
    ? (createdAt as number)
    : undefined
}

function base64ToHex(content: string): string {
  const binary = atob(content)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytesToHex(bytes)
}

function assertNever(value: never): never {
  throw new Error(`unhandled condition resolution variant: ${JSON.stringify(value)}`)
}
