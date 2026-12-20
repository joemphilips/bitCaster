import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

test('activation reloads controlled windows even if one has closed', async () => {
  const source = await readFile(new URL('../public/update-sw.js', import.meta.url), 'utf8')
  const calls = []
  const closed = { url: '/closed', navigate: () => Promise.reject(new TypeError('closed')) }
  const navigate = (url) => {
    calls.push(url)
    // A navigation cannot finish until activation ends.
    return new Promise(() => {})
  }
  let activate
  const self = {
    addEventListener(type, listener) {
      assert.equal(type, 'activate')
      activate = listener
    },
    clients: {
      async matchAll({ type, includeUncontrolled = false }) {
        assert.equal(type, 'window')
        assert.equal(includeUncontrolled, false)
        calls.push('snapshot')
        return [closed, { url: '/portfolio', navigate }, { url: '/?tab=trade', navigate }]
      },
      async claim() {
        await Promise.resolve()
        calls.push('claimed')
      },
    },
  }
  runInNewContext(source, { self })
  await new Promise((waitUntil) => activate({ waitUntil }))
  assert.deepEqual(calls, ['snapshot', 'claimed', '/portfolio', '/?tab=trade'])
})
