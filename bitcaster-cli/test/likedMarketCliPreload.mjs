// The engine account resources of ADR-059 for a CLI child process. The state file keeps the bookmarks, the
// follows, the notices and the settings across processes. The log records each request and whether it is signed.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'

const statePath = process.env.BITCASTER_TEST_ACCOUNT_STATE
const problem = (status, code) =>
  new Response(JSON.stringify({ type: `/errors/${code}`, title: 'Refused', status, code }), {
    status,
    headers: { 'content-type': 'application/problem+json' },
  })

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input))
  const method = init.method ?? 'GET'
  const authorization = new Headers(init.headers).get('authorization') ?? ''
  const entry = { method, path: url.pathname, signed: authorization.startsWith('Nostr ') }
  if (url.pathname === '/api/v1/markets/query') entry.ids = url.searchParams.get('ids').split(',')
  if (init.body) entry.body = JSON.parse(init.body)
  appendFileSync(process.env.BITCASTER_TEST_ACCOUNT_LOG, `${JSON.stringify(entry)}\n`)
  const state = JSON.parse(readFileSync(statePath, 'utf8'))
  if (url.origin !== 'https://engine.example') throw new TypeError('fetch failed')
  if (url.pathname === '/api/v1/markets/query') {
    // Public catalogue bounds: at most 100 IDs, page_size in [1, 50]. A filtered query returns one page.
    if (state.catalogueDown) throw new TypeError('fetch failed')
    const pageSize = Number(url.searchParams.get('page_size'))
    if (entry.ids.length > 100 || !(pageSize >= 1 && pageSize <= 50))
      return problem(400, 'bad-request')
    const markets = entry.ids
      .filter((id) => id !== state.unresolved)
      .map((conditionId) => ({
        conditionId,
        title: `Title ${conditionId.slice(0, 4)}`,
        state: 'open',
      }))
    return Response.json({ markets: markets.slice(0, pageSize), nextCursor: null })
  }
  if (url.pathname === '/api/v1/account/bookmarks')
    return Response.json({ conditionIds: state.bookmarks })
  if (url.pathname === '/api/v1/account/settings') return Response.json(state.settings)
  if (url.pathname === '/api/v1/account/follows') return Response.json({ pubkeys: state.follows })
  if (url.pathname === '/api/v1/account/notices') return Response.json({ notices: state.notices })
  const [, resource, name] =
    url.pathname.match(/^\/api\/v1\/account\/(bookmarks|follows|settings)\/(\w+)$/) ?? []
  if (resource === 'bookmarks' || resource === 'follows') {
    if (method === 'PUT' && state.full) return problem(409, 'account-list-full')
    state[resource] = state[resource].filter((id) => id !== name)
    if (method === 'PUT') state[resource].unshift(name)
  } else if (resource === 'settings' && method === 'PUT') state.settings[name] = entry.body.enabled
  else return problem(404, 'not-found')
  writeFileSync(statePath, JSON.stringify(state))
  return new Response(null, { status: 204 })
}
