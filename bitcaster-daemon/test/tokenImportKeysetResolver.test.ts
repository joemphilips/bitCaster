import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import type { LookupAddress } from 'node:dns'
import { EventEmitter } from 'node:events'
import * as http from 'node:http'
import * as https from 'node:https'
import { Readable } from 'node:stream'
import { beforeEach, mock, test } from 'node:test'
import type { TokenImportKeysetRequest } from '@bitcaster-market/client-sdk/tokenImportValidation'

const REGULAR_ID = '0011223344556677'
const CONDITIONAL_ID = '00ffeeddccbbaa99'
const PUBLIC_ADDRESS = '93.184.215.14'
const PRIVATE_ADDRESS = '10.0.0.5'

// No test opens a socket or sends a DNS query. `systemResolver` answers each
// connect-time query; `connectedTo` holds each address that a connection can reach.
let mint: (url: string) => Promise<Response>
let systemResolver: (hostname: string) => string[]
let connectedTo: string[]

beforeEach(() => {
  mint = async () => Response.json({ next_cursor: null, keysets: [] })
  systemResolver = () => []
  connectedTo = []
})

// Global fetch queries the system resolver again when it connects.
globalThis.fetch = async (input) => {
  connectedTo.push(...systemResolver(new URL(String(input)).hostname))
  return mint(String(input))
}

// The node HTTP stack gives the host name to `lookup` with `all: true`, and
// connects only to the returned addresses.
function fakeRequest(
  url: URL,
  options: http.RequestOptions,
  onResponse: (response: http.IncomingMessage) => void,
): http.ClientRequest {
  const connect = async (addresses: readonly string[]) => {
    connectedTo.push(...addresses)
    const response = await mint(url.href)
    const body = response.body === null ? Readable.from([]) : Readable.fromWeb(response.body)
    const headers = Object.fromEntries(response.headers)
    onResponse(Object.assign(body, { statusCode: response.status, headers }) as never)
  }
  const fail = (error: unknown) => outgoing.emit('error', error)
  const outgoing = Object.assign(new EventEmitter(), {
    end: () => {
      if (options.lookup === undefined) return connect(systemResolver(url.hostname)).catch(fail)
      options.lookup(url.hostname, { all: true }, (error, addresses) => {
        if (error) fail(error)
        else connect((addresses as LookupAddress[]).map(({ address }) => address)).catch(fail)
      })
    },
  })
  return outgoing as unknown as http.ClientRequest
}

mock.module('node:http', { namedExports: { ...http, request: fakeRequest } })
mock.module('node:https', { namedExports: { ...https, request: fakeRequest } })
// Import the resolver after the mocks, so that it uses them.
const { createDaemonTokenImportKeysetResolver } =
  await import('../src/tokenImportKeysetResolver.ts')

test('daemon resolver uses bounded shared parsing', async () => {
  const calls: string[] = []
  mint = async (input) => {
    calls.push(input)
    const conditional = String(input).includes('conditional_keysets')
    return new Response(
      JSON.stringify({
        next_cursor: null,
        keysets: [
          {
            id: conditional ? CONDITIONAL_ID : REGULAR_ID,
            unit: conditional ? 'msat' : 'sat',
            active: false,
            ...(conditional ? { registered_at: 0 } : {}),
          },
        ],
      }),
    )
  }
  const resolver = createDaemonTokenImportKeysetResolver({
    allowInsecureLoopbackHttp: true,
    lookupHost: async () => [{ address: '127.0.0.1' }],
  })

  const result = await resolver(request())

  assert.deepEqual(result.regularKeysets, [{ keysetId: REGULAR_ID, unit: 'sat', active: false }])
  assert.deepEqual(result.conditionalKeysets, [
    { keysetId: CONDITIONAL_ID, unit: 'msat', active: false },
  ])
  assert.equal(calls.length, 2)
})

test('daemon resolver rejects oversized responses before body allocation', async () => {
  mint = async () => new Response(null, { headers: { 'Content-Length': String(1_048_577) } })
  const resolver = createDaemonTokenImportKeysetResolver({
    allowInsecureLoopbackHttp: true,
    lookupHost: async () => [{ address: '127.0.0.1' }],
  })

  await assert.rejects(resolver(request()), /response byte limit exceeded/)
})

test('daemon resolver finds a conditional keyset on the next cursor page', async () => {
  const prefix = '01d8a2e36a064e11'
  const fullId = `${prefix}${'ab'.repeat(25)}`
  const firstPage = Array.from({ length: 100 }, (_, index) => ({
    id: `01${(index + 1).toString(16).padStart(64, '0')}`,
    unit: 'sat',
    active: true,
    registered_at: index,
  }))
  const conditionalUrls: URL[] = []
  const checkedHosts: string[] = []
  mint = async (input) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/keysets')) return new Response(JSON.stringify({ keysets: [] }))
    conditionalUrls.push(url)
    if (url.searchParams.has('cursor')) {
      return new Response(
        JSON.stringify({
          next_cursor: null,
          keysets: [
            firstPage.at(-1),
            { id: fullId, unit: 'sat', active: true, registered_at: 100 },
          ],
        }),
      )
    }
    return new Response(JSON.stringify({ keysets: firstPage, next_cursor: 'opaque+?/=' }))
  }
  const resolver = createDaemonTokenImportKeysetResolver({
    allowInsecureLoopbackHttp: true,
    lookupHost: async (hostname) => {
      checkedHosts.push(hostname)
      return [{ address: '127.0.0.1' }]
    },
  })

  const result = await resolver(request([prefix], 512))

  assert.deepEqual(result.conditionalKeysets, [{ keysetId: fullId, unit: 'sat', active: true }])
  assert.deepEqual(
    conditionalUrls.map((url) => url.searchParams.get('limit')),
    ['100', '100'],
  )
  assert.deepEqual(
    conditionalUrls.map((url) => url.searchParams.get('cursor')),
    [null, 'opaque+?/='],
  )
  assert.equal(checkedHosts.length, 3)
})

test('daemon resolver consumes all real producer pages and applies destination policy on each request', async () => {
  const fixture = JSON.parse(
    readFileSync(
      new URL(
        '../../bitcaster-client-sdk/test/fixtures/ctf-pagination-real-registration-sqlite.json',
        import.meta.url,
      ),
      'utf8',
    ),
  )
  const target = fixture.keysets_pages[2].keysets[1]
  let destinationChecks = 0
  let pages = 0
  mint = async (input) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/keysets')) return Response.json({ keysets: [] })
    assert.equal(url.searchParams.has('active'), false)
    const cursor = url.searchParams.get('cursor')
    const index =
      cursor === null
        ? 0
        : fixture.keysets_pages.findIndex(
            (_page: unknown, index: number) =>
              index > 0 && fixture.keysets_pages[index - 1].next_cursor === cursor,
          )
    assert.ok(index >= 0, 'daemon must preserve the producer cursor')
    assert.deepEqual(
      Object.fromEntries(url.searchParams),
      Object.fromEntries(new URL(fixture.keysets_queries[index], url.origin).searchParams),
    )
    pages++
    return Response.json(fixture.keysets_pages[index])
  }
  const resolver = createDaemonTokenImportKeysetResolver({
    allowInsecureLoopbackHttp: true,
    lookupHost: async () => {
      destinationChecks++
      return [{ address: '127.0.0.1' }]
    },
  })
  const result = await resolver(request([target.id]))
  assert.equal(result.conditionalKeysets.length, 1)
  assert.equal(result.conditionalKeysets[0]?.keysetId, target.id)
  assert.equal(pages, 3)
  assert.equal(destinationChecks, 4)
})

/** Admission and every connect-time query get the same answer. */
function resolverFor(addresses: readonly string[], allowInsecureLoopbackHttp = false) {
  systemResolver = () => [...addresses]
  return createDaemonTokenImportKeysetResolver({
    allowInsecureLoopbackHttp,
    lookupHost: async () => addresses.map((address) => ({ address })),
  })
}

test('daemon resolver refuses a redirect response', async () => {
  mint = async () => new Response(null, { status: 302, headers: { Location: 'https://a.test/' } })

  await assert.rejects(resolverFor([PUBLIC_ADDRESS])(publicMintRequest()), /HTTP 302/)
})

test('daemon resolver connects only to the address that admission checked', async () => {
  // DNS rebinding: admission gets a public address, and a later query gets a private address.
  const resolver = resolverFor([PUBLIC_ADDRESS])
  systemResolver = () => [PRIVATE_ADDRESS]

  await resolver(publicMintRequest())

  assert.deepEqual(connectedTo, [PUBLIC_ADDRESS, PUBLIC_ADDRESS])
})

test('daemon resolver imports from an ordinary public mint over IPv4 and IPv6', async () => {
  const ipv6 = '2606:2800:21f:cb07:6820:80da:af6b:8b2c'
  mint = async (url) =>
    Response.json({
      next_cursor: null,
      keysets: url.includes('conditional') ? [] : [{ id: REGULAR_ID, unit: 'sat', active: true }],
    })

  const result = await resolverFor([PUBLIC_ADDRESS, ipv6])(publicMintRequest())

  assert.deepEqual(result.regularKeysets, [{ keysetId: REGULAR_ID, unit: 'sat', active: true }])
  assert.deepEqual(connectedTo, [PUBLIC_ADDRESS, ipv6, PUBLIC_ADDRESS, ipv6])
})

// Each row is a range from the IANA IPv4 and IPv6 special-purpose registries.
const REFUSED_ADDRESSES = [
  ['IPv4 this network 0.0.0.0/8', '0.1.2.3'],
  ['IPv4 unspecified', '0.0.0.0'],
  ['IPv4 private 10.0.0.0/8', '10.255.255.254'],
  ['IPv4 CGNAT 100.64.0.0/10', '100.127.255.254'],
  ['IPv4 loopback 127.0.0.0/8', '127.0.0.2'],
  ['IPv4 link-local 169.254.0.0/16', '169.254.169.254'],
  ['IPv4 private 172.16.0.0/12', '172.31.255.254'],
  ['IPv4 IETF protocol assignments 192.0.0.0/24', '192.0.0.8'],
  ['IPv4 documentation 192.0.2.0/24', '192.0.2.1'],
  ['IPv4 6to4 relay anycast 192.88.99.0/24', '192.88.99.1'],
  ['IPv4 private 192.168.0.0/16', '192.168.1.1'],
  ['IPv4 benchmarking 198.18.0.0/15', '198.19.255.254'],
  ['IPv4 documentation 198.51.100.0/24', '198.51.100.7'],
  ['IPv4 documentation 203.0.113.0/24', '203.0.113.9'],
  ['IPv4 multicast 224.0.0.0/4', '239.255.255.250'],
  ['IPv4 reserved 240.0.0.0/4', '240.0.0.1'],
  ['IPv4 limited broadcast', '255.255.255.255'],
  ['IPv6 unspecified', '::'],
  ['IPv6 loopback', '::1'],
  ['IPv4-mapped IPv6 with a private IPv4', '::ffff:192.168.0.1'],
  ['IPv4-mapped IPv6 in hexadecimal with a private IPv4', '::ffff:a00:5'],
  ['IPv4-mapped IPv6 with a loopback IPv4', '::ffff:127.0.0.1'],
  ['IPv4-compatible IPv6 with a private IPv4', '::10.0.0.5'],
  ['NAT64 well-known prefix with a private IPv4', '64:ff9b::10.0.0.5'],
  ['NAT64 well-known prefix with a CGNAT IPv4', '64:ff9b::6440:1'],
  ['NAT64 local-use prefix 64:ff9b:1::/48', '64:ff9b:1::808:808'],
  ['IPv6 discard-only 100::/64', '100::1'],
  ['IPv6 IETF protocol assignments 2001::/23', '2001:1::3'],
  ['IPv6 benchmarking 2001:2::/48', '2001:2::1'],
  ['IPv6 documentation 2001:db8::/32', '2001:db8::1'],
  ['IPv6 documentation 3fff::/20', '3fff:fff::1'],
  ['6to4 with a private IPv4', '2002:c0a8:101::1'],
  // Teredo holds the inverted client IPv4: f5ff:fffa is 10.0.0.5.
  ['Teredo with a private client IPv4', '2001:0:808:808::f5ff:fffa'],
  ['Teredo with a private server IPv4', '2001:0:a00:5::f7f7:f7f7'],
  ['IPv6 unique-local fc00::/7', 'fdff:ffff::1'],
  ['IPv6 link-local fe80::/10', 'febf::1'],
  ['IPv6 deprecated site-local fec0::/10', 'fec0::1'],
  ['IPv6 multicast ff00::/8', 'ff02::1'],
  ['IPv6 outside global unicast 2000::/3', '4000::1'],
]

for (const [range, address] of REFUSED_ADDRESSES) {
  test(`daemon resolver refuses ${range} (${address})`, async () => {
    await assert.rejects(resolverFor([address!])(publicMintRequest()), /private address/)
  })
}

test('daemon resolver looks up a bracketed IPv6 mint host without its brackets', async () => {
  const ipv6 = '2606:2800:21f:cb07:6820:80da:af6b:8b2c'
  const asked: string[] = []
  const resolver = createDaemonTokenImportKeysetResolver({
    allowInsecureLoopbackHttp: false,
    lookupHost: async (hostname) => {
      asked.push(hostname)
      return [{ address: ipv6 }]
    },
  })

  await resolver({ ...request(), canonicalMintUrl: `https://[${ipv6}]` })

  assert.deepEqual([...new Set(asked)], [ipv6])
})

test('daemon resolver refuses a name when any of its addresses is private', async () => {
  const resolver = resolverFor([PUBLIC_ADDRESS, PRIVATE_ADDRESS])
  await assert.rejects(resolver(publicMintRequest()), /private address/)
})

const ADMITTED_ADDRESSES = [
  ['IPv4 below CGNAT', '100.63.255.255'],
  ['IPv4 above CGNAT', '100.128.0.1'],
  ['IPv4 below 172.16.0.0/12', '172.15.255.254'],
  ['IPv4 above 172.16.0.0/12', '172.32.0.1'],
  ['IPv4 below benchmarking', '198.17.255.254'],
  ['IPv4 above benchmarking', '198.20.0.1'],
  ['IPv4 below multicast', '223.255.255.254'],
  ['IPv6 above 2001::/23', '2001:200::1'],
  ['IPv4-mapped IPv6 with a public IPv4', '::ffff:8.8.8.8'],
  ['NAT64 well-known prefix with a public IPv4', '64:ff9b::808:808'],
  ['6to4 with a public IPv4', '2002:808:808::1'],
  ['Teredo with a public server and client IPv4', '2001:0:808:808::f7f7:f7f7'],
]

for (const [range, address] of ADMITTED_ADDRESSES) {
  test(`daemon resolver admits ${range} (${address})`, async () => {
    await resolverFor([address!])(publicMintRequest())

    assert.deepEqual(connectedTo, [address, address])
  })
}

test('loopback development permission admits loopback addresses only', async () => {
  await resolverFor(['::1'], true)(request())
  assert.deepEqual(connectedTo, ['::1', '::1'])
  await assert.rejects(resolverFor([PRIVATE_ADDRESS], true)(request()), /private address/)
})

function publicMintRequest(): TokenImportKeysetRequest {
  return { ...request(), canonicalMintUrl: 'https://mint.example' }
}

function request(
  encodedKeysetIds: readonly string[] = [REGULAR_ID, CONDITIONAL_ID],
  maxCandidates = 8,
): TokenImportKeysetRequest {
  return {
    canonicalMintUrl: 'http://localhost:8085',
    encodedKeysetIds,
    signal: new AbortController().signal,
    deadlineMs: Date.now() + 10_000,
    maxCandidates,
  }
}
