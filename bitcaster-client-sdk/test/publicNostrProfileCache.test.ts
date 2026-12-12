import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createPublicNostrProfileCache } from '../src/publicNostrProfileCache.ts'

test('batches distinct keys for 25 ms, splits at 50 and expires each result after 60 s', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const keys = Array.from({ length: 51 }, (_, i) => i.toString(16).padStart(64, '0'))
  const reads: string[][] = []
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const batch = url.split('?pubkeys=')[1].split(',')
    reads.push(batch)
    return Response.json({
      profiles: batch.map((pubkey) => ({ pubkey, name: 'Alice', picture: null })),
    })
  })
  const cache = createPublicNostrProfileCache()
  const first = cache.read(keys[0])
  t.mock.timers.tick(24)
  const requests = keys.map((key) => cache.read(key))
  assert.equal(reads.length, 0)
  t.mock.timers.tick(1)
  assert.deepEqual(reads, [keys.slice(0, 50), keys.slice(50)])
  assert.equal((await first)?.name, 'Alice')
  assert.deepEqual(
    (await Promise.all(requests)).map((profile) => profile?.pubkey),
    keys,
  )
  t.mock.timers.tick(59_999)
  await cache.read(keys[0])
  assert.equal(reads.length, 2)
  t.mock.timers.tick(1)
  const next = cache.read(keys[0])
  t.mock.timers.tick(25)
  await next
  assert.equal(reads.length, 3)
})

test('cancelling one consumer preserves the other shared request', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 429 }))
  const cache = createPublicNostrProfileCache()
  const left = new AbortController(),
    right = new AbortController()
  const a = cache.read('a'.repeat(64), left.signal)
  const b = cache.read('a'.repeat(64), right.signal)
  const c = cache.read('b'.repeat(64), left.signal)
  left.abort()
  assert.equal(await a, null)
  assert.equal(await c, null)
  assert.equal(await cache.read('invalid'), null)
  t.mock.timers.tick(25)
  assert.equal(await b, null)
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(fetch.mock.calls[0].arguments[0], '/api/v1/nostr-profiles?pubkeys=' + 'a'.repeat(64))
})
