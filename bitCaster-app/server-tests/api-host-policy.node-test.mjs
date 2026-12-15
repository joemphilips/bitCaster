import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import { after, test } from 'node:test'
import { CONTENT_SECURITY_POLICY } from '../content-security-policy.js'
import { deadline, startFrontendServer } from './frontend-server.mjs'

// The API host is under the passkey RP ID. No response of the API host can run script, also
// when an upstream sends HTML with an inline script and a permissive policy.
const API_HOST = 'api.market.test'
const APP_HOST = 'app.market.test'
const API_HOST_POLICY = "default-src 'none'; sandbox; frame-ancestors 'none'"
const SCRIPT_PAGE = '<!doctype html><script>document.title = "ran"</script>'

function scriptUpstream(name) {
  return createServer((req, res) => {
    req.resume()
    // A reset connection makes the proxy answer with its own error.
    if (req.url.endsWith('/fail')) return req.socket.destroy()
    res.writeHead(req.url.endsWith('/missing') ? 404 : 200, {
      'content-type': 'text/html',
      'content-security-policy': "script-src 'unsafe-inline' *",
      'content-security-policy-report-only': "default-src 'none'",
      'x-content-type-options': 'none',
      'x-upstream': name,
    })
    res.end(SCRIPT_PAGE)
  })
}

const backend = scriptUpstream('backend')
const mint = scriptUpstream('mint')
let frontend
after(async () => {
  frontend?.closeAllConnections()
  for (const upstream of [backend, mint]) upstream.closeAllConnections()
  await Promise.all(
    [frontend, backend, mint]
      .filter(Boolean)
      .map((server) => new Promise((resolve) => server.close(resolve))),
  )
})
for (const upstream of [backend, mint]) {
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening', { signal: AbortSignal.timeout(deadline) })
}
;({ frontend } = await startFrontendServer({
  BACKEND_URL: `http://127.0.0.1:${backend.address().port}`,
  MINT_URL: `http://127.0.0.1:${mint.address().port}`,
  API_HOST_NAMES: API_HOST,
  OLD_HOST_TARGET_ORIGIN: 'https://beta.market.test',
}))

// fetch() does not send a chosen Host header. A user agent sends the host of the URL.
function send(path, host) {
  return new Promise((resolve, reject) => {
    const outgoing = request(
      {
        host: '127.0.0.1',
        port: frontend.address().port,
        path,
        headers: { host, accept: 'text/html' },
        signal: AbortSignal.timeout(deadline),
      },
      (response) => {
        let body = ''
        response.setEncoding('utf8')
        response.on('data', (chunk) => (body += chunk))
        response.on('end', () =>
          resolve({ status: response.statusCode, headers: response.headers, body }),
        )
      },
    )
    outgoing.on('error', reject)
    outgoing.end()
  })
}

test('every API host response has the policy that permits no script', async () => {
  for (const [path, status, upstream] of [
    ['/api/x', 200, 'backend'],
    ['/hubs/x', 200, 'backend'],
    ['/v1/x', 200, 'mint'],
    ['/api/missing', 404, 'backend'],
    ['/v1/missing', 404, 'mint'],
    ['/api/fail', 502, undefined],
    ['/v1/fail', 502, undefined],
  ]) {
    const response = await send(path, API_HOST)
    assert.equal(response.status, status, path)
    // The proxied responses arrive with the upstream body.
    assert.equal(response.headers['x-upstream'], upstream, path)
    assert.equal(response.headers['content-security-policy'], API_HOST_POLICY, path)
    assert.equal(response.headers['content-security-policy-report-only'], undefined, path)
    assert.equal(response.headers['x-content-type-options'], 'nosniff', path)
  }
})

test('the app host keeps the app policy', async () => {
  const document = await send('/markets/some-market', APP_HOST)
  assert.equal(document.status, 200)
  assert.equal(document.headers['content-security-policy'], CONTENT_SECURITY_POLICY)
  // The API host rule does not change a proxied response of the app host.
  const proxied = await send('/api/x', APP_HOST)
  assert.equal(proxied.headers['x-upstream'], 'backend')
  assert.notEqual(proxied.headers['content-security-policy'], API_HOST_POLICY)
})
