import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { assertNewMarketCreationInput } from '../src/marketCreationLimits.ts'
import type { components } from '../src/generated/api.ts'
import {
  MAX_MARKET_CREATION_METADATA_JSON_CODE_UNITS,
  MAX_MARKET_CREATION_MATURITY_EPOCH,
  assertMarketCreationMetadataSize,
  matchingDefaultMarketTags,
  normalizeMarketCreationInput,
  normalizeMarketTag,
  validateMarketOutcomeLabels,
  type MarketCreationInput,
} from '../src/marketCreationInput.ts'

test('default market tags match normalized id and Japanese prefixes in display order', () => {
  assert.deepEqual(matchingDefaultMarketTags(''), [
    'politics',
    'sports',
    'crypto',
    'tech',
    'entertainment',
    'science',
    'finance',
  ])
  assert.deepEqual(matchingDefaultMarketTags('Ｓ'), ['sports', 'science'])
  for (const prefix of [' FIna ', '金融', '経', 'ﾌｧｲ'])
    assert.deepEqual(matchingDefaultMarketTags(prefix), ['finance'])
  for (const prefix of ['暗号', '仮想通貨', 'ｸﾘ'])
    assert.deepEqual(matchingDefaultMarketTags(prefix), ['crypto'])
  assert.deepEqual(matchingDefaultMarketTags('ance'), [])
})

function validInput(overrides: Partial<MarketCreationInput> = {}): MarketCreationInput {
  return {
    title: 'Test market',
    description: 'Test description',
    outcomeType: 'yesno',
    outcomeDetails: [{ name: 'Yes' }, { name: 'No' }],
    maturityEpoch: 1_800_000_000,
    categoryTags: ['politics'],
    baseAsset: 'sat',
    ...overrides,
  }
}

test('shared tag vectors are canonical and idempotent', () => {
  const rows = JSON.parse(
    readFileSync(new URL('../../test-vectors/market-tags.json', import.meta.url), 'utf8'),
  )
  for (const { input, utf16, expected } of rows) {
    const raw = input ?? String.fromCharCode(utf16)
    if (expected === null) {
      assert.throws(() => assertNewMarketCreationInput(validInput({ categoryTags: [raw] })), /tag/i)
    } else {
      assert.equal(normalizeMarketTag(raw), expected)
      assert.equal(normalizeMarketTag(expected), expected)
    }
  }
})

test('canonical tags reach both engine metadata and mint tags in first occurrence order', () => {
  const max = '🚀'.repeat(32)
  const categoryTags = ['  ＦＯＯ\u3000  BÄR ', 'foo bär', max, 'ΟΣİ', 'a', 'b']
  const result = assertNewMarketCreationInput(validInput({ categoryTags }))
  const expected = ['foo bär', max, 'οσİ', 'a', 'b']
  assert.deepEqual(result.metadata.categoryTags, expected)
  assert.deepEqual(
    result.mintTags.slice(2),
    expected.map((tag) => ['t', tag]),
  )
  for (const tags of [[''], [' '], [max + 'x'], ['a\u0001b'], ['a', 'b', 'c', 'd', 'e', 'f']])
    assert.throws(() => assertNewMarketCreationInput(validInput({ categoryTags: tags })), /tag/i)
})

test('normalizes exact binary labels and preserves metadata and mint-tag order', () => {
  const result = normalizeMarketCreationInput(validInput())

  assert.deepEqual(result.outcomeLabels, ['Yes', 'No'])
  assert.deepEqual(result.metadata, {
    title: 'Test market',
    description: 'Test description',
    outcomes: [{ name: 'Yes' }, { name: 'No' }],
    outcomeType: 'yesno',
    baseAsset: 'sat',
    categoryTags: ['politics'],
  })
  assert.deepEqual(result.mintTags, [
    ['title', 'Test market'],
    ['description', 'Test description'],
    ['t', 'politics'],
  ])
  assert.equal(result.maturityEpoch, 1_800_000_000)
  assert.equal(result.collateralUnit, 'msat')
  assert.equal('oracleAnnouncementHex' in result.metadata, false)
})

test('preserves categorical label order and includes only valid categorical colors', () => {
  const result = normalizeMarketCreationInput(
    validInput({
      outcomeType: 'categorical',
      outcomeDetails: [
        { name: 'Alpha', color: '#aBc123' },
        { name: 'Beta', color: 'red' },
        { name: 'Gamma', color: '#ABCDEF' },
      ],
    }),
  )

  assert.deepEqual(result.outcomeLabels, ['Alpha', 'Beta', 'Gamma'])
  assert.deepEqual(result.metadata.outcomes, [
    { name: 'Alpha', color: '#aBc123' },
    { name: 'Beta' },
    { name: 'Gamma', color: '#ABCDEF' },
  ])
})

test('omits categorical colors for binary metadata', () => {
  const result = normalizeMarketCreationInput(
    validInput({ outcomeDetails: [{ name: 'Yes', color: '#aabbcc' }, { name: 'No' }] }),
  )

  assert.deepEqual(result.metadata.outcomes, [{ name: 'Yes' }, { name: 'No' }])
})

test('refuses binary labels that differ from the exact canonical Yes/No identity', () => {
  assert.throws(
    () =>
      normalizeMarketCreationInput(
        validInput({ outcomeDetails: [{ name: 'YES' }, { name: 'NO' }] }),
      ),
    /exactly Yes followed by No/,
  )
  assert.throws(
    () =>
      normalizeMarketCreationInput(
        validInput({ outcomeDetails: [{ name: 'No' }, { name: 'Yes' }] }),
      ),
    /exactly Yes followed by No/,
  )
})

test('outcome labels are trimmed once and keep their typed case', () => {
  const normalized = normalizeMarketCreationInput(
    validInput({
      outcomeType: 'categorical',
      outcomeDetails: [{ name: ' Red ' }, { name: 'Blue' }],
    }),
  )
  assert.deepEqual(normalized.outcomeLabels, ['Red', 'Blue'])
  assert.deepEqual(
    normalized.metadata.outcomes.map((outcome) => outcome.name),
    ['Red', 'Blue'],
  )
  // Yes/No stays exact after trimming.
  assert.throws(
    () =>
      normalizeMarketCreationInput(
        validInput({ outcomeDetails: [{ name: 'yes' }, { name: 'No' }] }),
      ),
    /exactly Yes followed by No/,
  )
})

test('the outcome label validator reports each problem at its index', () => {
  assert.deepEqual(validateMarketOutcomeLabels(['Red', '', 'Blue', 'red', 'New York', 'BLUE ']), [
    { index: 1, problem: 'empty' },
    { index: 3, problem: 'duplicate' },
    { index: 4, problem: 'invalid' },
    { index: 5, problem: 'duplicate' },
  ])
  assert.deepEqual(validateMarketOutcomeLabels(['Yes', 'No']), [])
})

test('outcome labels preserve the trimmed 1-to-191 ASCII letters and digits boundary', () => {
  assert.deepEqual(validateMarketOutcomeLabels(['A'.repeat(191), 'Other']), [])
  assert.deepEqual(validateMarketOutcomeLabels([` ${'A'.repeat(191)} `, 'Other']), [])
  assert.deepEqual(validateMarketOutcomeLabels(['A'.repeat(192), 'Other']), [
    { index: 0, problem: 'invalid' },
  ])
  for (const value of ['東京', 'Ａ', 'é', 'A B', 'A-B']) {
    assert.deepEqual(validateMarketOutcomeLabels([value, 'Other']), [
      { index: 0, problem: 'invalid' },
    ])
  }
})

test('preserves the exact U32 maturity maximum without rounding or clamping', () => {
  assert.equal(MAX_MARKET_CREATION_MATURITY_EPOCH, 0xffff_ffff)
  assert.equal(
    normalizeMarketCreationInput(validInput({ maturityEpoch: MAX_MARKET_CREATION_MATURITY_EPOCH }))
      .maturityEpoch,
    0xffff_ffff,
  )
})

test('rejects unsupported, malformed, or out-of-range creation inputs', () => {
  const invalidInputs: Array<[string, Partial<MarketCreationInput>]> = [
    ['blank title', { title: '   ' }],
    ['blank description', { description: '\n  ' }],
    ['numeric outcomes', { outcomeType: 'numeric' }],
    ['unsupported outcome type', { outcomeType: 'other' as MarketCreationInput['outcomeType'] }],
    ['one outcome', { outcomeDetails: [{ name: 'Yes' }] }],
    ['nine outcomes', { outcomeDetails: Array.from({ length: 9 }, (_, i) => ({ name: `O${i}` })) }],
    ['duplicate labels', { outcomeDetails: [{ name: 'Alpha' }, { name: 'Alpha' }] }],
    ['labels that differ only in case', { outcomeDetails: [{ name: 'Red' }, { name: 'red' }] }],
    ['labels that differ only in spaces', { outcomeDetails: [{ name: ' Red' }, { name: 'Red ' }] }],
    ['blank label', { outcomeDetails: [{ name: 'Red' }, { name: '   ' }] }],
    ['non-ASCII label', { outcomeDetails: [{ name: 'Å' }, { name: 'No' }] }],
    ['punctuation in label', { outcomeDetails: [{ name: 'New-York' }, { name: 'No' }] }],
    ['overlong label', { outcomeDetails: [{ name: 'A'.repeat(192) }, { name: 'No' }] }],
    ['zero maturity', { maturityEpoch: 0 }],
    ['fractional maturity', { maturityEpoch: 1.5 }],
    ['unsafe maturity', { maturityEpoch: Number.MAX_SAFE_INTEGER + 1 }],
    ['maturity above U32', { maturityEpoch: MAX_MARKET_CREATION_MATURITY_EPOCH + 1 }],
    ['unsupported base asset', { baseAsset: 'msat' }],
    ['non-string category tag', { categoryTags: ['politics', 1] as unknown as string[] }],
  ]

  for (const [label, overrides] of invalidInputs) {
    assert.throws(() => normalizeMarketCreationInput(validInput(overrides)), undefined, label)
  }
})

test('metadata size uses the engine JSON UTF-16 code-unit boundary', () => {
  const metadata: components['schemas']['CreateMarketRequest'] = {
    title: '',
    description: 'Description',
    outcomes: [{ name: 'Yes' }, { name: 'No' }],
    outcomeType: 'yesno',
    baseAsset: 'sat',
    oracleAnnouncementHex: 'abcd',
  }
  const paddingLength =
    MAX_MARKET_CREATION_METADATA_JSON_CODE_UNITS - JSON.stringify(metadata).length
  const exact = { ...metadata, title: 'é'.repeat(paddingLength) }
  assert.equal(JSON.stringify(exact).length, MAX_MARKET_CREATION_METADATA_JSON_CODE_UNITS)
  assert.doesNotThrow(() => assertMarketCreationMetadataSize(exact))
  assert.throws(
    () => assertMarketCreationMetadataSize({ ...exact, title: `${exact.title}é` }),
    /64 KB engine limit/,
  )
})
