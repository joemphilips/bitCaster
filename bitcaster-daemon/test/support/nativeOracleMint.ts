import {
  readMintConditionResolution,
  type ConditionOracleWitness,
  type ConditionResolution,
} from '@bitcaster-market/client-sdk/conditionResolution'
import type { NativeOraclePublicationPorts } from '../../src/nativeOraclePublicationCoordinator.ts'

export const MINT_URL = 'https://mint.example'

/**
 * A NUT-CTF mint of the conditions of a native oracle store. It records the
 * first submitted result of each condition. Its answers go through the real
 * SDK parser, which verifies the registration and the recorded signatures.
 */
export function nativeOracleMint(store: NativeOraclePublicationPorts['store']) {
  const recorded = new Map<string, ConditionOracleWitness>()
  const submissions: ConditionOracleWitness[] = []
  /** The `ConditionInfo` body of the condition with its `oracle_sigs`. */
  const info = async (conditionId: string) => {
    const saved = await store.readAuthorityByConditionId(conditionId)
    if (saved?.announcement == null) throw new Error('condition not found')
    const witness = recorded.get(conditionId)
    return {
      condition_id: conditionId,
      threshold: 1,
      collateral: 'msat',
      announcements: [saved.announcement.announcementTlvHex],
      ...(witness === undefined
        ? {}
        : {
            attestation: {
              status: 'attested',
              winning_outcome: witness.oracle_sigs[0]!.outcome,
              oracle_sigs: witness.oracle_sigs,
            },
          }),
    }
  }
  const record = async (conditionId: string): Promise<ConditionResolution> =>
    readMintConditionResolution({
      condition: await info(conditionId),
      mintUrl: MINT_URL,
      conditionId,
      allowInsecureLoopbackHttp: false,
    })
  return {
    submissions,
    info,
    readMintRecord: record,
    submitMintAttestation: async (conditionId: string, witness: ConditionOracleWitness) => {
      submissions.push(witness)
      if (!recorded.has(conditionId)) recorded.set(conditionId, witness)
      return record(conditionId)
    },
  }
}

/** A mint that does not answer. */
export const unavailableMint = {
  readMintRecord: async (): Promise<never> => {
    throw new Error('the mint is unavailable')
  },
  submitMintAttestation: async (): Promise<never> => {
    throw new Error('the mint is unavailable')
  },
}
