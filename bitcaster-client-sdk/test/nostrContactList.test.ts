import assert from 'node:assert/strict'
import { test } from 'node:test'
import { finalizeEvent, type EventTemplate, type Event } from 'nostr-tools/pure'
import { EngineFetchError } from '../src/engineClient.ts'
import { NostrRelayFrameTooLargeError } from '../src/nostrProfile.ts'
import {
  syncContactList,
  ContactListError,
  type ContactListTransport,
} from '../src/nostrContactList.ts'

const sign = async (template: EventTemplate) => finalizeEvent(template, new Uint8Array(32).fill(8))
const key = 'f'.repeat(64)
const edit = { key, following: true, sign }
const relays = ['wss://app.example']
const extra = 'wss://author.example'
const tags = [
  ['p', 'a'.repeat(64), 'hint', 'name'],
  ['x', '1'],
]
const base = await sign({ kind: 3, created_at: 9, content: 'unchanged', tags })
const routes = await sign({ kind: 10002, created_at: 1, content: '', tags: [['r', extra]] })
const published: string[] = []
const imports: Event[] = []
let events: Event[] = []
let offline = false
let frameBytes = 0
let copy: Event | undefined
const client = {
  async listAccountFollows() {
    return { pubkeys: [], createdAt: copy?.created_at ?? null, eventId: copy?.id ?? null }
  },
  async importAccountFollows(event: Event) {
    imports.push(event)
    copy = event
    return this.listAccountFollows()
  },
}
const transport: ContactListTransport = {
  indexRelays: ['wss://index.example'],
  async query(url, _, receive, bounds) {
    if (frameBytes > bounds.maxFrameBytes) throw new NostrRelayFrameTooLargeError()
    if (offline) throw new Error()
    if (url === 'wss://index.example') receive(routes)
    if (url === extra) events.forEach(receive)
  },
  async publish(url) {
    published.push(url)
    return url === extra ? 'accepted' : 'rejected'
  },
}
const run = (change?: typeof edit, io = transport) =>
  syncContactList(client, base.pubkey, relays, io, change)

test('refuses unsafe reads before any publication', async () => {
  const refuse = (code: string) =>
    assert.rejects(run(edit), (e) => e instanceof ContactListError && e.code === code)
  offline = true
  await refuse('noAnswer')
  offline = false
  events = [base, { ...base, created_at: 10, content: 'x'.repeat(524288) }]
  await refuse('tooLarge')
  events = [base, { ...base, created_at: 10 }]
  await refuse('invalid')
  copy = base
  events = []
  await refuse('missing')
  events = [await sign({ kind: 3, tags, content: '', created_at: 8 })]
  await refuse('stale')
  copy = { ...base, id: '0'.repeat(64) }
  events = [base]
  await refuse('stale')
  copy = undefined
  const race = async (template: EventTemplate) => {
    copy = base
    return sign(template)
  }
  await assert.rejects(run({ ...edit, sign: race }), { code: 'stale' })
  frameBytes = 1048577
  await refuse('tooLarge')
  frameBytes = 0
  const reject = async () => 'rejected'
  await assert.rejects(run(edit, { ...transport, publish: reject }), { code: 'unconfirmed' })
  assert.deepEqual(published, [])
  assert.deepEqual(imports, [])
})

for (const phase of ['after signing', 'before fan-out']) {
  test(`a selection check that fails ${phase} prevents publication and import`, async (t) => {
    const listAccountFollows = t.mock.fn(async () => ({
      pubkeys: [],
      createdAt: null,
      eventId: null,
    }))
    const importAccountFollows = t.mock.fn(client.importAccountFollows)
    const engine = { listAccountFollows, importAccountFollows }
    const change = { ...edit, sign: t.mock.fn(sign) }
    const io = {
      async query() {},
      publish: t.mock.fn(async () => 'accepted'),
      async assertCurrent() {
        const reads = phase === 'after signing' ? 1 : 2
        if (change.sign.mock.callCount() && listAccountFollows.mock.callCount() === reads)
          throw new Error('selection changed')
      },
    }
    await assert.rejects(
      syncContactList(engine, base.pubkey, relays, io, change),
      /selection changed/,
    )
    assert.equal(io.publish.mock.callCount(), 0)
    assert.equal(importAccountFollows.mock.callCount(), 0)
  })
}

test('login imports only a newer list, edits preserve unrelated fields and publish to both relays', async () => {
  const tied = await sign({ kind: 3, tags: [], content: 'other', created_at: 9 })
  events = [base, tied].sort((a, b) => (a.id < b.id ? 1 : -1))
  copy = events[0]
  await run()
  await run()
  assert.deepEqual(
    imports.map((e) => e.id),
    [events[1]!.id],
  )
  copy = undefined
  events = [base]
  let checks = 0
  await run(edit, {
    ...transport,
    async assertCurrent() {
      checks++
    },
  })
  assert.equal(checks, 3)
  assert.deepEqual(published.sort(), [relays[0], extra])
  assert.deepEqual(copy!.tags, [...tags, ['p', key]])
  assert.equal(copy!.content, base.content)
  events = [
    await sign({
      kind: 3,
      content: base.content,
      tags: [...copy!.tags, ['p', key, 'hint']],
      created_at: copy!.created_at + 1,
    }),
  ]
  await run({ ...edit, following: false })
  assert.deepEqual(copy!.tags, tags)
  assert.equal(copy!.created_at, events[0]!.created_at + 1)
})

test('only transport errors request a retry after publication', async () => {
  copy = undefined
  events = [base]
  for (const [error, code] of [
    [new TypeError(), 'contact-list-import-failed'],
    [new EngineFetchError(), 'contact-list-transport'],
  ] as const) {
    const importAccountFollows = async () => {
      throw error
    }
    const result = await syncContactList(
      { ...client, importAccountFollows },
      base.pubkey,
      relays,
      transport,
      edit,
    )
    assert.equal(result.code, code)
  }
})
