// Answer each engine request of a CLI child process with BITCASTER_TEST_CHAT_REPLY.
// Record each request, with its authorization and the deadline of its abort
// signal, in BITCASTER_TEST_CHAT_LOG. A test reads the deadline instead of
// waiting for it.
import { appendFileSync } from 'node:fs'

const deadlines = new WeakMap()
const timeout = AbortSignal.timeout.bind(AbortSignal)
AbortSignal.timeout = (milliseconds) => {
  const signal = timeout(milliseconds)
  deadlines.set(signal, milliseconds)
  return signal
}

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input))
  appendFileSync(
    process.env.BITCASTER_TEST_CHAT_LOG,
    `${JSON.stringify({
      url: url.href,
      method: init.method ?? 'GET',
      body: init.body ?? null,
      authorization: new Headers(init.headers).get('authorization'),
      timeoutMs: deadlines.get(init.signal) ?? null,
    })}\n`,
  )
  const reply = process.env.BITCASTER_TEST_CHAT_REPLY
  if (url.origin !== 'https://engine.example' || reply === undefined)
    throw new TypeError('fetch failed')
  const { status, body, headers = {}, failure } = JSON.parse(reply)
  if (failure === 'reject') throw new Error('https://engine.example/?token=private-fixture')
  if (failure === 'deadline') throw new DOMException('private-fixture', 'TimeoutError')
  if (failure === 'json') return new Response('{"private-fixture":')
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: {
      'content-type': status < 400 ? 'application/json' : 'application/problem+json',
      ...headers,
    },
  })
}
