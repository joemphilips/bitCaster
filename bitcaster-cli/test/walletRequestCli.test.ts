import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { hash, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { after, before, test } from 'node:test'
import {
  Amount,
  getEncodedTokenV4,
  PaymentRequest,
  PaymentRequestTransportType,
} from '@cashu/cashu-ts'
import {
  createAmountlessCashuPaymentRequest,
  derivePaymentRequestReceiveKeyPair,
} from '@bitcaster-market/client-sdk/paymentRequest'
import { encodeNip17PaymentRequestNprofile } from '@bitcaster-market/client-sdk/nip17PaymentRequest'
import { bootstrapFreshDaemonProfile } from '../../bitcaster-daemon/src/profileBootstrap.ts'

const execFileAsync = promisify(execFile)
const REQUEST_ID = 'wallet-request-fixture'
const MINT = 'https://mint.example'
const NPROFILE =
  'nprofile1qy28wumn8ghj7un9d3shjtnyv9kh2uewd9hsz9mhwden5te0wfjkccte9curxven9eehqctrv5hszrthwden5te0dehhxtnvdakqqgydaqy7curk439ykptkysv7udhdhu68sucm295akqefdehkf0d495cwunl5'
const CREATED = {
  requestId: REQUEST_ID,
  encoded: createAmountlessCashuPaymentRequest({
    id: REQUEST_ID,
    mintUrl: MINT,
    nprofile: NPROFILE,
  }).encoded,
  mintUrl: MINT,
  unit: 'msat',
  receivePublicKey: derivePaymentRequestReceiveKeyPair(new Uint8Array(64).fill(0x11)).publicKey,
  createdAtMs: 1790895600000,
}
const CREDITED = { state: 'credited', requestId: REQUEST_ID, amountMsat: 1, proofCount: 1 }
let directory: string
let token: string
before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'wallet-request-cli-'))
  token = (
    await bootstrapFreshDaemonProfile({
      directory,
      engineBaseUrl: 'https://engine.example',
      mintUrl: MINT,
      walletSeedHex: '11'.repeat(64),
      nostrSecretKeyHex: '22'.repeat(32),
    })
  ).rpcToken
})
after(async () => {
  await rm(directory, { recursive: true, force: true })
})

function preload(command: unknown, result: unknown, mode: string): string {
  const code = `
    import assert from 'node:assert/strict'
    import { decryptNip17PaymentRequestMessage } from ${JSON.stringify(import.meta.resolve('@bitcaster-market/client-sdk/nip17PaymentRequest'))}
    import { readRpcToken } from ${JSON.stringify(import.meta.resolve('@bitcaster-market/daemon/rpcAuth'))}
    if (${JSON.stringify(mode)} !== 'trust') globalThis[Symbol.for('bitcaster.test.daemon-url')] = 'http://daemon.test'
    let calls = 0, cancelled = 0, signal, published = false
    globalThis.WebSocket = class {
      constructor(){queueMicrotask(()=>this.onopen())}
      send(frame) {
        const [type, wrap] = JSON.parse(frame)
        assert.ok(type === "EVENT" && wrap.kind === 1059 && !frame.includes("fixture-private-proof-secret"))
        const dm=decryptNip17PaymentRequestMessage({wrap,privateKey:new Uint8Array(32).fill(2)})
        assert.equal(JSON.parse(dm.content).proofs[0].id,'01'+'11'.repeat(32))
        published = true
        this.onmessage({data:JSON.stringify(["OK",wrap.id,mode!=="pending",""])})
      }
      close(){}
    }
    const mode = ${JSON.stringify(mode)}
    process.once('beforeExit', () => {
      assert.equal(published, mode === 'pay' || mode === 'pending')
      assert.equal(calls, mode === 'none' || mode === 'trust' ? 0 : 1)
      if (mode === 'cancel' || mode === 'terminate') {
        assert.equal(signal.aborted, true)
        assert.equal(cancelled, 1)
      }
    })
    globalThis.fetch = async (url, init) => {
      if(mode === 'none') process.exit(99)
      calls++
      assert.equal(url, 'http://daemon.test/rpc')
      assert.equal(init.method, 'POST')
      assert.equal(new Headers(init.headers).get('authorization') === 'Bearer ' + await readRpcToken(), true, 'wrong selected-profile authorization')
      const body = JSON.parse(init.body)
      const operationId = body.params?.operationId
      if(['pay','pending','send','mint'].includes(mode)) {
        if(process.argv.includes('--operation-id')) assert.equal(operationId,process.argv[process.argv.indexOf('--operation-id')+1])
        assert.ok(/^wallet-send-[0-9a-f-]{36}-[0-9a-f]{16}$/.test(operationId))
        delete body.params.operationId
      }
      assert.equal(JSON.stringify(body) === ${JSON.stringify(JSON.stringify(command))}, true, 'unexpected request command')
      signal = init.signal
      if (mode === 'mint') return Response.json({ok:false,error:'the mint refused this send; the funds are back in the wallet'},{status:500})
      if (mode === 'send') return Response.json({ok:false,error:'fixture-private-proof-secret'})
      if (mode === 'pay'||mode === 'pending') return Response.json({ok:true,result:{...${JSON.stringify(result)},operationId}})
      if (mode === 'rpc') return Response.json({ ok: true, result: ${JSON.stringify(result)} })
      if (mode === 'refused') return Response.json({ ok: false, code: 'payment-request-unavailable', error: 'native payment request service is unavailable' })
      assert.equal(new Headers(init.headers).get('accept'), 'application/x-ndjson')
      if (mode === 'cancel' || mode === 'terminate') {
        setImmediate(() => process.emit(mode === 'cancel' ? 'SIGINT' : 'SIGTERM'))
        return new Response(new ReadableStream({ cancel() { cancelled++ } }), { headers: { 'content-type': 'application/x-ndjson' } })
      }
      const frames = mode === 'error'
        ? [{ type: 'error', code: 'watch-failed', error: 'fixture-private-proof-secret' }]
        : mode === 'oversize'
          ? [{ type: 'event', event: 'wallet-request-status', data: 'x'.repeat(4 * 1024 * 1024) }]
          : [{ type: 'event', event: 'wallet-request-status', data: { state: 'awaiting', requestId: ${JSON.stringify(REQUEST_ID)} } }, { type: 'event', event: 'wallet-request-status', data: { state: 'pending', requestId: ${JSON.stringify(REQUEST_ID)} } }, { type: 'event', event: 'wallet-request-status', data: ${JSON.stringify(CREDITED)} }, { type: 'complete' }]
      const bytes = new TextEncoder().encode(frames.map(frame => JSON.stringify(frame) + '\\n').join(''))
      return new Response(new ReadableStream({ start(body) { body.enqueue(bytes.subarray(0, 13)); body.enqueue(bytes.subarray(13)); body.close() } }), { headers: { 'content-type': 'application/x-ndjson' } })
    }
  `
  return `data:text/javascript,${encodeURIComponent(code)}`
}

function run(args: string[], command?: unknown, result?: unknown, mode = 'none') {
  return execFileAsync(
    process.execPath,
    [
      '--experimental-strip-types',
      '--import',
      preload(command, result ?? null, mode),
      join(import.meta.dirname, '..', 'src', 'main.ts'),
      '--datadir',
      directory,
      ...args,
    ],
    { env: { ...process.env, NODE_NO_WARNINGS: '1' }, timeout: 10000, maxBuffer: 128 * 1024 },
  )
}

function assertPublic(text: string) {
  for (const secret of [
    'walletSeedHex',
    'nostrSecretKeyHex',
    'proofs',
    'fixture-private-proof-secret',
    token,
  ])
    assert.equal(text.includes(secret), false, 'private material reached request output')
}

test('wallet request pay keeps input refusals before and inside the send callback', async (t) => {
  const files = await mkdtemp(join(tmpdir(), 'cashu-input-'))
  t.after(() => rm(files, { recursive: true, force: true }))
  const path = join(files, 'amountless.txt')
  await writeFile(path, CREATED.encoded, { mode: 0o600 })
  const args = ['wallet', 'request', 'pay', '--request-file', path, '--confirm']
  for (const [extra, message] of [
    [[], /Enter --amount-sats for an amountless payment request/],
    [
      ['--amount-sats', '1', '--engine-url', 'https://untrusted.example'],
      /Engine URL is not trusted/,
    ],
  ] as const) {
    await assert.rejects(
      run([...args, ...extra], undefined, undefined, 'trust'),
      (err: unknown) => {
        const failure = err as { code: number; stdout: string; stderr: string }
        assert.equal(failure.code, 3, failure.stderr)
        const error = failure.stderr.trim().split('\n').at(-1)!
        assert.match(error, message)
        assert.deepEqual(JSON.parse(failure.stdout), { ok: false, code: 'cli-input', error })
        return true
      },
    )
  }
})

test('wallet request pay refuses an operation ID for another request or amount before RPC', async (t) => {
  const files = await mkdtemp(join(tmpdir(), 'cashu-retry-'))
  t.after(() => rm(files, { recursive: true, force: true }))
  const path = join(files, 'pay.txt')
  const suffix = hash('sha256', CREATED.encoded + ':1001').slice(0, 16)
  const id = `wallet-send-${randomUUID()}-${suffix}`
  const args = ['wallet', 'request', 'pay', '--confirm', '--request-file', path]
  const other = createAmountlessCashuPaymentRequest({
    id: 'other',
    mintUrl: MINT,
    nprofile: NPROFILE,
  })
  for (const [encoded, amount] of [
    [other.encoded, '1.001'],
    [CREATED.encoded, '1.002'],
  ]) {
    await writeFile(path, encoded, { mode: 0o600 })
    await assert.rejects(run([...args, '--operation-id', id, '--amount-sats', amount]), {
      code: 2,
      stdout: /"code":"cli-usage"/,
      stderr: /--operation-id/,
    })
  }
})

test('wallet request pay previews and sends through wallet.send without printing the request or the bearer token', async (t) => {
  const files = await mkdtemp(join(tmpdir(), 'cashu-pay-'))
  t.after(() => rm(files, { recursive: true, force: true }))
  const path = join(files, 'pay.txt')
  const args = ['wallet', 'request', 'pay', '--request-file', path]
  const keysetId = '01' + '11'.repeat(32)
  const encodedToken = getEncodedTokenV4({
    mint: MINT,
    unit: 'msat',
    proofs: [
      {
        id: keysetId,
        C: '02' + '11'.repeat(32),
        amount: Amount.from(1001),
        secret: 'fixture-private-proof-secret',
      },
    ],
  })
  for (const fixed of [true, false]) {
    const request = PaymentRequest.fromEncodedRequest(CREATED.encoded)
    request.transport![0].target = encodeNip17PaymentRequestNprofile(
      derivePaymentRequestReceiveKeyPair(new Uint8Array(64).fill(2)).publicKey,
      ['wss://relay.example'],
    )
    if (fixed) request.amount = Amount.from(1001)
    await writeFile(path, request.toEncodedRequest(), { mode: 0o600 })
    const command = fixed ? args : [...args, '--amount-sats', '1.001']
    const preview = await run([...command, '--dry-run'])
    assert.deepEqual(JSON.parse(preview.stdout).params, {
      mintUrl: MINT,
      amountMsat: 1001,
      unit: 'msat',
    })
    const rpc = { method: 'wallet.send', params: { amountMsat: 1001, mintUrl: MINT } }
    const reply = { token: encodedToken, keysetIds: [keysetId] }
    let retryId = ''
    if (fixed)
      for (const mode of ['send', 'mint', 'pending']) {
        const code = mode === 'mint' ? 'send' : mode
        await assert.rejects(run([...command, '--confirm'], rpc, reply, mode), (err: unknown) => {
          const failure = err as { code: number; stdout: string; stderr: string }
          assert.equal(failure.code, 1)
          assertPublic(failure.stdout + failure.stderr)
          if (mode === 'mint') assert.match(failure.stderr, /without --operation-id/)
          if (mode === 'send') assert.match(failure.stderr, /with --operation-id/)
          const body = JSON.parse(failure.stdout)
          retryId = body.operationId
          const suffix = hash('sha256', request.toEncodedRequest() + ':1001').slice(0, 16)
          assert.ok(retryId.endsWith('-' + suffix))
          assert.deepEqual(body, {
            ok: false,
            code,
            operationId: retryId,
            error: failure.stderr.trim().split('\n').at(-1),
            status: code === 'pending' ? 'pending' : 'unconfirmed',
          })
          return true
        })
      }
    const result = await run(
      [...command, '--confirm', ...(retryId ? ['--operation-id', retryId] : [])],
      rpc,
      reply,
      'pay',
    )
    if (retryId) assert.equal(JSON.parse(result.stdout).result.operationId, retryId)
    assert.match(result.stderr, /1001 msat.*https:\/\/mint.example/)
    assert.match(JSON.parse(result.stdout).result.operationId, /^wallet-send-/)
    assert.equal(JSON.parse(result.stdout).result.status, 'pending')
    const output = preview.stdout + result.stdout + result.stderr
    assertPublic(output)
    assert.ok(!output.includes('cashuB') && !output.includes('creqA'))
  }
  for (const extra of [
    [],
    ['--confirm'],
    ['--amount-sats', '1'],
    ['--confirm', '--amount-sats', '0'],
  ]) {
    await assert.rejects(run([...args, ...extra]), (error: unknown) => {
      const result = error as { stdout: string; stderr: string }
      assert.match(result.stdout + result.stderr, /amount|confirm/i)
      return true
    })
  }
})

test('wallet request pay refuses a foreign mint and HTTP transport without a daemon call', async (t) => {
  const files = await mkdtemp(join(tmpdir(), 'cashu-refuse-'))
  t.after(() => rm(files, { recursive: true, force: true }))
  const path = join(files, 'request.txt')
  for (const problem of ['mint', 'transport']) {
    const request = PaymentRequest.fromEncodedRequest(CREATED.encoded)
    if (problem === 'mint') request.mints = ['https://foreign.example']
    else
      request.transport = [
        { type: PaymentRequestTransportType.POST, target: 'https://private.example' },
      ]
    await writeFile(path, request.toEncodedRequest(), { mode: 0o600 })
    await assert.rejects(
      run(['wallet', 'request', 'pay', '--request-file', path, '--amount-sats', '1', '--confirm']),
      (error: unknown) => {
        const result = error as { code: number; stdout: string; stderr: string }
        assert.equal(result.code, 3)
        assert.ok((problem === 'mint' ? /configured mint/ : /NIP-17/).test(result.stderr))
        assert.ok(!/creq|private.example|foreign.example/.test(result.stdout + result.stderr))
        return true
      },
    )
  }
})

test('actual create returns an amountless msat mint-bound request that the shared protocol parser can read', async () => {
  const result = await run(
    ['wallet', 'request', 'create'],
    { method: 'wallet.request.create' },
    CREATED,
    'rpc',
  )
  const response = JSON.parse(result.stdout)
  assert.deepEqual(response, { ok: true, result: CREATED })
  const decoded = PaymentRequest.fromEncodedRequest(response.result.encoded)
  assert.equal(decoded.id, REQUEST_ID)
  assert.equal(decoded.amount, undefined)
  assert.equal(decoded.unit, 'msat')
  assert.deepEqual(decoded.mints, [MINT])
  assert.deepEqual(decoded.transport, [{ type: 'nostr', target: NPROFILE, tags: [['n', '17']] }])
  assertPublic(result.stdout)
  assert.equal(result.stderr, '')
})

test('actual create forwards only the explicit request identity, including the UTF-8 boundary', async () => {
  const requestId = 'é'.repeat(128)
  const result = await run(
    ['wallet', 'request', 'create', '--request-id', requestId],
    { method: 'wallet.request.create', params: { requestId } },
    {
      ...CREATED,
      requestId,
      encoded: createAmountlessCashuPaymentRequest({
        id: requestId,
        mintUrl: MINT,
        nprofile: NPROFILE,
      }).encoded,
    },
    'rpc',
  )
  assert.equal(JSON.parse(result.stdout).result.requestId, requestId)
  assertPublic(result.stdout)
})

for (const state of ['awaiting', 'pending', 'credited', 'failed']) {
  test(`actual status preserves ${state} public state and exact millisatoshis without balance inference`, async () => {
    const status =
      state === 'credited'
        ? CREDITED
        : state === 'failed'
          ? {
              state,
              requestId: REQUEST_ID,
              error:
                'Part of the token was received. Another part was already spent. Keep the token. The rest can still be in it.',
              amountMsat: 32,
            }
          : { state, requestId: REQUEST_ID }
    const result = await run(
      ['wallet', 'request', 'status', REQUEST_ID],
      { method: 'wallet.request.status', params: { requestId: REQUEST_ID } },
      status,
      'rpc',
    )
    assert.deepEqual(JSON.parse(result.stdout), { ok: true, result: status })
    assertPublic(result.stdout)
    assert.equal(result.stderr, '')
  })
}

test('actual recover addresses one saved request and prints pending or credited state without receiving proof bodies', async () => {
  const result = await run(
    ['wallet', 'request', 'recover', REQUEST_ID],
    { method: 'wallet.request.recover', params: { requestId: REQUEST_ID } },
    CREDITED,
    'rpc',
  )
  assert.deepEqual(JSON.parse(result.stdout), { ok: true, result: CREDITED })
  assertPublic(result.stdout)
})

for (const paged of [false, true]) {
  test(`actual list returns a bounded page and does not call receipt acceptance a credit (paged: ${paged})`, async () => {
    const cursor = 'opaque-cursor-123'
    const page = {
      rows: [
        {
          requestId: REQUEST_ID,
          mintUrl: MINT,
          unit: 'msat',
          createdAtMs: CREATED.createdAtMs,
          receiptAccepted: true,
        },
      ],
      nextCursor: paged ? null : cursor,
      hasMore: !paged,
    }
    const args = paged ? ['--cursor', cursor, '--page-size', '256'] : []
    const command = paged
      ? { method: 'wallet.request.list', params: { cursor, pageSize: 256 } }
      : { method: 'wallet.request.list' }
    const result = await run(['wallet', 'request', 'list', ...args], command, page, 'rpc')
    assert.deepEqual(JSON.parse(result.stdout), { ok: true, result: page })
    assert.equal(result.stdout.includes('credited'), false)
    assertPublic(result.stdout)
  })
}

test('actual list preserves the 4096-byte cursor boundary and minimum page size', async () => {
  const cursor = 'é'.repeat(2048)
  const page = { rows: [], nextCursor: null, hasMore: false }
  const result = await run(
    ['wallet', 'request', 'list', '--cursor', cursor, '--page-size', '1'],
    { method: 'wallet.request.list', params: { cursor, pageSize: 1 } },
    page,
    'rpc',
  )
  assert.deepEqual(JSON.parse(result.stdout).result, page)
})

for (const method of ['create', 'status', 'list', 'recover']) {
  test(`actual ${method} returns the bounded daemon refusal and exit 1`, async () => {
    const args = method === 'status' || method === 'recover' ? [REQUEST_ID] : []
    const command = args.length
      ? { method: `wallet.request.${method}`, params: { requestId: REQUEST_ID } }
      : { method: `wallet.request.${method}` }
    await assert.rejects(
      run(['wallet', 'request', method, ...args], command, undefined, 'refused'),
      (error: unknown) => {
        const result = error as { code: number; stdout: string; stderr: string }
        assert.equal(result.code, 1)
        assert.deepEqual(JSON.parse(result.stdout), {
          ok: false,
          code: 'payment-request-unavailable',
          error: 'native payment request service is unavailable',
        })
        assert.equal(result.stderr, '')
        assertPublic(result.stdout)
        return true
      },
    )
  })
}

test('actual watch prints split and coalesced awaiting, pending, and exact credited states before completion', async () => {
  const result = await run(
    ['wallet', 'request', 'watch', REQUEST_ID],
    { method: 'wallet.request.watch', params: { requestId: REQUEST_ID } },
    undefined,
    'watch',
  )
  const frames = result.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.deepEqual(frames, [
    {
      type: 'event',
      event: 'wallet-request-status',
      data: { state: 'awaiting', requestId: REQUEST_ID },
    },
    {
      type: 'event',
      event: 'wallet-request-status',
      data: { state: 'pending', requestId: REQUEST_ID },
    },
    { type: 'event', event: 'wallet-request-status', data: CREDITED },
    { type: 'complete' },
  ])
  assertPublic(result.stdout)
  assert.equal(result.stderr, '')
})

test('actual watch terminal failure exits 1 with one redacted error frame and no duplicate exception', async () => {
  await assert.rejects(
    run(
      ['wallet', 'request', 'watch', REQUEST_ID],
      { method: 'wallet.request.watch', params: { requestId: REQUEST_ID } },
      undefined,
      'error',
    ),
    (error: unknown) => {
      const result = error as { code: number; stdout: string; stderr: string }
      assert.equal(result.code, 1)
      assert.deepEqual(
        result.stdout
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line)),
        [{ ok: false, type: 'error', code: 'watch-failed', error: 'daemon watch failed' }],
      )
      assert.equal(result.stderr, '')
      assertPublic(result.stdout)
      return true
    },
  )
})

for (const mode of ['cancel', 'terminate']) {
  test(`actual watch ${mode} aborts and releases only its response, without a request cancellation RPC`, async () => {
    const result = await run(
      ['wallet', 'request', 'watch', REQUEST_ID],
      { method: 'wallet.request.watch', params: { requestId: REQUEST_ID } },
      undefined,
      mode,
    )
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, '')
  })
}

test('actual watch retains the shared frame-size bound', async () => {
  await assert.rejects(
    run(
      ['wallet', 'request', 'watch', REQUEST_ID],
      { method: 'wallet.request.watch', params: { requestId: REQUEST_ID } },
      undefined,
      'oversize',
    ),
    (error: unknown) => {
      const result = error as { code: number; stdout: string; stderr: string }
      assert.equal(result.code, 1)
      assert.equal(JSON.parse(result.stdout).code, 'cli-error')
      assert.match(result.stderr, /byte limit/)
      return true
    },
  )
})

test('actual commands refuse unsupported payment and authority options before any I/O', async () => {
  for (const args of [
    ['create', '--amount-msat', '1'],
    ['create', '--mint', MINT],
    ['create', '--wallet-id', 'ab'.repeat(32)],
    ['create', '--seed-file', '/fixture/private-seed'],
    ['create', '--nprofile', NPROFILE],
    ['create', '--unit', 'sat'],
    ['create', '--description', 'unsupported'],
    ['pay', '--request-file', 'request.txt', 'extra'],
    ['pay', CREATED.encoded],
    ['create', 'extra'],
    ['list', 'extra'],
    ['recover'],
    ['watch'],
    ['status'],
    ['status', REQUEST_ID, 'extra'],
    ['recover', REQUEST_ID, 'extra'],
    ['watch', REQUEST_ID, 'extra'],
  ]) {
    await assert.rejects(run(['wallet', 'request', ...args]), (error: unknown) => {
      const result = error as { code: number; stdout: string; stderr: string }
      assert.equal(result.code, 2)
      assert.ok(!(result.stdout + result.stderr).includes(CREATED.encoded))
      assert.match(
        result.stdout + result.stderr,
        /unknown option|unknown command|too many arguments|missing required argument|required option/,
      )
      return true
    })
  }
})

test('actual command validation uses byte bounds and safe page sizes without echoing oversized input', async () => {
  const longId = 'é'.repeat(129)
  const longCursor = 'é'.repeat(2049)
  const cases = [
    ['create', '--request-id', ''],
    ['create', '--request-id', longId],
    ['status', ''],
    ['status', longId],
    ['recover', longId],
    ['watch', longId],
    ['list', '--cursor', longCursor],
    ...['0', '-1', '257', '1.5', 'NaN', '9007199254740992'].map((value) => [
      'list',
      '--page-size',
      value,
    ]),
  ]
  for (const args of cases) {
    await assert.rejects(run(['wallet', 'request', ...args]), (error: unknown) => {
      const result = error as { code: number; stdout: string; stderr: string }
      assert.equal(result.code, 2)
      assert.equal((result.stdout + result.stderr).includes(longId), false)
      assert.equal((result.stdout + result.stderr).includes(longCursor), false)
      return true
    })
  }
})

test('actual dry-run validates all command envelopes and performs no daemon or monitoring I/O', async () => {
  const cases = [
    { args: ['create'], command: { method: 'wallet.request.create' } },
    {
      args: ['create', '--request-id', REQUEST_ID],
      command: { method: 'wallet.request.create', params: { requestId: REQUEST_ID } },
    },
    {
      args: ['status', REQUEST_ID],
      command: { method: 'wallet.request.status', params: { requestId: REQUEST_ID } },
    },
    {
      args: ['list', '--page-size', '2'],
      command: { method: 'wallet.request.list', params: { pageSize: 2 } },
    },
    {
      args: ['recover', REQUEST_ID],
      command: { method: 'wallet.request.recover', params: { requestId: REQUEST_ID } },
    },
    {
      args: ['watch', REQUEST_ID],
      command: { method: 'wallet.request.watch', params: { requestId: REQUEST_ID } },
    },
  ]
  for (const { args, command } of cases) {
    const result = await run(['--dry-run', 'wallet', 'request', ...args])
    assert.deepEqual(JSON.parse(result.stdout), {
      dryRun: true,
      method: command.method,
      params: command.params ?? {},
    })
    assertPublic(result.stdout)
  }
})

test('actual help documents sending and receiving requests, fixed msat/mint authority, pagination and persistent watching', async () => {
  const group = await run(['wallet', 'request', '--help'])
  for (const method of ['create', 'pay', 'status', 'list', 'recover', 'watch'])
    assert.match(group.stdout, new RegExp(method))
  assert.match(group.stdout, /amountless/)
  assert.match(group.stdout, /msat/)
  assert.match(group.stdout, /configured mint/)
  assert.match(group.stdout, /receive|receiv/i)
  const list = await run(['wallet', 'request', 'list', '--help'])
  assert.match(list.stdout, /receipt acceptance[\s\S]*credit/i)
  assert.match(list.stdout, /1\.\.256/)
  const watch = await run(['wallet', 'request', 'watch', '--help'])
  assert.match(watch.stdout, /does not cancel[\s\S]*request/i)
})
