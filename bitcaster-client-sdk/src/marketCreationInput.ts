import type { components } from './generated/api.ts'
import {
  defaultCollateralUnit,
  normalizeMarketBaseAsset,
  type CtfCollateralUnit,
  type MarketBaseAsset,
} from './marketUnits.ts'

export const MAX_MARKET_TAGS = 5
export const MAX_MARKET_TAG_LENGTH = 32

export const DEFAULT_MARKET_TAGS = [
  { id: 'politics', aliases: ['政治'] },
  { id: 'sports', aliases: ['スポーツ'] },
  { id: 'crypto', aliases: ['暗号資産', '仮想通貨', 'クリプト'] },
  { id: 'tech', aliases: ['テクノロジー', '技術'] },
  { id: 'entertainment', aliases: ['エンタメ', 'エンターテインメント'] },
  { id: 'science', aliases: ['科学'] },
  { id: 'finance', aliases: ['金融', '経済', 'ファイナンス'] },
] as const

export function matchingDefaultMarketTags(text: string): string[] {
  const prefix = text.trim() ? normalizeMarketTag(text) : ''
  return DEFAULT_MARKET_TAGS.filter(
    ({ id, aliases }) =>
      id.startsWith(prefix) || aliases.some((alias) => alias.normalize('NFKC').startsWith(prefix)),
  ).map(({ id }) => id)
}

export function normalizeMarketTag(value: string): string {
  // Match invariant scalar casing, including non-contextual sigma and dotted capital I.
  const trimmed = value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '')
  const tag = Array.from(trimmed.normalize('NFKC'), (c) => (c === 'İ' ? c : c.toLowerCase()))
    .join('')
    .normalize('NFKC')
    .replace(/\p{White_Space}+/gu, ' ')
    .replace(/^ | $/g, '')
  const points = Array.from(tag)
  if (
    !tag ||
    points.length > MAX_MARKET_TAG_LENGTH ||
    /[\p{Cc}\p{Cs}\uFDD0-\uFDEF]/u.test(tag) ||
    points.some((c) => (c.codePointAt(0)! & 0xffff) >= 0xfffe)
  )
    throw new Error(
      `Use at most ${MAX_MARKET_TAG_LENGTH} Unicode code points per tag. Empty tags, controls and noncharacters are invalid.`,
    )
  return tag
}

export function normalizeMarketTags(tags: readonly string[]): string[] {
  if (!Array.isArray(tags) || !tags.every((tag) => typeof tag === 'string'))
    throw new Error('Category tags must be strings.')
  const distinct = [...new Set(tags.map(normalizeMarketTag))]
  if (distinct.length > MAX_MARKET_TAGS)
    throw new Error(`At most ${MAX_MARKET_TAGS} distinct market tags are supported.`)
  return distinct
}

export const MAX_MARKET_CREATION_OUTCOMES = 8
export const MAX_MARKET_OUTCOME_LABEL_CHARACTERS = 191
export const MAX_MARKET_CREATION_MATURITY_EPOCH = 0xffff_ffff
export const MAX_MARKET_CREATION_METADATA_JSON_CODE_UNITS = 65_536

export type MarketCreationOutcomeType = NonNullable<
  components['schemas']['CreateMarketRequest']['outcomeType']
>
export type SupportedMarketCreationOutcomeType = Exclude<MarketCreationOutcomeType, 'numeric'>

export interface MarketCreationOutcomeInput {
  name: string
  color?: string | null
}

export interface MarketCreationInput {
  title: string
  description: string
  outcomeType: MarketCreationOutcomeType
  outcomeDetails: readonly MarketCreationOutcomeInput[]
  maturityEpoch: number
  categoryTags: readonly string[]
  baseAsset: unknown
}

export type MarketCreationMetadata = Omit<
  components['schemas']['CreateMarketRequest'],
  'oracleAnnouncementHex' | 'outcomeType'
> & {
  outcomeType: SupportedMarketCreationOutcomeType
  baseAsset: MarketBaseAsset
  categoryTags: string[]
}

export interface NormalizedMarketCreationInput {
  metadata: MarketCreationMetadata
  outcomeLabels: string[]
  mintTags: string[][]
  maturityEpoch: number
  collateralUnit: CtfCollateralUnit
}

/** Public mint metadata used by both new-input measurement and registration. */
export function marketCreationMintTags(
  input: Pick<MarketCreationInput, 'title' | 'description' | 'categoryTags'>,
): string[][] {
  return [
    ['title', input.title],
    ['description', input.description],
    ...input.categoryTags.map((tag) => ['t', tag]),
  ]
}

/** Normalize metadata shared by CLI and browser market creation. */
export type MarketOutcomeLabelProblem = 'empty' | 'invalid' | 'duplicate'

export interface MarketOutcomeLabelIssue {
  readonly index: number
  readonly problem: MarketOutcomeLabelProblem
}

/**
 * Applies one outcome label rule for every client. A label is trimmed once.
 * It must then be 1 to 191 ASCII letters or digits. Two labels that differ
 * only in letter case are duplicates; the later one is reported.
 */
export function validateMarketOutcomeLabels(
  labels: readonly string[],
): readonly MarketOutcomeLabelIssue[] {
  const seen = new Set<string>()
  const issues: MarketOutcomeLabelIssue[] = []
  labels.forEach((label, index) => {
    const trimmed = label.trim()
    if (trimmed.length === 0) {
      issues.push({ index, problem: 'empty' })
    } else if (
      trimmed.length > MAX_MARKET_OUTCOME_LABEL_CHARACTERS ||
      !/^[A-Za-z0-9]+$/.test(trimmed)
    ) {
      issues.push({ index, problem: 'invalid' })
    } else {
      // Labels are ASCII, so lower case is a complete case fold.
      const key = trimmed.toLowerCase()
      if (seen.has(key)) issues.push({ index, problem: 'duplicate' })
      seen.add(key)
    }
  })
  return issues
}

export function normalizeMarketCreationInput(
  input: MarketCreationInput,
): NormalizedMarketCreationInput {
  if (!input || typeof input !== 'object') {
    throw new Error('Market creation input is required.')
  }
  if (typeof input.title !== 'string' || input.title.trim().length === 0) {
    throw new Error('A market title is required.')
  }
  if (typeof input.description !== 'string' || input.description.trim().length === 0) {
    throw new Error('A market description is required.')
  }
  if (input.outcomeType === 'numeric') {
    throw new Error('Numeric oracle events are not yet supported.')
  }
  if (input.outcomeType !== 'yesno' && input.outcomeType !== 'categorical') {
    throw new Error('A supported market outcome type is required.')
  }
  if (
    !Number.isSafeInteger(input.maturityEpoch) ||
    input.maturityEpoch <= 0 ||
    input.maturityEpoch > MAX_MARKET_CREATION_MATURITY_EPOCH
  ) {
    throw new Error('Maturity epoch must be a positive U32 integer.')
  }
  if (!Array.isArray(input.outcomeDetails)) {
    throw new Error('Market outcomes are required.')
  }
  if (input.outcomeDetails.length < 2) {
    throw new Error('At least two outcomes are required to create an oracle event.')
  }
  if (input.outcomeDetails.length > MAX_MARKET_CREATION_OUTCOMES) {
    throw new Error(`At most ${MAX_MARKET_CREATION_OUTCOMES} outcomes are supported.`)
  }
  if (
    !Array.isArray(input.categoryTags) ||
    !input.categoryTags.every((tag) => typeof tag === 'string')
  ) {
    throw new Error('Category tags must be strings.')
  }

  const baseAsset = normalizeMarketBaseAsset(input.baseAsset)
  for (const outcome of input.outcomeDetails) {
    if (!outcome || typeof outcome !== 'object' || typeof outcome.name !== 'string') {
      throw new Error('Every market outcome must have a label.')
    }
  }
  const outcomeLabels = input.outcomeDetails.map((outcome) => outcome.name.trim())
  const issue = validateMarketOutcomeLabels(outcomeLabels)[0]
  switch (issue?.problem) {
    case undefined:
      break
    case 'empty':
      throw new Error('Every market outcome must have a label.')
    case 'invalid':
      throw new Error(
        `Outcome labels must be 1 to ${MAX_MARKET_OUTCOME_LABEL_CHARACTERS} ASCII letters or digits.`,
      )
    case 'duplicate':
      throw new Error('Outcome labels must be unique, ignoring letter case.')
    default:
      return assertNever(issue.problem)
  }
  if (
    input.outcomeType === 'yesno' &&
    (outcomeLabels.length !== 2 || outcomeLabels[0] !== 'Yes' || outcomeLabels[1] !== 'No')
  ) {
    throw new Error('Binary outcomes must be exactly Yes followed by No.')
  }

  const outcomes = input.outcomeDetails.map((outcome) => {
    const color =
      input.outcomeType === 'categorical' &&
      typeof outcome.color === 'string' &&
      /^#[0-9A-Fa-f]{6}$/.test(outcome.color)
        ? outcome.color
        : undefined
    return { name: outcome.name.trim(), ...(color ? { color } : {}) }
  })
  // Replays must preserve the signed tags, including pre-limit creations.
  const categoryTags = [...input.categoryTags]
  const metadata: MarketCreationMetadata = {
    title: input.title,
    description: input.description,
    outcomes,
    outcomeType: input.outcomeType,
    baseAsset,
    categoryTags,
  }

  return {
    metadata,
    outcomeLabels,
    mintTags: marketCreationMintTags(metadata),
    maturityEpoch: input.maturityEpoch,
    collateralUnit: defaultCollateralUnit(baseAsset),
  }
}

/** Check the same serialized JSON code-unit limit enforced by the engine. */
export function assertMarketCreationMetadataSize(
  metadata: components['schemas']['CreateMarketRequest'],
): void {
  const serialized = JSON.stringify(metadata)
  if (serialized === undefined) {
    throw new Error('Market metadata could not be serialized.')
  }
  if (serialized.length > MAX_MARKET_CREATION_METADATA_JSON_CODE_UNITS) {
    throw new Error('Market metadata exceeds the 64 KB engine limit.')
  }
}

function assertNever(value: never): never {
  throw new Error(`Unexpected outcome label problem: ${String(value)}`)
}
