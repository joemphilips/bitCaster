import type { Filter } from 'nostr-tools/filter'
import { isLoopbackHttpUrl } from '@bitcaster-market/client-sdk/engineUrlSecurity'
import { normalizeNostrRelayUrls } from '@bitcaster-market/client-sdk/nostrRelays'
import {
  createMintAttestationSubmission,
  resolveConditionResult,
  selectRelayConditionAttestation,
  submitConditionAttestation,
  type ConditionOracleWitness,
  type ConditionResolution,
  type OracleAttestationRelayFilter,
  type OracleAttestationRelays,
  type RegisteredConditionAuthority,
} from '@bitcaster-market/client-sdk/conditionResolution'
import {
  bindRegisteredDlcConditionAuthority,
  requireVerifiedConditionOracleEvidence,
  unverifiedConditionOracleEvidence,
  type ConditionOracleEvidence,
} from '@bitcaster-market/client-sdk/conditionOracleEvidence'
import type { RedeemWallet } from '@bitcaster-market/client-sdk/ctfRedeem'
import {
  prepareDlcConditionResolutionEvidence,
  type ManagedConditionInventoryBinding,
} from '@bitcaster-market/client-sdk/managedConditionInventory'
import { queryNativeActivityRelay } from './nativeActivityRelay.ts'
import {
  createNativeOracleCreationStore,
  nativeOracleDestinations,
} from './nativeOracleCreationStore.ts'
import { profileDir, type DaemonProfile } from './profile.ts'
import type { CustodyScopeFence } from './profileFencing.ts'
import { createWallet, type WalletOpsDependencies, type WalletOpsSecrets } from './walletOps.ts'

/** One resolution read, with the mint and the relays, cannot hold its caller longer than this. */
export const CONDITION_RESOLUTION_READ_TIMEOUT_MS = 10_000

/** One page query to one oracle relay. */
export type ConditionRelayQuery = OracleAttestationRelays['query']

/**
 * The result of a condition at the mint, without the matching engine. A
 * pending condition can take a verified oracle attestation from the relays:
 * the daemon submits it to the mint, and the mint records the result.
 */
export interface DaemonConditionResolution {
  read(
    conditionId: string,
    options: {
      readonly signal: AbortSignal
      /** Decide from the announced maturity whether a pending condition gets a relay read. */
      readonly readRelays: (maturityEpoch: number) => boolean
    },
  ): Promise<ConditionResolution>
  /** Submit oracle signatures to the mint. Answers the verified mint record of that result. */
  submit(
    conditionId: string,
    witness: ConditionOracleWitness,
    signal: AbortSignal,
  ): Promise<ConditionResolution>
}

export function createDaemonConditionResolution(input: {
  readonly profile: DaemonProfile
  readonly secrets: WalletOpsSecrets
  readonly walletDependencies?: WalletOpsDependencies
  readonly relayUrls: (conditionId: string) => Promise<readonly string[]>
  readonly queryRelay?: ConditionRelayQuery
  /** The HTTP transport of the mint attestation submission. */
  readonly fetch?: typeof globalThis.fetch
}): DaemonConditionResolution {
  const queryRelay = input.queryRelay ?? queryOracleRelay
  const mintUrl = input.profile.mintUrl
  const allowInsecureLoopbackHttp = isLoopbackHttpUrl(mintUrl)
  const submission = (conditionId: string, signal: AbortSignal) =>
    createMintAttestationSubmission({ mintUrl, conditionId, fetch: input.fetch, signal })
  return {
    submit: (conditionId, witness, signal) =>
      submitConditionAttestation({
        conditionId,
        mintUrl,
        allowInsecureLoopbackHttp,
        oracleWitness: witness,
        submit: submission(conditionId, signal),
      }),
    read: (conditionId, options) =>
      resolveConditionResult({
        conditionId,
        mintUrl,
        allowInsecureLoopbackHttp,
        submitMintAttestation: submission(conditionId, options.signal),
        readMintCondition: async () => {
          const wallet = createWallet(
            mintUrl,
            input.secrets,
            input.walletDependencies ?? {},
            'sat',
            'msat',
          ) as unknown as RedeemWallet
          if (wallet.mint?.getCtfCondition === undefined)
            throw new Error('mint condition information is unavailable')
          return wallet.mint.getCtfCondition(conditionId, undefined, {
            include_oracle_sigs: true,
            signal: options.signal,
          })
        },
        relays: {
          when: options.readRelays,
          urls: () => input.relayUrls(conditionId),
          query: queryRelay,
          signal: options.signal,
        },
      }),
  }
}

async function queryOracleRelay(
  url: string,
  filter: OracleAttestationRelayFilter,
  signal: AbortSignal,
): Promise<readonly unknown[]> {
  return (
    await queryNativeActivityRelay(
      url,
      {
        kinds: [...filter.kinds],
        authors: [...filter.authors],
        limit: filter.limit,
        ...(filter.until === undefined ? {} : { until: filter.until }),
      } as Filter,
      { signal },
    )
  ).events
}

/**
 * The relays where the oracle can publish its attestation. When this profile
 * created the oracle, its publication relays come first. The configured
 * relays follow, because the condition registration does not name relays.
 */
export function daemonOracleRelayUrls(
  configured: () => readonly string[],
): (conditionId: string) => Promise<string[]> {
  return async (conditionId) => {
    const record =
      await createNativeOracleCreationStore(profileDir()).readAuthorityByConditionId(conditionId)
    return normalizeNostrRelayUrls([
      ...(record?.announcement == null ? [] : nativeOracleDestinations(record).relayUrls),
      ...configured(),
    ])
  }
}

/** The RPC code of a supplied attestation that does not verify against the mint registration. */
export const SUPPLIED_ATTESTATION_INVALID_CODE = 'oracle-attestation-invalid'

/** A supplied kind-89 event is not a valid oracle attestation of this condition. */
export class SuppliedAttestationInvalidError extends Error {
  readonly code = SUPPLIED_ATTESTATION_INVALID_CODE
  constructor() {
    super('the attestation does not verify against the mint registration of this condition')
  }
}

/**
 * Close a market with a supplied kind-89 attestation, without the engine. The
 * event must verify against the mint registration. The mint records the
 * result, then the event is copied to the relays. A relay failure does not
 * undo the mint record.
 */
export async function closeConditionWithAttestation(input: {
  readonly conditionId: string
  readonly eventJson: string
  readonly resolution: DaemonConditionResolution
  readonly publishRelay: (eventJson: string) => Promise<unknown>
}): Promise<{
  readonly result: 'Closed'
  readonly attestedOutcome: string
  readonly relayPublished: boolean
}> {
  const signal = AbortSignal.timeout(CONDITION_RESOLUTION_READ_TIMEOUT_MS)
  const current = await input.resolution.read(input.conditionId, {
    signal,
    readRelays: () => false,
  })
  const verified = selectRelayConditionAttestation({
    registeredAuthority: current.registeredAuthority,
    events: [JSON.parse(input.eventJson)],
  })
  if (verified === null) throw new SuppliedAttestationInvalidError()
  await input.resolution.submit(input.conditionId, verified.oracleWitness, signal)
  let relayPublished = false
  try {
    await input.publishRelay(input.eventJson)
    relayPublished = true
  } catch {
    // The mint record is the result. A later copy to a relay is optional.
  }
  return { result: 'Closed', attestedOutcome: verified.attestedOutcome, relayPublished }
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

/** The RPC code of a claim that the mint cannot redeem now. Nothing is saved. */
export const POSITION_CLAIM_RESULT_UNAVAILABLE_CODE = 'position-claim-result-unavailable'

/**
 * The daemon cannot read a result with which the mint redeems this claim. A
 * redeem operation that the mint must refuse holds custody readiness and its
 * proof reservations until the mint records a result. Thus the claim saves no
 * operation. A later claim reads the result again.
 */
export class PositionClaimResultUnavailableError extends Error {
  readonly code = POSITION_CLAIM_RESULT_UNAVAILABLE_CODE
}

/**
 * The result of a position claim. The claim continues only with a result that
 * the mint recorded, because the mint redeems by its record. Verified oracle
 * evidence of that record can prove a losing leg. Each other state refuses the claim.
 */
export async function readDaemonPositionClaimResult(input: {
  readonly profile: DaemonProfile
  readonly fence: CustodyScopeFence
  readonly conditionId: string
  readonly outcomeCollection: string
  readonly resolution: DaemonConditionResolution
}): Promise<{ readonly evidence: ConditionOracleEvidence; readonly resolvedOutcome: string }> {
  let read: ConditionResolution
  try {
    read = await input.resolution.read(input.conditionId, {
      signal: AbortSignal.timeout(CONDITION_RESOLUTION_READ_TIMEOUT_MS),
      readRelays: () => true,
    })
  } catch {
    throw new PositionClaimResultUnavailableError(
      'the condition result could not be read from the mint; try again later',
    )
  }
  const state = read.state
  switch (state.status) {
    case 'resolved':
      try {
        return {
          evidence: verifiedConditionEvidence(
            {
              scopeId: input.fence.scopeId,
              normalizedMint: input.profile.mintUrl,
              unit: 'msat',
              conditionId: input.conditionId,
              canonicalParentCollectionId: null,
            },
            read.registeredAuthority,
            state.attestedOutcome,
            state.oracleWitness,
          ),
          resolvedOutcome: state.attestedOutcome,
        }
      } catch {
        // The evidence does not bind this claim. The mint still redeems by its record.
        return mintRecordedResult(input.outcomeCollection, state.attestedOutcome, 'invalid')
      }
    case 'unverified':
      return mintRecordedResult(input.outcomeCollection, state.reportedOutcome, state.reason)
    case 'pending':
      throw noVerifiedResult()
    case 'refused':
      throw new PositionClaimResultUnavailableError(
        `the mint does not redeem this condition by an oracle result (${state.mintStatus})`,
      )
    default:
      return assertNever(state)
  }
}

/**
 * Without verified evidence the mint redeems by its recorded result. It must
 * refuse a collection that does not hold that outcome, and an unverified
 * refusal does not prove a loss. Thus that claim could never finish.
 */
function mintRecordedResult(
  outcomeCollection: string,
  recordedOutcome: string,
  reason: 'missing' | 'invalid',
): { readonly evidence: ConditionOracleEvidence; readonly resolvedOutcome: string } {
  if (!outcomeCollection.split('|').includes(recordedOutcome))
    throw new PositionClaimResultUnavailableError(
      'the mint reports another outcome without verified oracle evidence',
    )
  return { evidence: unverifiedConditionOracleEvidence(reason), resolvedOutcome: recordedOutcome }
}

function noVerifiedResult(): PositionClaimResultUnavailableError {
  return new PositionClaimResultUnavailableError(
    'the condition has no verified result yet; try again later',
  )
}

function assertNever(value: never): never {
  throw new Error(`unhandled condition resolution state: ${JSON.stringify(value)}`)
}
