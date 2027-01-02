import assert from 'node:assert/strict'
import test from 'node:test'
import {
  Amount,
  CheckStateEnum,
  OutputData,
  StaleKeysetError,
  hashToCurve,
  type Proof,
  type ProofState,
  type MintPreview,
  type MeltPreview,
  type MeltQuoteResponse,
  type SwapPreview,
  type ConditionalSwapPreview,
} from '@cashu/cashu-ts'
import {
  decodeDurableWalletOperation,
  deriveDurableWalletOperationAuthority,
  requireDurableWalletOperationFromCustody,
  runDurableWalletMintOperation,
  runDurableWalletReceiveOperation,
  runDurableWalletSendOperation,
  hydrateDurableWalletMintPreview,
  hydrateDurableWalletSendPreview,
  serializeDurableWalletMintOperation,
  serializeDurableWalletMeltOperation,
  serializeDurableWalletProof,
  serializeDurableWalletReceiveOperation,
  serializeDurableWalletSendOperation,
  toDurableCustodyProofOperationInput,
  type DurableWalletMintOperationSnapshot,
  type DurableWalletMintOperationStore,
  type DurableWalletReceiveOperationSnapshot,
  type DurableWalletReceiveOperationStore,
  type DurableWalletSendOperationSnapshot,
  type DurableWalletSendOperationStore,
} from '../src/durableWalletOperation.ts'
import { serializeDurableCustodyOutput } from '../src/durableCustodyProofOperation.ts'
import { requireDurableWalletProofTransition } from '../src/durableWalletProofTransition.ts'

const KEYSET_ID = `01${'aa'.repeat(32)}`
const V3_KEYSET_ID = `02${'aa'.repeat(32)}`

test('wallet proof serialization treats an explicit null DLEQ as absent', () => {
  const serialized = serializeDurableWalletProof({
    id: KEYSET_ID,
    amount: Amount.from('2'),
    secret: 'input-secret',
    C: 'input-C',
    dleq: null,
  } as unknown as Proof)

  assert.equal(serialized.dleq, null)
})

test('wallet mint preview roundtrips exact request and private output authority', () => {
  const output = OutputData.createSingleData('2', KEYSET_ID, 'mint-output', 3n)
  const preview: MintPreview<{ quote: string; expiry: number }> = {
    method: 'bolt11',
    payload: {
      quote: 'quote-1',
      outputs: [output.blindedMessage],
      signature: 'quote-signature',
    },
    outputData: [output],
    keysetId: KEYSET_ID,
    quote: { quote: 'quote-1', expiry: 123 },
  }
  const operation = serializeDurableWalletMintOperation({
    operationId: 'wallet-mint-1',
    mintUrl: 'https://mint.example',
    unit: 'sat',
    preview,
  })

  const hydrated = hydrateDurableWalletMintPreview(operation)

  assert.deepEqual(
    serializeDurableWalletMintOperation({
      operationId: operation.operationId,
      mintUrl: operation.mintUrl,
      unit: operation.unit,
      preview: hydrated,
    }),
    operation,
  )
  assert.equal(hydrated.outputData[0] instanceof OutputData, true)
  assert.throws(
    () =>
      decodeDurableWalletOperation({
        ...operation,
        preview: {
          ...operation.preview,
          payload: {
            ...operation.preview.payload,
            outputs: [{ ...operation.preview.payload.outputs[0], B_: 'foreign' }],
          },
        },
      }),
    /conflicts/,
  )
})

test('wallet melt accepts a realistic NUT-08 zero blank through custody serialization and decoding', () => {
  const blank = OutputData.createSingleData(0, KEYSET_ID, 'melt-blank', 7n)
  const serializedBlank = serializeDurableCustodyOutput(blank)
  const operation = decodeDurableWalletOperation({
    schemaVersion: 1,
    operationId: 'wallet-melt-blank',
    kind: 'wallet-melt',
    mintUrl: 'https://mint.example',
    unit: 'msat',
    preview: {
      method: 'bolt11',
      inputs: [walletSend().preview.inputs[0]],
      outputData: [{ ...serializedBlank, ephemeralE: serializedBlank.ephemeralE ?? null }],
      keysetId: KEYSET_ID,
      quote: { quote: 'melt-quote', amount: '10' },
      requestOptions: { preferAsync: false, extraPayload: {} },
    },
  })

  assert.equal(operation.kind, 'wallet-melt')
  assert.equal(operation.preview.outputData[0]?.blindedMessage.amount, '0')
  const custody = toDurableCustodyProofOperationInput(operation)
  const recovered = requireDurableWalletOperationFromCustody(custody)
  assert.equal(recovered.kind, 'wallet-melt')
  assert.equal(recovered.preview.outputData[0]?.blindedMessage.amount, '0')
})

test('wallet melt serializer preserves the exact msat BOLT11 preview representation', () => {
  const input: Proof = {
    id: KEYSET_ID,
    amount: Amount.from('2'),
    secret: 'melt-input',
    C: 'melt-input-signature',
  }
  const blank = OutputData.createSingleData(0, KEYSET_ID, 'melt-blank', 7n)
  const quote: MeltQuoteResponse = {
    quote: 'melt-quote',
    amount: Amount.from('10'),
    unit: 'msat',
    state: 'UNPAID',
    expiry: 123,
    request: 'lnbc-invoice',
    fee_reserve: Amount.from('1'),
    payment_preimage: null,
  }
  const preview: MeltPreview<MeltQuoteResponse> = {
    method: 'bolt11',
    inputs: [input],
    outputData: [blank],
    keysetId: KEYSET_ID,
    quote,
  }
  const operation = serializeDurableWalletMeltOperation({
    operationId: 'wallet-melt-exact',
    mintUrl: 'https://mint.example',
    unit: 'msat',
    preview,
  })
  const serializedBlank = serializeDurableCustodyOutput(blank)

  assert.deepEqual(operation, {
    schemaVersion: 1,
    operationId: 'wallet-melt-exact',
    kind: 'wallet-melt',
    mintUrl: 'https://mint.example',
    unit: 'msat',
    preview: {
      method: 'bolt11',
      inputs: [
        {
          id: KEYSET_ID,
          amount: '2',
          secret: 'melt-input',
          C: 'melt-input-signature',
          dleq: null,
          p2pkE: null,
          witness: null,
        },
      ],
      outputData: [{ ...serializedBlank, ephemeralE: serializedBlank.ephemeralE ?? null }],
      keysetId: KEYSET_ID,
      quote: { quote: 'melt-quote', amount: '10' },
      requestOptions: { preferAsync: false, extraPayload: {} },
    },
  })

  assert.throws(
    () =>
      serializeDurableWalletMeltOperation({
        operationId: 'bad-unit',
        mintUrl: 'https://mint.example',
        unit: 'sat',
        preview,
      }),
    /requires msat/,
  )
  assert.throws(
    () =>
      serializeDurableWalletMeltOperation({
        operationId: 'bad-method',
        mintUrl: 'https://mint.example',
        unit: 'msat',
        preview: { ...preview, method: 'bolt12' },
      }),
    /requires bolt11/,
  )
})

test('wallet melt stores the on-chain fee index in the request payload, and a BOLT11 record keeps none', () => {
  const blank = OutputData.createSingleData(0, KEYSET_ID, 'melt-blank', 7n)
  const preview: MeltPreview<Pick<MeltQuoteResponse, 'quote' | 'amount'>> = {
    method: 'onchain',
    inputs: [{ id: KEYSET_ID, amount: Amount.from('2'), secret: 'melt-input', C: 'melt-input-c' }],
    outputData: [blank],
    keysetId: KEYSET_ID,
    quote: { quote: 'onchain-quote', amount: Amount.from('10') },
  }
  const serialize = (method: string, feeIndex?: number) =>
    serializeDurableWalletMeltOperation({
      operationId: 'wallet-melt-onchain',
      mintUrl: 'https://mint.example',
      unit: 'msat',
      preview: { ...preview, method },
      ...(feeIndex === undefined ? {} : { feeIndex }),
    })
  const operation = serialize('onchain', 3)
  assert.equal(operation.preview.method, 'onchain')
  assert.deepEqual(operation.preview.requestOptions, {
    preferAsync: false,
    extraPayload: { fee_index: 3 },
  })
  assert.deepEqual(decodeDurableWalletOperation(structuredClone(operation)), operation)
  assert.throws(() => serialize('onchain'), /fee index/)
  assert.throws(() => serialize('bolt11', 0), /fee index/)

  const withOptions = (method: string, requestOptions: unknown) =>
    decodeDurableWalletOperation({
      ...structuredClone(operation),
      preview: { ...structuredClone(operation.preview), method, requestOptions },
    })
  assert.deepEqual(
    withOptions('bolt11', { preferAsync: false, extraPayload: {} }).preview.requestOptions,
    { preferAsync: false, extraPayload: {} },
  )
  for (const [method, requestOptions] of [
    ['bolt11', { preferAsync: false, extraPayload: { fee_index: 0 } }],
    ['bolt11', { preferAsync: true, extraPayload: {} }],
    ['onchain', { preferAsync: false, extraPayload: {} }],
    ['onchain', { preferAsync: true, extraPayload: { fee_index: 0 } }],
    ['onchain', { preferAsync: false, extraPayload: { fee_index: -1 } }],
    ['onchain', { preferAsync: false, extraPayload: { fee_index: 1.5 } }],
    ['onchain', { preferAsync: false, extraPayload: { fee_index: '1' } }],
    ['onchain', { preferAsync: false, extraPayload: { fee_index: 2 ** 32 } }],
    ['onchain', { preferAsync: false, extraPayload: { fee_index: 0, other: 1 } }],
    ['bolt12', { preferAsync: false, extraPayload: {} }],
  ] as const) {
    assert.throws(
      () => withOptions(method, requestOptions),
      /durable wallet/,
      JSON.stringify(requestOptions),
    )
  }
})

test('wallet mint, send, and receive output serializers still reject zero amounts', () => {
  const blank = OutputData.createSingleData(0, KEYSET_ID, 'zero-output', 7n)
  const positive = OutputData.createSingleData(1, KEYSET_ID, 'positive-output', 8n)
  const input = {
    id: KEYSET_ID,
    amount: Amount.from(1),
    secret: 'input-secret',
    C: 'input-C',
  } as Proof

  assert.throws(
    () =>
      serializeDurableWalletMintOperation({
        operationId: 'wallet-mint-zero-output',
        mintUrl: 'https://mint.example',
        unit: 'sat',
        preview: {
          method: 'bolt11',
          payload: { quote: 'quote', outputs: [blank.blindedMessage] },
          outputData: [blank],
          keysetId: KEYSET_ID,
          quote: { quote: 'quote' },
        },
      }),
    /blinded amount is invalid/,
  )
  assert.throws(
    () =>
      serializeDurableWalletSendOperation({
        operationId: 'wallet-send-zero-output',
        mintUrl: 'https://mint.example',
        unit: 'sat',
        preview: {
          amount: Amount.from(1),
          fees: Amount.zero(),
          keysetId: KEYSET_ID,
          inputs: [input],
          sendOutputs: [positive, blank],
          keepOutputs: [],
          unselectedProofs: [],
        },
      }),
    /blinded amount is invalid/,
  )
  assert.throws(
    () =>
      serializeDurableWalletReceiveOperation({
        operationId: 'wallet-receive-zero-output',
        mintUrl: 'https://mint.example',
        unit: 'sat',
        preview: {
          amount: Amount.from(1),
          fees: Amount.zero(),
          keysetId: KEYSET_ID,
          inputs: [input],
          keepOutputs: [blank],
        },
      }),
    /blinded amount is invalid/,
  )

  const serializedPositive = serializeDurableCustodyOutput(positive)
  const serializedBlank = serializeDurableCustodyOutput(blank)
  assert.throws(
    () =>
      decodeDurableWalletOperation({
        ...walletSend(),
        preview: {
          ...walletSend().preview,
          sendOutputs: [
            { ...serializedPositive, ephemeralE: serializedPositive.ephemeralE ?? null },
            { ...serializedBlank, ephemeralE: serializedBlank.ephemeralE ?? null },
          ],
        },
      }),
    /blinded amount is invalid/,
  )
})

test('wallet send runner executes only the persisted input and output authority', async () => {
  const input: Proof = {
    id: KEYSET_ID,
    amount: Amount.from('2'),
    secret: 'send-input',
    C: 'input-C',
  }
  const sendOutput = OutputData.createSingleData('2', KEYSET_ID, 'send-output', 2n)
  const operation = serializeDurableWalletSendOperation({
    operationId: 'wallet-send-runner',
    mintUrl: 'https://mint.example',
    unit: 'sat',
    preview: {
      amount: Amount.from('2'),
      fees: Amount.from('0'),
      keysetId: KEYSET_ID,
      inputs: [input],
      sendOutputs: [sendOutput],
      keepOutputs: [],
      unselectedProofs: [],
    },
  })
  const sent: Proof = {
    id: KEYSET_ID,
    amount: Amount.from('2'),
    secret: 'send-output',
    C: 'send-C',
  }
  let suppliedPreview: SwapPreview | null = null
  const snapshot: DurableWalletSendOperationSnapshot = {
    operation,
    state: 'prepared',
    result: null,
  }
  const store: DurableWalletSendOperationStore = {
    async loadOperation() {
      return snapshot
    },
    async persistCompletedResult(input) {
      assert.deepEqual(input.result.send, [sent])
      return 'completed'
    },
  }

  const result = await runDurableWalletSendOperation({
    mode: 'execute',
    operationId: operation.operationId,
    store,
    wallet: {
      async checkProofsStates() {
        throw new Error('execute must not classify inputs first')
      },
      async completeSwap(preview) {
        suppliedPreview = preview
        return { keep: [], send: [sent] }
      },
    },
    async restoreExactOutputs() {
      throw new Error('execute must not restore outputs')
    },
  })

  assert.equal(result.state, 'completed')
  assert.deepEqual(suppliedPreview, hydrateDurableWalletSendPreview(operation))
})

test('wallet mint restart replays only the persisted preview', async () => {
  const operation = mintOperation('restart')
  const result = mintResult(operation)
  const harness = mintHarness({ operation, result })

  const settled = await runDurableWalletMintOperation({
    mode: 'recover',
    operationId: operation.operationId,
    store: harness.store,
    wallet: harness.wallet,
    restoreExactOutputs: harness.restoreExactOutputs,
  })

  assert.equal(settled.state, 'completed')
  assert.equal(harness.calls.completes, 1)
  assert.equal(harness.calls.restores, 0)
  assert.equal(harness.calls.persists, 1)
  assert.equal(
    new TextDecoder().decode(harness.completedPreview!.outputData[0]!.secret),
    operation.preview.outputData[0]!.secret,
  )
  assert.equal(
    harness.completedPreview!.payload.outputs[0]!.B_,
    operation.preview.payload.outputs[0]!.B_,
  )
})

test('wallet mint duplicate-output recovery requires an exact ISSUED quote', async () => {
  const operation = mintOperation('restore')
  const result = mintResult(operation)
  const harness = mintHarness({
    operation,
    result,
    completeError: duplicateMintOutputError(),
    restore: result,
  })

  await runDurableWalletMintOperation({
    mode: 'recover',
    operationId: operation.operationId,
    store: harness.store,
    wallet: harness.wallet,
    restoreExactOutputs: harness.restoreExactOutputs,
  })

  assert.equal(harness.calls.completes, 1)
  assert.equal(harness.calls.quoteChecks, 1)
  assert.deepEqual(harness.calls.quoteIds, [operation.preview.payload.quote])
  assert.equal(harness.calls.restores, 1)
  assert.equal(harness.calls.persists, 1)
  assert.equal(harness.restoredOutputs![0]!.secret, operation.preview.outputData[0]!.secret)
})

test('stale mint outputs restore only during recovery of an ISSUED quote', async () => {
  const operation = mintOperation('stale')
  const quoteResponse = { quote: operation.preview.payload.quote, state: 'PAID' }
  const harness = mintHarness({
    operation,
    result: mintResult(operation),
    completeError: new StaleKeysetError(true),
    quoteResponse,
  })
  const run = (mode: 'execute' | 'recover') =>
    runDurableWalletMintOperation({ ...harness, mode, operationId: operation.operationId })

  await assert.rejects(run('execute'), StaleKeysetError)
  assert.equal(harness.calls.quoteChecks, 0)
  assert.equal((await run('recover')).state, 'nonterminal')
  assert.equal(harness.calls.restores, 0)
  assert.equal(harness.calls.persists, 0)
  quoteResponse.state = 'ISSUED'
  assert.equal((await run('recover')).state, 'completed')
  assert.deepEqual(harness.restoredOutputs, operation.preview.outputData)
  assert.equal(harness.calls.persists, 1)
})

test('wallet mint duplicate-output recovery keeps the exact plan for unresolved quote evidence', async () => {
  for (const quoteResponse of [
    { quote: 'quote-unrelated', state: 'ISSUED' },
    { quote: 'quote-blocked', state: 'UNPAID' },
    { quote: 'quote-blocked', state: 'PAID' },
    { state: 'ISSUED' },
  ]) {
    const operation = mintOperation('blocked')
    const harness = mintHarness({
      operation,
      result: mintResult(operation),
      completeError: duplicateMintOutputError(),
      quoteResponse,
    })

    const result = await runDurableWalletMintOperation({
      mode: 'recover',
      operationId: operation.operationId,
      store: harness.store,
      wallet: harness.wallet,
      restoreExactOutputs: harness.restoreExactOutputs,
    })

    assert.equal(result.state, 'nonterminal')
    assert.equal(harness.calls.restores, 0)
    assert.equal(harness.calls.persists, 0)
  }

  const foreignMint = mintOperation('foreign-mint')
  const foreignMintHarness = mintHarness({
    operation: foreignMint,
    result: mintResult(foreignMint),
    completeError: duplicateMintOutputError(),
    walletMintUrl: 'https://other.example',
  })
  const foreignMintResult = await runDurableWalletMintOperation({
    mode: 'recover',
    operationId: foreignMint.operationId,
    store: foreignMintHarness.store,
    wallet: foreignMintHarness.wallet,
    restoreExactOutputs: foreignMintHarness.restoreExactOutputs,
  })
  assert.equal(foreignMintResult.state, 'nonterminal')
  assert.equal(foreignMintHarness.calls.restores, 0)
  assert.equal(foreignMintHarness.calls.persists, 0)

  const operation = mintOperation('lookup-failed')
  const harness = mintHarness({
    operation,
    result: mintResult(operation),
    completeError: duplicateMintOutputError(),
    quoteError: new Error('mint unavailable'),
  })
  const result = await runDurableWalletMintOperation({
    mode: 'recover',
    operationId: operation.operationId,
    store: harness.store,
    wallet: harness.wallet,
    restoreExactOutputs: harness.restoreExactOutputs,
  })
  assert.equal(result.state, 'nonterminal')
  assert.equal(harness.calls.restores, 0)
  assert.equal(harness.calls.persists, 0)
})

function mintOperation(suffix: string) {
  const output = OutputData.createSingleData('2', KEYSET_ID, `mint-output-${suffix}`, 3n)
  return serializeDurableWalletMintOperation({
    operationId: `wallet-mint-${suffix}`,
    mintUrl: 'https://mint.example',
    unit: 'sat',
    preview: {
      method: 'bolt11',
      payload: { quote: `quote-${suffix}`, outputs: [output.blindedMessage] },
      outputData: [output],
      keysetId: KEYSET_ID,
      quote: { quote: `quote-${suffix}` },
    },
  })
}

function mintResult(operation: ReturnType<typeof mintOperation>): Proof[] {
  return operation.preview.outputData.map((output, index) => ({
    id: output.blindedMessage.id,
    amount: Amount.from(output.blindedMessage.amount),
    secret: output.secret,
    C: `mint-signature-${index}`,
  }))
}

function duplicateMintOutputError(): Error {
  return Object.assign(new Error('Blinded message already signed or pending'), {
    name: 'MintOperationError',
    status: 400,
  })
}

function mintHarness(input: {
  operation: ReturnType<typeof mintOperation>
  result: Proof[]
  completeError?: Error
  restore?: Proof[]
  quoteResponse?: unknown
  quoteError?: Error
  walletMintUrl?: string
}) {
  const calls = {
    loads: 0,
    completes: 0,
    quoteChecks: 0,
    quoteIds: [] as string[],
    restores: 0,
    persists: 0,
  }
  let completedPreview: MintPreview<{ quote: string; expiry?: number | null }> | null = null
  let restoredOutputs: readonly { secret: string }[] | null = null
  const snapshot: DurableWalletMintOperationSnapshot = {
    operation: input.operation,
    state: 'prepared',
    result: null,
  }
  const store: DurableWalletMintOperationStore = {
    loadOperation: async () => {
      calls.loads += 1
      return snapshot
    },
    persistCompletedResult: async () => {
      calls.persists += 1
      return 'completed'
    },
  }
  return {
    calls,
    store,
    wallet: {
      mint: { mintUrl: input.walletMintUrl ?? input.operation.mintUrl },
      checkMintQuote: async (quoteId: string) => {
        calls.quoteChecks += 1
        calls.quoteIds.push(quoteId)
        if (input.quoteError) throw input.quoteError
        if (input.quoteResponse !== undefined) return input.quoteResponse as never
        return { quote: input.operation.preview.payload.quote, state: 'ISSUED' } as never
      },
      completeMint: async (preview: MintPreview<{ quote: string; expiry?: number | null }>) => {
        calls.completes += 1
        completedPreview = preview
        if (input.completeError) throw input.completeError
        return input.result
      },
    },
    restoreExactOutputs: async ({ outputs }: { outputs: readonly { secret: string }[] }) => {
      calls.restores += 1
      restoredOutputs = outputs
      return input.restore ?? input.result
    },
    get completedPreview() {
      return completedPreview
    },
    get restoredOutputs() {
      return restoredOutputs
    },
  }
}

function walletSend() {
  return {
    schemaVersion: 1,
    operationId: 'wallet-send-1',
    kind: 'wallet-send',
    mintUrl: 'https://mint.example',
    unit: 'sat',
    preview: {
      amount: '1',
      fees: '0',
      keysetId: KEYSET_ID,
      inputs: [
        {
          id: KEYSET_ID,
          amount: '1',
          secret: 'input-secret',
          C: 'input-signature',
          dleq: null,
          p2pkE: null,
          witness: null,
        },
      ],
      sendOutputs: [
        {
          blindedMessage: { amount: '1', id: KEYSET_ID, B_: 'blinded-1' },
          blindingFactor: 'blinding-1',
          secret: 'output-secret',
          ephemeralE: null,
        },
      ],
      keepOutputs: [],
      unselectedProofs: [],
    },
  } as const
}

test('wallet operation decoder is strict and binds exact mint/unit authority', () => {
  const operation = decodeDurableWalletOperation(walletSend())
  assert.equal(operation.kind, 'wallet-send')
  assert.equal(operation.unit, 'sat')
  assert.throws(
    () => decodeDurableWalletOperation({ ...walletSend(), foreignAuthority: true }),
    /foreign fields/,
  )
  assert.throws(
    () =>
      decodeDurableWalletOperation({
        ...walletSend(),
        mintUrl: 'https://mint.example/',
      }),
    /normalized/,
  )
  assert.throws(() => decodeDurableWalletOperation({ ...walletSend(), unit: '' }), /unit/)
})

test('wallet operation decoder rejects V3 authority before it can be persisted', () => {
  const operation = walletSend()
  const invalidPreviews = [
    (() => {
      const preview = structuredClone(operation.preview)
      preview.keysetId = V3_KEYSET_ID
      return preview
    })(),
    (() => {
      const preview = structuredClone(operation.preview)
      preview.inputs[0]!.id = V3_KEYSET_ID
      return preview
    })(),
    (() => {
      const preview = structuredClone(operation.preview)
      preview.sendOutputs[0]!.blindedMessage.id = V3_KEYSET_ID
      return preview
    })(),
  ]
  for (const preview of invalidPreviews) {
    assert.throws(
      () => decodeDurableWalletOperation({ ...operation, preview }),
      /canonical NUT-02 V2 keyset id/,
    )
    assert.throws(
      () => toDurableCustodyProofOperationInput({ ...operation, preview }),
      /canonical NUT-02 V2 keyset id/,
    )
  }
})

test('wallet operation converts to and recovers from exact custody authority', () => {
  const custody = toDurableCustodyProofOperationInput(walletSend())
  const recovered = requireDurableWalletOperationFromCustody(custody)
  const authority = deriveDurableWalletOperationAuthority(recovered)
  assert.equal(custody.kind, 'wallet-send')
  assert.equal(custody.metadata?.unit, 'sat')
  assert.match(authority.requestFingerprint, /^[0-9a-f]{64}$/)
  assert.match(authority.outputPlanFingerprint, /^[0-9a-f]{64}$/)
  assert.throws(
    () =>
      requireDurableWalletOperationFromCustody({
        ...custody,
        mintUrl: 'https://foreign.example',
      }),
    /exact persisted operation/,
  )
})

test('wallet operation rejects mixed or foreign persisted variants', () => {
  assert.throws(
    () =>
      decodeDurableWalletOperation({
        ...walletSend(),
        kind: 'foreign-operation',
      }),
    /kind/,
  )
  assert.throws(
    () =>
      decodeDurableWalletOperation({
        ...walletSend(),
        preview: {
          ...walletSend().preview,
          foreignAuthority: 1,
        },
      }),
    /foreign fields/,
  )
})

test('wallet operation enforces the shared proof maximum exactly', () => {
  const proof = walletSend().preview.inputs[0]!
  const unselectedProofs = Array.from({ length: 512 }, (_, index) => ({
    ...proof,
    secret: `unselected-${index}`,
    C: `signature-${index}`,
  }))
  assert.equal(
    (
      decodeDurableWalletOperation({
        ...walletSend(),
        preview: { ...walletSend().preview, unselectedProofs },
      }) as { preview: { unselectedProofs: unknown[] } }
    ).preview.unselectedProofs.length,
    512,
  )
  assert.throws(
    () =>
      decodeDurableWalletOperation({
        ...walletSend(),
        preview: {
          ...walletSend().preview,
          unselectedProofs: [...unselectedProofs, proof],
        },
      }),
    /unselected proofs are invalid/,
  )
})

test('wallet operation rejects URL aliases and foreign nested DLEQ fields', () => {
  assert.throws(
    () =>
      decodeDurableWalletOperation({
        ...walletSend(),
        mintUrl: 'https://mint.example:443',
      }),
    /normalized/,
  )
  assert.throws(
    () =>
      decodeDurableWalletOperation({
        ...walletSend(),
        preview: {
          ...walletSend().preview,
          inputs: [
            {
              ...walletSend().preview.inputs[0],
              dleq: { e: 'e', s: 's', r: null, foreign: true },
            },
          ],
        },
      }),
    /foreign fields/,
  )
})

test('wallet receive preview roundtrips exact Amount, proof, and OutputData authority', async () => {
  const preview = receivePreview(2)
  const operation = serializeDurableWalletReceiveOperation({
    operationId: 'wallet-receive-roundtrip',
    mintUrl: 'https://mint.example',
    unit: 'sat',
    preview,
  })
  const harness = receiveHarness({ operation, swap: receiveResult(operation) })
  await runReceive(operation, harness, 'execute')
  const hydrated = harness.completedPreview!

  assert.ok(hydrated.amount instanceof Amount)
  assert.ok(hydrated.fees instanceof Amount)
  assert.equal(hydrated.amount.toString(), preview.amount.toString())
  assert.equal(hydrated.fees.toString(), preview.fees.toString())
  assert.deepEqual(reserializePreview(operation, hydrated), operation.preview)
  assert.equal(hydrated.keepOutputs?.[0] instanceof OutputData, true)
  assert.equal(hydrated.inputs[0]?.amount instanceof Amount, true)
})

test('wallet receive binds its exact deterministic derivation range', () => {
  const preview = receivePreview(2)
  const operation = serializeDurableWalletReceiveOperation({
    operationId: 'wallet-receive-range',
    mintUrl: 'https://mint.example',
    unit: 'sat',
    preview,
    derivationRange: { keysetId: preview.keysetId, counterStart: 7, counterCount: 1 },
  })

  assert.deepEqual(operation.derivationRange, {
    keysetId: preview.keysetId,
    counterStart: 7,
    counterCount: 1,
  })
  assert.throws(
    () =>
      decodeDurableWalletOperation({
        ...operation,
        derivationRange: { ...operation.derivationRange!, counterCount: 2 },
      }),
    /derivation range/,
  )
  assert.throws(
    () =>
      decodeDurableWalletOperation({
        ...operation,
        derivationRange: { ...operation.derivationRange!, keysetId: V3_KEYSET_ID },
      }),
    /canonical NUT-02 V2 keyset id/,
  )
})

test('conditional wallet receive persists and submits only its exact fee-conserving output group', async () => {
  const operation = conditionalReceiveOperation('exact')
  const proofs = receiveResult(operation)
  const harness = receiveHarness({ operation, conditionalSwap: { receive: proofs } })

  const result = await runReceive(operation, harness, 'execute')
  const custody = toDurableCustodyProofOperationInput(operation)
  const transition = requireDurableWalletProofTransition(custody.metadata ?? {}, ['receive'])

  assert.equal(operation.asset, 'conditional')
  assert.equal(operation.unit, 'msat')
  assert.equal(operation.preview.amount, '10')
  assert.equal(operation.preview.fees, '1')
  assert.equal(operation.preview.keepOutputs[0]?.blindedMessage.amount, '9')
  assert.equal(operation.derivationRange?.counterCount, 1)
  assert.equal(harness.conditionalSwapCalls, 1)
  assert.equal(harness.calls.swaps, 0)
  assert.equal(harness.completedConditionalPreview?.keysetId, KEYSET_ID)
  assert.equal(
    new TextDecoder().decode(
      harness.completedConditionalPreview?.outputDataByLabel.receive[0]?.secret as Uint8Array,
    ),
    operation.preview.keepOutputs[0]?.secret,
  )
  assert.equal(transition.resultGroups.receive?.kind, 'wallet')
  assert.equal(
    transition.resultGroups.receive?.kind === 'wallet'
      ? transition.resultGroups.receive.asset
      : null,
    'conditional',
  )
  assert.equal(result.state, 'completed')
})

test('conditional wallet receive refuses unsafe fee, asset, range, and output plans', () => {
  const preview = conditionalReceivePreview()
  const base = {
    operationId: 'wallet-receive-conditional-invalid',
    mintUrl: 'https://mint.example',
    unit: 'msat',
    asset: 'conditional' as const,
    preview,
    inputFeePpk: 100,
    derivationRange: { keysetId: KEYSET_ID, counterStart: 0, counterCount: 1 },
  }

  assert.throws(
    () => serializeDurableWalletReceiveOperation({ ...base, inputFeePpk: 10_000 }),
    /fee consumes/,
  )
  assert.throws(
    () => serializeDurableWalletReceiveOperation({ ...base, unit: 'sat' }),
    /requires msat/,
  )
  assert.throws(
    () => serializeDurableWalletReceiveOperation({ ...base, derivationRange: null }),
    /derivation range/,
  )
  assert.throws(
    () =>
      serializeDurableWalletReceiveOperation({
        ...base,
        preview: {
          ...preview,
          outputDataByLabel: {
            receive: preview.outputDataByLabel.receive,
            change: preview.outputDataByLabel.receive,
          },
        },
      }),
    /foreign output groups/,
  )
  const valid = conditionalReceiveOperation('decode')
  assert.throws(
    () => decodeDurableWalletOperation({ ...valid, asset: 'unknown' }),
    /asset is invalid/,
  )
})

test('conditional wallet receive retry reuses its persisted deterministic outputs', async () => {
  const operation = conditionalReceiveOperation('retry')
  const harness = receiveHarness({
    operation,
    inputState: CheckStateEnum.UNSPENT,
    conditionalSwap: { receive: receiveResult(operation) },
  })

  const result = await runReceive(operation, harness, 'recover')

  assert.equal(result.state, 'completed')
  assert.equal(harness.conditionalSwapCalls, 1)
  assert.deepEqual(
    harness.completedConditionalPreview?.outputDataByLabel.receive.map((output) => ({
      secret: new TextDecoder().decode(output.secret),
      B_: output.blindedMessage.B_,
      amount: output.blindedMessage.amount.toString(),
    })),
    operation.preview.keepOutputs.map((output) => ({
      secret: output.secret,
      B_: output.blindedMessage.B_,
      amount: output.blindedMessage.amount,
    })),
  )
})

test('wallet receive rejects 513 proofs or outputs before durable or mint effects', async () => {
  const base = receivePreview(1)
  const proof = base.inputs[0]!
  const output = base.keepOutputs![0]!
  const effects = effectCounters()

  assert.throws(
    () =>
      serializeDurableWalletReceiveOperation({
        operationId: 'wallet-receive-513-inputs',
        mintUrl: 'https://mint.example',
        unit: 'sat',
        preview: {
          ...base,
          inputs: Array.from({ length: 513 }, (_, index) => ({
            ...proof,
            secret: `input-${index}`,
          })),
        },
      }),
    /512|limit/,
  )
  assert.throws(
    () =>
      serializeDurableWalletReceiveOperation({
        operationId: 'wallet-receive-513-outputs',
        mintUrl: 'https://mint.example',
        unit: 'sat',
        preview: {
          ...base,
          keepOutputs: Array.from({ length: 513 }, () => output),
        },
      }),
    /512|limit/,
  )
  assert.deepEqual(effects, effectCounters())
})

test('wallet receive accepts exactly 512 inputs and successor proofs', async () => {
  const operation = receiveOperation('512', 512, 512)
  const result = receiveResult(operation)
  const harness = receiveHarness({ operation, swap: result })

  const settled = await runReceive(operation, harness, 'execute')

  assert.equal(operation.preview.inputs.length, 512)
  assert.equal(settled.proofs.length, 512)
  assert.deepEqual(harness.calls, { loads: 1, persists: 1, checks: 0, swaps: 1, restores: 0 })
})

test('wallet receive rejects absent, wrong-kind, and foreign snapshots before effects', async () => {
  const operation = receiveOperation('snapshot')
  const foreign = receiveOperation('foreign-snapshot')
  const cases = [
    { name: 'absent', snapshot: null, error: /absent/ },
    {
      name: 'wrong kind',
      snapshot: { operation: walletSend(), state: 'prepared', result: null },
      error: /not a receive/,
    },
    {
      name: 'foreign id',
      snapshot: { operation: foreign, state: 'prepared', result: null },
      error: /identity is foreign/,
    },
  ] as const
  for (const item of cases) {
    const harness = receiveHarness({
      operation,
      loadedSnapshot: item.snapshot as DurableWalletReceiveOperationSnapshot | null,
    })
    await assert.rejects(runReceive(operation, harness, 'recover'), item.error, item.name)
    assert.deepEqual(harness.calls, {
      loads: 1,
      persists: 0,
      checks: 0,
      swaps: 0,
      restores: 0,
    })
  }
})

test('wallet receive validates exact NUT-07 Y authority and rejects V3 keysets', async () => {
  const operation = receiveOperation('proof-state', 2)
  const exact = [
    inputState(operation, 0, CheckStateEnum.PENDING),
    inputState(operation, 1, CheckStateEnum.PENDING),
  ]
  const cases = [
    { name: 'missing', states: exact.slice(0, 1), error: /incomplete/ },
    { name: 'extra', states: [...exact, { ...exact[1]!, Y: 'foreign' }], error: /incomplete/ },
    { name: 'duplicate', states: [exact[0]!, exact[0]!], error: /foreign/ },
    { name: 'foreign', states: [exact[0]!, { ...exact[1]!, Y: 'foreign' }], error: /foreign/ },
  ]
  for (const item of cases) {
    const harness = receiveHarness({ operation, states: item.states })
    await assert.rejects(runReceive(operation, harness, 'recover'), item.error, item.name)
    assert.equal(harness.calls.persists, 0)
    assert.equal(harness.calls.swaps, 0)
    assert.equal(harness.calls.restores, 0)
  }

  assert.throws(
    () => receiveOperation('v3-proof-state', 1, 1, V3_KEYSET_ID),
    /canonical NUT-02 V2 keyset id/,
  )
})

test('wallet receive rejects invalid mint results before persistence', async () => {
  const single = receiveOperation('invalid-result')
  const [proof] = receiveResult(single)
  const pair = receiveOperation('duplicate-result', 2, 2)
  const [first] = receiveResult(pair)
  const cases: Array<{
    name: string
    operation: ReturnType<typeof receiveOperation>
    keep: Proof[]
    send?: Proof[]
    error: RegExp
  }> = [
    {
      name: 'foreign send',
      operation: single,
      keep: [proof!],
      send: [proof!],
      error: /send group/,
    },
    { name: 'empty', operation: single, keep: [], error: /exact output plan/ },
    { name: 'duplicate', operation: pair, keep: [first!, first!], error: /duplicate/ },
    {
      name: 'wrong id',
      operation: single,
      keep: [{ ...proof!, id: `01${'bb'.repeat(32)}` }],
      error: /exact/,
    },
    {
      name: 'wrong amount',
      operation: single,
      keep: [{ ...proof!, amount: Amount.from(3) }],
      error: /exact/,
    },
    {
      name: '513 proofs',
      operation: single,
      keep: Array.from({ length: 513 }, (_, index) => ({ ...proof!, secret: `foreign-${index}` })),
      error: /limit/,
    },
  ]
  for (const item of cases) {
    const harness = receiveHarness({
      operation: item.operation,
      swap: item.keep,
      ...(item.send === undefined ? {} : { send: item.send }),
    })
    await assert.rejects(runReceive(item.operation, harness, 'execute'), item.error, item.name)
    assert.equal(harness.calls.persists, 0)
  }
})

test('wallet receive rejects malformed terminal snapshots without wallet or mint I/O', async () => {
  const operation = receiveOperation('malformed-terminal')
  const result = { receive: receiveResult(operation) }
  const cases = [
    { operation, state: 'prepared', result },
    { operation, state: 'completed', result: null },
    { operation, state: 'external-applied', result: null },
    { operation, state: 'completed', result: { receive: [] } },
  ] as const
  for (const snapshot of cases) {
    const harness = receiveHarness({
      operation,
      loadedSnapshot: snapshot as DurableWalletReceiveOperationSnapshot,
    })
    await assert.rejects(runReceive(operation, harness, 'recover'))
    assert.deepEqual(harness.calls, {
      loads: 1,
      persists: 0,
      checks: 0,
      swaps: 0,
      restores: 0,
    })
  }
})

test('wallet receive roundtrips each supported Cashu proof witness', async () => {
  const witnesses: NonNullable<Proof['witness']>[] = [
    'serialized-witness',
    {},
    { signatures: [] },
    { signatures: ['signature'] },
    { preimage: 'preimage' },
    { preimage: 'preimage', signatures: ['signature'] },
  ]
  for (const [index, witness] of witnesses.entries()) {
    const preview = receivePreview(1)
    preview.inputs[0]!.witness = witness
    const operation = serializeDurableWalletReceiveOperation({
      operationId: `wallet-receive-witness-${index}`,
      mintUrl: 'https://mint.example',
      unit: 'sat',
      preview,
    })
    const harness = receiveHarness({ operation, swap: receiveResult(operation) })
    await runReceive(operation, harness, 'execute')
    assert.deepEqual(harness.completedPreview!.inputs[0]!.witness, witness)
  }
})

test('wallet receive rejects malformed persisted proof witnesses', () => {
  const malformed: unknown[] = [
    [],
    true,
    1,
    { foreign: true },
    { signatures: 'signature' },
    { signatures: [1] },
    { preimage: '' },
    { preimage: 'preimage', foreign: true },
  ]
  for (const witness of malformed) {
    const operation = structuredClone(receiveOperation('malformed-witness'))
    ;(operation.preview.inputs[0] as { witness: unknown }).witness = witness
    assert.throws(() => decodeDurableWalletOperation(operation), /witness|foreign/)
  }
})

for (const state of ['completed', 'external-applied'] as const) {
  test(`wallet receive ${state} replay returns persisted result without wallet or mint I/O`, async () => {
    const operation = receiveOperation(`terminal-${state}`)
    const result = receiveResult(operation)
    const harness = receiveHarness({ operation, state, result: { receive: result } })

    const settled = await runDurableWalletReceiveOperation({
      mode: 'recover',
      operationId: operation.operationId,
      store: harness.store,
      wallet: harness.wallet,
      restoreExactOutputs: harness.restoreExactOutputs,
    })

    assert.equal(settled.state, state)
    assert.equal(settled.proofs[0]?.secret, result[0]?.secret)
    assert.deepEqual(harness.calls, { loads: 1, persists: 0, checks: 0, swaps: 0, restores: 0 })
  })
}

test('wallet receive recovery restores only exact persisted outputs when every input is spent', async () => {
  const operation = receiveOperation('spent')
  const result = receiveResult(operation)
  const harness = receiveHarness({ operation, inputState: CheckStateEnum.SPENT, restore: result })

  const settled = await runDurableWalletReceiveOperation({
    mode: 'recover',
    operationId: operation.operationId,
    store: harness.store,
    wallet: harness.wallet,
    restoreExactOutputs: harness.restoreExactOutputs,
  })

  assert.equal(settled.state, 'completed')
  assert.deepEqual(harness.calls, { loads: 1, persists: 1, checks: 1, swaps: 0, restores: 1 })
  assert.equal(harness.restoredPreview?.[0]?.secret, operation.preview.keepOutputs[0]?.secret)
})

test('wallet receive recovery submits the exact persisted preview when every input is unspent', async () => {
  const operation = receiveOperation('unspent')
  const result = receiveResult(operation)
  const harness = receiveHarness({ operation, inputState: CheckStateEnum.UNSPENT, swap: result })

  await runDurableWalletReceiveOperation({
    mode: 'recover',
    operationId: operation.operationId,
    store: harness.store,
    wallet: harness.wallet,
    restoreExactOutputs: harness.restoreExactOutputs,
  })

  assert.deepEqual(harness.calls, { loads: 1, persists: 1, checks: 1, swaps: 1, restores: 0 })
  assert.deepEqual(reserializePreview(operation, harness.completedPreview!), operation.preview)
})

test('wallet receive recovery classifies a reordered exact NUT-07 reading by Y', async () => {
  const spentOperation = receiveOperation('reordered-spent', 2)
  const restored = receiveHarness({
    operation: spentOperation,
    states: [
      inputState(spentOperation, 1, CheckStateEnum.SPENT),
      inputState(spentOperation, 0, CheckStateEnum.SPENT),
    ],
    restore: receiveResult(spentOperation),
  })
  assert.equal((await runReceive(spentOperation, restored, 'recover')).state, 'completed')
  assert.deepEqual(restored.calls, { loads: 1, persists: 1, checks: 1, swaps: 0, restores: 1 })

  const unspentOperation = receiveOperation('reordered-unspent', 2)
  const submitted = receiveHarness({
    operation: unspentOperation,
    states: [
      inputState(unspentOperation, 1, CheckStateEnum.UNSPENT),
      inputState(unspentOperation, 0, CheckStateEnum.UNSPENT),
    ],
    swap: receiveResult(unspentOperation),
  })
  assert.equal((await runReceive(unspentOperation, submitted, 'recover')).state, 'completed')
  assert.deepEqual(submitted.calls, { loads: 1, persists: 1, checks: 1, swaps: 1, restores: 0 })
})

test('wallet send recovery restores or resubmits only on a reading of each exact input Y', async () => {
  const [a, b] = ['send-exact-a', 'send-exact-b']
  const operation = serializeDurableWalletSendOperation({
    operationId: 'wallet-send-exact-y',
    mintUrl: 'https://mint.example',
    unit: 'sat',
    preview: {
      amount: Amount.from('2'),
      fees: Amount.from('0'),
      keysetId: KEYSET_ID,
      inputs: [a, b].map((secret) => ({
        id: KEYSET_ID,
        amount: Amount.from('1'),
        secret,
        C: `C-${secret}`,
      })),
      sendOutputs: [OutputData.createSingleData('2', KEYSET_ID, 'send-exact-output', 2n)],
      keepOutputs: [],
      unselectedProofs: [],
    },
  })
  const sent: Proof = {
    id: KEYSET_ID,
    amount: Amount.from('2'),
    secret: 'send-exact-output',
    C: 'send-C',
  }
  const read = (...entries: Array<[string, string]>) =>
    entries.map(
      ([secret, state]) =>
        ({
          Y: hashToCurve(new TextEncoder().encode(secret)).toHex(true),
          state,
          witness: null,
        }) as ProofState,
    )
  const run = async (states: ProofState[]) => {
    const calls = { persists: 0, swaps: 0, restores: 0 }
    const outcome = await runDurableWalletSendOperation({
      mode: 'recover',
      operationId: operation.operationId,
      store: {
        loadOperation: async () => ({ operation, state: 'prepared', result: null }),
        persistCompletedResult: async () => {
          calls.persists += 1
          return 'completed'
        },
      },
      wallet: {
        checkProofsStates: async () => states,
        completeSwap: async () => {
          calls.swaps += 1
          return { keep: [], send: [sent] }
        },
      },
      restoreExactOutputs: async () => {
        calls.restores += 1
        return { keep: [], send: [sent] }
      },
    }).then(
      ({ state }) => state,
      (error: Error) => error.message,
    )
    return { outcome, ...calls }
  }

  for (const [name, states] of [
    ['missing', read([a, 'SPENT'])],
    ['extra', read([a, 'SPENT'], [b, 'SPENT'], ['foreign', 'SPENT'])],
    ['duplicate', read([a, 'UNSPENT'], [a, 'UNSPENT'])],
    ['foreign', read([a, 'UNSPENT'], ['foreign', 'UNSPENT'])],
  ] as const) {
    const { outcome, ...effects } = await run(states)
    assert.match(outcome, /durable wallet send proof-state .*(foreign|incomplete)/, name)
    assert.deepEqual(effects, { persists: 0, swaps: 0, restores: 0 }, name)
  }
  assert.deepEqual(await run(read([b, 'SPENT'], [a, 'SPENT'])), {
    outcome: 'completed',
    persists: 1,
    swaps: 0,
    restores: 1,
  })
  assert.deepEqual(await run(read([b, 'UNSPENT'], [a, 'UNSPENT'])), {
    outcome: 'completed',
    persists: 1,
    swaps: 1,
    restores: 0,
  })
  for (const [name, states] of [
    ['mixed', read([a, 'SPENT'], [b, 'UNSPENT'])],
    ['pending', read([a, 'PENDING'], [b, 'SPENT'])],
    ['unknown', read([a, 'UNKNOWN'], [b, 'SPENT'])],
  ] as const) {
    assert.deepEqual(
      await run(states),
      { outcome: 'nonterminal', persists: 0, swaps: 0, restores: 0 },
      name,
    )
  }
})

test('wallet receive prepared execution skips NUT-07 and submits only the persisted preview', async () => {
  const operation = receiveOperation('execute')
  const result = receiveResult(operation)
  const harness = receiveHarness({ operation, swap: result })

  await runDurableWalletReceiveOperation({
    mode: 'execute',
    operationId: operation.operationId,
    store: harness.store,
    wallet: harness.wallet,
    restoreExactOutputs: harness.restoreExactOutputs,
  })

  assert.deepEqual(harness.calls, { loads: 1, persists: 1, checks: 0, swaps: 1, restores: 0 })
})

test('wallet receive mixed, pending, and unknown states remain nonterminal', async () => {
  for (const [suffix, values] of [
    ['mixed', [CheckStateEnum.SPENT, CheckStateEnum.UNSPENT]],
    ['pending', [CheckStateEnum.PENDING, CheckStateEnum.PENDING]],
    ['unknown', ['UNKNOWN', CheckStateEnum.UNSPENT]],
  ] as const) {
    const operation = receiveOperation(suffix, 2)
    const harness = receiveHarness({
      operation,
      states: values.map((state, index) => inputState(operation, index, state)),
    })
    const pending = await runDurableWalletReceiveOperation({
      mode: 'recover',
      operationId: operation.operationId,
      store: harness.store,
      wallet: harness.wallet,
      restoreExactOutputs: harness.restoreExactOutputs,
    })
    assert.equal(pending.state, 'nonterminal')
    assert.equal(harness.calls.persists, 0)
  }
})

test('partly spent evidence requires opt-in, exact known states and an empty restore', async () => {
  const operation = receiveOperation('partial', 3, 3)
  const states = ['SPENT', 'PENDING', 'UNSPENT', 'UNKNOWN']
  for (const a of states)
    for (const b of states)
      for (const c of states) {
        const values = [a, b, c]
        if (
          values.every((value) => value === 'SPENT') ||
          values.every((value) => value === 'UNSPENT')
        )
          continue
        for (const settle of [undefined, 'receive'] as const) {
          const harness = receiveHarness({
            operation,
            states: values.map((state, index) => inputState(operation, index, state)).reverse(),
          })
          const result = await runDurableWalletReceiveOperation({
            ...harness,
            operationId: operation.operationId,
            mode: 'recover',
            settle,
          })
          const proved =
            settle === 'receive' && values.includes('SPENT') && !values.includes('UNKNOWN')
          assert.deepEqual(
            result,
            { state: proved ? 'partly-spent' : 'nonterminal', proofs: [] },
            values.join(','),
          )
          assert.deepEqual(harness.calls, {
            loads: 1,
            checks: 1,
            restores: Number(proved),
            swaps: 0,
            persists: 0,
          })
          if (proved) assert.deepEqual(harness.restoredPreview, operation.preview.keepOutputs)
        }
      }
})

test('partly spent recovery retains incomplete readings and signed restores', async () => {
  const operation = receiveOperation('partial', 3, 3)
  const signed = receiveResult(operation)
  for (const other of ['PENDING', 'UNSPENT']) {
    const exact = ['SPENT', other, other].map((state, index) => inputState(operation, index, state))
    for (const states of [exact.slice(0, 2), [exact[0]!, exact[0]!, exact[2]!]]) {
      const harness = receiveHarness({ operation, states })
      await assert.rejects(
        runDurableWalletReceiveOperation({
          ...harness,
          operationId: operation.operationId,
          mode: 'recover',
          settle: 'receive',
        }),
        /foreign or incomplete/,
      )
      assert.equal(harness.calls.restores, 0)
    }
    for (const restore of [signed, signed.slice(0, 1), signed.slice(0, 2)]) {
      const harness = receiveHarness({ operation, states: exact, restore })
      const result = await runDurableWalletReceiveOperation({
        ...harness,
        mode: 'recover',
        operationId: operation.operationId,
        settle: 'receive',
      })
      assert.equal(result.state, 'nonterminal')
      assert.equal(harness.calls.restores, 1)
      assert.equal(harness.calls.persists, 0)
    }
  }
})

test('wallet receive retains malformed restore groups as nonterminal', async () => {
  const operation = receiveOperation('foreign-result')
  const result = receiveResult(operation)
  const harness = receiveHarness({ operation, inputState: CheckStateEnum.SPENT })

  const recovered = await runDurableWalletReceiveOperation({
    mode: 'recover',
    operationId: operation.operationId,
    store: harness.store,
    wallet: harness.wallet,
    restoreExactOutputs: async () => ({ foreign: result }),
  })
  assert.equal(recovered.state, 'nonterminal')
  assert.equal(harness.calls.persists, 0)
})

test('wallet receive retains partial or substituted restored proofs as nonterminal', async () => {
  const operation = receiveOperation('substituted-result')
  const [proof] = receiveResult(operation)
  const harness = receiveHarness({
    operation,
    inputState: CheckStateEnum.SPENT,
    restore: [{ ...proof!, secret: 'foreign-secret' }],
  })

  const recovered = await runDurableWalletReceiveOperation({
    mode: 'recover',
    operationId: operation.operationId,
    store: harness.store,
    wallet: harness.wallet,
    restoreExactOutputs: harness.restoreExactOutputs,
  })
  assert.equal(recovered.state, 'nonterminal')
  assert.equal(harness.calls.persists, 0)
})

test('wallet receive recovery identifies recipient-first spend only from exact empty restore', async () => {
  const operation = receiveOperation('recipient-spent')
  const harness = receiveHarness({ operation, inputState: CheckStateEnum.SPENT, restore: [] })

  const recovered = await runDurableWalletReceiveOperation({
    mode: 'recover',
    operationId: operation.operationId,
    store: harness.store,
    wallet: harness.wallet,
    restoreExactOutputs: harness.restoreExactOutputs,
  })

  assert.equal(recovered.state, 'recipient-spent')
  assert.deepEqual(harness.calls, { loads: 1, persists: 0, checks: 1, swaps: 0, restores: 1 })
})

test('wallet receive recovery keeps restore transport failure nonterminal', async () => {
  const operation = receiveOperation('restore-transport')
  const harness = receiveHarness({ operation, inputState: CheckStateEnum.SPENT })

  const recovered = await runDurableWalletReceiveOperation({
    mode: 'recover',
    operationId: operation.operationId,
    store: harness.store,
    wallet: harness.wallet,
    restoreExactOutputs: async () => {
      throw new Error('restore transport failed')
    },
  })

  assert.equal(recovered.state, 'nonterminal')
  assert.equal(harness.calls.persists, 0)
})

test('wallet receive rejects a conflicting current preview before wallet or mint effects', async () => {
  const operation = receiveOperation('conflict')
  const harness = receiveHarness({ operation })
  const conflicting = receivePreview(1)
  conflicting.amount = Amount.from(3)

  await assert.rejects(
    runDurableWalletReceiveOperation({
      mode: 'recover',
      operationId: operation.operationId,
      currentPreview: conflicting,
      store: harness.store,
      wallet: harness.wallet,
      restoreExactOutputs: harness.restoreExactOutputs,
    }),
    /conflicts with persisted authority/,
  )
  assert.deepEqual(harness.calls, { loads: 1, persists: 0, checks: 0, swaps: 0, restores: 0 })
})

function receivePreview(inputCount: number, outputCount = 1, keysetId = KEYSET_ID): SwapPreview {
  const outputAmount = inputCount === outputCount ? 1 : inputCount
  const outputs = Array.from({ length: outputCount }, (_, index) =>
    OutputData.createSingleData(
      String(outputAmount),
      keysetId,
      `receive-output-${index}`,
      BigInt(index + 3),
    ),
  )
  return {
    amount: Amount.from(inputCount),
    fees: Amount.zero(),
    keysetId,
    inputs: Array.from({ length: inputCount }, (_, index) => ({
      id: keysetId,
      amount: Amount.from(1),
      secret: `receive-input-${index}`,
      C: `input-signature-${index}`,
      ...(index === 0 ? { witness: { signatures: ['signature'] } } : {}),
    })),
    keepOutputs: outputs,
  }
}

function conditionalReceivePreview(): ConditionalSwapPreview {
  return {
    keysetId: KEYSET_ID,
    inputs: [
      {
        id: KEYSET_ID,
        amount: Amount.from(10),
        secret: 'conditional-input',
        C: 'conditional-input-signature',
      },
    ],
    outputDataByLabel: {
      receive: [OutputData.createSingleData(9, KEYSET_ID, 'conditional-output', 17n)],
    },
  }
}

function conditionalReceiveOperation(suffix: string) {
  const preview = conditionalReceivePreview()
  return serializeDurableWalletReceiveOperation({
    operationId: `wallet-receive-conditional-${suffix}`,
    mintUrl: 'https://mint.example',
    unit: 'msat',
    asset: 'conditional',
    preview,
    inputFeePpk: 100,
    derivationRange: { keysetId: preview.keysetId, counterStart: 12, counterCount: 1 },
  })
}

function receiveOperation(suffix: string, inputCount = 1, outputCount = 1, keysetId = KEYSET_ID) {
  return serializeDurableWalletReceiveOperation({
    operationId: `wallet-receive-${suffix}`,
    mintUrl: 'https://mint.example',
    unit: 'sat',
    preview: receivePreview(inputCount, outputCount, keysetId),
  })
}

function reserializePreview(operation: ReturnType<typeof receiveOperation>, preview: SwapPreview) {
  return serializeDurableWalletReceiveOperation({
    operationId: operation.operationId,
    mintUrl: operation.mintUrl,
    unit: operation.unit,
    preview,
  }).preview
}

function receiveResult(operation: ReturnType<typeof receiveOperation>): Proof[] {
  return operation.preview.keepOutputs.map((output, index) => ({
    id: output.blindedMessage.id,
    amount: Amount.from(output.blindedMessage.amount),
    secret: output.secret,
    C: `result-signature-${index}`,
  }))
}

function inputState(
  operation: ReturnType<typeof receiveOperation>,
  index: number,
  state: ProofState['state'] | string,
): ProofState {
  const proof = operation.preview.inputs[index]!
  const secret = new TextEncoder().encode(proof.secret)
  return {
    Y: hashToCurve(secret).toHex(true),
    state,
    witness: null,
  } as ProofState
}

function effectCounters() {
  return { loads: 0, persists: 0, checks: 0, swaps: 0, restores: 0 }
}

function receiveHarness(input: {
  operation: ReturnType<typeof receiveOperation>
  loadedSnapshot?: DurableWalletReceiveOperationSnapshot | null
  state?: DurableWalletReceiveOperationSnapshot['state']
  result?: DurableWalletReceiveOperationSnapshot['result']
  inputState?: ProofState['state']
  states?: ProofState[]
  swap?: Proof[]
  send?: Proof[]
  conditionalSwap?: Record<string, Proof[]>
  restore?: Proof[]
}) {
  const calls = effectCounters()
  let snapshot: DurableWalletReceiveOperationSnapshot = {
    operation: input.operation,
    state: input.state ?? 'prepared',
    result: input.result ?? null,
  }
  let completedPreview: SwapPreview | null = null
  let completedConditionalPreview: ConditionalSwapPreview | null = null
  let conditionalSwapCalls = 0
  let restoredPreview: readonly { secret: string }[] | null = null
  const store: DurableWalletReceiveOperationStore = {
    loadOperation: async () => {
      calls.loads += 1
      return input.loadedSnapshot === undefined ? snapshot : input.loadedSnapshot
    },
    persistCompletedResult: async ({ result }) => {
      calls.persists += 1
      snapshot = { ...snapshot, state: 'completed', result }
      return 'completed'
    },
  }
  return {
    calls,
    store,
    wallet: {
      checkProofsStates: async () => {
        calls.checks += 1
        return (
          input.states ??
          input.operation.preview.inputs.map((_, index) =>
            inputState(input.operation, index, input.inputState ?? CheckStateEnum.PENDING),
          )
        )
      },
      completeSwap: async (preview: SwapPreview) => {
        calls.swaps += 1
        completedPreview = preview
        return { keep: input.swap ?? [], send: input.send ?? [] }
      },
      completeConditionalSwap: async (preview: ConditionalSwapPreview) => {
        conditionalSwapCalls += 1
        completedConditionalPreview = preview
        return input.conditionalSwap ?? {}
      },
    },
    restoreExactOutputs: async (request: { outputs: readonly { secret: string }[] }) => {
      calls.restores += 1
      restoredPreview = request.outputs
      return { receive: input.restore ?? [] }
    },
    get completedPreview() {
      return completedPreview
    },
    get completedConditionalPreview() {
      return completedConditionalPreview
    },
    get conditionalSwapCalls() {
      return conditionalSwapCalls
    },
    get restoredPreview() {
      return restoredPreview
    },
  }
}

function runReceive(
  operation: ReturnType<typeof receiveOperation>,
  harness: ReturnType<typeof receiveHarness>,
  mode: 'execute' | 'recover',
) {
  return runDurableWalletReceiveOperation({
    mode,
    operationId: operation.operationId,
    store: harness.store,
    wallet: harness.wallet,
    restoreExactOutputs: harness.restoreExactOutputs,
  })
}

test('a failed proof-state read reports the original refusal when one exists', async () => {
  const operation = receiveOperation('failed-read')
  const h = receiveHarness({ operation })
  const refusal = Object.assign(Error('spent'), { name: 'MintOperationError', code: 11001 })
  const offline = Error('offline')
  const input = {
    operationId: operation.operationId,
    settle: 'receive' as const,
    store: h.store,
    restoreExactOutputs: h.restoreExactOutputs,
    wallet: {
      completeSwap: () => Promise.reject(refusal),
      checkProofsStates: () => Promise.reject(offline),
    },
  }
  await assert.rejects(runDurableWalletReceiveOperation({ ...input, mode: 'recover' }), offline)
  await assert.rejects(runDurableWalletReceiveOperation({ ...input, mode: 'execute' }), refusal)
  assert.equal(h.calls.restores, 0)
})

for (const operation of [conditionalReceiveOperation('rotate'), receiveOperation('rotate', 2, 2)]) {
  for (const mode of ['execute', 'recover'] as const)
    test('keyset refusal matrix ' + operation.asset + ' ' + mode, async () => {
      for (const code of [
        0, 10001, 11001, 11003, 11005, 11014, 11015, 12001, 12002, 12003, 20008, 50000,
      ])
        for (const answer of [
          'empty',
          'signed',
          'pending',
          'unknown',
          'missing',
          'offline',
          'bad-restore',
        ]) {
          const h = receiveHarness({ operation, inputState: CheckStateEnum.UNSPENT })
          let refused = false
          const fail = async () => {
            assert.equal(refused, false)
            refused = true
            throw Object.assign(new Error('reject'), {
              name: code ? 'MintOperationError' : 'TypeError',
              code,
            })
          }
          const check = h.wallet.checkProofsStates
          const input = {
            mode,
            operationId: operation.operationId,
            settle: 'receive' as const,
            store: h.store,
            wallet: {
              completeSwap: fail,
              completeConditionalSwap: fail,
              checkProofsStates: async () => {
                const states = await check()
                assert.ok(h.calls.checks <= 2, 'unexpected repeated state check')
                if (refused) {
                  if (answer === 'pending') states[0]!.state = CheckStateEnum.PENDING
                  if (answer === 'unknown') states[0]!.state = 'UNKNOWN' as CheckStateEnum
                  if (answer === 'missing') states.pop()
                }
                return states
              },
            },
            restoreExactOutputs: async ({
              outputs,
              mintUrl,
            }: Parameters<
              Parameters<typeof runDurableWalletReceiveOperation>[0]['restoreExactOutputs']
            >[0]) => {
              assert.equal(refused, true)
              assert.deepEqual(outputs, operation.preview.keepOutputs)
              assert.equal(mintUrl, operation.mintUrl)
              h.calls.restores++
              if (answer === 'offline') throw Error('offline')
              if (answer === 'bad-restore') return { receive: [], other: [] }
              return { receive: answer === 'signed' ? receiveResult(operation).slice(0, 1) : [] }
            },
          }
          const final = [10001, 11005, 11014, 11015, 12002, 12003, 20008].includes(code)
          if (final && answer === 'empty')
            assert.equal((await runDurableWalletReceiveOperation(input)).state, 'keyset-changed')
          else await assert.rejects(runDurableWalletReceiveOperation(input))
          assert.equal(h.calls.checks, Number(mode === 'recover') + Number(code !== 0))
          assert.equal(
            h.calls.restores,
            Number(final && !['pending', 'unknown', 'missing'].includes(answer)),
          )
          assert.equal(h.calls.persists, 0)
        }
    })
}

test('reclaim accepts only exact settled inputs and empty restore, preserving the original subset', async () => {
  const operation = receiveOperation('mixed-reclaim', 3, 2)
  for (const other of ['PENDING', 'SPENT', 'UNKNOWN', 'UNSPENT'])
    for (const signed of [false, true]) {
      const states = ['SPENT', 'UNSPENT', other]
        .map((state, i) => inputState(operation, i, state))
        .reverse()
      const h = receiveHarness({
        operation,
        states,
        restore: signed ? receiveResult(operation).slice(0, 1) : [],
      })
      const result = await runDurableWalletReceiveOperation({
        ...h,
        operationId: operation.operationId,
        mode: 'recover',
        settle: 'reclaim',
      })
      const settled = other === 'SPENT' || other === 'UNSPENT'
      assert.equal(h.calls.restores, Number(settled))
      assert.equal(h.calls.swaps, 0)
      assert.equal(result.state, settled && !signed ? 'partly-spent' : 'nonterminal')
      if (result.state === 'partly-spent')
        assert.deepEqual(
          result.unspent,
          operation.preview.inputs.slice(1, other === 'SPENT' ? 2 : 3),
        )
    }
})

test('a keyset refusal with SPENT and PENDING ends only an ordinary receive', async () => {
  const operation = receiveOperation('pending-after-refusal', 2, 2)
  for (const settle of [undefined, 'receive', 'reclaim'] as const) {
    const h = receiveHarness({
      operation,
      states: ['SPENT', 'PENDING'].map((s, i) => inputState(operation, i, s)),
    })
    const refusal = Object.assign(Error('inactive'), { name: 'MintOperationError', code: 12002 })
    const run = () =>
      runDurableWalletReceiveOperation({
        ...h,
        operationId: operation.operationId,
        mode: 'execute',
        settle,
        wallet: {
          ...h.wallet,
          completeSwap: async () => {
            throw refusal
          },
        },
      })
    if (settle === 'receive') assert.equal((await run()).state, 'partly-spent')
    else await assert.rejects(run(), refusal)
    assert.equal(h.calls.checks, Number(!!settle))
    assert.equal(h.calls.restores, Number(settle === 'receive'))
  }
})
