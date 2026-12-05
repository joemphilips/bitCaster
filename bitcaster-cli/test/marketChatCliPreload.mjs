// Answer each engine request of a CLI child process with BITCASTER_TEST_CHAT_REPLY.
// Record each request, with its authorization, in BITCASTER_TEST_CHAT_LOG.
import { appendFileSync } from 'node:fs'

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input))
  appendFileSync(
    process.env.BITCASTER_TEST_CHAT_LOG,
    `${JSON.stringify({
      url: url.href,
      method: init.method ?? 'GET',
      body: init.body ?? null,
      authorization: new Headers(init.headers).get('authorization'),
    })}\n`,
  )
  const reply = process.env.BITCASTER_TEST_CHAT_REPLY
  if (url.origin !== 'https://engine.example' || reply === undefined)
    throw new TypeError('fetch failed')
  const { status, body, headers = {} } = JSON.parse(reply)
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: {
      'content-type': status < 400 ? 'application/json' : 'application/problem+json',
      ...headers,
    },
  })
}
