import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { connect } from 'node:net'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { CONTENT_SECURITY_POLICY } from '../content-security-policy.js'
import { deadline, startFrontendServer } from './frontend-server.mjs'

const OLD_HOST = 'old.market.test'
const APP_HOST = 'app.market.test'
const API_HOST = 'api.market.test'
const TARGET = 'https://beta.market.test'
const WORKER = await readFile(new URL('../retirement-sw.js', import.meta.url), 'utf8')

// The backend and the mint record each request that reaches them.
const upstreamPaths = []
const upstream = createServer((req, res) => {
  upstreamPaths.push(req.url)
  req.resume()
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end('{}')
})
let frontend
after(async () => {
  frontend?.closeAllConnections()
  upstream.closeAllConnections()
  await Promise.all([
    frontend ? new Promise((resolve) => frontend.close(resolve)) : undefined,
    new Promise((resolve) => upstream.close(resolve)),
  ])
})
upstream.listen(0, '127.0.0.1')
await once(upstream, 'listening', { signal: AbortSignal.timeout(deadline) })
const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`
;({ frontend } = await startFrontendServer({
  BACKEND_URL: upstreamUrl,
  MINT_URL: upstreamUrl,
  // The operator value can have other case, spaces and an empty element.
  OLD_HOST_NAMES: ` OLD.market.test, ,other-old.market.test `,
  API_HOST_NAMES: 'API.market.test',
  OLD_HOST_TARGET_ORIGIN: TARGET,
}))

// fetch() does not send a chosen Host header. A user agent sends the host of the URL.
function send(path, host, method = 'GET', body = undefined) {
  return new Promise((resolve, reject) => {
    const outgoing = request(
      {
        host: '127.0.0.1',
        port: frontend.address().port,
        method,
        path,
        headers: { host, ...(body ? { 'content-type': 'application/json' } : {}) },
        signal: AbortSignal.timeout(deadline),
      },
      (response) => {
        let text = ''
        response.setEncoding('utf8')
        response.on('data', (chunk) => (text += chunk))
        response.on('end', () =>
          resolve({ status: response.statusCode, headers: response.headers, body: text }),
        )
      },
    )
    outgoing.on('error', reject)
    outgoing.end(body)
  })
}

// Sends a request line as it is. http.request() refuses some request targets.
async function sendRaw(target, host) {
  const socket = connect(frontend.address().port, '127.0.0.1')
  await once(socket, 'connect', { signal: AbortSignal.timeout(deadline) })
  socket.write(`GET ${target} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`)
  let received = ''
  socket.on('data', (chunk) => (received += chunk))
  await once(socket, 'close', { signal: AbortSignal.timeout(deadline) })
  return received
}

function assertRedirect(response, location, label) {
  assert.equal(response.status, 307, label)
  assert.equal(response.headers.location, location, label)
  assert.equal(response.headers['cache-control'], 'no-store', label)
  assert.equal(response.body, '', label)
}

test('an old host answers every path with a 307 to the same path and query on the target', async () => {
  // A fully qualified host name can end with one dot.
  for (const host of [
    OLD_HOST,
    `${OLD_HOST.toUpperCase()}:443`,
    `${OLD_HOST}.`,
    `${OLD_HOST}.:443`,
    'other-old.market.test',
  ]) {
    for (const path of [
      '/',
      '/index.html',
      '/markets/some-market?tab=trade&q=a%20b',
      '/portfolio',
      '/deployment-identity',
      '/server.js',
      '/sw.js/other',
      '/api/v1/markets/query?limit=5',
      '/hubs/market/negotiate',
      '/v1/info',
    ])
      assertRedirect(await send(path, host), `${TARGET}${path}`, `${host}${path}`)
  }
})

test('an old host keeps the method and forwards nothing to the backend or the mint', async () => {
  upstreamPaths.length = 0
  const quote = JSON.stringify({ amount: 1000, unit: 'msat' })
  assertRedirect(
    await send('/v1/mint/quote/bolt11', OLD_HOST, 'POST', quote),
    `${TARGET}/v1/mint/quote/bolt11`,
    'POST /v1',
  )
  for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS', 'HEAD'])
    for (const path of ['/api/v1/orders', '/markets', '/sw.js'].filter(
      (path) => method !== 'HEAD' || path !== '/sw.js',
    ))
      assertRedirect(await send(path, OLD_HOST, method), `${TARGET}${path}`, `${method} ${path}`)
  assert.deepEqual(upstreamPaths, [])
  // The app host keeps its proxy.
  assert.equal((await send('/v1/info', APP_HOST)).status, 200)
  assert.deepEqual(upstreamPaths, ['/v1/info'])
})

test('the location of an old host always starts with the target origin', async () => {
  for (const path of [
    '//evil.example/x',
    '/\\evil.example/x',
    '//evil.example',
    '/@evil.example',
  ]) {
    const { headers } = await send(path, OLD_HOST)
    assert.ok(headers.location.startsWith(`${TARGET}/`), `${path}: ${headers.location}`)
    assert.equal(new URL(headers.location).origin, TARGET, path)
  }
  // A request target in absolute form names another host. The answer goes to the target root.
  for (const target of ['http://evil.example/x', 'https://evil.example', '*']) {
    const answer = await sendRaw(target, OLD_HOST)
    assert.match(answer, /^HTTP\/1\.1 307 /, target)
    assert.match(answer, new RegExp(`\r\nLocation: ${TARGET}/\r\n`, 'i'), target)
  }
})

test('the /sw.js of an old host is the retirement worker', async () => {
  for (const host of [OLD_HOST, API_HOST]) {
    for (const path of ['/sw.js', '/sw.js?v=2']) {
      const worker = await send(path, host)
      assert.equal(worker.status, 200, `${host}${path}`)
      assert.match(worker.headers['content-type'], /^(text|application)\/javascript/)
      assert.equal(worker.headers['cache-control'], 'no-store')
      assert.equal(worker.body, WORKER)
    }
  }
  // The app host does not serve the retirement worker.
  assert.notEqual((await send('/sw.js', APP_HOST)).body, WORKER)
  assert.equal((await send('/retirement-sw.js', APP_HOST)).status, 404)
})

test('an old host refuses a WebSocket upgrade', async () => {
  // An app request through the hub proxy makes the proxy library listen for upgrades itself.
  assert.equal((await send('/markets', APP_HOST)).status, 200)
  upstreamPaths.length = 0
  const socket = connect(frontend.address().port, '127.0.0.1')
  await once(socket, 'connect', { signal: AbortSignal.timeout(deadline) })
  // The sample key of RFC 6455, section 1.3.
  const key = Buffer.from('the sample nonce').toString('base64')
  socket.write(
    `GET /hubs/market HTTP/1.1\r\nHost: ${OLD_HOST}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
      `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${key}\r\n\r\n`,
  )
  let received = ''
  socket.on('data', (chunk) => (received += chunk))
  await once(socket, 'close', { signal: AbortSignal.timeout(deadline) })
  assert.equal(received, '')
  // An HTTP request after the upgrade reaches the backend first if the upgrade reached it.
  assert.equal((await send('/api/v1/after-upgrade', APP_HOST)).status, 200)
  assert.deepEqual(upstreamPaths, ['/api/v1/after-upgrade'])
})

test('the API host serves the API, and redirects every other path to the target', async () => {
  upstreamPaths.length = 0
  // A path with a dot segment under /api or /v1 also reaches its upstream, not the app document.
  const apiPaths = [
    '/api/v1/markets/query',
    '/hubs/market/negotiate',
    '/v1/info',
    '/api/.x',
    '/v1/.well-known/x',
  ]
  for (const path of apiPaths) {
    const response = await send(path, API_HOST)
    assert.equal(response.status, 200, path)
    assert.equal(response.body, '{}', path)
  }
  assert.deepEqual(upstreamPaths, apiPaths)
  for (const host of [API_HOST, `${API_HOST}.`])
    for (const path of ['/', '/index.html', '/markets/some-market?x=1', '/apix', '//evil.example'])
      assertRedirect(await send(path, host), `${TARGET}${path}`, `${host}${path}`)
  assert.equal(upstreamPaths.length, apiPaths.length)
})

test('the app host keeps the app document and its policy', async () => {
  const document = await send('/markets/some-market', APP_HOST)
  assert.equal(document.status, 200)
  assert.match(document.body, /"\/src\/main\.tsx"/)
  assert.equal(document.headers['content-security-policy'], CONTENT_SECURITY_POLICY)
})

test('the server does not start with an old host but without a valid target origin', async () => {
  const server = fileURLToPath(new URL('../server.js', import.meta.url))
  for (const [hosts, target] of [
    [{ OLD_HOST_NAMES: OLD_HOST }, undefined],
    [{ API_HOST_NAMES: API_HOST }, ''],
    [{ OLD_HOST_NAMES: OLD_HOST }, `${TARGET}/`],
    [{ OLD_HOST_NAMES: OLD_HOST }, `${TARGET}/path`],
    [{ OLD_HOST_NAMES: OLD_HOST }, 'https://Beta.market.test'],
    [{ OLD_HOST_NAMES: OLD_HOST }, 'ftp://beta.market.test'],
    [{ OLD_HOST_NAMES: OLD_HOST }, 'javascript:alert(1)'],
    // The target must not be an old host: that answer would redirect to itself.
    [{ OLD_HOST_NAMES: OLD_HOST }, `https://${OLD_HOST}`],
    [{ OLD_HOST_NAMES: OLD_HOST, API_HOST_NAMES: API_HOST }, `https://${API_HOST}`],
  ]) {
    const env = { ...process.env, PORT: '0', ...hosts }
    delete env.OLD_HOST_TARGET_ORIGIN
    if (target !== undefined) env.OLD_HOST_TARGET_ORIGIN = target
    if (!hosts.API_HOST_NAMES) delete env.API_HOST_NAMES
    if (!hosts.OLD_HOST_NAMES) delete env.OLD_HOST_NAMES
    const child = spawn(process.execPath, [server], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout.on('data', (chunk) => (output += chunk))
    child.stderr.on('data', (chunk) => (output += chunk))
    const exit = once(child, 'exit', { signal: AbortSignal.timeout(deadline) })
    let code
    try {
      ;[code] = await exit
    } finally {
      child.kill()
    }
    assert.notEqual(code, 0, `${target}: ${output}`)
    assert.match(output, /OLD_HOST_TARGET_ORIGIN/, String(target))
    assert.doesNotMatch(output, /Listening on port/, String(target))
  }
})
