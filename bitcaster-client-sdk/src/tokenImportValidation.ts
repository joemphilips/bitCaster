import { isLegacyCashuKeysetId } from './cashuProofAdmission.ts'
import { readCtfListingCursor } from './ctfListing.ts'
import { getDecodedToken, getDecodedTokenBinary, type Token } from '@cashu/cashu-ts'
import {
  readAllocationBoundedJsonResponse,
  type AllocationBoundedJsonResponse,
} from './boundedJsonResponse.ts'

/**
 * The browser already applies a 100 KiB paste limit. At that size, 512 proofs
 * is a conservative upper bound for ordinary encoded Cashu proofs. The
 * remaining limits independently bound mint fan-out, requested keysets,
 * prefix-collision candidates, and resolver time. Native clients may opt into
 * larger limits, but must choose every bound before network or persistence.
 */
export const DEFAULT_TOKEN_IMPORT_BOUNDS: Readonly<TokenImportBounds> = Object.freeze({
  maxEncodedBytes: 100 * 1_024,
  maxProofs: 512,
  maxMints: 8,
  maxKeysets: 128,
  maxResolverCandidates: 256,
  resolverTimeoutMs: 10_000,
})

export type TokenImportUnit = 'sat' | 'msat'
export type TokenImportKeysetSource = 'regular' | 'conditional'
export type TokenImportKeysetActivity = 'active' | 'inactive'

/**
 * Each context binds both the exact unit and admissible keyset source.
 * `ctf-collateral-msat` is the explicit opt-in for regular msat collateral.
 */
export type TokenImportContext = 'ordinary-sat' | 'ctf-position-msat' | 'ctf-collateral-msat'

export interface TokenImportBounds {
  maxEncodedBytes: number
  maxProofs: number
  maxMints: number
  maxKeysets: number
  maxResolverCandidates: number
  resolverTimeoutMs: number
}

export interface TokenImportKeysetMetadata {
  /** Full canonical keyset ID, or the exact legacy/v0 ID. */
  keysetId: string
  unit: unknown
  active: unknown
  /** Present only for conditional keysets. */
  conditionId?: unknown
  /** Present only for conditional keysets. */
  outcomeCollection?: unknown
  /** Present only for conditional keysets. */
  outcomeCollectionId?: unknown
  inputFeePpk?: unknown
  finalExpiry?: unknown
}

export interface TokenImportKeysetLookup {
  canonicalMintUrl?: string
  freshness: 'fresh' | 'stale'
  regularKeysets: readonly TokenImportKeysetMetadata[]
  conditionalKeysets: readonly TokenImportKeysetMetadata[]
}

export interface TokenImportKeysetRequest {
  canonicalMintUrl: string
  /** Exact IDs or encoded modern 8-byte prefixes referenced by the token. */
  encodedKeysetIds: readonly string[]
  signal: AbortSignal
  /** Absolute Unix epoch milliseconds shared by every lookup in this import. */
  deadlineMs: number
  /** Combined regular plus conditional candidate response bound. */
  maxCandidates: number
}

export interface ClassifiedExactTokenImportKeyset {
  keysetId: string
  unit: TokenImportUnit
  source: TokenImportKeysetSource
  activity: TokenImportKeysetActivity
  inputFeePpk?: unknown
  finalExpiry?: unknown
  conditionId?: unknown
  outcomeCollection?: unknown
  outcomeCollectionId?: unknown
}

export type DecodeTokenImport = (
  encodedToken: string,
) => Token | readonly Token[] | Promise<Token | readonly Token[]>

export function canonicalizeTokenImportMintUrl(
  mintUrl: string,
  allowInsecureLoopbackHttp = false,
): string {
  return canonicalizeMintUrl(mintUrl, allowInsecureLoopbackHttp)
}

/**
 * Returns one persistent mint identity without applying a network target policy.
 * Callers must apply their own transport allowlist before making network requests.
 */
export function canonicalizeMintIdentityUrl(mintUrl: string): string {
  return canonicalizeMintIdentity(mintUrl)
}

export type TokenImportJsonResponse = AllocationBoundedJsonResponse

export interface SelectTokenImportKeysetCandidatesInput {
  request: TokenImportKeysetRequest
  regularResponse: unknown
  conditionalResponse: unknown
}

export interface TokenImportConditionalKeysetPageQuery {
  readonly limit: 100
  readonly cursor?: string
}

export interface SelectPagedTokenImportKeysetCandidatesInput {
  request: TokenImportKeysetRequest
  regularResponse: Promise<unknown>
  fetchConditionalPage: (query: TokenImportConditionalKeysetPageQuery) => Promise<unknown>
}

const TOKEN_IMPORT_CONDITIONAL_KEYSET_PAGE_SIZE = 100

export function assertTokenImportResolverRequestLive(
  request: TokenImportKeysetRequest,
  nowMs = Date.now(),
): void {
  if (request.signal.aborted || nowMs >= request.deadlineMs) {
    throw new Error('Mint keyset lookup deadline elapsed')
  }
}

/**
 * Parses both keyset responses from unknown input, selects only requested
 * exact IDs/prefixes, and applies one combined candidate cap.
 */
export function selectTokenImportKeysetCandidates(
  input: SelectTokenImportKeysetCandidatesInput,
): TokenImportKeysetLookup {
  assertTokenImportResolverRequestLive(input.request)
  if (!Number.isSafeInteger(input.request.maxCandidates) || input.request.maxCandidates <= 0) {
    throw new Error('Mint keyset lookup candidate bound is invalid')
  }
  const regularKeysets = selectCandidatesFromWireResponse(
    input.regularResponse,
    input.request,
    'regular',
  )
  const conditionalKeysets = selectCandidatesFromWireResponse(
    input.conditionalResponse,
    input.request,
    'conditional',
  )
  if (regularKeysets.length + conditionalKeysets.length > input.request.maxCandidates) {
    throw new Error('Mint keyset lookup exceeded the candidate bound')
  }
  return {
    canonicalMintUrl: input.request.canonicalMintUrl,
    freshness: 'fresh',
    regularKeysets,
    conditionalKeysets,
  }
}

/**
 * Resolves candidates from the cursor-paged CTF keyset registry.
 * The transport callback remains responsible for bounded HTTP and destination
 * policy. This helper retains only matching candidate metadata across pages.
 */
export async function selectPagedTokenImportKeysetCandidates(
  input: SelectPagedTokenImportKeysetCandidatesInput,
): Promise<TokenImportKeysetLookup> {
  assertTokenImportResolverRequestLive(input.request)
  if (!Number.isSafeInteger(input.request.maxCandidates) || input.request.maxCandidates <= 0) {
    throw new Error('Mint keyset lookup candidate bound is invalid')
  }

  const firstPagePromise = input.fetchConditionalPage({
    limit: TOKEN_IMPORT_CONDITIONAL_KEYSET_PAGE_SIZE,
  })
  const [regularResponse, firstPage] = await Promise.all([
    Promise.resolve(input.regularResponse),
    firstPagePromise,
  ])
  assertTokenImportResolverRequestLive(input.request)

  const regularKeysets = selectCandidatesFromWireResponse(regularResponse, input.request, 'regular')
  if (regularKeysets.length > input.request.maxCandidates) {
    fail('resolver_response_too_large', 'Mint keyset lookup exceeded the candidate bound')
  }

  const conditionalById = new Map<string, TokenImportKeysetMetadata>()
  const registeredAtById = new Map<string, number>()
  let cursor: string | undefined
  const cursors = new Set<string>()
  let page: unknown = firstPage

  while (true) {
    assertTokenImportResolverRequestLive(input.request)
    const parsedPage = parseConditionalKeysetPage(page)
    const pageCandidates = selectCandidatesFromWireResponse(page, input.request, 'conditional')

    for (const candidate of pageCandidates) {
      if (parsedPage.conflictingRegisteredAtIds.has(candidate.keysetId)) {
        fail(
          'spoofed_keyset_metadata',
          'Mint returned conflicting metadata for a conditional keyset',
        )
      }
      const registeredAt = parsedPage.registeredAtById.get(candidate.keysetId)
      if (registeredAt === undefined) {
        fail('keyset_resolution_indeterminate', 'Mint conditional keyset page is incomplete')
      }

      const existing = conditionalById.get(candidate.keysetId)
      if (existing !== undefined) {
        if (
          !sameTokenImportKeysetMetadata(existing, candidate) ||
          registeredAtById.get(candidate.keysetId) !== registeredAt
        ) {
          fail(
            'spoofed_keyset_metadata',
            'Mint returned conflicting metadata for a conditional keyset',
          )
        }
        continue
      }

      conditionalById.set(candidate.keysetId, candidate)
      registeredAtById.set(candidate.keysetId, registeredAt)
      if (regularKeysets.length + conditionalById.size > input.request.maxCandidates) {
        fail('resolver_response_too_large', 'Mint keyset lookup exceeded the candidate bound')
      }
    }

    if (parsedPage.nextCursor === null) break
    if (cursors.has(parsedPage.nextCursor)) {
      fail('keyset_resolution_indeterminate', 'Mint conditional keyset pagination did not advance')
    }
    cursors.add(parsedPage.nextCursor)
    cursor = parsedPage.nextCursor
    assertTokenImportResolverRequestLive(input.request)
    page = await input.fetchConditionalPage({
      limit: TOKEN_IMPORT_CONDITIONAL_KEYSET_PAGE_SIZE,
      cursor,
    })
    assertTokenImportResolverRequestLive(input.request)
  }

  assertTokenImportResolverRequestLive(input.request)
  return {
    canonicalMintUrl: input.request.canonicalMintUrl,
    freshness: 'fresh',
    regularKeysets,
    conditionalKeysets: [...conditionalById.values()],
  }
}

/**
 * Applies the shared bounded token-import classification policy to exact
 * keyset IDs without performing network or persistence work.
 */
export function classifyExactTokenImportKeysets(input: {
  lookup: TokenImportKeysetLookup
  canonicalMintUrl: string
  keysetIds: readonly string[]
  unit: TokenImportUnit
  maxCandidates: number
  allowInsecureLoopbackHttp?: boolean
}): ClassifiedExactTokenImportKeyset[] {
  if (
    input.keysetIds.length === 0 ||
    input.keysetIds.length > input.maxCandidates ||
    new Set(input.keysetIds).size !== input.keysetIds.length ||
    !Number.isSafeInteger(input.maxCandidates) ||
    input.maxCandidates <= 0
  ) {
    fail('invalid_bounds', 'exact keyset classification bounds are invalid')
  }
  const requested = new Map(
    input.keysetIds.map((id) => {
      const parsed = parseEncodedKeysetId(id)
      if (parsed.kind !== 'exact') {
        fail('invalid_token', `keyset ${id} is not an exact identifier`)
      }
      return [id, parsed] as const
    }),
  )
  const lookup = requireFreshKeysetLookup(
    input.lookup,
    input.maxCandidates,
    'exact keysets',
    input.canonicalMintUrl,
    input.allowInsecureLoopbackHttp === true,
  )
  const policy: ImportContextPolicy = { unit: input.unit, source: 'either' }
  const candidates = [
    ...parseCandidates(lookup.regularKeysets, 'regular', requested, policy),
    ...parseCandidates(lookup.conditionalKeysets, 'conditional', requested, policy),
  ]
  return input.keysetIds.map((keysetId) => {
    const matches = candidates.filter((candidate) => candidate.keysetId === keysetId)
    if (matches.length === 0) fail('unknown_keyset', `mint did not return keyset ${keysetId}`)
    if (matches.length !== 1) fail('ambiguous_keyset', `keyset ${keysetId} is ambiguous`)
    const match = matches[0]!
    return {
      keysetId: match.keysetId,
      unit: input.unit,
      source: match.source,
      activity: match.active ? 'active' : 'inactive',
      ...(match.inputFeePpk === undefined ? {} : { inputFeePpk: match.inputFeePpk }),
      ...(match.finalExpiry === undefined ? {} : { finalExpiry: match.finalExpiry }),
      ...(match.conditionId === undefined ? {} : { conditionId: match.conditionId }),
      ...(match.outcomeCollection === undefined
        ? {}
        : { outcomeCollection: match.outcomeCollection }),
      ...(match.outcomeCollectionId === undefined
        ? {}
        : { outcomeCollectionId: match.outcomeCollectionId }),
    }
  })
}

/**
 * Reads JSON under an allocation bound. Streams stop as soon as the cap is
 * crossed; runtimes without a stream must supply an adapter-owned bounded body
 * reader. Content-Length is only an early rejection signal because Fetch may
 * expose a decompressed body while retaining the compressed transfer length.
 */
export async function readBoundedTokenImportJsonResponse(
  response: TokenImportJsonResponse,
  maximumBytes: number,
): Promise<unknown> {
  return readAllocationBoundedJsonResponse(response, maximumBytes)
}

function selectCandidatesFromWireResponse(
  value: unknown,
  request: TokenImportKeysetRequest,
  source: TokenImportKeysetSource,
): TokenImportKeysetMetadata[] {
  if (!isRecord(value) || !Array.isArray(value.keysets)) {
    throw new Error('Mint keyset lookup returned invalid data')
  }
  return value.keysets
    .map((item) => {
      if (!isRecord(item) || typeof item.id !== 'string') {
        throw new Error('Mint keyset lookup returned invalid data')
      }
      return item
    })
    .filter((item) =>
      request.encodedKeysetIds.some((encodedId) =>
        keysetMatches(parseEncodedKeysetId(encodedId), item.id as string),
      ),
    )
    .map((item) => {
      const metadata: TokenImportKeysetMetadata = {
        keysetId: item.id as string,
        unit: item.unit,
        active: item.active,
      }
      if (item.input_fee_ppk !== undefined) metadata.inputFeePpk = item.input_fee_ppk
      if (item.final_expiry !== undefined) metadata.finalExpiry = item.final_expiry
      if (source === 'conditional') {
        if (item.condition_id !== undefined) metadata.conditionId = item.condition_id
        if (item.outcome_collection !== undefined) {
          metadata.outcomeCollection = item.outcome_collection
        }
        if (item.outcome_collection_id !== undefined) {
          metadata.outcomeCollectionId = item.outcome_collection_id
        }
      }
      return metadata
    })
}

interface ParsedConditionalKeysetPage {
  readonly keysets: readonly unknown[]
  readonly registeredAtById: ReadonlyMap<string, number>
  readonly conflictingRegisteredAtIds: ReadonlySet<string>
  readonly nextCursor: string | null
}

function parseConditionalKeysetPage(value: unknown): ParsedConditionalKeysetPage {
  if (!isRecord(value) || !Array.isArray(value.keysets)) {
    fail('keyset_resolution_indeterminate', 'Mint returned an invalid conditional keyset page')
  }
  if (value.keysets.length > TOKEN_IMPORT_CONDITIONAL_KEYSET_PAGE_SIZE) {
    fail('keyset_resolution_indeterminate', 'Mint exceeded the conditional keyset page size')
  }

  let lastRegisteredAt: number | undefined
  const registeredAtById = new Map<string, number>()
  const conflictingRegisteredAtIds = new Set<string>()
  for (const candidate of value.keysets) {
    if (!isRecord(candidate) || typeof candidate.id !== 'string') {
      fail('keyset_resolution_indeterminate', 'Mint returned an invalid conditional keyset page')
    }
    const registeredAt = candidate.registered_at
    if (
      typeof registeredAt !== 'number' ||
      !Number.isSafeInteger(registeredAt) ||
      registeredAt < 0 ||
      (lastRegisteredAt !== undefined && registeredAt < lastRegisteredAt)
    ) {
      fail('keyset_resolution_indeterminate', 'Mint conditional keyset timestamps are invalid')
    }
    lastRegisteredAt = registeredAt

    if (registeredAtById.has(candidate.id)) {
      if (registeredAtById.get(candidate.id) !== registeredAt) {
        conflictingRegisteredAtIds.add(candidate.id)
      }
    } else {
      registeredAtById.set(candidate.id, registeredAt)
    }
  }

  return {
    keysets: value.keysets,
    registeredAtById,
    conflictingRegisteredAtIds,
    nextCursor: readTokenImportCursor(value.next_cursor),
  }
}

function readTokenImportCursor(value: unknown): string | null {
  try {
    return readCtfListingCursor(value)
  } catch {
    fail('keyset_resolution_indeterminate', 'Mint returned an invalid conditional keyset cursor')
  }
}

function sameTokenImportKeysetMetadata(
  left: TokenImportKeysetMetadata,
  right: TokenImportKeysetMetadata,
): boolean {
  return (
    left.keysetId === right.keysetId &&
    Object.is(left.unit, right.unit) &&
    Object.is(left.active, right.active) &&
    Object.is(left.conditionId, right.conditionId) &&
    Object.is(left.outcomeCollection, right.outcomeCollection) &&
    Object.is(left.outcomeCollectionId, right.outcomeCollectionId) &&
    Object.is(left.inputFeePpk, right.inputFeePpk) &&
    Object.is(left.finalExpiry, right.finalExpiry)
  )
}

/**
 * The resolver must query both regular and conditional registries and return
 * only bounded candidates matching the requested exact IDs/prefixes. It must
 * honor `signal`, `deadlineMs`, and `maxCandidates`.
 *
 * The adapter remains responsible for environment-appropriate redirect and
 * private-target admission. Native adapters can resolve and pin public
 * destinations; browser adapters must reject redirects and apply the strictest
 * target checks their runtime exposes. Response bytes must be bounded before
 * JSON parsing.
 */
export type ResolveTokenImportKeysets = (
  request: TokenImportKeysetRequest,
) => Promise<TokenImportKeysetLookup>

export interface ValidateTokenImportInput {
  encodedToken: string
  context: TokenImportContext
  resolveKeysets: ResolveTokenImportKeysets
  bounds?: Partial<TokenImportBounds>
  /**
   * Optional exact canonical mint identities admitted by the caller. Native
   * single-profile wallets should pass their configured mint; interactive
   * browser imports may omit this after explicit user mint admission.
   */
  allowedCanonicalMintUrls?: ReadonlySet<string>
  /** Explicit development-only permission; never permits non-loopback HTTP. */
  allowInsecureLoopbackHttp?: boolean
  signal?: AbortSignal
  /** Defaults to the shared local Cashu parser and must never perform I/O. */
  decode?: DecodeTokenImport
}

export type ValidateProductWalletTokenImportInput = Omit<ValidateTokenImportInput, 'context'>

export interface ValidatedTokenImportProof {
  tokenIndex: number
  proofIndex: number
  canonicalMintUrl: string
  encodedKeysetId: string
  resolvedKeysetId: string
  source: TokenImportKeysetSource
  activity: TokenImportKeysetActivity
  conditionalMetadata?: Pick<
    TokenImportKeysetMetadata,
    'conditionId' | 'outcomeCollection' | 'outcomeCollectionId'
  >
}

export interface ValidatedTokenImport {
  /** The exact caller-provided bearer token; never trim or re-encode it. */
  encodedToken: string
  context: TokenImportContext
  unit: TokenImportUnit
  canonicalMintUrls: readonly string[]
  proofs: readonly ValidatedTokenImportProof[]
  hasInactiveProofs: boolean
}

export type TokenImportValidationErrorCode =
  | 'invalid_bounds'
  | 'encoded_too_large'
  | 'invalid_token'
  | 'locked_token'
  | 'proof_limit_exceeded'
  | 'mint_limit_exceeded'
  | 'keyset_limit_exceeded'
  | 'unsupported_unit'
  | 'unit_mismatch'
  | 'source_mismatch'
  | 'mint_mismatch'
  | 'insecure_mint_url'
  | 'private_mint_url'
  | 'stale_keyset_metadata'
  | 'keyset_resolution_indeterminate'
  | 'resolver_response_too_large'
  | 'unknown_keyset'
  | 'ambiguous_keyset'
  | 'spoofed_keyset_metadata'

export class TokenImportValidationError extends Error {
  readonly code: TokenImportValidationErrorCode

  constructor(code: TokenImportValidationErrorCode, message: string) {
    super(message)
    this.name = 'TokenImportValidationError'
    this.code = code
  }
}

interface ImportContextPolicy {
  unit: TokenImportUnit
  source: TokenImportKeysetSource | 'either'
}

interface DecodedProofReference {
  tokenIndex: number
  proofIndex: number
  canonicalMintUrl: string
  encodedKeysetId: string
}

interface DecodedImportPreflight {
  canonicalMintUrls: string[]
  proofs: DecodedProofReference[]
  keysetsByMint: Map<string, Set<string>>
}

interface ClassifiedKeyset {
  resolvedKeysetId: string
  source: TokenImportKeysetSource
  activity: TokenImportKeysetActivity
  conditionalMetadata?: ValidatedTokenImportProof['conditionalMetadata']
}

interface ResolutionLifetime {
  signal: AbortSignal
  deadlineMs: number
  dispose(): void
}

interface ParsedKeysetId {
  kind: 'exact' | 'prefix'
  value: string
}

/**
 * Locally decodes Cashu tokens without fetching keyset metadata.
 *
 * Textual v4 tokens are base64url-decoded and passed to cashu-ts's binary
 * decoder so modern 8-byte keyset prefixes remain available for bounded
 * resolution. Legacy and non-v4 forms use the ordinary local decoder.
 */
export function decodeTokenImportLocally(encodedToken: string): Token {
  const text = unwrapCashuUriScheme(encodedToken)
  if (!text.startsWith('cashuB')) return getDecodedToken(encodedToken, [])

  const payload = decodeBase64Url(text.slice('cashuB'.length))
  const binary = new Uint8Array(5 + payload.length)
  binary.set([0x63, 0x72, 0x61, 0x77, 0x42])
  binary.set(payload, 5)
  return getDecodedTokenBinary(binary)
}

/**
 * Performs bounded metadata admission before any caller mutation.
 *
 * This does not establish proof signatures or unspentness. The caller must
 * pass `result.encodedToken` unchanged through Cashu receive and await mint
 * verification before crediting or persisting spendable balance.
 */
export async function validateTokenImport(
  input: ValidateTokenImportInput,
): Promise<ValidatedTokenImport> {
  const bounds = completeBounds(input.bounds)
  assertEncodedBound(input.encodedToken, bounds)
  const policy = contextPolicy(input.context)
  const decoded = await decodeToken(input.decode ?? decodeTokenImportLocally, input.encodedToken)
  return completeTokenImportValidation(input, decoded, bounds, policy, () => input.context)
}

/**
 * Admits conditional CTF msat or regular collateral msat for a general
 * product wallet without making the caller decode first. The decoded unit
 * selects the bounded policy; resolved keyset source selects one closed
 * context. Mixed regular/conditional msat imports fail closed.
 */
export async function validateProductWalletTokenImport(
  input: ValidateProductWalletTokenImportInput,
): Promise<ValidatedTokenImport> {
  const bounds = completeBounds(input.bounds)
  assertEncodedBound(input.encodedToken, bounds)
  const decoded = await decodeToken(input.decode ?? decodeTokenImportLocally, input.encodedToken)
  const policy = productWalletPolicy(decoded)
  return completeTokenImportValidation(input, decoded, bounds, policy, deriveProductWalletContext)
}

async function completeTokenImportValidation(
  input: ValidateProductWalletTokenImportInput,
  decoded: Token | readonly Token[],
  bounds: TokenImportBounds,
  policy: ImportContextPolicy,
  selectContext: (
    proofs: readonly ValidatedTokenImportProof[],
    unit: TokenImportUnit,
  ) => TokenImportContext,
): Promise<ValidatedTokenImport> {
  const preflight = preflightDecodedImport(decoded, policy, bounds, input)
  requireAllowedCanonicalMints(preflight.canonicalMintUrls, input.allowedCanonicalMintUrls)
  const lifetime = createResolutionLifetime(input.signal, bounds.resolverTimeoutMs)
  try {
    const classifications = await resolveAllKeysets(
      preflight.keysetsByMint,
      policy,
      bounds,
      lifetime,
      input.resolveKeysets,
    )
    const proofs = classifyProofs(preflight.proofs, classifications)
    const context = selectContext(proofs, policy.unit)
    return {
      encodedToken: input.encodedToken,
      context,
      unit: policy.unit,
      canonicalMintUrls: preflight.canonicalMintUrls,
      proofs,
      hasInactiveProofs: proofs.some((proof) => proof.activity === 'inactive'),
    }
  } finally {
    lifetime.dispose()
  }
}

function requireAllowedCanonicalMints(
  canonicalMintUrls: readonly string[],
  allowedCanonicalMintUrls: ReadonlySet<string> | undefined,
): void {
  if (allowedCanonicalMintUrls === undefined) return
  if (!allowedCanonicalMintUrls || typeof allowedCanonicalMintUrls.has !== 'function') {
    fail('invalid_bounds', 'allowed canonical mint URL set is invalid')
  }
  if (canonicalMintUrls.some((mintUrl) => !allowedCanonicalMintUrls.has(mintUrl))) {
    fail('mint_mismatch', 'cashu token mint does not match the allowed canonical mint set')
  }
}

async function decodeToken(
  decode: DecodeTokenImport,
  encodedToken: string,
): Promise<Token | readonly Token[]> {
  try {
    return await decode(encodedToken)
  } catch {
    throw new TokenImportValidationError('invalid_token', 'cashu token decoding failed')
  }
}

function decodeBase64Url(value: string): Uint8Array {
  if (!value || !/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) {
    fail('invalid_token', 'cashu v4 token has invalid base64url')
  }
  try {
    const base64 = value.replaceAll('-', '+').replaceAll('_', '/')
    const decoded = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4))
    return Uint8Array.from(decoded, (character) => character.charCodeAt(0))
  } catch {
    fail('invalid_token', 'cashu v4 token has invalid base64url')
  }
}

function unwrapCashuUriScheme(value: string): string {
  for (const prefix of ['web+cashu://', 'cashu://', 'cashu:']) {
    if (value.startsWith(prefix)) return value.slice(prefix.length)
  }
  return value
}

function completeBounds(overrides: Partial<TokenImportBounds> | undefined): TokenImportBounds {
  const bounds = { ...DEFAULT_TOKEN_IMPORT_BOUNDS, ...overrides }
  for (const [name, value] of Object.entries(bounds)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      fail('invalid_bounds', `${name} must be a positive safe integer`)
    }
  }
  return bounds
}

function assertEncodedBound(encodedToken: string, bounds: TokenImportBounds): void {
  if (typeof encodedToken !== 'string') fail('invalid_token', 'encoded token must be a string')
  // UTF-8 byte length cannot be smaller than UTF-16 code-unit length.
  if (encodedToken.length > bounds.maxEncodedBytes) {
    fail('encoded_too_large', `encoded token exceeds ${bounds.maxEncodedBytes} bytes`)
  }
  if (new TextEncoder().encode(encodedToken).byteLength > bounds.maxEncodedBytes) {
    fail('encoded_too_large', `encoded token exceeds ${bounds.maxEncodedBytes} bytes`)
  }
}

function contextPolicy(context: TokenImportContext): ImportContextPolicy {
  switch (context) {
    case 'ordinary-sat':
      return { unit: 'sat', source: 'regular' }
    case 'ctf-position-msat':
      return { unit: 'msat', source: 'conditional' }
    case 'ctf-collateral-msat':
      return { unit: 'msat', source: 'regular' }
    default:
      return assertNever(context)
  }
}

function productWalletPolicy(decoded: Token | readonly Token[]): ImportContextPolicy {
  const tokens = Array.isArray(decoded) ? decoded : [decoded]
  if (tokens.length === 0) fail('invalid_token', 'decoded token set is empty')
  let unit: TokenImportUnit | undefined
  for (const [tokenIndex, token] of tokens.entries()) {
    if (!token || typeof token !== 'object') {
      fail('invalid_token', `decoded token ${tokenIndex} has an invalid shape`)
    }
    const tokenUnit = requireSupportedUnit(token.unit, `token ${tokenIndex}`)
    if (tokenUnit === 'sat') {
      fail('unsupported_unit', 'product-wallet token imports require msat')
    }
    if (unit !== undefined && tokenUnit !== unit) {
      fail('unit_mismatch', 'decoded token set contains mixed units')
    }
    unit = tokenUnit
  }
  return { unit: 'msat', source: 'either' }
}

function deriveProductWalletContext(
  proofs: readonly ValidatedTokenImportProof[],
  unit: TokenImportUnit,
): TokenImportContext {
  const sources = new Set(proofs.map((proof) => proof.source))
  if (sources.size !== 1) {
    fail('source_mismatch', 'product-wallet import contains mixed regular and conditional keysets')
  }
  const proof = proofs[0]
  if (!proof) fail('invalid_token', 'product-wallet import contains no proofs')
  if (proof.source === 'conditional') {
    if (unit !== 'msat') fail('source_mismatch', 'conditional sat keysets are not admissible')
    return 'ctf-position-msat'
  }
  return unit === 'sat' ? 'ordinary-sat' : 'ctf-collateral-msat'
}

function preflightDecodedImport(
  decoded: Token | readonly Token[],
  policy: ImportContextPolicy,
  bounds: TokenImportBounds,
  input: ValidateProductWalletTokenImportInput,
): DecodedImportPreflight {
  const tokens = Array.isArray(decoded) ? decoded : [decoded]
  if (tokens.length === 0) fail('invalid_token', 'decoded token set is empty')

  const proofs: DecodedProofReference[] = []
  const keysetsByMint = new Map<string, Set<string>>()
  for (const [tokenIndex, token] of tokens.entries()) {
    collectTokenPreflight(token, tokenIndex, policy, bounds, input, proofs, keysetsByMint)
  }
  return { canonicalMintUrls: [...keysetsByMint.keys()].sort(), proofs, keysetsByMint }
}

/**
 * A secret that needs no signature: printable text that is not a NUT-10 array. A mint
 * refuses each swap of another proof, and the saved receive would then stay open.
 */
const BEARER_SECRET = /^[\x21-\x5a\x5c-\x7e][\x20-\x7e]{0,1023}$/

function collectTokenPreflight(
  token: Token,
  tokenIndex: number,
  policy: ImportContextPolicy,
  bounds: TokenImportBounds,
  input: ValidateProductWalletTokenImportInput,
  proofs: DecodedProofReference[],
  keysetsByMint: Map<string, Set<string>>,
): void {
  if (!token || typeof token !== 'object' || !Array.isArray(token.proofs)) {
    fail('invalid_token', `decoded token ${tokenIndex} has an invalid shape`)
  }
  if (token.proofs.length === 0) fail('invalid_token', `decoded token ${tokenIndex} has no proofs`)
  if (requireSupportedUnit(token.unit, `token ${tokenIndex}`) !== policy.unit) {
    fail('unit_mismatch', `token ${tokenIndex} unit does not match import context`)
  }
  const canonicalMintUrl = canonicalizeMintUrl(token.mint, input.allowInsecureLoopbackHttp === true)
  const mintKeysets = keysetsByMint.get(canonicalMintUrl) ?? new Set<string>()
  keysetsByMint.set(canonicalMintUrl, mintKeysets)
  enforceCountBounds(proofs.length, keysetsByMint, bounds)

  for (const [proofIndex, proof] of token.proofs.entries()) {
    const encodedKeysetId = requireEncodedKeysetId(proof?.id, tokenIndex, proofIndex)
    if (!BEARER_SECRET.test(proof.secret) || proof.witness) {
      fail('locked_token', 'This token is locked. Ask the sender for a token without a lock.')
    }
    mintKeysets.add(encodedKeysetId)
    proofs.push({ tokenIndex, proofIndex, canonicalMintUrl, encodedKeysetId })
    enforceCountBounds(proofs.length, keysetsByMint, bounds)
  }
}

function enforceCountBounds(
  proofCount: number,
  keysetsByMint: Map<string, Set<string>>,
  bounds: TokenImportBounds,
): void {
  if (proofCount > bounds.maxProofs) {
    fail('proof_limit_exceeded', `decoded token exceeds ${bounds.maxProofs} proofs`)
  }
  if (keysetsByMint.size > bounds.maxMints) {
    fail('mint_limit_exceeded', `decoded token exceeds ${bounds.maxMints} mints`)
  }
  const keysetCount = [...keysetsByMint.values()].reduce((sum, ids) => sum + ids.size, 0)
  if (keysetCount > bounds.maxKeysets) {
    fail('keyset_limit_exceeded', `decoded token exceeds ${bounds.maxKeysets} keysets`)
  }
}

function createResolutionLifetime(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): ResolutionLifetime {
  const controller = new AbortController()
  const abortFromCaller = () => controller.abort()
  if (callerSignal?.aborted) controller.abort()
  else callerSignal?.addEventListener('abort', abortFromCaller, { once: true })
  const deadlineMs = Date.now() + timeoutMs
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  return {
    signal: controller.signal,
    deadlineMs,
    dispose: () => {
      clearTimeout(timeout)
      callerSignal?.removeEventListener('abort', abortFromCaller)
    },
  }
}

async function resolveAllKeysets(
  keysetsByMint: Map<string, Set<string>>,
  policy: ImportContextPolicy,
  bounds: TokenImportBounds,
  lifetime: ResolutionLifetime,
  resolver: ResolveTokenImportKeysets,
): Promise<Map<string, ClassifiedKeyset>> {
  const classifications = new Map<string, ClassifiedKeyset>()
  for (const [mintUrl, keysetIds] of keysetsByMint) {
    const request: TokenImportKeysetRequest = {
      canonicalMintUrl: mintUrl,
      encodedKeysetIds: [...keysetIds].sort(),
      signal: lifetime.signal,
      deadlineMs: lifetime.deadlineMs,
      maxCandidates: bounds.maxResolverCandidates,
    }
    const lookup = await callResolver(resolver, request)
    addLookupClassifications(lookup, request, policy, classifications)
  }
  return classifications
}

async function callResolver(
  resolver: ResolveTokenImportKeysets,
  request: TokenImportKeysetRequest,
): Promise<TokenImportKeysetLookup> {
  if (request.signal.aborted) {
    fail('keyset_resolution_indeterminate', 'keyset resolution was cancelled')
  }
  let removeAbortListener = () => {}
  const aborted = new Promise<never>((_resolve, reject) => {
    const onAbort = () =>
      reject(
        new TokenImportValidationError(
          'keyset_resolution_indeterminate',
          'keyset resolution was cancelled',
        ),
      )
    request.signal.addEventListener('abort', onAbort, { once: true })
    removeAbortListener = () => request.signal.removeEventListener('abort', onAbort)
  })
  try {
    const lookup = await Promise.race([resolver(request), aborted])
    if (request.signal.aborted) {
      fail('keyset_resolution_indeterminate', 'keyset resolution was cancelled')
    }
    return requireFreshLookup(lookup, request)
  } catch (error) {
    if (error instanceof TokenImportValidationError) throw error
    fail('keyset_resolution_indeterminate', 'keyset metadata could not be resolved')
  } finally {
    removeAbortListener()
  }
}

function requireFreshLookup(
  lookup: TokenImportKeysetLookup,
  request: TokenImportKeysetRequest,
): TokenImportKeysetLookup {
  return requireFreshKeysetLookup(
    lookup,
    request.maxCandidates,
    request.canonicalMintUrl,
    null,
    false,
  )
}

function requireFreshKeysetLookup(
  lookup: TokenImportKeysetLookup,
  maxCandidates: number,
  label: string,
  expectedCanonicalMintUrl: string | null,
  allowInsecureLoopbackHttp: boolean,
): TokenImportKeysetLookup {
  if (!lookup || typeof lookup !== 'object') {
    fail('spoofed_keyset_metadata', 'keyset resolver returned invalid metadata')
  }
  if (lookup.freshness === 'stale') {
    fail('stale_keyset_metadata', `keyset metadata for ${label} is stale`)
  }
  if (lookup.freshness !== 'fresh') {
    fail('spoofed_keyset_metadata', 'keyset resolver returned invalid freshness metadata')
  }
  if (expectedCanonicalMintUrl !== null) {
    if (
      canonicalizeMintUrl(lookup.canonicalMintUrl, allowInsecureLoopbackHttp) !==
      canonicalizeMintUrl(expectedCanonicalMintUrl, allowInsecureLoopbackHttp)
    ) {
      fail('mint_mismatch', `keyset metadata for ${label} came from a foreign mint`)
    }
  }
  const count =
    (Array.isArray(lookup.regularKeysets) ? lookup.regularKeysets.length : 0) +
    (Array.isArray(lookup.conditionalKeysets) ? lookup.conditionalKeysets.length : 0)
  if (count > maxCandidates) {
    fail('resolver_response_too_large', 'keyset resolver returned too many candidates')
  }
  return lookup
}

function addLookupClassifications(
  lookup: TokenImportKeysetLookup,
  request: TokenImportKeysetRequest,
  policy: ImportContextPolicy,
  output: Map<string, ClassifiedKeyset>,
): void {
  const requested = new Map(
    request.encodedKeysetIds.map((id) => [id, parseEncodedKeysetId(id)] as const),
  )
  const candidates = [
    ...parseCandidates(lookup.regularKeysets, 'regular', requested, policy),
    ...parseCandidates(lookup.conditionalKeysets, 'conditional', requested, policy),
  ]
  for (const [encodedId, parsed] of requested) {
    const matches = candidates.filter((candidate) => keysetMatches(parsed, candidate.keysetId))
    if (matches.length === 0) fail('unknown_keyset', `mint did not return keyset ${encodedId}`)
    if (matches.length > 1) fail('ambiguous_keyset', `keyset ${encodedId} is ambiguous`)
    const match = matches[0]!
    output.set(classificationKey(request.canonicalMintUrl, encodedId), {
      resolvedKeysetId: match.keysetId,
      source: match.source,
      activity: match.active ? 'active' : 'inactive',
      ...(match.source === 'conditional'
        ? {
            conditionalMetadata: {
              conditionId: match.conditionId,
              outcomeCollection: match.outcomeCollection,
              outcomeCollectionId: match.outcomeCollectionId,
            },
          }
        : {}),
    })
  }
}

function parseCandidates(
  metadata: readonly TokenImportKeysetMetadata[],
  source: TokenImportKeysetSource,
  requested: ReadonlyMap<string, ParsedKeysetId>,
  policy: ImportContextPolicy,
): Array<TokenImportKeysetMetadata & { source: TokenImportKeysetSource; active: boolean }> {
  if (!Array.isArray(metadata)) fail('spoofed_keyset_metadata', `${source} metadata is invalid`)
  return metadata.map((item) => {
    const keysetId = requireCandidateKeysetId(item?.keysetId, source)
    if (![...requested.values()].some((request) => keysetMatches(request, keysetId))) {
      fail('spoofed_keyset_metadata', `${source} metadata contains an unrequested keyset`)
    }
    if (requireSupportedUnit(item.unit, `${source} keyset ${keysetId}`) !== policy.unit) {
      fail('unit_mismatch', `${source} keyset ${keysetId} unit does not match import context`)
    }
    if (policy.source !== 'either' && source !== policy.source) {
      fail('source_mismatch', `${source} keyset is not admissible in this import context`)
    }
    if (typeof item.active !== 'boolean') {
      fail('spoofed_keyset_metadata', `${source} keyset ${keysetId} has invalid activity`)
    }
    return { ...item, keysetId, source, active: item.active }
  })
}

function classifyProofs(
  proofs: readonly DecodedProofReference[],
  classifications: ReadonlyMap<string, ClassifiedKeyset>,
): ValidatedTokenImportProof[] {
  return proofs.map((proof) => {
    const classification = classifications.get(
      classificationKey(proof.canonicalMintUrl, proof.encodedKeysetId),
    )
    if (!classification) fail('unknown_keyset', `keyset ${proof.encodedKeysetId} is unclassified`)
    return { ...proof, ...classification }
  })
}

function requireEncodedKeysetId(value: unknown, tokenIndex: number, proofIndex: number): string {
  if (typeof value !== 'string') {
    fail('invalid_token', `token ${tokenIndex} proof ${proofIndex} has no keyset id`)
  }
  parseEncodedKeysetId(value)
  return value
}

function parseEncodedKeysetId(value: string): ParsedKeysetId {
  if (isLegacyCashuKeysetId(value)) return { kind: 'exact', value }
  if (!isLowerHex(value)) fail('invalid_token', 'proof keyset id has invalid encoding or case')
  if (value.length === 16) {
    return { kind: value.startsWith('00') ? 'exact' : 'prefix', value }
  }
  if (value.length === 66 && !value.startsWith('00')) return { kind: 'exact', value }
  fail('invalid_token', 'proof keyset id has an invalid length')
}

function requireCandidateKeysetId(value: unknown, source: TokenImportKeysetSource): string {
  if (typeof value !== 'string') {
    fail('spoofed_keyset_metadata', `${source} metadata has no keyset id`)
  }
  if (isLegacyCashuKeysetId(value)) return value
  if (!isLowerHex(value)) {
    fail('spoofed_keyset_metadata', `${source} keyset id has invalid encoding or case`)
  }
  if (value.length === 16 && value.startsWith('00')) return value
  if (value.length === 66 && !value.startsWith('00')) return value
  fail('spoofed_keyset_metadata', `${source} keyset id has an invalid length`)
}

function keysetMatches(request: ParsedKeysetId, candidate: string): boolean {
  return request.kind === 'exact'
    ? candidate === request.value
    : candidate.startsWith(request.value)
}

function isLowerHex(value: string): boolean {
  return /^[0-9a-f]+$/.test(value)
}

function canonicalizeMintUrl(value: unknown, allowInsecureLoopbackHttp: boolean): string {
  const canonical = canonicalizeMintIdentity(value)
  enforceMintTargetPolicy(new URL(canonical), allowInsecureLoopbackHttp)
  return canonical
}

function canonicalizeMintIdentity(value: unknown): string {
  if (typeof value !== 'string' || !value) fail('invalid_token', 'token mint URL is missing')
  let url: URL
  try {
    url = new URL(value)
  } catch {
    fail('invalid_token', 'token mint URL is invalid')
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.href.includes('?') ||
    url.href.includes('#') ||
    /%[0-9a-f]{2}/i.test(url.pathname)
  ) {
    fail('invalid_token', 'token mint URL is not an admissible mint identity')
  }
  if (!url.hostname.startsWith('[') && url.hostname.endsWith('.')) {
    const canonicalHostname = url.hostname.replace(/\.+$/, '')
    if (!canonicalHostname) fail('invalid_token', 'token mint URL has no hostname')
    url.hostname = canonicalHostname
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    fail('insecure_mint_url', 'mint URL must use HTTP or HTTPS')
  }
  const path = url.pathname.replace(/\/+$/, '')
  return `${url.origin}${path === '' ? '' : path}`
}

function enforceMintTargetPolicy(url: URL, allowInsecureLoopbackHttp: boolean): void {
  const target = classifyLiteralHost(url.hostname)
  if (target === 'private' || target === 'link-local') {
    fail('private_mint_url', 'mint URL uses a private or link-local address')
  }
  if (target === 'loopback') {
    if (url.protocol === 'http:' && allowInsecureLoopbackHttp) return
    if (url.protocol === 'http:') {
      fail('insecure_mint_url', 'loopback HTTP requires explicit development permission')
    }
    fail('private_mint_url', 'mint URL uses a loopback address')
  }
  if (url.protocol === 'https:') return
  if (url.protocol !== 'http:') fail('insecure_mint_url', 'mint URL must use HTTPS')
  fail('insecure_mint_url', 'HTTP is permitted only for explicitly allowed loopback development')
}

function classifyLiteralHost(
  hostname: string,
): 'name' | 'public' | 'loopback' | 'private' | 'link-local' {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host.endsWith('.localhost')) return 'loopback'
  const ipv4 = parseIpv4(host)
  if (ipv4) return classifyIpv4(ipv4)
  const ipv6 = parseIpv6(host)
  if (!ipv6) return 'name'
  if (ipv6.every((word, index) => word === (index === 7 ? 1 : 0))) return 'loopback'
  const embeddedIpv4 = embeddedIpv4Words(ipv6)
  if (embeddedIpv4) return classifyIpv4(embeddedIpv4)
  if ((ipv6[0]! & 0xfe00) === 0xfc00 || ipv6.every((word) => word === 0)) return 'private'
  if ((ipv6[0]! & 0xffc0) === 0xfe80) return 'link-local'
  if ((ipv6[0]! & 0xffc0) === 0xfec0) return 'private'
  return 'public'
}

function parseIpv4(host: string): number[] | null {
  const parts = host.split('.')
  if (parts.length !== 4 || parts.some((part) => !/^\d+$/.test(part))) return null
  const values = parts.map(Number)
  return values.every((part) => part >= 0 && part <= 255) ? values : null
}

function classifyIpv4(parts: number[]): 'public' | 'loopback' | 'private' | 'link-local' {
  const [a, b] = parts
  if (a === 127) return 'loopback'
  if (a === 169 && b === 254) return 'link-local'
  if (
    a === 0 ||
    a === 10 ||
    (a === 100 && b! >= 64 && b! <= 127) ||
    (a === 172 && b! >= 16 && b! <= 31) ||
    (a === 192 && b === 168)
  ) {
    return 'private'
  }
  return 'public'
}

function parseIpv6(host: string): number[] | null {
  if (!host.includes(':') || host.includes('%')) return null
  const halves = host.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves[1] ? halves[1].split(':') : []
  if (halves.length === 1 && left.length !== 8) return null
  const missing = 8 - left.length - right.length
  if (missing < (halves.length === 2 ? 1 : 0)) return null
  const words = [...left, ...Array.from({ length: missing }, () => '0'), ...right]
  if (words.length !== 8 || words.some((word) => !/^[0-9a-f]{1,4}$/i.test(word))) return null
  return words.map((word) => Number.parseInt(word, 16))
}

function embeddedIpv4Words(ipv6: number[]): number[] | null {
  const firstFiveZero = ipv6.slice(0, 5).every((word) => word === 0)
  const mapped = firstFiveZero && ipv6[5] === 0xffff
  const compatible = ipv6.slice(0, 6).every((word) => word === 0)
  if (!mapped && !compatible) return null
  return [ipv6[6]! >> 8, ipv6[6]! & 0xff, ipv6[7]! >> 8, ipv6[7]! & 0xff]
}

function requireSupportedUnit(value: unknown, subject: string): TokenImportUnit {
  switch (value) {
    case 'sat':
      return 'sat'
    case 'msat':
      return 'msat'
    default:
      fail('unsupported_unit', `${subject} has missing or unsupported unit metadata`)
  }
}

function classificationKey(mintUrl: string, encodedKeysetId: string): string {
  return `${mintUrl}\u0000${encodedKeysetId}`
}

function assertNever(value: never): never {
  throw new TokenImportValidationError('invalid_token', `unknown import context: ${String(value)}`)
}

function fail(code: TokenImportValidationErrorCode, message: string): never {
  throw new TokenImportValidationError(code, message)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
