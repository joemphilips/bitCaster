import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Amount, getEncodedToken, getEncodedTokenBinary, type Token } from '@cashu/cashu-ts'
import {
  DEFAULT_TOKEN_IMPORT_BOUNDS,
  TokenImportValidationError,
  assertTokenImportResolverRequestLive,
  canonicalizeMintIdentityUrl,
  classifyExactTokenImportKeysets,
  decodeTokenImportLocally,
  readBoundedTokenImportJsonResponse,
  selectPagedTokenImportKeysetCandidates,
  selectTokenImportKeysetCandidates,
  validateProductWalletTokenImport,
  validateTokenImport,
  type ResolveTokenImportKeysets,
  type TokenImportContext,
  type TokenImportKeysetLookup,
  type TokenImportKeysetRequest,
} from '../src/tokenImportValidation.ts'

const V0_ID = '00ad268c4d1f5826'
const REGULAR_FULL_ID = `01${'12'.repeat(32)}`
const REGULAR_SHORT_ID = REGULAR_FULL_ID.slice(0, 16)
const CONDITIONAL_FULL_ID = `02${'34'.repeat(32)}`
const CONDITIONAL_SHORT_ID = CONDITIONAL_FULL_ID.slice(0, 16)

test('product-wallet classification retains exact conditional registry metadata for each proof', async () => {
  const decoded = token('https://mint.example', 'msat', [CONDITIONAL_FULL_ID])
  const conditionalMetadata = {
    conditionId: 'ab'.repeat(32),
    outcomeCollection: 'YES',
    outcomeCollectionId: 'cd'.repeat(32),
  }
  const result = await validateProductWalletTokenImport({
    encodedToken: getEncodedToken(decoded),
    resolveKeysets: async () =>
      lookup([], [{ ...metadata(CONDITIONAL_FULL_ID, 'msat'), ...conditionalMetadata }]),
  })
  assert.deepEqual(result.proofs[0]?.conditionalMetadata, conditionalMetadata)
  assert.equal(result.proofs[0]?.resolvedKeysetId, CONDITIONAL_FULL_ID)
  const regular = await validateProductWalletTokenImport({
    encodedToken: getEncodedToken(token('https://mint.example', 'msat', [REGULAR_FULL_ID])),
    resolveKeysets: matchingResolver('regular', REGULAR_FULL_ID, 'msat'),
  })
  assert.equal(regular.proofs[0]?.conditionalMetadata, undefined)
})

function token(
  mint = 'https://mint.example',
  unit = 'sat',
  keysetIds: readonly string[] = [V0_ID],
): Token {
  return {
    mint,
    unit,
    proofs: keysetIds.map((id, index) => ({
      id,
      amount: Amount.from(1),
      secret: `secret-${index}`,
      C: `02${'ab'.repeat(32)}`,
    })),
  }
}

function lookup(
  regularKeysets: TokenImportKeysetLookup['regularKeysets'] = [],
  conditionalKeysets: TokenImportKeysetLookup['conditionalKeysets'] = [],
): TokenImportKeysetLookup {
  return { freshness: 'fresh', regularKeysets, conditionalKeysets }
}

function metadata(keysetId: string, unit = 'sat', active: unknown = true) {
  return { keysetId, unit, active }
}

function keysetRequest(
  encodedKeysetIds: readonly string[],
  overrides: Partial<TokenImportKeysetRequest> = {},
): TokenImportKeysetRequest {
  return {
    canonicalMintUrl: 'https://mint.example',
    encodedKeysetIds,
    signal: new AbortController().signal,
    deadlineMs: Date.now() + 10_000,
    maxCandidates: 8,
    ...overrides,
  }
}

function conditionalKeyset(
  id: string,
  registered_at: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return { id, unit: 'sat', active: true, registered_at, ...overrides }
}

function base64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

function matchingResolver(
  source: 'regular' | 'conditional' = 'regular',
  fullId = V0_ID,
  unit = 'sat',
  active = true,
): ResolveTokenImportKeysets {
  return async () =>
    source === 'regular'
      ? lookup([metadata(fullId, unit, active)])
      : lookup([], [metadata(fullId, unit, active)])
}

test('canonicalizes one persistent mint identity without applying transport policy', () => {
  assert.equal(
    canonicalizeMintIdentityUrl('HTTPS://MINT.EXAMPLE./path///'),
    'https://mint.example/path',
  )
  assert.equal(
    canonicalizeMintIdentityUrl('http://mint-bitcaster-production/'),
    'http://mint-bitcaster-production',
  )
  assert.throws(() => canonicalizeMintIdentityUrl('file:///tmp/mint'), /HTTP or HTTPS/)
  assert.throws(
    () => canonicalizeMintIdentityUrl('https://user:secret@mint.example'),
    /admissible mint identity/,
  )
})

async function expectCode(promise: Promise<unknown>, code: TokenImportValidationError['code']) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof TokenImportValidationError)
    assert.equal(error.code, code)
    return true
  })
}

test('rejects the encoded-byte cap before decode or resolver work', async () => {
  let decodeCalls = 0
  let resolverCalls = 0
  await expectCode(
    validateTokenImport({
      encodedToken: '€'.repeat(35_000),
      context: 'ordinary-sat',
      decode: () => {
        decodeCalls += 1
        return token()
      },
      resolveKeysets: async () => {
        resolverCalls += 1
        return lookup()
      },
    }),
    'encoded_too_large',
  )
  assert.equal(decodeCalls, 0)
  assert.equal(resolverCalls, 0)
})

test('accepts the exact encoded-byte boundary without changing the bearer token', async () => {
  const encodedToken = 'x'.repeat(32)
  const result = await validateTokenImport({
    encodedToken,
    context: 'ordinary-sat',
    decode: () => token(),
    resolveKeysets: matchingResolver(),
    bounds: { maxEncodedBytes: 32 },
  })
  assert.equal(result.encodedToken, encodedToken)
})

test('enforces proof, mint, and keyset caps before resolver work', async () => {
  const cases = [
    {
      decoded: token('https://mint.example', 'sat', [V0_ID, V0_ID, V0_ID]),
      bounds: { maxProofs: 2 },
      code: 'proof_limit_exceeded' as const,
    },
    {
      decoded: [token('https://a.example'), token('https://b.example')],
      bounds: { maxMints: 1 },
      code: 'mint_limit_exceeded' as const,
    },
    {
      decoded: token('https://mint.example', 'sat', [V0_ID, REGULAR_FULL_ID]),
      bounds: { maxKeysets: 1 },
      code: 'keyset_limit_exceeded' as const,
    },
  ]
  for (const item of cases) {
    let resolverCalls = 0
    await expectCode(
      validateTokenImport({
        encodedToken: 'cashuA-test-double',
        context: 'ordinary-sat',
        decode: () => item.decoded,
        resolveKeysets: async () => {
          resolverCalls += 1
          return lookup()
        },
        bounds: item.bounds,
      }),
      item.code,
    )
    assert.equal(resolverCalls, 0)
  }
})

test('a proof that needs a signature is refused before resolver work', async () => {
  const lock = JSON.stringify(['P2PK', { nonce: 'ab', data: '02'.repeat(33), tags: [] }])
  const plain = 'ab'.repeat(32)
  for (const [change, locked] of [
    [{ secret: lock }, true],
    [{ secret: ' \n' + lock }, true],
    [{ secret: '["OTHER",{}]' }, true],
    [{ secret: 'a'.repeat(1025) }, true],
    [{ secret: 'é' }, true],
    [{ secret: plain, witness: '{"signatures":[]}' }, true],
    [{ secret: plain, witness: '' }, false],
    [{ secret: 'a'.repeat(1024) }, false],
  ] as const) {
    const decoded = token('https://mint.example', 'sat', [V0_ID, V0_ID])
    Object.assign(decoded.proofs[1]!, change)
    let calls = 0
    const run = validateTokenImport({
      encodedToken: 'cashuA-test-double',
      context: 'ordinary-sat',
      decode: () => decoded,
      resolveKeysets: async (request) => {
        calls += 1
        return matchingResolver()(request)
      },
    })
    if (locked) await expectCode(run, 'locked_token')
    else await run
    assert.equal(calls, Number(!locked))
  }
})

test('default decoder admits a real cashu-ts v4 token and resolves its short keyset prefix', async () => {
  const encodedToken = getEncodedToken(token('https://mint.example', 'sat', [REGULAR_FULL_ID]))
  const locallyDecoded = decodeTokenImportLocally(encodedToken)
  assert.equal(locallyDecoded.proofs[0]?.id, REGULAR_SHORT_ID)

  const result = await validateTokenImport({
    encodedToken,
    context: 'ordinary-sat',
    resolveKeysets: matchingResolver('regular', REGULAR_FULL_ID),
  })

  assert.equal(result.encodedToken, encodedToken)
  assert.deepEqual(result.proofs[0], {
    tokenIndex: 0,
    proofIndex: 0,
    canonicalMintUrl: 'https://mint.example',
    encodedKeysetId: REGULAR_SHORT_ID,
    resolvedKeysetId: REGULAR_FULL_ID,
    source: 'regular',
    activity: 'active',
  })
})

test('default decoder retains exact IDs in legacy and full-id token forms', async () => {
  const legacyPayload = {
    token: [
      {
        mint: 'https://mint.example',
        proofs: [{ id: V0_ID, amount: 1, secret: 'legacy-secret', C: `02${'ab'.repeat(32)}` }],
      },
    ],
    unit: 'sat',
  }
  const legacy = `cashuA${base64Url(new TextEncoder().encode(JSON.stringify(legacyPayload)))}`
  assert.equal(decodeTokenImportLocally(legacy).proofs[0]?.id, V0_ID)

  const binary = getEncodedTokenBinary(token('https://mint.example', 'sat', [REGULAR_FULL_ID]))
  const fullIdV4 = `cashuB${base64Url(binary.slice(5))}`
  assert.equal(decodeTokenImportLocally(fullIdV4).proofs[0]?.id, REGULAR_FULL_ID)

  const result = await validateTokenImport({
    encodedToken: fullIdV4,
    context: 'ordinary-sat',
    resolveKeysets: matchingResolver('regular', REGULAR_FULL_ID),
  })
  assert.equal(result.proofs[0]?.encodedKeysetId, REGULAR_FULL_ID)
  assert.equal(result.proofs[0]?.resolvedKeysetId, REGULAR_FULL_ID)
})

test('canonicalizes mint identities and groups encoded keyset lookup', async () => {
  const requests: Array<{ canonicalMintUrl: string; encodedKeysetIds: readonly string[] }> = []
  const result = await validateTokenImport({
    encodedToken: 'cashuA-test-double',
    context: 'ordinary-sat',
    decode: () => [
      token('HTTPS://MINT.EXAMPLE:443/path/', 'sat', [REGULAR_SHORT_ID, V0_ID]),
      token('https://mint.example./path', 'sat', [V0_ID]),
    ],
    resolveKeysets: async (request) => {
      requests.push({
        canonicalMintUrl: request.canonicalMintUrl,
        encodedKeysetIds: request.encodedKeysetIds,
      })
      assert.ok(request.deadlineMs > Date.now())
      assert.equal(request.maxCandidates, DEFAULT_TOKEN_IMPORT_BOUNDS.maxResolverCandidates)
      return lookup([metadata(V0_ID), metadata(REGULAR_FULL_ID)])
    },
  })

  assert.deepEqual(result.canonicalMintUrls, ['https://mint.example/path'])
  assert.deepEqual(requests, [
    {
      canonicalMintUrl: 'https://mint.example/path',
      encodedKeysetIds: [REGULAR_SHORT_ID, V0_ID].sort(),
    },
  ])
  assert.equal(result.proofs.length, 3)
})

test('rejects a canonical mint outside the exact allowed set before resolver work', async () => {
  let resolverCalls = 0
  await expectCode(
    validateTokenImport({
      encodedToken: 'cashuA-wrong-mint-double',
      context: 'ordinary-sat',
      decode: () => token('HTTPS://OTHER.EXAMPLE:443/'),
      allowedCanonicalMintUrls: new Set(['https://mint.example']),
      resolveKeysets: async () => {
        resolverCalls += 1
        return lookup()
      },
    }),
    'mint_mismatch',
  )
  assert.equal(resolverCalls, 0)
})

test('admits a canonical mint in the exact allowed set', async () => {
  const result = await validateTokenImport({
    encodedToken: 'cashuA-allowed-mint-double',
    context: 'ordinary-sat',
    decode: () => token('HTTPS://MINT.EXAMPLE:443/'),
    allowedCanonicalMintUrls: new Set(['https://mint.example']),
    resolveKeysets: matchingResolver(),
  })

  assert.deepEqual(result.canonicalMintUrls, ['https://mint.example'])
})

test('shared keyset response selection parses unknown input and enforces one combined cap', () => {
  const controller = new AbortController()
  const request = {
    canonicalMintUrl: 'https://mint.example',
    encodedKeysetIds: [V0_ID, REGULAR_SHORT_ID],
    signal: controller.signal,
    deadlineMs: Date.now() + 10_000,
    maxCandidates: 2,
  }

  assert.deepEqual(
    selectTokenImportKeysetCandidates({
      request,
      regularResponse: {
        keysets: [
          { id: V0_ID, unit: 'sat', active: true },
          { id: CONDITIONAL_FULL_ID, unit: 'msat', active: true },
        ],
      },
      conditionalResponse: {
        keysets: [
          {
            id: REGULAR_FULL_ID,
            unit: 'sat',
            active: false,
            input_fee_ppk: 100,
            final_expiry: 200,
            condition_id: 'ab'.repeat(32),
            outcome_collection: 'YES',
            outcome_collection_id: 'cd'.repeat(32),
          },
        ],
      },
    }),
    {
      canonicalMintUrl: 'https://mint.example',
      freshness: 'fresh',
      regularKeysets: [{ keysetId: V0_ID, unit: 'sat', active: true }],
      conditionalKeysets: [
        {
          keysetId: REGULAR_FULL_ID,
          unit: 'sat',
          active: false,
          inputFeePpk: 100,
          finalExpiry: 200,
          conditionId: 'ab'.repeat(32),
          outcomeCollection: 'YES',
          outcomeCollectionId: 'cd'.repeat(32),
        },
      ],
    },
  )

  assert.throws(
    () =>
      selectTokenImportKeysetCandidates({
        request: { ...request, maxCandidates: 1 },
        regularResponse: { keysets: [{ id: V0_ID, unit: 'sat', active: true }] },
        conditionalResponse: {
          keysets: [{ id: REGULAR_FULL_ID, unit: 'sat', active: true }],
        },
      }),
    /candidate bound/,
  )
})

test('shared keyset response selection rejects malformed wire records and elapsed requests', () => {
  const request = {
    canonicalMintUrl: 'https://mint.example',
    encodedKeysetIds: [V0_ID],
    signal: new AbortController().signal,
    deadlineMs: Date.now() + 10_000,
    maxCandidates: 2,
  }

  for (const regularResponse of [
    null,
    {},
    { keysets: 'invalid' },
    { keysets: [null] },
    { keysets: [{ id: 42, unit: 'sat', active: true }] },
  ]) {
    assert.throws(
      () =>
        selectTokenImportKeysetCandidates({
          request,
          regularResponse,
          conditionalResponse: { keysets: [] },
        }),
      /invalid data/,
    )
  }

  assert.throws(
    () => assertTokenImportResolverRequestLive({ ...request, deadlineMs: 1 }, 1),
    /deadline elapsed/,
  )
  const controller = new AbortController()
  controller.abort()
  assert.throws(
    () => assertTokenImportResolverRequestLive({ ...request, signal: controller.signal }),
    /deadline elapsed/,
  )
})

test('shared response reader parses streamed JSON under an explicit byte cap', async () => {
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"keysets":'))
        controller.enqueue(new TextEncoder().encode('[]}'))
        controller.close()
      },
    }),
  )

  assert.deepEqual(await readBoundedTokenImportJsonResponse(response, 32), { keysets: [] })
})

test('shared response reader does not compare decompressed bytes to Content-Length', async () => {
  const payload = '{"keysets":[]}'
  const response = new Response(payload, {
    headers: { 'Content-Length': '7', 'Content-Encoding': 'gzip' },
  })

  assert.deepEqual(await readBoundedTokenImportJsonResponse(response, 32), { keysets: [] })
})

test('shared response reader stops once streamed JSON exceeds the byte cap', async () => {
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"keysets":['))
        controller.enqueue(new Uint8Array(32))
        controller.close()
      },
    }),
  )

  await assert.rejects(
    readBoundedTokenImportJsonResponse(response, 16),
    /response byte limit exceeded/,
  )
})

test('shared response reader requires an adapter-owned bounded body reader for fallback', async () => {
  const payload = new TextEncoder().encode('{"keysets":[]}')
  let boundedReadCalls = 0
  const fallback = {
    body: null,
    headers: new Headers({ 'Content-Length': String(payload.byteLength) }),
    async readBoundedBody(maximumBytes: number) {
      boundedReadCalls += 1
      assert.equal(maximumBytes, 32)
      return payload
    },
  }
  assert.deepEqual(await readBoundedTokenImportJsonResponse(fallback, 32), { keysets: [] })
  assert.equal(boundedReadCalls, 1)

  await assert.rejects(
    readBoundedTokenImportJsonResponse(
      {
        ...fallback,
        headers: new Headers({ 'Content-Length': '33' }),
      },
      32,
    ),
    /response byte limit exceeded/,
  )
  assert.equal(boundedReadCalls, 1)

  await assert.rejects(
    readBoundedTokenImportJsonResponse(
      {
        body: null,
        headers: new Headers({ 'Content-Length': String(payload.byteLength) }),
      },
      32,
    ),
    /adapter-owned bounded body reader/,
  )
})

test('preserves known inactive classification for regular and conditional proofs', async () => {
  const regular = await validateTokenImport({
    encodedToken: 'cashuA-regular-double',
    context: 'ordinary-sat',
    decode: () => token('https://mint.example', 'sat', [V0_ID]),
    resolveKeysets: matchingResolver('regular', V0_ID, 'sat', false),
  })
  const conditional = await validateTokenImport({
    encodedToken: 'cashuA-conditional-double',
    context: 'ctf-position-msat',
    decode: () => token('https://mint.example', 'msat', [CONDITIONAL_SHORT_ID]),
    resolveKeysets: matchingResolver('conditional', CONDITIONAL_FULL_ID, 'msat', false),
  })

  assert.equal(regular.hasInactiveProofs, true)
  assert.equal(regular.proofs[0]?.activity, 'inactive')
  assert.equal(conditional.hasInactiveProofs, true)
  assert.equal(conditional.proofs[0]?.source, 'conditional')
})

test('closed contexts enforce exact token, keyset, and source agreement', async () => {
  const cases: Array<{
    context: TokenImportContext
    decoded: Token
    resolver: ResolveTokenImportKeysets
    code: TokenImportValidationError['code']
  }> = [
    {
      context: 'ordinary-sat',
      decoded: token('https://mint.example', 'SAT'),
      resolver: matchingResolver(),
      code: 'unsupported_unit',
    },
    {
      context: 'ordinary-sat',
      decoded: token('https://mint.example', 'msat'),
      resolver: matchingResolver('regular', V0_ID, 'msat'),
      code: 'unit_mismatch',
    },
    {
      context: 'ordinary-sat',
      decoded: token(),
      resolver: matchingResolver('regular', V0_ID, 'msat'),
      code: 'unit_mismatch',
    },
    {
      context: 'ordinary-sat',
      decoded: token(),
      resolver: matchingResolver('conditional', V0_ID, 'sat'),
      code: 'source_mismatch',
    },
    {
      context: 'ctf-position-msat',
      decoded: token('https://mint.example', 'msat', [CONDITIONAL_SHORT_ID]),
      resolver: matchingResolver('regular', CONDITIONAL_FULL_ID, 'msat'),
      code: 'source_mismatch',
    },
  ]
  for (const item of cases) {
    await expectCode(
      validateTokenImport({
        encodedToken: 'cashuA-test-double',
        context: item.context,
        decode: () => item.decoded,
        resolveKeysets: item.resolver,
      }),
      item.code,
    )
  }

  const collateral = await validateTokenImport({
    encodedToken: 'cashuA-collateral-double',
    context: 'ctf-collateral-msat',
    decode: () => token('https://mint.example', 'msat', [REGULAR_SHORT_ID]),
    resolveKeysets: matchingResolver('regular', REGULAR_FULL_ID, 'msat'),
  })
  assert.equal(collateral.proofs[0]?.source, 'regular')
})

test('product-wallet helper decodes once and derives one closed context from unit and source', async () => {
  const cases = [
    {
      decoded: token('https://mint.example', 'msat', [CONDITIONAL_SHORT_ID]),
      resolver: matchingResolver('conditional', CONDITIONAL_FULL_ID, 'msat'),
      context: 'ctf-position-msat',
    },
    {
      decoded: token('https://mint.example', 'msat', [REGULAR_SHORT_ID]),
      resolver: matchingResolver('regular', REGULAR_FULL_ID, 'msat'),
      context: 'ctf-collateral-msat',
    },
  ] as const

  for (const item of cases) {
    let decodeCalls = 0
    const result = await validateProductWalletTokenImport({
      encodedToken: 'cashuA-product-wallet-double',
      decode: () => {
        decodeCalls += 1
        return item.decoded
      },
      resolveKeysets: item.resolver,
    })
    assert.equal(result.context, item.context)
    assert.equal(decodeCalls, 1)
  }
})

test('product-wallet helper rejects sat before keyset resolution', async () => {
  let resolverCalls = 0
  await expectCode(
    validateProductWalletTokenImport({
      encodedToken: getEncodedToken(token('https://mint.example', 'sat', [V0_ID])),
      resolveKeysets: async () => {
        resolverCalls += 1
        return lookup()
      },
    }),
    'unsupported_unit',
  )
  assert.equal(resolverCalls, 0)
})

test('product-wallet helper rejects oversized input before decoding or resolving', async () => {
  let decodeCalls = 0
  let resolverCalls = 0
  await expectCode(
    validateProductWalletTokenImport({
      encodedToken: 'cashuA-product-wallet-token-over-bound',
      bounds: { maxEncodedBytes: 16 },
      decode: () => {
        decodeCalls += 1
        return token('https://mint.example', 'msat', [REGULAR_SHORT_ID])
      },
      resolveKeysets: async () => {
        resolverCalls += 1
        return lookup([metadata(REGULAR_FULL_ID, 'msat')])
      },
    }),
    'encoded_too_large',
  )
  assert.equal(decodeCalls, 0)
  assert.equal(resolverCalls, 0)
})

test('product-wallet helper rejects mapped private addresses before resolver access', async () => {
  for (const address of ['127.0.0.1', '10.0.0.1', '169.254.1.1']) {
    let resolverCalls = 0
    await assert.rejects(
      validateProductWalletTokenImport({
        encodedToken: 'cashuA-product-wallet-double',
        decode: () => token(`https://[::ffff:${address}]`, 'msat', [REGULAR_SHORT_ID]),
        resolveKeysets: async () => {
          resolverCalls += 1
          return lookup([metadata(REGULAR_FULL_ID, 'msat')])
        },
      }),
      TokenImportValidationError,
    )
    assert.equal(resolverCalls, 0)
  }

  const publicAddress = await validateProductWalletTokenImport({
    encodedToken: 'cashuA-product-wallet-double',
    decode: () => token('https://[::ffff:8.8.8.8]', 'msat', [REGULAR_SHORT_ID]),
    resolveKeysets: matchingResolver('regular', REGULAR_FULL_ID, 'msat'),
  })
  assert.deepEqual(publicAddress.canonicalMintUrls, ['https://[::ffff:808:808]'])
})

test('product-wallet helper rejects conditional sat and mixed-source msat imports', async () => {
  await expectCode(
    validateProductWalletTokenImport({
      encodedToken: 'cashuA-conditional-sat-double',
      decode: () => token('https://mint.example', 'sat', [CONDITIONAL_SHORT_ID]),
      resolveKeysets: matchingResolver('conditional', CONDITIONAL_FULL_ID, 'sat'),
    }),
    'unsupported_unit',
  )

  await expectCode(
    validateProductWalletTokenImport({
      encodedToken: 'cashuA-mixed-source-double',
      decode: () => token('https://mint.example', 'msat', [REGULAR_SHORT_ID, CONDITIONAL_SHORT_ID]),
      resolveKeysets: async () =>
        lookup([metadata(REGULAR_FULL_ID, 'msat')], [metadata(CONDITIONAL_FULL_ID, 'msat')]),
    }),
    'source_mismatch',
  )
})

test('rejects zero, multiple, and cross-source prefix matches', async () => {
  const secondCollision = `${REGULAR_SHORT_ID}${'ff'.repeat(25)}`
  const base = {
    encodedToken: 'cashuA-prefix-double',
    context: 'ordinary-sat' as const,
    decode: () => token('https://mint.example', 'sat', [REGULAR_SHORT_ID]),
  }
  await expectCode(
    validateTokenImport({ ...base, resolveKeysets: async () => lookup() }),
    'unknown_keyset',
  )
  await expectCode(
    validateTokenImport({
      ...base,
      resolveKeysets: async () => lookup([metadata(REGULAR_FULL_ID), metadata(secondCollision)]),
    }),
    'ambiguous_keyset',
  )
  await expectCode(
    validateTokenImport({
      ...base,
      resolveKeysets: async () => lookup([metadata(REGULAR_FULL_ID)], [metadata(secondCollision)]),
    }),
    'source_mismatch',
  )
})

test('rejects malformed keyset length/case and spoofed resolver candidates', async () => {
  const malformedDecoded = ['01abcd', V0_ID.toUpperCase()]
  for (const id of malformedDecoded) {
    let resolverCalls = 0
    await expectCode(
      validateTokenImport({
        encodedToken: 'cashuA-malformed-double',
        context: 'ordinary-sat',
        decode: () => token('https://mint.example', 'sat', [id]),
        resolveKeysets: async () => {
          resolverCalls += 1
          return lookup()
        },
      }),
      'invalid_token',
    )
    assert.equal(resolverCalls, 0)
  }

  await expectCode(
    validateTokenImport({
      encodedToken: 'cashuA-spoof-double',
      context: 'ordinary-sat',
      decode: () => token('https://mint.example', 'sat', [REGULAR_SHORT_ID]),
      resolveKeysets: async () => lookup([metadata(`${REGULAR_SHORT_ID}${'GG'.repeat(25)}`)]),
    }),
    'spoofed_keyset_metadata',
  )
})

test('rejects insecure and literal private targets before resolver access', async () => {
  const targets = [
    'http://mint.example',
    'http://127.0.0.1:8080',
    'https://127.0.0.1:8443',
    'https://10.0.0.1',
    'https://169.254.1.1',
    'https://[fc00::1]',
    'https://user:password@mint.example',
    'https://mint.example?',
    'https://mint.example#',
  ]
  for (const mintUrl of targets) {
    let resolverCalls = 0
    await assert.rejects(
      validateTokenImport({
        encodedToken: 'cashuA-target-double',
        context: 'ordinary-sat',
        decode: () => token(mintUrl),
        resolveKeysets: async () => {
          resolverCalls += 1
          return lookup()
        },
      }),
      TokenImportValidationError,
    )
    assert.equal(resolverCalls, 0)
  }

  const allowed = await validateTokenImport({
    encodedToken: 'cashuA-loopback-double',
    context: 'ordinary-sat',
    decode: () => token('http://127.0.0.1:8080'),
    allowInsecureLoopbackHttp: true,
    resolveKeysets: matchingResolver(),
  })
  assert.deepEqual(allowed.canonicalMintUrls, ['http://127.0.0.1:8080'])
})

test('exact keyset classification requires explicit loopback HTTP permission', () => {
  const canonicalMintUrl = 'http://127.0.0.1:8080'
  const input = {
    lookup: {
      canonicalMintUrl,
      freshness: 'fresh' as const,
      regularKeysets: [metadata(REGULAR_FULL_ID)],
      conditionalKeysets: [],
    },
    canonicalMintUrl,
    keysetIds: [REGULAR_FULL_ID],
    unit: 'sat' as const,
    maxCandidates: 4,
  }

  assert.throws(
    () => classifyExactTokenImportKeysets(input),
    /loopback HTTP requires explicit development permission/,
  )
  assert.equal(
    classifyExactTokenImportKeysets({
      ...input,
      allowInsecureLoopbackHttp: true,
    })[0]?.keysetId,
    REGULAR_FULL_ID,
  )
})

test('paged conditional discovery follows opaque cursors across a large registry without a fixed page ceiling', async () => {
  const prefix = REGULAR_SHORT_ID
  const registry = Array.from({ length: 1_700 }, (_, index) =>
    conditionalKeyset(`01${index.toString(16).padStart(64, '0')}`, index),
  )
  registry[1_650] = conditionalKeyset(REGULAR_FULL_ID, 1_650)
  const queries: Array<{ limit: number; cursor?: string }> = []

  const result = await selectPagedTokenImportKeysetCandidates({
    request: keysetRequest([prefix], { maxCandidates: 1 }),
    regularResponse: Promise.resolve({ keysets: [] }),
    fetchConditionalPage: async (query) => {
      queries.push(query)
      const offset = query.cursor === undefined ? 0 : Number(query.cursor)
      return {
        keysets: registry.slice(offset, offset + query.limit),
        next_cursor: offset + query.limit < registry.length ? String(offset + query.limit) : null,
      }
    },
  })

  assert.equal(queries.length, 17)
  assert.deepEqual(result.conditionalKeysets, [metadata(REGULAR_FULL_ID)])
  assert.equal(queries[0]?.cursor, undefined)
  assert.equal(queries[1]?.cursor, '100')
})

test('paged conditional discovery preserves a later prefix collision', async () => {
  const prefix = REGULAR_SHORT_ID
  const collision = `${prefix}${'ff'.repeat(25)}`
  const firstPage = Array.from({ length: 100 }, (_, index) =>
    conditionalKeyset(`01${index.toString(16).padStart(64, '0')}`, index),
  )
  firstPage[99] = conditionalKeyset(REGULAR_FULL_ID, 99, { unit: 'msat' })

  const candidates = await selectPagedTokenImportKeysetCandidates({
    request: keysetRequest([prefix]),
    regularResponse: Promise.resolve({ keysets: [] }),
    fetchConditionalPage: async (query) =>
      query.cursor === undefined
        ? { keysets: firstPage, next_cursor: 'page-two' }
        : {
            next_cursor: null,
            keysets: [firstPage[99], conditionalKeyset(collision, 100, { unit: 'msat' })],
          },
  })

  assert.deepEqual(
    candidates.conditionalKeysets.map(({ keysetId }) => keysetId).sort(),
    [REGULAR_FULL_ID, collision].sort(),
  )
  await expectCode(
    validateTokenImport({
      encodedToken: 'cashuA-paged-prefix-collision-double',
      context: 'ctf-position-msat',
      decode: () => token('https://mint.example', 'msat', [prefix]),
      resolveKeysets: async () => candidates,
    }),
    'ambiguous_keyset',
  )
})

test('paged conditional discovery rejects a repeated cursor on a same-timestamp page', async () => {
  const sameTimestampPage = Array.from({ length: 100 }, (_, index) =>
    conditionalKeyset(`01${index.toString(16).padStart(64, '0')}`, 7),
  )
  let calls = 0
  await expectCode(
    selectPagedTokenImportKeysetCandidates({
      request: keysetRequest([REGULAR_SHORT_ID]),
      regularResponse: Promise.resolve({ keysets: [] }),
      fetchConditionalPage: async () => {
        calls += 1
        return { keysets: sameTimestampPage, next_cursor: 'repeat' }
      },
    }),
    'keyset_resolution_indeterminate',
  )
  assert.equal(calls, 2)
})

test('paged conditional discovery rejects conflicting metadata for a repeated matching id', async () => {
  const firstPage = Array.from({ length: 100 }, (_, index) =>
    conditionalKeyset(`01${index.toString(16).padStart(64, '0')}`, index),
  )
  firstPage[99] = conditionalKeyset(REGULAR_FULL_ID, 99)

  await expectCode(
    selectPagedTokenImportKeysetCandidates({
      request: keysetRequest([REGULAR_SHORT_ID]),
      regularResponse: Promise.resolve({ keysets: [] }),
      fetchConditionalPage: async (query) =>
        query.cursor === undefined
          ? { keysets: firstPage, next_cursor: 'page-two' }
          : {
              next_cursor: null,
              keysets: [
                conditionalKeyset(REGULAR_FULL_ID, 99, { active: false }),
                conditionalKeyset(`${REGULAR_SHORT_ID}${'cd'.repeat(25)}`, 100),
              ],
            },
    }),
    'spoofed_keyset_metadata',
  )
})

test('paged conditional discovery rejects malformed page timestamps and ordering', async () => {
  const cases = [
    [conditionalKeyset(REGULAR_FULL_ID, Number.NaN)],
    [
      conditionalKeyset(REGULAR_FULL_ID, 2),
      conditionalKeyset(`${REGULAR_SHORT_ID}${'cd'.repeat(25)}`, 1),
    ],
  ]
  for (const keysets of cases) {
    await expectCode(
      selectPagedTokenImportKeysetCandidates({
        request: keysetRequest([REGULAR_SHORT_ID]),
        regularResponse: Promise.resolve({ keysets: [] }),
        fetchConditionalPage: async () => ({ keysets, next_cursor: null }),
      }),
      'keyset_resolution_indeterminate',
    )
  }
})

test('paged conditional discovery enforces the combined candidate cap incrementally', async () => {
  await expectCode(
    selectPagedTokenImportKeysetCandidates({
      request: keysetRequest([REGULAR_SHORT_ID], { maxCandidates: 1 }),
      regularResponse: Promise.resolve({
        keysets: [{ id: REGULAR_FULL_ID, unit: 'sat', active: true }],
      }),
      fetchConditionalPage: async () => ({
        next_cursor: null,
        keysets: [conditionalKeyset(`${REGULAR_SHORT_ID}${'ff'.repeat(25)}`, 0)],
      }),
    }),
    'resolver_response_too_large',
  )
})

test('paged conditional discovery checks request liveness after each page', async () => {
  const controller = new AbortController()
  let calls = 0
  await assert.rejects(
    selectPagedTokenImportKeysetCandidates({
      request: keysetRequest([REGULAR_SHORT_ID], { signal: controller.signal }),
      regularResponse: Promise.resolve({ keysets: [] }),
      fetchConditionalPage: async () => {
        calls += 1
        controller.abort()
        return { keysets: [], next_cursor: null }
      },
    }),
    /Mint keyset lookup deadline elapsed/,
  )
  assert.equal(calls, 1)
})

test('resolver timeout and caller cancellation fail closed', async () => {
  const pendingResolver: ResolveTokenImportKeysets = ({ signal }) =>
    new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
    })
  await expectCode(
    validateTokenImport({
      encodedToken: 'cashuA-timeout-double',
      context: 'ordinary-sat',
      decode: () => token(),
      resolveKeysets: pendingResolver,
      bounds: { resolverTimeoutMs: 10 },
    }),
    'keyset_resolution_indeterminate',
  )

  const controller = new AbortController()
  let resolverCalls = 0
  controller.abort()
  await expectCode(
    validateTokenImport({
      encodedToken: 'cashuA-cancel-double',
      context: 'ordinary-sat',
      decode: () => token(),
      resolveKeysets: async () => {
        resolverCalls += 1
        return lookup()
      },
      signal: controller.signal,
    }),
    'keyset_resolution_indeterminate',
  )
  assert.equal(resolverCalls, 0)
})

test('distinguishes stale, indeterminate, oversized, and malformed lookup results', async () => {
  const base = {
    encodedToken: 'cashuA-resolution-double',
    context: 'ordinary-sat' as const,
    decode: () => token(),
  }
  await expectCode(
    validateTokenImport({
      ...base,
      resolveKeysets: async () => ({
        freshness: 'stale',
        regularKeysets: [metadata(V0_ID)],
        conditionalKeysets: [],
      }),
    }),
    'stale_keyset_metadata',
  )
  await expectCode(
    validateTokenImport({
      ...base,
      resolveKeysets: async () => {
        throw new Error('offline')
      },
    }),
    'keyset_resolution_indeterminate',
  )
  await expectCode(
    validateTokenImport({
      ...base,
      bounds: { maxResolverCandidates: 1 },
      resolveKeysets: async () => lookup([metadata(V0_ID), metadata(V0_ID)]),
    }),
    'resolver_response_too_large',
  )
  await expectCode(
    validateTokenImport({
      ...base,
      resolveKeysets: async () => lookup([metadata(V0_ID, null as never)]),
    }),
    'unsupported_unit',
  )
  await expectCode(
    validateTokenImport({
      ...base,
      resolveKeysets: async () => lookup([metadata(V0_ID, 'usd')]),
    }),
    'unsupported_unit',
  )
  await expectCode(
    validateTokenImport({
      ...base,
      resolveKeysets: async () => lookup([metadata(V0_ID, 'sat', 'true')]),
    }),
    'spoofed_keyset_metadata',
  )
})

test('bounded property sweep accepts every proof count through a configured boundary', async () => {
  const maxProofs = 32
  for (let count = 1; count <= maxProofs; count += 1) {
    const result = await validateTokenImport({
      encodedToken: `cashuA-${count}`,
      context: 'ordinary-sat',
      decode: () =>
        token(
          'https://mint.example',
          'sat',
          Array.from({ length: count }, () => V0_ID),
        ),
      resolveKeysets: matchingResolver(),
      bounds: { maxProofs },
    })
    assert.equal(result.proofs.length, count)
  }
  assert.equal(DEFAULT_TOKEN_IMPORT_BOUNDS.maxEncodedBytes, 100 * 1_024)
})
