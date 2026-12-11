import {
  conditionRecordHoldsSignatures,
  type ConditionOracleWitness,
  type ConditionResolution,
} from './conditionResolution.ts'
import { decodeCtfEnumAttestation } from './ctfConditionRegistration.ts'
import { deriveDlcConditionId } from './managedConditionInventory.ts'
import {
  assertOracleExplanationText,
  readSignedOracleEvent,
  verifyOracleResolutionExplanation,
  type OracleExplanationContext,
} from './oracleResolutionExplanation.ts'

export interface OraclePublicationBinding {
  readonly conditionId: string
  readonly oracleEventId: string
  readonly oraclePubkey: string
  readonly outcomes: readonly string[]
  readonly announcementEventJson: string
}

export interface PreparedOracleAttestation {
  readonly attestationHex: string
  readonly eventJson: string
}

/** Returned only after the adapter verifies DLC evidence against registered authority. */
export interface VerifiedOraclePublicationEvidence {
  readonly conditionId: string
  readonly oracleEventId: string
  readonly oraclePubkey: string
  readonly outcome: string
  readonly announcementEventId: string
  readonly attestationEventId: string
}

/** This is a port view of an existing creator record, not a new journal. */
export interface OraclePublicationRecord {
  readonly binding: OraclePublicationBinding
  readonly chosenOutcome: string
  readonly attestation: PreparedOracleAttestation | null
  readonly relayPublished: boolean
  /** Evidence that the verified mint record holds the saved signature. The name stays for stored records. */
  readonly engineEvidence: VerifiedOraclePublicationEvidence | null
  readonly explanationEventJson: string | null
  readonly explanationRelayPublished: boolean
}

/**
 * Each confirm* and save* method must apply its change atomically to the latest durable record
 * and return the record that it reads back. Delivery stages save concurrently.
 */
export interface OraclePublicationStore {
  read(conditionId: string): Promise<OraclePublicationRecord | null>
  /** Atomically retain the binding and choice. Reject conflicts and preserve all saved progress. */
  saveChoice(binding: OraclePublicationBinding, outcome: string): Promise<OraclePublicationRecord>
  saveAttestation(
    conditionId: string,
    artifact: PreparedOracleAttestation,
  ): Promise<OraclePublicationRecord>
  saveExplanation(conditionId: string, eventJson: string): Promise<OraclePublicationRecord>
  confirmRelay(conditionId: string, eventId: string): Promise<OraclePublicationRecord>
  confirmEngine(
    conditionId: string,
    evidence: VerifiedOraclePublicationEvidence,
  ): Promise<OraclePublicationRecord>
  confirmExplanationRelay(conditionId: string, eventId: string): Promise<OraclePublicationRecord>
}

export interface OraclePublicationAdapters {
  readonly store: OraclePublicationStore
  /** Use the existing Kormir/native helper. This port must not publish. */
  prepareAttestation(
    binding: OraclePublicationBinding,
    outcome: string,
  ): Promise<PreparedOracleAttestation>
  /** Verify the DLC artifact, committed nonce, outcome and registered announcement, including reload. */
  verifyAttestation(
    binding: OraclePublicationBinding,
    outcome: string,
    artifact: PreparedOracleAttestation,
  ): Promise<VerifiedOraclePublicationEvidence>
  /** Use bounded transport attempts. Return the acknowledged event ID, not a send acknowledgment. */
  publishRelay(eventJson: string): Promise<{ readonly eventId: string }>
  /**
   * Deliver the saved event so that the mint records it. A generic HTTP success is
   * insufficient. Return evidence that the verified mint record holds the saved signature.
   */
  submitEngine(
    binding: OraclePublicationBinding,
    eventJson: string,
  ): Promise<VerifiedOraclePublicationEvidence>
  /** Sign only the NIP-22 companion. This port must not publish. */
  prepareExplanation(context: OracleExplanationContext, content: string): Promise<string>
}

export type OraclePublicationFailureStage =
  | 'explanation-preparation'
  | 'relay'
  | 'engine'
  | 'explanation-relay'
  /** The mint recorded another outcome. A retry cannot change the record. */
  | 'conflict'

export interface OraclePublicationResult {
  readonly record: OraclePublicationRecord
  /** Deliberately excludes adapter errors, payloads, and secrets. */
  readonly failures: readonly OraclePublicationFailureStage[]
}

/**
 * The delivery of a saved signed result. The mint stage and the relay stages
 * run concurrently. Neither promise rejects.
 */
export interface OraclePublicationDelivery {
  /**
   * Settles when the mint stage settles. The verified mint record publishes the
   * result, so a client can end its close here. The failures name only the
   * companion preparation and the mint stage. Relay copies can still run.
   */
  readonly recorded: Promise<OraclePublicationResult>
  /** Settles when every stage settles, with every failure in stage order. */
  readonly completed: Promise<OraclePublicationResult>
}

export interface OraclePublicationOptions {
  /** Send the exact saved kind-89 artifact again. Preserve all retained progress. */
  readonly republishAttestation?: boolean
}

/** The verified mint record holds another outcome. Delivery of the saved result ends. */
export class OraclePublicationConflictError extends Error {
  constructor() {
    super('The mint recorded another outcome.')
    this.name = 'OraclePublicationConflictError'
  }
}

/** A safe first-signing refusal; never retains transport errors or unverified result payloads. */
export class OracleFirstSigningRefusedError extends Error {
  constructor() {
    super('The mint shows a result or is unavailable. No new outcome was signed.')
    this.name = 'OracleFirstSigningRefusedError'
  }
}

/**
 * Recheck the original public result immediately before an unsigned local intent may sign.
 * Only an explicit absent result permits signing. This is a refusal guard, not adoption of
 * unverified public artifacts or proof that another profile has not used the nonce.
 */
export async function assertOracleFirstSigningAllowed(
  readResolution: () => Promise<unknown>,
): Promise<void> {
  let observed: unknown
  try {
    observed = await readResolution()
  } catch {
    observed = undefined
  }
  if (observed !== null) throw new OracleFirstSigningRefusedError()
}

/**
 * The NUT-CTF witness of a saved signed attestation: its decoded oracle
 * signature. The saved event must attest the chosen outcome of its binding.
 */
export function savedAttestationWitness(
  binding: OraclePublicationBinding,
  artifact: PreparedOracleAttestation,
  outcome: string,
): ConditionOracleWitness {
  const checked = snapshotBinding(binding)
  assertArtifact(checked, artifact)
  const decoded = decodeCtfEnumAttestation(artifact.attestationHex)
  if (
    decoded.eventId !== checked.oracleEventId ||
    decoded.oraclePublicKey !== checked.oraclePubkey ||
    decoded.outcome !== outcome
  )
    throw new Error('The saved attestation does not attest this outcome.')
  return {
    oracle_sigs: [
      { oracle_pubkey: decoded.oraclePublicKey, oracle_sig: decoded.signature, outcome },
    ],
  }
}

/**
 * Publication evidence from the mint record. The record must be verified,
 * belong to the binding, and hold the saved signature (decoded bytes).
 */
export function mintRecordPublicationEvidence(
  binding: OraclePublicationBinding,
  artifact: PreparedOracleAttestation,
  outcome: string,
  record: ConditionResolution,
): VerifiedOraclePublicationEvidence {
  const witness = savedAttestationWitness(binding, artifact, outcome)
  const authority = record.registeredAuthority
  if (
    record.conditionId !== binding.conditionId ||
    authority.eventId !== binding.oracleEventId ||
    JSON.stringify(authority.outcomes) !== JSON.stringify(binding.outcomes) ||
    authority.oracles.length !== 1 ||
    authority.oracles[0]!.oraclePublicKey !== binding.oraclePubkey ||
    !conditionRecordHoldsSignatures(record.state, witness)
  )
    throw new Error('The mint record does not hold the saved attestation.')
  return {
    conditionId: binding.conditionId,
    oracleEventId: binding.oracleEventId,
    oraclePubkey: binding.oraclePubkey,
    outcome,
    announcementEventId: readSignedOracleEvent(binding.announcementEventJson, 88).id,
    attestationEventId: readSignedOracleEvent(artifact.eventJson, 89).id,
  }
}

/** The user-visible result of a saved choice. Relay copies continue after the mint record. */
export type OraclePublicationState = 'publishing' | 'published' | 'failed' | 'conflict'

/** The verified mint record publishes the result. A failed mint stage retries automatically. */
export function oraclePublicationState(
  record: Pick<OraclePublicationRecord, 'engineEvidence'>,
  lastFailures: readonly OraclePublicationFailureStage[],
): OraclePublicationState {
  if (record.engineEvidence !== null) return 'published'
  if (lastFailures.includes('conflict')) return 'conflict'
  return lastFailures.includes('engine') ? 'failed' : 'publishing'
}

/** A saved choice needs work until it is signed, recorded by the mint, and copied to a relay. */
export function oraclePublicationDeliveryPending(record: OraclePublicationRecord): boolean {
  return (
    record.attestation === null ||
    record.engineEvidence === null ||
    !record.relayPublished ||
    (record.explanationEventJson !== null && !record.explanationRelayPublished)
  )
}

/**
 * The signed result is public when a relay acknowledged it or the mint recorded it. Only then
 * can a nonce-free terminal backup replace the copy with nonce authority.
 */
export function oraclePublicationTerminal(record: OraclePublicationRecord): boolean {
  return record.attestation !== null && (record.relayPublished || record.engineEvidence !== null)
}

/** Validate a loaded port view without adding another storage owner. DLC verification remains a port. */
export function snapshotOraclePublicationRecord(
  record: OraclePublicationRecord,
): OraclePublicationRecord {
  const binding = snapshotBinding(record.binding)
  assertRecord(record, binding, record.chosenOutcome)
  return {
    binding,
    chosenOutcome: record.chosenOutcome,
    attestation: structuredClone(record.attestation),
    relayPublished: record.relayPublished,
    engineEvidence: structuredClone(record.engineEvidence),
    explanationEventJson: record.explanationEventJson,
    explanationRelayPublished: record.explanationRelayPublished,
  }
}

/** Merge identical public authority without losing an exact artifact or delivery confirmation. */
export function mergeOraclePublicationRecords(
  previous: OraclePublicationRecord | null,
  incoming: OraclePublicationRecord | null,
): OraclePublicationRecord | null {
  const old = previous === null ? null : snapshotOraclePublicationRecord(previous)
  const next = incoming === null ? null : snapshotOraclePublicationRecord(incoming)
  if (old === null) return next
  if (next === null) return old
  if (
    JSON.stringify(old.binding) !== JSON.stringify(next.binding) ||
    old.chosenOutcome !== next.chosenOutcome
  )
    throw new Error('Oracle publication authority conflicts with saved state.')
  function retained<T>(
    left: T | null,
    right: T | null,
    equal: (left: T, right: T) => boolean,
  ): T | null {
    if (left !== null && right !== null && !equal(left, right))
      throw new Error('Exact oracle publication artifact conflicts with saved state.')
    return left ?? right
  }
  return snapshotOraclePublicationRecord({
    binding: old.binding,
    chosenOutcome: old.chosenOutcome,
    attestation: retained(old.attestation, next.attestation, sameAttestation),
    relayPublished: old.relayPublished || next.relayPublished,
    engineEvidence: retained(
      old.engineEvidence,
      next.engineEvidence,
      (left, right) =>
        left.conditionId === right.conditionId &&
        left.oracleEventId === right.oracleEventId &&
        left.oraclePubkey === right.oraclePubkey &&
        left.outcome === right.outcome &&
        left.announcementEventId === right.announcementEventId &&
        left.attestationEventId === right.attestationEventId,
    ),
    explanationEventJson: retained(
      old.explanationEventJson,
      next.explanationEventJson,
      (left, right) => left === right,
    ),
    explanationRelayPublished: old.explanationRelayPublished || next.explanationRelayPublished,
  })
}

/** Choice -> local preparation -> exact durable save -> delivery. Settles after every stage. */
export async function publishOracleOutcome(
  adapters: OraclePublicationAdapters,
  input: OraclePublicationBinding,
  outcome: string,
  explanationText?: string,
  options: OraclePublicationOptions = {},
): Promise<OraclePublicationResult> {
  return (await startOraclePublication(adapters, input, outcome, explanationText, options))
    .completed
}

/**
 * Reload the saved choice and resend its exact signed artifact. A saved choice without a
 * signature comes from an interrupted signing: sign that same outcome once. Never select another.
 */
export async function retryOraclePublication(
  adapters: OraclePublicationAdapters,
  binding: OraclePublicationBinding,
  options: OraclePublicationOptions = {},
): Promise<OraclePublicationResult> {
  return (await startOraclePublicationRetry(adapters, binding, options)).completed
}

/** `retryOraclePublication` that returns when delivery starts. */
export async function startOraclePublicationRetry(
  adapters: OraclePublicationAdapters,
  binding: OraclePublicationBinding,
  options: OraclePublicationOptions = {},
): Promise<OraclePublicationDelivery> {
  const stored = await adapters.store.read(binding.conditionId)
  if (stored === null) throw new Error('Saved oracle publication is unavailable.')
  return startOraclePublication(adapters, binding, stored.chosenOutcome, undefined, options)
}

/**
 * Save the choice, prepare and save the exact signed artifact and the optional companion,
 * then start delivery. Returns when delivery starts. A failure before delivery rejects and
 * sends nothing.
 */
export async function startOraclePublication(
  adapters: OraclePublicationAdapters,
  input: OraclePublicationBinding,
  outcome: string,
  explanationText?: string,
  options: OraclePublicationOptions = {},
): Promise<OraclePublicationDelivery> {
  const binding = snapshotBinding(input)
  if (!binding.outcomes.includes(outcome)) throw new Error('Oracle outcome is foreign.')
  let retained = await adapters.store.read(binding.conditionId)
  if (options.republishAttestation === true && (retained === null || retained.attestation === null))
    throw new Error('Signed oracle publication is unavailable.')
  if (retained !== null) assertRecord(retained, binding, outcome)
  else retained = await adapters.store.saveChoice(structuredClone(binding), outcome)
  assertRecord(retained, binding, outcome)
  let current = structuredClone(retained)
  let verified = false
  if (current.attestation === null) {
    const prepared = structuredClone(
      await adapters.prepareAttestation(structuredClone(binding), outcome),
    )
    await verifyPrepared(adapters, binding, outcome, prepared)
    const saved = await adapters.store.saveAttestation(
      binding.conditionId,
      structuredClone(prepared),
    )
    assertTransition(current, saved)
    if (saved.attestation === null || !sameAttestation(saved.attestation, prepared))
      throw new Error('Exact oracle attestation was not saved.')
    current = structuredClone(saved)
    // The saved artifact is the exact artifact that was verified above.
    verified = true
  }
  // Explicit republication sends already validated durable authority without private-core work.
  if (!verified && options.republishAttestation !== true)
    await verifyPrepared(adapters, binding, outcome, current.attestation!)
  const preparationFailures: OraclePublicationFailureStage[] = []
  if (explanationText !== undefined) {
    try {
      current = await retainExplanation(adapters, current, explanationText)
    } catch {
      preparationFailures.push('explanation-preparation')
    }
  }
  return deliver(adapters, current, preparationFailures, options.republishAttestation === true)
}

/**
 * The saved progress of one delivery. Each stage checks its saved confirmation
 * against every confirmation that was saved before the stage asked the store.
 * The store reads the latest durable record when it saves, so concurrent
 * stages cannot drop each other's progress.
 */
interface DeliveryProgress {
  record: OraclePublicationRecord
}

/**
 * The mint stage does not wait for a relay acknowledgment. The relay lane sends
 * the attestation, then the companion. ADR-010 makes the relay copy optional.
 */
function deliver(
  adapters: OraclePublicationAdapters,
  start: OraclePublicationRecord,
  preparationFailures: readonly OraclePublicationFailureStage[],
  republish: boolean,
): OraclePublicationDelivery {
  const progress: DeliveryProgress = { record: start }
  const mintFailures: OraclePublicationFailureStage[] = []
  const relayFailures: OraclePublicationFailureStage[] = []
  const explanationFailures: OraclePublicationFailureStage[] = []
  const mint = attemptEngine(adapters, progress, mintFailures)
  const relays = attemptRelay(adapters, progress, relayFailures, republish).then(() =>
    attemptExplanationRelay(adapters, progress, explanationFailures),
  )
  const result = (failures: readonly OraclePublicationFailureStage[]) => ({
    record: structuredClone(progress.record),
    failures: [...failures],
  })
  return {
    recorded: mint.then(() => result([...preparationFailures, ...mintFailures])),
    completed: Promise.all([mint, relays]).then(() =>
      result([...preparationFailures, ...relayFailures, ...mintFailures, ...explanationFailures]),
    ),
  }
}

/** Save one confirmation. Throws when the saved record drops progress or lacks the change. */
async function saveConfirmation(
  progress: DeliveryProgress,
  save: () => Promise<OraclePublicationRecord>,
  confirmed: (saved: OraclePublicationRecord) => boolean,
  missing: string,
): Promise<void> {
  const before = progress.record
  const saved = await save()
  assertTransition(before, saved)
  if (!confirmed(saved)) throw new Error(missing)
  progress.record = mergeOraclePublicationRecords(progress.record, saved)!
}

async function retainExplanation(
  adapters: OraclePublicationAdapters,
  current: OraclePublicationRecord,
  content: string,
): Promise<OraclePublicationRecord> {
  assertOracleExplanationText(content)
  const context = explanationContext(current)
  if (current.explanationEventJson !== null) {
    if (
      verifyOracleResolutionExplanation(context, current.explanationEventJson).content !== content
    )
      throw new Error('Signed explanation cannot change.')
    return current
  }
  const eventJson = await adapters.prepareExplanation(context, content)
  if (verifyOracleResolutionExplanation(context, eventJson).content !== content)
    throw new Error('Explanation content changed during preparation.')
  const saved = await adapters.store.saveExplanation(current.binding.conditionId, eventJson)
  assertTransition(current, saved)
  if (saved.explanationEventJson !== eventJson) throw new Error('Exact explanation was not saved.')
  return structuredClone(saved)
}

async function attemptRelay(
  adapters: OraclePublicationAdapters,
  progress: DeliveryProgress,
  failures: OraclePublicationFailureStage[],
  republish: boolean,
): Promise<void> {
  const current = progress.record
  if (current.relayPublished && !republish) return
  try {
    const id = readSignedOracleEvent(current.attestation!.eventJson, 89).id
    if ((await adapters.publishRelay(current.attestation!.eventJson)).eventId !== id)
      throw new Error('Relay acknowledgment is foreign.')
    await saveConfirmation(
      progress,
      () => adapters.store.confirmRelay(current.binding.conditionId, id),
      (saved) => saved.relayPublished,
      'Relay confirmation was not saved.',
    )
  } catch {
    failures.push('relay')
  }
}

async function attemptEngine(
  adapters: OraclePublicationAdapters,
  progress: DeliveryProgress,
  failures: OraclePublicationFailureStage[],
): Promise<void> {
  const current = progress.record
  if (current.engineEvidence !== null) return
  try {
    const evidence = structuredClone(
      await adapters.submitEngine(structuredClone(current.binding), current.attestation!.eventJson),
    )
    assertEvidence(current.binding, current.chosenOutcome, current.attestation!, evidence)
    await saveConfirmation(
      progress,
      () => adapters.store.confirmEngine(current.binding.conditionId, structuredClone(evidence)),
      (saved) => saved.engineEvidence !== null,
      'Engine confirmation was not saved.',
    )
  } catch (error) {
    failures.push(error instanceof OraclePublicationConflictError ? 'conflict' : 'engine')
  }
}

async function attemptExplanationRelay(
  adapters: OraclePublicationAdapters,
  progress: DeliveryProgress,
  failures: OraclePublicationFailureStage[],
): Promise<void> {
  const current = progress.record
  if (current.explanationEventJson === null || current.explanationRelayPublished) return
  try {
    const event = verifyOracleResolutionExplanation(
      explanationContext(current),
      current.explanationEventJson,
    )
    if ((await adapters.publishRelay(current.explanationEventJson)).eventId !== event.id)
      throw new Error('Explanation acknowledgment is foreign.')
    await saveConfirmation(
      progress,
      () => adapters.store.confirmExplanationRelay(current.binding.conditionId, event.id),
      (saved) => saved.explanationRelayPublished,
      'Explanation confirmation was not saved.',
    )
  } catch {
    failures.push('explanation-relay')
  }
}

async function verifyPrepared(
  adapters: OraclePublicationAdapters,
  binding: OraclePublicationBinding,
  outcome: string,
  prepared: PreparedOracleAttestation,
): Promise<void> {
  assertArtifact(binding, prepared)
  assertEvidence(
    binding,
    outcome,
    prepared,
    await adapters.verifyAttestation(structuredClone(binding), outcome, structuredClone(prepared)),
  )
}

function snapshotBinding(input: OraclePublicationBinding): OraclePublicationBinding {
  if (
    !input ||
    typeof input.oracleEventId !== 'string' ||
    input.oracleEventId.length === 0 ||
    new TextEncoder().encode(input.oracleEventId).length > 512 ||
    !Array.isArray(input.outcomes) ||
    input.outcomes.length < 2 ||
    input.outcomes.length > 8 ||
    input.outcomes.some(
      (outcome) =>
        typeof outcome !== 'string' ||
        outcome.length === 0 ||
        new TextEncoder().encode(outcome).length > 191,
    ) ||
    new Set(input.outcomes).size !== input.outcomes.length
  )
    throw new Error('Oracle publication binding is invalid.')
  const announcement = readSignedOracleEvent(input.announcementEventJson, 88)
  if (
    announcement.pubkey !== input.oraclePubkey ||
    input.conditionId !==
      deriveDlcConditionId({
        eventId: input.oracleEventId,
        outcomeCount: input.outcomes.length,
        oraclePublicKeys: [input.oraclePubkey],
      })
  )
    throw new Error('Registered oracle binding is invalid.')
  return {
    conditionId: input.conditionId,
    oracleEventId: input.oracleEventId,
    oraclePubkey: input.oraclePubkey,
    outcomes: [...input.outcomes],
    announcementEventJson: input.announcementEventJson,
  }
}

function assertArtifact(
  binding: OraclePublicationBinding,
  artifact: PreparedOracleAttestation,
): void {
  if (
    !artifact ||
    typeof artifact.attestationHex !== 'string' ||
    artifact.attestationHex.length === 0 ||
    artifact.attestationHex.length > 48 * 1_024 ||
    !/^(?:[0-9a-f]{2})+$/.test(artifact.attestationHex)
  )
    throw new Error('Oracle attestation artifact is invalid.')
  const event = readSignedOracleEvent(artifact.eventJson, 89)
  const announcement = readSignedOracleEvent(binding.announcementEventJson, 88)
  const parents = event.tags.filter(([name]) => name === 'e')
  if (
    event.pubkey !== binding.oraclePubkey ||
    parents.length !== 1 ||
    parents[0].length !== 2 ||
    parents[0][1] !== announcement.id
  )
    throw new Error('Oracle attestation binding is invalid.')
  const bytes = Uint8Array.from(artifact.attestationHex.match(/../g)!, (value) =>
    parseInt(value, 16),
  )
  if (event.content !== btoa(String.fromCharCode(...bytes)))
    throw new Error('Oracle attestation body does not match its artifact.')
}

function assertEvidence(
  binding: OraclePublicationBinding,
  outcome: string,
  artifact: PreparedOracleAttestation,
  evidence: VerifiedOraclePublicationEvidence,
): void {
  if (
    !evidence ||
    evidence.conditionId !== binding.conditionId ||
    evidence.oracleEventId !== binding.oracleEventId ||
    evidence.oraclePubkey !== binding.oraclePubkey ||
    evidence.outcome !== outcome ||
    evidence.announcementEventId !== readSignedOracleEvent(binding.announcementEventJson, 88).id ||
    evidence.attestationEventId !== readSignedOracleEvent(artifact.eventJson, 89).id
  )
    throw new Error('Verified oracle evidence is foreign.')
}

function assertRecord(
  record: OraclePublicationRecord,
  binding: OraclePublicationBinding,
  outcome: string,
): void {
  if (
    JSON.stringify(snapshotBinding(record.binding)) !== JSON.stringify(binding) ||
    record.chosenOutcome !== outcome ||
    !binding.outcomes.includes(outcome) ||
    typeof record.relayPublished !== 'boolean' ||
    typeof record.explanationRelayPublished !== 'boolean'
  )
    throw new Error('Stored oracle publication conflicts with its binding.')
  if (record.attestation === null) {
    if (
      record.relayPublished ||
      record.engineEvidence !== null ||
      record.explanationEventJson !== null ||
      record.explanationRelayPublished
    )
      throw new Error('Unsigned oracle publication has delivery progress.')
    return
  }
  assertArtifact(binding, record.attestation)
  if (record.engineEvidence !== null)
    assertEvidence(binding, outcome, record.attestation, record.engineEvidence)
  if (record.explanationEventJson !== null)
    verifyOracleResolutionExplanation(explanationContext(record), record.explanationEventJson)
  else if (record.explanationRelayPublished)
    throw new Error('Explanation publication has no signed event.')
}

function assertTransition(previous: OraclePublicationRecord, next: OraclePublicationRecord): void {
  assertRecord(next, previous.binding, previous.chosenOutcome)
  if (
    (previous.attestation !== null &&
      (next.attestation === null || !sameAttestation(previous.attestation, next.attestation))) ||
    (previous.explanationEventJson !== null &&
      next.explanationEventJson !== previous.explanationEventJson) ||
    (previous.relayPublished && !next.relayPublished) ||
    (previous.engineEvidence !== null &&
      JSON.stringify(next.engineEvidence) !== JSON.stringify(previous.engineEvidence)) ||
    (previous.explanationRelayPublished && !next.explanationRelayPublished)
  )
    throw new Error('Saved oracle publication regressed or changed.')
}

function sameAttestation(
  left: PreparedOracleAttestation,
  right: PreparedOracleAttestation,
): boolean {
  return left.attestationHex === right.attestationHex && left.eventJson === right.eventJson
}

function explanationContext(record: OraclePublicationRecord): OracleExplanationContext {
  return {
    oraclePubkey: record.binding.oraclePubkey,
    announcementEventJson: record.binding.announcementEventJson,
    attestationEventJson: record.attestation!.eventJson,
  }
}
