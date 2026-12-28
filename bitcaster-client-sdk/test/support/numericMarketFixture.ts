import { deriveConditionalKeysetId, deriveKeysetId } from '@cashu/cashu-ts'
import { readFileSync } from 'node:fs'
import type { CtfRangeMintMetadataClient } from '../../src/ctfRangeMintMetadata.ts'
import { deriveRootCtfOutcomeCollectionId } from '../../src/durableCtfRangeOperation.ts'
import type { PreviewFokOrderRequest } from '../../src/fokOrderPreview.ts'
import { mintDenominationKeys } from './mintDenominationKeys.ts'

// The code of the oracle wrote this file. The mint accepts it in its own tests.
const vectors = JSON.parse(
  readFileSync(new URL('../../../test-vectors/numeric-oracle-v1.json', import.meta.url), 'utf8'),
) as {
  readonly public_key: string
  readonly markets: readonly {
    readonly event_id: string
    readonly unit: string
    readonly lo_bound: number
    readonly hi_bound: number
    readonly end: number
    readonly announcement: string
  }[]
}

export const NUMERIC_MARKET = vectors.markets[0]!
export const OTHER_NUMERIC_MARKET = vectors.markets[1]!
export const NUMERIC_ORACLE_KEY = vectors.public_key
// Calculated with another program from the formula of NUT-CTF-numeric.
export const NUMERIC_CONDITION_ID =
  '75d909e58cdb782f34711588ae93ad54f23a76c875bb89bb1a890eb0cf4ccd57'
export const OTHER_NUMERIC_CONDITION_ID =
  'efb9844270442c3d64d9041fca6f7ac47302be67fe5a891d556d426ab7308cc4'
export const NUMERIC_MINT_URL = 'https://mint.example'
export const NUMERIC_D = 1_000_000
export const NUMERIC_FEE_PPK = 100

export const NUMERIC_KEYSET_KEYS = mintDenominationKeys(
  Uint8Array.from([...new Uint8Array(31), 1]),
  Array.from({ length: 32 }, (_, index) => (2 ** index).toString()),
)
const FINAL_EXPIRY = 2_000_000_000

function sideKeysetId(conditionId: string, side: string): string {
  return deriveConditionalKeysetId({
    keys: NUMERIC_KEYSET_KEYS,
    unit: 'msat',
    input_fee_ppk: NUMERIC_FEE_PPK,
    final_expiry: FINAL_EXPIRY,
    conditionId,
    outcomeCollectionId: deriveRootCtfOutcomeCollectionId({
      conditionId,
      outcomeCollection: side,
    }),
  })
}

export const REGULAR_KEYSET_ID = deriveKeysetId(NUMERIC_KEYSET_KEYS, {
  unit: 'msat',
  input_fee_ppk: NUMERIC_FEE_PPK,
  expiry: FINAL_EXPIRY,
  versionByte: 1,
})
export const HI_KEYSET_ID = sideKeysetId(NUMERIC_CONDITION_ID, 'HI')
export const LO_KEYSET_ID = sideKeysetId(NUMERIC_CONDITION_ID, 'LO')
export const OTHER_HI_KEYSET_ID = sideKeysetId(OTHER_NUMERIC_CONDITION_ID, 'HI')

export function numericConditionRecord() {
  return {
    condition_id: NUMERIC_CONDITION_ID,
    condition_type: 'numeric',
    collateral: 'msat',
    threshold: 1,
    registered_at: 10,
    announcements: [NUMERIC_MARKET.announcement],
    lo_bound: NUMERIC_MARKET.lo_bound,
    hi_bound: NUMERIC_MARKET.hi_bound,
    precision: 0,
    keysets: { HI: HI_KEYSET_ID, LO: LO_KEYSET_ID } as Record<string, string>,
  }
}

export function conditionalKeysetRecord(id: string, conditionId: string, side: string) {
  return {
    id,
    unit: 'msat',
    active: true,
    input_fee_ppk: NUMERIC_FEE_PPK,
    final_expiry: FINAL_EXPIRY,
    registered_at: 10,
    condition_id: conditionId,
    outcome_collection: side,
    outcome_collection_id: deriveRootCtfOutcomeCollectionId({
      conditionId,
      outcomeCollection: side,
    }),
  }
}

export type NumericMintKeysetRecord = ReturnType<typeof conditionalKeysetRecord>

/** A mint that holds one numeric condition with a keyset for HI and one for LO. */
export function numericMint(
  change: {
    readonly condition?: Record<string, unknown>
    readonly keysets?: (keysets: NumericMintKeysetRecord[]) => NumericMintKeysetRecord[]
  } = {},
): CtfRangeMintMetadataClient {
  const keysets = (change.keysets ?? ((all) => all))([
    conditionalKeysetRecord(HI_KEYSET_ID, NUMERIC_CONDITION_ID, 'HI'),
    conditionalKeysetRecord(LO_KEYSET_ID, NUMERIC_CONDITION_ID, 'LO'),
    conditionalKeysetRecord(OTHER_HI_KEYSET_ID, OTHER_NUMERIC_CONDITION_ID, 'HI'),
  ])
  return {
    getInfo: async () =>
      ({
        nuts: {
          'CTF-split-merge': {
            supported: true,
            partial_fill: true,
            max_inputs: 64,
            max_outputs: 256,
            max_request_bytes: 2_097_152,
            max_pool_entries: 128,
            max_expiry_seconds: 3_600,
          },
        },
      }) as never,
    getKeySets: async () => ({
      keysets: [
        {
          id: REGULAR_KEYSET_ID,
          unit: 'msat',
          active: true,
          input_fee_ppk: NUMERIC_FEE_PPK,
          final_expiry: FINAL_EXPIRY,
        },
      ],
    }),
    getConditionalKeysets: async () => ({ next_cursor: null, keysets }),
    getCtfCondition: async () => ({ ...numericConditionRecord(), ...change.condition }) as never,
    getKeys: async (keysetId?: string) => ({
      keysets: [{ id: keysetId ?? REGULAR_KEYSET_ID, unit: 'msat', keys: NUMERIC_KEYSET_KEYS }],
    }),
  }
}

/** The registration answer of the engine for the market of `numericMint`. */
export function numericRegistration() {
  return {
    conditionId: NUMERIC_CONDITION_ID,
    creatorPubkey: null,
    outcomes: ['HI', 'LO'],
    baseAsset: 'sat',
    divisibility: NUMERIC_D,
    thumbnailUrl: null,
    outcomeDetails: [{ name: 'HI' }, { name: 'LO' }],
    numeric: {
      feed: 'usd1',
      slot: 'n10',
      generation: 42,
      lower: NUMERIC_MARKET.lo_bound,
      upper: NUMERIC_MARKET.hi_bound,
      precision: 0,
      unit: NUMERIC_MARKET.unit,
      endsAt: new Date(NUMERIC_MARKET.end * 1_000).toISOString(),
      oraclePubkey: NUMERIC_ORACLE_KEY,
      oracleEventId: NUMERIC_MARKET.event_id,
    },
  }
}

export function numericPreviewRequest(
  change: Partial<PreviewFokOrderRequest> = {},
): PreviewFokOrderRequest {
  return {
    marketId: `${NUMERIC_CONDITION_ID}-HI`,
    side: 'Buy',
    tokenSide: 'Outcome',
    price: NUMERIC_D - 1,
    faceAmountSubunits: 5 * NUMERIC_D,
    ...change,
  }
}

/** The answer of the engine with one price for each share of the request. */
export function pricedNumericPreview(request: PreviewFokOrderRequest, price: number) {
  const fillable = request.side === 'Buy' ? price <= request.price : price >= request.price
  return {
    fullFillAvailable: fillable,
    reason: fillable ? 'fillable' : 'price_limit',
    previewRevision: '81234567-12',
    quotePaymentSubunits: (request.faceAmountSubunits / NUMERIC_D) * price,
    averagePrice: price,
    worstPrice: price,
    currentLatestTradePrice: null,
    projectedFinalPrice: price,
    priceDenominator: NUMERIC_D,
    subsidyMayHelp: false,
    numeric: {
      readingNumber: 81_234_567,
      readingTime: 81_234_567 * 200,
      readingIndex: 2_200_000 as number | null,
      carryRatePpm: -15_000 as number | null,
      parameterRevision: 12 as number | null,
      maxFaceAmountSubunits: 40 * NUMERIC_D,
      refusal: null as string | null,
    },
  }
}

/** The answer of the engine for an order that it would refuse now. */
export function refusedNumericPreview(reason: string, refusal: string) {
  return {
    fullFillAvailable: false,
    reason,
    previewRevision: '81234567-12',
    quotePaymentSubunits: null,
    averagePrice: null,
    worstPrice: null,
    currentLatestTradePrice: null,
    projectedFinalPrice: null,
    priceDenominator: NUMERIC_D,
    subsidyMayHelp: false,
    numeric: {
      readingNumber: 81_234_567 as number | null,
      readingTime: (81_234_567 * 200) as number | null,
      readingIndex: 2_200_000 as number | null,
      carryRatePpm: -15_000 as number | null,
      parameterRevision: 12 as number | null,
      maxFaceAmountSubunits: 0 as number | null,
      refusal,
    },
  }
}
