import { finalizeEvent } from 'nostr-tools/pure'
import {
  assertOracleFirstSigningAllowed,
  createOracleExplanationTemplate,
  encodeOraclePrivateAuthority,
  mintRecordPublicationEvidence,
  normalizeMarketCreationInput,
  publishOracleOutcome,
  readSignedOracleEvent,
  retryOraclePublication,
  savedAttestationWitness,
  verifyOracleResolutionExplanation,
  type MarketCreationInput,
  type OraclePublicationAdapters,
  type OraclePublicationBinding,
  type OraclePublicationFailureStage,
  type OraclePublicationRecord,
  type OraclePublicationResult,
  type PreparedOracleAttestation,
  type VerifiedOraclePublicationEvidence,
} from '@bitcaster-market/client-sdk'
import {
  recordedConditionResult,
  type ConditionOracleWitness,
  type ConditionResolution,
} from '@bitcaster-market/client-sdk/conditionResolution'
import {
  nativeOraclePublicationRecord,
  type NativeOracleCreationStore,
  type NativeOracleCreationRecord,
  type NativeImportedOracleRecord,
  type NativeOracleAuthorityRecord,
} from './nativeOracleCreationStore.ts'
import type { NativeOracleHelper, NativeOracleVerifyEnumResponse } from './nativeOracleHelper.ts'
import { assertNativeOracleCreator } from './nativeMarketOracle.ts'

/**
 * The native resolution sends the saved result to the mint and the relays. It
 * never contacts the engine. The mint record, not an HTTP status, confirms it.
 */
export interface NativeOraclePublicationPorts {
  readonly store: NativeOracleCreationStore
  readonly helper: NativeOracleHelper
  readonly readSigner: () => Promise<{ secretKeyHex: string; nonceSeedHex: string }>
  readonly publishRelay: (eventJson: string) => Promise<{ eventId: string }>
  /** NUT-CTF attestation submission. Answers the verified mint record. */
  readonly submitMintAttestation: (
    conditionId: string,
    witness: ConditionOracleWitness,
  ) => Promise<ConditionResolution>
  /** The verified mint record of the condition. It reads no relay. */
  readonly readMintRecord: (conditionId: string) => Promise<ConditionResolution>
}

/** The native publication always records the result at the mint. */
export interface NativeOraclePublicationOptions {
  /** Send the exact saved kind-89 artifact again. Preserve all retained progress. */
  readonly republishAttestation?: boolean
}

export function nativeOraclePublicationBinding(
  record: NativeOracleCreationRecord | NativeImportedOracleRecord,
): OraclePublicationBinding {
  if (record.announcement === null) throw new Error('Native oracle announcement is missing.')
  const outcomes =
    'kind' in record && record.kind === 'imported'
      ? record.outcomes
      : normalizeMarketCreationInput(
          (
            JSON.parse((record as NativeOracleCreationRecord).canonicalInput) as {
              market: MarketCreationInput
            }
          ).market,
        ).outcomeLabels
  return {
    conditionId: record.announcement.conditionId,
    oracleEventId: record.eventId,
    oraclePubkey: record.creatorPublicKeyHex,
    outcomes,
    announcementEventJson: record.announcement.announcementNostrEventJson,
  }
}

export function createNativeOraclePublicationAdapters(
  ports: NativeOraclePublicationPorts,
): OraclePublicationAdapters {
  const requireNative = async (conditionId: string) => {
    const record = await ports.store.readAuthorityByConditionId(conditionId)
    if (record?.announcement == null) throw new Error('Native oracle announcement is missing.')
    return record
  }
  const requirePublication = (record: NativeOracleAuthorityRecord): OraclePublicationRecord => {
    const publication = nativeOraclePublicationRecord(record)
    if (publication === null) throw new Error('Native oracle outcome is not saved.')
    return publication
  }
  const verify = async (
    binding: OraclePublicationBinding,
    outcome: string,
    artifact: PreparedOracleAttestation,
  ) => {
    const record = await requireNative(binding.conditionId)
    if (JSON.stringify(nativeOraclePublicationBinding(record)) !== JSON.stringify(binding))
      throw new Error('Native oracle binding conflicts with the saved announcement.')
    return ports.helper.verifyEnum({
      eventId: binding.oracleEventId,
      oraclePublicKeyHex: binding.oraclePubkey,
      chosenOutcome: outcome,
      announcementTlvHex: record.announcement!.announcementTlvHex,
      announcementNostrEventJson: binding.announcementEventJson,
      attestationHex: artifact.attestationHex,
      attestationNostrEventJson: artifact.eventJson,
    })
  }
  const evidence = async (
    binding: OraclePublicationBinding,
    outcome: string,
    artifact: PreparedOracleAttestation,
  ): Promise<VerifiedOraclePublicationEvidence> => {
    const verified = await verify(binding, outcome, artifact)
    return publicationEvidence(binding.conditionId, verified)
  }
  return {
    store: {
      async read(conditionId) {
        const record = await ports.store.readAuthorityByConditionId(conditionId)
        return record === null ? null : nativeOraclePublicationRecord(record)
      },
      async saveChoice(binding, outcome) {
        const record = await requireNative(binding.conditionId)
        if (
          JSON.stringify(nativeOraclePublicationBinding(record)) !== JSON.stringify(binding) ||
          !binding.outcomes.includes(outcome)
        )
          throw new Error('Native oracle choice conflicts with the saved announcement.')
        return requirePublication(
          await ports.store.chooseAuthorityOutcome(binding.conditionId, outcome),
        )
      },
      async saveAttestation(conditionId, artifact) {
        const record = await requireNative(conditionId)
        if (record.chosenOutcome === null) throw new Error('Native oracle outcome is not saved.')
        return requirePublication(
          await ports.store.persistAuthorityAttestation(conditionId, record.chosenOutcome, {
            attestationHex: artifact.attestationHex,
            attestationNostrEventJson: artifact.eventJson,
          }),
        )
      },
      async saveExplanation(conditionId, eventJson) {
        return requirePublication(
          await ports.store.persistAuthorityPublicationProgress(conditionId, {
            kind: 'explanation',
            eventJson,
          }),
        )
      },
      async confirmRelay(conditionId, eventId) {
        return requirePublication(
          await ports.store.persistAuthorityPublicationProgress(conditionId, {
            kind: 'relay',
            eventId,
          }),
        )
      },
      async confirmEngine(conditionId, confirmed) {
        return requirePublication(
          await ports.store.persistAuthorityPublicationProgress(conditionId, {
            kind: 'engine',
            evidence: confirmed,
          }),
        )
      },
      async confirmExplanationRelay(conditionId, eventId) {
        return requirePublication(
          await ports.store.persistAuthorityPublicationProgress(conditionId, {
            kind: 'explanation-relay',
            eventId,
          }),
        )
      },
    },
    async prepareAttestation(binding, outcome) {
      const record = await requireNative(binding.conditionId)
      if (record.chosenOutcome !== outcome || record.attestation !== null)
        throw new Error('Native oracle preparation requires a saved unsigned choice.')
      const signer = await ports.readSigner()
      assertNativeOracleCreator(binding.oraclePubkey, signer.secretKeyHex)
      const prepared =
        record.kind === 'imported'
          ? await ports.helper.signExplicitEnum({
              oracleSecretKeyHex: signer.secretKeyHex,
              privateDtoJson: await encodeOraclePrivateAuthority(
                await ports.store.readImportedAuthorityForSigning(binding.conditionId),
                binding.oraclePubkey,
                ports.helper,
                { writeVersion: 2 },
              ),
              chosenOutcome: outcome,
            })
          : await ports.helper.signEnum({
              oracleSecretKeyHex: signer.secretKeyHex,
              nonceSeedHex: signer.nonceSeedHex,
              reservedNonceIndex: record.nonceIndex,
              eventId: record.eventId,
              chosenOutcome: outcome,
              announcementTlvHex: record.announcement!.announcementTlvHex,
              announcementNostrEventJson: record.announcement!.announcementNostrEventJson,
            })
      return {
        attestationHex: prepared.attestationHex,
        eventJson: prepared.attestationNostrEventJson,
      }
    },
    verifyAttestation: evidence,
    async publishRelay(eventJson) {
      const parsed = JSON.parse(eventJson) as { kind?: unknown }
      if (parsed.kind === 1111) {
        // The shared coordinator and store validate the complete companion context before I/O.
        readSignedOracleEvent(eventJson, 1111)
      } else readSignedOracleEvent(eventJson, 89)
      return ports.publishRelay(eventJson)
    },
    // The shared coordinator names this stage for the engine. The native stage is the mint record.
    async submitEngine(binding, eventJson) {
      const current = requirePublication(await requireNative(binding.conditionId))
      if (current.attestation?.eventJson !== eventJson)
        throw new Error('Mint delivery must use the exact saved event.')
      const record = await ports.submitMintAttestation(
        binding.conditionId,
        savedAttestationWitness(binding, current.attestation, current.chosenOutcome),
      )
      return mintRecordPublicationEvidence(
        binding,
        current.attestation,
        current.chosenOutcome,
        record,
      )
    },
    async prepareExplanation(context, content) {
      const signer = await ports.readSigner()
      assertNativeOracleCreator(context.oraclePubkey, signer.secretKeyHex)
      const signed = finalizeEvent(
        createOracleExplanationTemplate(context, content, Math.floor(Date.now() / 1000)),
        Uint8Array.from(Buffer.from(signer.secretKeyHex, 'hex')),
      )
      const eventJson = JSON.stringify(signed)
      verifyOracleResolutionExplanation(context, eventJson)
      return eventJson
    },
  }
}

function publicationEvidence(
  conditionId: string,
  verified: NativeOracleVerifyEnumResponse,
): VerifiedOraclePublicationEvidence {
  return {
    conditionId,
    oracleEventId: verified.eventId,
    oraclePubkey: verified.oraclePublicKeyHex,
    outcome: verified.chosenOutcome,
    announcementEventId: verified.announcementNostrEventId,
    attestationEventId: verified.attestationNostrEventId,
  }
}

/** Only a condition without a mint result permits a first signature. A failed read refuses. */
function assertFirstSigningAllowed(ports: NativeOraclePublicationPorts, conditionId: string) {
  return assertOracleFirstSigningAllowed(async () =>
    recordedConditionResult(await ports.readMintRecord(conditionId)),
  )
}

export async function publishNativeMarketOutcome(
  ports: NativeOraclePublicationPorts,
  conditionId: string,
  outcome: string,
  explanation?: string,
  options: NativeOraclePublicationOptions = {},
) {
  const record = await ports.store.readAuthorityByConditionId(conditionId)
  if (record === null) throw new Error('Native oracle announcement is missing.')
  if (record.chosenOutcome !== null && record.chosenOutcome !== outcome)
    throw new Error('Native oracle choice conflicts with the saved outcome.')
  // Validate signed binding and membership before committing the immutable native intent.
  nativeOraclePublicationRecord({ ...record, chosenOutcome: outcome })
  if (record.attestation === null) await assertFirstSigningAllowed(ports, conditionId)
  const chosen = await ports.store.chooseAuthorityOutcome(conditionId, outcome, explanation)
  return publishOracleOutcome(
    createNativeOraclePublicationAdapters(ports),
    nativeOraclePublicationBinding(chosen),
    outcome,
    chosen.explanationDraft ?? undefined,
    { ...options, engineDelivery: 'synchronize' },
  )
}

export async function retryNativeMarketPublication(
  ports: NativeOraclePublicationPorts,
  conditionId: string,
  options: NativeOraclePublicationOptions = {},
) {
  const record = await ports.store.readAuthorityByConditionId(conditionId)
  if (record === null) throw new Error('Native oracle announcement is missing.')
  // A saved choice without an artifact still needs first-signing admission on retry.
  if (record.attestation === null && record.chosenOutcome !== null)
    await assertFirstSigningAllowed(ports, conditionId)
  const delivery = { ...options, engineDelivery: 'synchronize' as const }
  // An interrupted signing or companion preparation finishes the original saved draft.
  if (
    options.republishAttestation !== true &&
    record.chosenOutcome !== null &&
    record.explanationEventJson === null &&
    record.explanationDraft !== null
  )
    return publishOracleOutcome(
      createNativeOraclePublicationAdapters(ports),
      nativeOraclePublicationBinding(record),
      record.chosenOutcome,
      record.explanationDraft,
      delivery,
    )
  return retryOraclePublication(
    createNativeOraclePublicationAdapters(ports),
    nativeOraclePublicationBinding(record),
    delivery,
  )
}

/** `Closed` only after durable evidence that the mint record holds the exact result. */
export function nativeOraclePublicationRpcResult(result: OraclePublicationResult) {
  return {
    ...result,
    // The shared coordinator names the native mint stage `engine`.
    failures: result.failures.map(nativeFailureStage),
    ...(result.record.engineEvidence === null ? {} : { result: 'Closed' as const }),
  }
}

function nativeFailureStage(stage: OraclePublicationFailureStage) {
  switch (stage) {
    case 'engine':
      return 'mint' as const
    case 'explanation-preparation':
    case 'relay':
    case 'explanation-relay':
      return stage
    default:
      throw new Error(`unhandled oracle publication stage: ${JSON.stringify(stage)}`)
  }
}
