import type { LookupAddress } from 'node:dns'
import { lookup } from 'node:dns/promises'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP, type LookupFunction } from 'node:net'
import { Readable } from 'node:stream'
import type {
  ResolveTokenImportKeysets,
  TokenImportKeysetRequest,
} from '@bitcaster-market/client-sdk/tokenImportValidation'
import {
  assertTokenImportResolverRequestLive,
  readBoundedTokenImportJsonResponse,
  selectPagedTokenImportKeysetCandidates,
} from '@bitcaster-market/client-sdk/tokenImportValidation'

const TOKEN_IMPORT_KEYSET_RESPONSE_BYTES_MAX = 1_048_576

interface DaemonTokenImportResolverOptions {
  allowInsecureLoopbackHttp: boolean
  lookupHost?: (hostname: string) => Promise<readonly { address: string }[]>
}

export function createDaemonTokenImportKeysetResolver(
  options: DaemonTokenImportResolverOptions,
): ResolveTokenImportKeysets {
  return async (request) => {
    assertTokenImportResolverRequestLive(request)
    return selectPagedTokenImportKeysetCandidates({
      request,
      regularResponse: fetchKeysets(
        mintEndpoint(request.canonicalMintUrl, 'keysets'),
        request,
        options,
      ),
      fetchConditionalPage: ({ limit, cursor }) => {
        const conditionalUrl = mintEndpoint(request.canonicalMintUrl, 'conditional_keysets')
        conditionalUrl.searchParams.set('limit', String(limit))
        if (cursor !== undefined) conditionalUrl.searchParams.set('cursor', cursor)
        return fetchKeysets(conditionalUrl, request, options)
      },
    })
  }
}

function mintEndpoint(mintUrl: string, endpoint: string): URL {
  return new URL(`${mintUrl.replace(/\/+$/, '')}/v1/${endpoint}`)
}

async function fetchKeysets(
  url: URL,
  request: TokenImportKeysetRequest,
  options: DaemonTokenImportResolverOptions,
): Promise<unknown> {
  const addresses = await admitDestination(url, options)
  const response = await requestPinned(url, addresses, request.signal)
  const status = response.statusCode ?? 0
  // The request does not follow a redirect, so a redirect is refused here.
  if (status < 200 || status > 299) {
    response.destroy()
    throw new Error(`Mint keyset lookup failed with HTTP ${status}`)
  }
  return readBoundedTokenImportJsonResponse(
    {
      body: Readable.toWeb(response) as ReadableStream<Uint8Array>,
      headers: { get: (name) => response.headers[name.toLowerCase()]?.toString() ?? null },
    },
    TOKEN_IMPORT_KEYSET_RESPONSE_BYTES_MAX,
  )
}

async function admitDestination(
  url: URL,
  { allowInsecureLoopbackHttp, lookupHost }: DaemonTokenImportResolverOptions,
): Promise<LookupAddress[]> {
  // A URL keeps the brackets of an IPv6 literal host; a lookup needs the bare address.
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1')
  const addresses = lookupHost
    ? await lookupHost(host)
    : await lookup(host, { all: true, verbatim: true })
  if (addresses.length === 0) throw new Error('Mint keyset lookup DNS returned no addresses')
  return addresses.map(({ address }) => {
    const kind = classifyAddress(address)
    if (kind !== 'public' && !(allowInsecureLoopbackHttp && kind === 'loopback')) {
      throw new Error('Mint keyset lookup resolved to a private address')
    }
    return { address, family: isIP(address) }
  })
}

/**
 * Connects only to the admitted addresses. Without the pinned lookup, a DNS
 * rebinding answer at connect time can give a private address. TLS still
 * sends and verifies the host name of the URL.
 */
function requestPinned(
  url: URL,
  addresses: readonly LookupAddress[],
  signal: AbortSignal,
): Promise<IncomingMessage> {
  const pinnedLookup: LookupFunction = (_hostname, lookupOptions, callback) => {
    if (lookupOptions.all) callback(null, [...addresses])
    else callback(null, addresses[0]!.address, addresses[0]!.family)
  }
  return new Promise((resolve, reject) => {
    const outgoing = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
      url,
      {
        // A pooled socket can come from a connection that this admission did not check.
        agent: false,
        // This transport does not decompress, so it asks for an uncompressed body.
        headers: { Accept: 'application/json', 'Accept-Encoding': 'identity' },
        lookup: pinnedLookup,
        signal,
      },
      resolve,
    )
    outgoing.on('error', reject)
    outgoing.end()
  })
}

type AddressKind = 'public' | 'loopback' | 'private'

// Ranges from the IANA IPv4 and IPv6 special-purpose address registries.
const IPV4_LOOPBACK = blockList('ipv4', [['127.0.0.0', 8]])
const IPV4_NOT_GLOBAL = blockList('ipv4', [
  ['0.0.0.0', 8], // this network, with the unspecified address
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // shared address space (CGNAT)
  ['169.254.0.0', 16], // link-local
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // deprecated 6to4 relay anycast
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, with the limited broadcast address
])
// Only global unicast is public: this refuses ULA, link-local, multicast and other space.
const IPV6_GLOBAL_UNICAST = blockList('ipv6', [['2000::', 3]])
const IPV6_NOT_GLOBAL = blockList('ipv6', [
  ['2001::', 23], // IETF protocol assignments, with benchmarking
  ['2001:db8::', 32], // documentation
  ['3fff::', 20], // documentation
])

function blockList(type: 'ipv4' | 'ipv6', subnets: readonly (readonly [string, number])[]) {
  const list = new BlockList()
  for (const [network, prefix] of subnets) list.addSubnet(network, prefix, type)
  return list
}

function classifyAddress(address: string): AddressKind {
  const version = isIP(address)
  return version === 4 ? classifyIpv4(address) : version === 6 ? classifyIpv6(address) : 'private'
}

function classifyIpv4(address: string): AddressKind {
  if (IPV4_LOOPBACK.check(address, 'ipv4')) return 'loopback'
  return IPV4_NOT_GLOBAL.check(address, 'ipv4') ? 'private' : 'public'
}

function classifyIpv6(address: string): AddressKind {
  const words = ipv6Words(address)
  if (words === null) return 'private'
  if (words.every((word, index) => word === (index === 7 ? 1 : 0))) return 'loopback'
  const carried = carriedIpv4(words)
  if (carried !== null) {
    return carried.every((carriedAddress) => classifyIpv4(carriedAddress) === 'public')
      ? 'public'
      : 'private'
  }
  if (!IPV6_GLOBAL_UNICAST.check(address, 'ipv6')) return 'private'
  return IPV6_NOT_GLOBAL.check(address, 'ipv6') ? 'private' : 'public'
}

/** The IPv4 addresses in an IPv6 address that carries IPv4. */
function carriedIpv4(words: readonly number[]): string[] | null {
  const last = [ipv4(words[6]!, words[7]!)]
  if (hasPrefix(words, [0, 0, 0, 0, 0, 0xffff])) return last // IPv4-mapped
  if (hasPrefix(words, [0, 0, 0, 0, 0, 0])) return last // IPv4-compatible, with ::
  if (hasPrefix(words, [0x64, 0xff9b, 0, 0, 0, 0])) return last // NAT64 well-known prefix
  if (words[0] === 0x2002) return [ipv4(words[1]!, words[2]!)] // 6to4
  // Teredo holds the server address and the inverted client address.
  if (hasPrefix(words, [0x2001, 0])) {
    return [ipv4(words[2]!, words[3]!), ipv4(~words[6]! & 0xffff, ~words[7]! & 0xffff)]
  }
  return null
}

/** The eight 16-bit words of an IPv6 address, or null for a zone ID, which a URL refuses. */
function ipv6Words(address: string): number[] | null {
  const canonical = URL.parse(`http://[${address}]/`)?.hostname.slice(1, -1)
  if (canonical === undefined) return null
  const [left = [], right] = canonical.split('::').map((half) => (half ? half.split(':') : []))
  const zeros = right === undefined ? [] : Array<string>(8 - left.length - right.length).fill('0')
  return [...left, ...zeros, ...(right ?? [])].map((word) => Number.parseInt(word, 16))
}

function hasPrefix(words: readonly number[], prefix: readonly number[]): boolean {
  return prefix.every((word, index) => words[index] === word)
}

function ipv4(high: number, low: number): string {
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`
}
