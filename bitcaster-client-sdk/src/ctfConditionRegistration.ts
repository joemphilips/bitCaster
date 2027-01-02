import { bytesToHex, hexToBytes, concatBytes } from '@noble/hashes/utils.js'
import { DlcReader, taggedHash, verifyDlcAnnouncement } from './dlcTlv.ts'
import { canonicalizeTokenImportMintUrl } from './tokenImportValidation.ts'
import type { PersistedRegisteredDlcConditionAuthority } from './managedConditionInventory.ts'

const utf8 = new TextEncoder()
const MAX_ATTESTATION_BYTES = 8_192
const MAX_ORACLES = 32

export interface VerifiedCtfEnumAnnouncement {
  readonly eventId: string
  readonly orderedOutcomes: readonly string[]
  readonly oraclePublicKey: string
  readonly noncePoint: string
  readonly announcementIdentity: string
  readonly descriptorHex: string
  /** The announced event maturity in Unix seconds. The oracle attests after it. */
  readonly eventMaturityEpoch: number
}

/** One enum DLC attestation. Decoding does not verify the signature. */
export interface DecodedCtfEnumAttestation {
  readonly eventId: string
  readonly oraclePublicKey: string
  readonly signature: string
  readonly outcome: string
}

export interface VerifiedCtfConditionRegistration {
  readonly normalizedMint: string
  readonly conditionId: string
  readonly canonicalParentCollectionId: null
  readonly unit: 'msat'
  readonly eventId: string
  readonly outcomes: readonly string[]
  readonly threshold: number
  readonly oracles: readonly {
    readonly oraclePublicKey: string
    readonly noncePoint: string
    readonly announcementIdentity: string
  }[]
}

/** Verify public DLC bytes. A valid signature does not establish intended registration. */
export function verifyCtfEnumAnnouncement(raw: unknown): VerifiedCtfEnumAnnouncement {
  const announcement = verifyDlcAnnouncement(raw, 55302, (descriptor) => {
    const count = descriptor.uint(2)
    if (count < 2 || count > 8) throw new Error('CTF enum outcome count is invalid')
    const outcomes = Array.from({ length: count }, () => descriptor.text(191))
    requireUniverse(outcomes)
    return Object.freeze(outcomes)
  })
  const [noncePoint, ...otherNonces] = announcement.noncePoints
  if (noncePoint === undefined || otherNonces.length > 0)
    throw new Error('CTF enum announcement requires one nonce')
  return Object.freeze({
    eventId: announcement.eventId,
    orderedOutcomes: announcement.descriptor,
    oraclePublicKey: announcement.oraclePublicKey,
    noncePoint,
    announcementIdentity: announcement.announcementIdentity,
    descriptorHex: announcement.descriptorHex,
    eventMaturityEpoch: announcement.eventMaturityEpoch,
  })
}

/**
 * Decode the DLC `oracle_attestation` body of one enum outcome. A kind-89
 * Nostr event carries this body, without the outer TLV header, as base64.
 * The caller verifies the signature against the registered announcement.
 */
export function decodeCtfEnumAttestation(raw: unknown): DecodedCtfEnumAttestation {
  if (
    typeof raw !== 'string' ||
    raw.length > MAX_ATTESTATION_BYTES * 2 ||
    !/^(?:[0-9a-f]{2})+$/.test(raw)
  )
    throw new Error('CTF attestation encoding is invalid')
  const body = new DlcReader(hexToBytes(raw))
  const eventId = body.text(4096)
  if (!eventId) throw new Error('CTF event id is empty')
  const pubkey = body.take(32)
  if (body.uint(2) !== 1) throw new Error('CTF enum attestation requires one signature')
  const signature = body.take(64)
  if (body.uint(2) !== 1) throw new Error('CTF enum attestation requires one outcome')
  const outcome = body.text(191)
  body.end()
  return Object.freeze({
    eventId,
    oraclePublicKey: bytesToHex(pubkey),
    signature: bytesToHex(signature),
    outcome,
  })
}

/** The configured mint supplies registration policy; announcements authenticate descriptors. */
export function verifyCtfConditionRegistration(input: {
  readonly condition: unknown
  readonly mintUrl: string
  readonly conditionId: string
  readonly allowInsecureLoopbackHttp: boolean
  readonly expected?: PersistedRegisteredDlcConditionAuthority | VerifiedCtfConditionRegistration
}): VerifiedCtfConditionRegistration {
  const normalizedMint = canonicalizeTokenImportMintUrl(
    input.mintUrl,
    input.allowInsecureLoopbackHttp,
  )
  if (!/^[0-9a-f]{64}$/.test(input.conditionId)) throw new Error('CTF condition id is invalid')
  const condition = record(input.condition)
  const parent = condition.parent_collection_id
  if (
    condition.condition_id !== input.conditionId ||
    condition.collateral !== 'msat' ||
    (condition.condition_type !== undefined && condition.condition_type !== 'enum') ||
    (parent !== undefined && parent !== null && parent !== '0'.repeat(64))
  )
    throw new Error('CTF registration binding is invalid')
  if (
    !Array.isArray(condition.announcements) ||
    condition.announcements.length < 1 ||
    condition.announcements.length > MAX_ORACLES
  )
    throw new Error('CTF oracle count is invalid')
  const announcements = condition.announcements.map(verifyCtfEnumAnnouncement)
  const first = announcements[0]!
  const threshold = condition.threshold
  if (
    !Number.isSafeInteger(threshold) ||
    (threshold as number) < 1 ||
    (threshold as number) > announcements.length
  )
    throw new Error('CTF threshold is invalid')
  if (
    new Set(announcements.map((a) => a.oraclePublicKey)).size !== announcements.length ||
    announcements.some(
      (a) => a.eventId !== first.eventId || a.descriptorHex !== first.descriptorHex,
    )
  )
    throw new Error('CTF announcements disagree')
  const conditionId = bytesToHex(
    taggedHash(
      'Cashu_condition_id',
      concatBytes(
        ...announcements
          .map((a) => a.oraclePublicKey)
          .sort()
          .map(hexToBytes),
        utf8.encode(first.eventId),
        Uint8Array.of(first.orderedOutcomes.length),
      ),
    ),
  )
  if (conditionId !== input.conditionId) throw new Error('CTF announcement condition is foreign')
  const authority: VerifiedCtfConditionRegistration = Object.freeze({
    normalizedMint,
    conditionId,
    canonicalParentCollectionId: null,
    unit: 'msat',
    eventId: first.eventId,
    outcomes: first.orderedOutcomes,
    threshold: threshold as number,
    oracles: Object.freeze(
      announcements.map((a) =>
        Object.freeze({
          oraclePublicKey: a.oraclePublicKey,
          noncePoint: a.noncePoint,
          announcementIdentity: a.announcementIdentity,
        }),
      ),
    ),
  })
  if (input.expected !== undefined) assertSameRegistration(input.expected, authority)
  return authority
}

export function encodeMintOutcomeCollection(
  universe: readonly string[],
  members: readonly string[],
): string {
  requireUniverse(universe)
  const selected = new Set(members)
  if (
    !members.length ||
    selected.size !== members.length ||
    members.length >= universe.length ||
    members.some((member) => !universe.includes(member))
  )
    throw new Error('CTF collection members are invalid')
  return universe.filter((member) => selected.has(member)).join('|')
}

export function decodeMintOutcomeCollection(
  universe: readonly string[],
  wire: string,
): readonly string[] {
  const members = wire.split('|')
  if (encodeMintOutcomeCollection(universe, members) !== wire)
    throw new Error('CTF collection wire order is invalid')
  return members
}

function assertSameRegistration(
  expected: PersistedRegisteredDlcConditionAuthority | VerifiedCtfConditionRegistration,
  actual: VerifiedCtfConditionRegistration,
): void {
  const oracleIds = (value: typeof expected) =>
    value.oracles
      .map((o) => `${o.oraclePublicKey}:${o.noncePoint}:${o.announcementIdentity}`)
      .sort()
  if (
    expected.normalizedMint !== actual.normalizedMint ||
    expected.conditionId !== actual.conditionId ||
    expected.canonicalParentCollectionId !== actual.canonicalParentCollectionId ||
    expected.unit !== actual.unit ||
    expected.eventId !== actual.eventId ||
    expected.threshold !== actual.threshold ||
    JSON.stringify(expected.outcomes) !== JSON.stringify(actual.outcomes) ||
    JSON.stringify(oracleIds(expected)) !== JSON.stringify(oracleIds(actual))
  )
    throw new Error('CTF registration changed from intended authority')
}

function requireUniverse(universe: readonly string[]): void {
  if (
    universe.length < 2 ||
    universe.length > 8 ||
    new Set(universe).size !== universe.length ||
    universe.some((value) => !/^[A-Za-z0-9]{1,191}$/.test(value))
  )
    throw new Error('CTF product outcome universe is invalid')
}
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('CTF registration is invalid')
  return value as Record<string, unknown>
}
