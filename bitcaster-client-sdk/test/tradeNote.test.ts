import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { finalizeEvent, getPublicKey, verifyEvent } from 'nostr-tools/pure'
import {
  createTradeNoteTemplate,
  planTradeNote,
  renderTradeNoteContent,
  signTradeNotePair,
  type TradeNoteContentInput,
  type TradeNoteLanguage,
  type TradeNoteReads,
  type TradeNoteSigner,
} from '../src/tradeNote.ts'

interface ContentVector {
  name: string
  language: TradeNoteLanguage
  side: 'Buy' | 'Sell'
  outcomes: string[]
  outcomeId: string
  tokenSide: 'Outcome' | 'Complement'
  boundSubunits: number
  title: string
  comment: string
  content?: string
  refusal?: string
}

const vectors = JSON.parse(
  readFileSync(
    new URL(
      '../../BitCaster.MatchingEngine.Contracts/specs/trade-note-vectors.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as {
  marketUrl: string
  tags: string[][]
  contentVectors: ContentVector[]
}
const CONDITION_ID = new URL(vectors.marketUrl).pathname.split('/').at(-1)!
const SECRET_KEY = Uint8Array.from({ length: 32 }, (_, index) => index + 1)
const PUBKEY = getPublicKey(SECRET_KEY)
const sign: TradeNoteSigner = async (template) => finalizeEvent(template, SECRET_KEY)

function contentInput(vector: ContentVector): TradeNoteContentInput {
  return {
    language: vector.language,
    conditionId: CONDITION_ID,
    marketUrl: vectors.marketUrl,
    side: vector.side,
    outcomeId: vector.outcomeId,
    tokenSide: vector.tokenSide,
    outcomes: vector.outcomes,
    boundSubunits: vector.boundSubunits,
    title: vector.title,
    comment: vector.comment,
  }
}

test('every shared content vector renders the exact note or the exact refusal', () => {
  assert.ok(vectors.contentVectors.length >= 30)
  for (const vector of vectors.contentVectors) {
    const rendered = renderTradeNoteContent(contentInput(vector))
    if (vector.content === undefined) {
      assert.deepEqual(rendered, { ok: false, refusal: vector.refusal }, vector.name)
      assert.throws(
        () => createTradeNoteTemplate({ ...contentInput(vector), createdAt: 1_800_000_000 }),
        /not allowed/,
        vector.name,
      )
      continue
    }
    assert.deepEqual(rendered, { ok: true, content: vector.content }, vector.name)
    assert.deepEqual(
      createTradeNoteTemplate({ ...contentInput(vector), createdAt: 1_800_000_000 }),
      { kind: 1, created_at: 1_800_000_000, tags: vectors.tags, content: vector.content },
      vector.name,
    )
  }
})

test('the deletion request takes the note time', async () => {
  // The time vectors state the server clock rules. The client signs with its
  // own clock and gives the deletion request the note time, so no client input
  // selects a time vector: only the server can test them.
  const template = createTradeNoteTemplate({
    ...contentInput(vectors.contentVectors[0]!),
    createdAt: 1_799_999_990,
  })
  const pair = await signTradeNotePair(template, sign, PUBKEY)
  assert.equal(pair.nostrNoteDeletion.createdAt, pair.nostrNote.createdAt)
})

test('the signed pair verifies and the deletion request names only the note', async () => {
  const template = createTradeNoteTemplate({
    ...contentInput(vectors.contentVectors[0]!),
    createdAt: 1_800_000_000,
  })
  const { nostrNote, nostrNoteDeletion } = await signTradeNotePair(template, sign, PUBKEY)
  assert.equal(nostrNote.pubkey, PUBKEY)
  assert.equal(nostrNote.kind, 1)
  assert.equal(nostrNote.content, vectors.contentVectors[0]!.content)
  assert.deepEqual(nostrNote.tags, vectors.tags)
  assert.deepEqual(nostrNoteDeletion, {
    id: nostrNoteDeletion.id,
    pubkey: PUBKEY,
    createdAt: 1_800_000_000,
    kind: 5,
    tags: [
      ['e', nostrNote.id],
      ['k', '1'],
    ],
    content: '',
    sig: nostrNoteDeletion.sig,
  })
  for (const { createdAt, ...event } of [nostrNote, nostrNoteDeletion])
    assert.equal(verifyEvent({ ...event, created_at: createdAt }), true)
})

test('a signer that changes the note or signs with another key fails before submission', async () => {
  const template = createTradeNoteTemplate({
    ...contentInput(vectors.contentVectors[0]!),
    createdAt: 1_800_000_000,
  })
  const otherKey = Uint8Array.from({ length: 32 }, () => 7)
  const signers: TradeNoteSigner[] = [
    async (event) => finalizeEvent({ ...event, created_at: event.created_at + 1 }, SECRET_KEY),
    async (event) => finalizeEvent({ ...event, content: `${event.content} ` }, SECRET_KEY),
    async (event) => ({ ...finalizeEvent(event, SECRET_KEY), sig: 'a'.repeat(128) }),
    async (event) => finalizeEvent(event, event.kind === 5 ? otherKey : SECRET_KEY),
  ]
  for (const signer of signers)
    await assert.rejects(() => signTradeNotePair(template, signer, PUBKEY), /Trade note/)
})

test('a pair that another key signs fails before submission', async () => {
  const template = createTradeNoteTemplate({
    ...contentInput(vectors.contentVectors[0]!),
    createdAt: 1_800_000_000,
  })
  // A valid pair of one key, but the order identity has another key.
  const otherIdentity = getPublicKey(Uint8Array.from({ length: 32 }, () => 9))
  await assert.rejects(
    () => signTradeNotePair(template, sign, otherIdentity),
    /Trade note signer used another key/,
  )
})

test('a note needs a canonical market URL and a registered outcome', () => {
  const input = contentInput(vectors.contentVectors[0]!)
  assert.throws(
    () => renderTradeNoteContent({ ...input, marketUrl: `${vectors.marketUrl}?ref=1` }),
    /market page URL/,
  )
  assert.throws(() => renderTradeNoteContent({ ...input, outcomeId: 'Maybe' }), /outcome/)
  assert.deepEqual(renderTradeNoteContent({ ...input, title: null }), {
    ok: false,
    refusal: 'title',
  })
})

test('planTradeNote reads the policy and the catalogue title and states each fallback', async () => {
  const entry = {
    conditionId: CONDITION_ID,
    outcomes: ['Yes', 'No'],
    title: 'Will BTC close above $200k in 2027?',
  }
  const order = {
    language: 'en' as const,
    conditionId: CONDITION_ID,
    marketUrl: vectors.marketUrl,
    comment: 'Halving cycles still matter.',
    side: 'Sell' as const,
    outcomeId: 'Yes',
    tokenSide: 'Outcome' as const,
    maxQuotePaymentSubunits: null,
    minQuotePaymentSubunits: 999_999,
  }
  const reads = (
    policy: () => Promise<{ enabled: boolean; relays: string[] }>,
    market: () => Promise<unknown>,
  ): TradeNoteReads & { conditionIds: string[] } => {
    const conditionIds: string[] = []
    return {
      conditionIds,
      getTradeNotePolicy: policy,
      getMarket: async (conditionId) => {
        conditionIds.push(conditionId)
        return market()
      },
    }
  }
  const enabled = async () => ({ enabled: true, relays: ['wss://relay.example'] })
  const ready = reads(enabled, async () => entry)
  const plan = await planTradeNote(ready, order)
  assert.equal(plan.kind, 'note')
  assert.equal(
    plan.kind === 'note' ? plan.content : null,
    vectors.contentVectors.find((vector) => vector.name === 'en-sell-yes-rounded-down')!.content,
  )
  assert.deepEqual(ready.conditionIds, [CONDITION_ID])

  const cases: Array<[TradeNoteReads, string]> = [
    [
      reads(
        async () => ({ enabled: true, relays: [] }),
        async () => entry,
      ),
      'policy-disabled',
    ],
    [
      reads(
        async () => ({ enabled: false, relays: [] }),
        async () => entry,
      ),
      'policy-disabled',
    ],
    [
      reads(
        () => Promise.reject(new Error('404')),
        async () => entry,
      ),
      'policy-unavailable',
    ],
    [reads(enabled, () => Promise.reject(new Error('offline'))), 'market-unavailable'],
    [reads(enabled, async () => null), 'market-unavailable'],
    [reads(enabled, async () => ({ ...entry, conditionId: 'other' })), 'market-unavailable'],
    [reads(enabled, async () => ({ ...entry, outcomes: ['Up', 'Down'] })), 'market-unavailable'],
    [reads(enabled, async () => ({ ...entry, title: null })), 'title'],
    [reads(enabled, async () => ({ ...entry, title: undefined })), 'title'],
  ]
  for (const [caseReads, reason] of cases)
    assert.deepEqual(await planTradeNote(caseReads, order), { kind: 'comment', reason })
})
