import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { after, before, test } from 'node:test'
import { deriveDurableOnchainMintQuoteRecordId } from '@bitcaster-market/client-sdk/durableOnchainMintQuote'
import { bootstrapFreshDaemonProfile } from '../../bitcaster-daemon/src/profileBootstrap.ts'

const execFileAsync = promisify(execFile)
const MINT = 'https://mint.example'
const DAEMON_SOURCE = new URL('../../bitcaster-daemon/src/', import.meta.url).href
/** The NUT-04 and NUT-05 limits of the production mint, with a lower withdrawal maximum. */
const MINT_INFO = {
  nuts: {
    '4': {
      methods: [{ method: 'bolt11', unit: 'msat', min_amount: 1000, max_amount: 200000000 }],
      disabled: false,
    },
    '5': {
      methods: [{ method: 'bolt11', unit: 'msat', min_amount: 1000, max_amount: 150000000 }],
      disabled: false,
    },
  },
}

let directory: string
before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'wallet-mint-limits-cli-'))
  await bootstrapFreshDaemonProfile({
    directory,
    engineBaseUrl: 'https://engine.example',
    mintUrl: MINT,
    walletSeedHex: '11'.repeat(64),
    nostrSecretKeyHex: '22'.repeat(32),
  })
})
after(async () => {
  await rm(directory, { recursive: true, force: true })
})

/**
 * Serve the CLI's daemon RPC with the daemon's own dispatcher and limit check.
 * The fake mint serves its info and the display read for one on-chain quote.
 * `payResult` replaces the payment operations with the result of one payment.
 */
function preload(payResult?: unknown): string {
  const code = `
    import assert from 'node:assert/strict'
    import { configureDataDir } from ${JSON.stringify(`${DAEMON_SOURCE}dataDir.ts`)}
    import { dispatch } from ${JSON.stringify(`${DAEMON_SOURCE}server.ts`)}
    import { createNativeLightningOpsWithCoordinator } from ${JSON.stringify(`${DAEMON_SOURCE}nativeLightningOps.ts`)}
    import { NativeWalletPaymentOps, WithdrawalError } from ${JSON.stringify(`${DAEMON_SOURCE}nativeWalletPaymentOps.ts`)}
    configureDataDir(${JSON.stringify(directory)})
    globalThis[Symbol.for('bitcaster.test.daemon-url')] = 'http://daemon.test'
    const readMintInfo = async (mintUrl) => {
      assert.equal(mintUrl, ${JSON.stringify(MINT)})
      return ${JSON.stringify(MINT_INFO)}
    }
    const refuseMintRequest = () => assert.fail('the mint received a quote request')
    const nativeLightningOps = createNativeLightningOpsWithCoordinator(
      { create: refuseMintRequest, get: refuseMintRequest, hide: refuseMintRequest, recoverActivePage: refuseMintRequest },
      ${JSON.stringify(MINT)},
      { readMintInfo },
    )
    const payResult = ${JSON.stringify(payResult ?? null)}
    const nativeWalletPaymentOps = payResult !== null ? {
      pay: async approval => approval.method === 'bolt11' ? payResult : { ...payResult, feeIndex: approval.feeIndex },
      quoteOnchain: async ({address,amountSat,feeIndex,quoteId}) => {
        const feeOptions = payResult.options ?? [{feeIndex:7,feeReserveMsat:23,estimatedBlocks:3}]
        if (feeIndex === undefined) return {quoteId:'q',feeOptions}
        if (payResult.single) assert.equal(quoteId,'q')
        if (feeIndex === 0) throw Object.assign(new WithdrawalError('Insufficient funds'), {feeOptions})
        return {
        consent: {method:'onchain', invoice:address, amountMsat:amountSat*1000, feeIndex, quoteId:'q',
          operationId:payResult.operationId, unit:'msat', walletId:'a'.repeat(64), mintUrl:'https://mint.example',
          selectedInputFeeMsat:1, totalWalletDebitMsat:2024, state:'UNPAID', feeReserveMsat:23, expiryUnixSeconds:1900000000},
        feeOptions
      }}
    } : new NativeWalletPaymentOps({
      profile: { engineBaseUrl: 'https://engine.example', mintUrl: ${JSON.stringify(MINT)}, initializedAt: new Date(1).toISOString() },
      secrets: { walletSeedHex: '11'.repeat(64) },
      directory: ${JSON.stringify(directory)},
      getFence: refuseMintRequest,
      walletFor: refuseMintRequest,
      readMintInfo,
    })
    globalThis.fetch = async (url, init) => {
      if (url === 'https://mint.example/v1/mint/quote/onchain/q11') {
        assert.equal(init.redirect, 'error')
        if (!payResult) throw new Error('offline')
        return Response.json({quote:'q11',unit:'msat',amount_paid:99000,payments:payResult?.payments})
      }
      assert.equal(url, 'http://daemon.test/rpc')
      const response = await dispatch(JSON.parse(init.body), {
        nativeLightningOps:{...nativeLightningOps,onchain:{
          deposit:async amountSat=>({amountSat,quoteId:'q11'}),
          show:async quoteRecordId=>({quoteRecordId,quoteId:'q11',amountPaid:'0',status:'unpaid'}),
        }},
        nativeWalletPaymentOps,
        isCustodyReady: () => true,
      })
      return Response.json(response)
    }
  `
  return `data:text/javascript,${encodeURIComponent(code)}`
}

async function run(
  args: string[],
  payResult?: unknown,
): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const result = await execFileAsync(
      process.execPath,
      [
        '--experimental-strip-types',
        '--import',
        preload(payResult),
        join(import.meta.dirname, '..', 'src', 'main.ts'),
        '--datadir',
        directory,
        ...args,
      ],
      { env: { ...process.env, NODE_NO_WARNINGS: '1' }, timeout: 10000, maxBuffer: 128 * 1024 },
    )
    return { stdout: result.stdout, stderr: result.stderr, code: 0 }
  } catch (error) {
    const failed = error as { stdout?: string; stderr?: string; code?: number }
    return { stdout: failed.stdout ?? '', stderr: failed.stderr ?? '', code: failed.code ?? -1 }
  }
}

test('wallet invoice create refuses an amount above the mint deposit maximum', async () => {
  const result = await run(['wallet', 'invoice', 'create', '--amount-msat', '200000001'])

  assert.equal(result.code, 1, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), {
    ok: false,
    code: 'amount-outside-mint-limits',
    error: 'This mint accepts 1 to 200,000 sats for each deposit. Deposit in parts.',
    result: {
      direction: 'deposit',
      amountMsat: 200_000_001,
      rejection: { kind: 'above-maximum', minSat: 1, maxSat: 200_000 },
    },
  })
})

test('wallet pay quote refuses an invoice above the mint withdrawal maximum', async () => {
  // The daemon profile directory refuses unknown files, so keep the invoice outside it.
  const invoiceDirectory = await mkdtemp(join(tmpdir(), 'wallet-mint-limits-invoice-'))
  try {
    const invoiceFile = join(invoiceDirectory, 'withdrawal.invoice')
    // 2m = 200,000 sats in the BOLT11 human-readable part.
    await writeFile(invoiceFile, 'lnbc2m1pfakeinvoice\n', { mode: 0o600 })

    const result = await run(['wallet', 'pay', 'quote', '--invoice-file', invoiceFile])

    assert.equal(result.code, 1, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), {
      ok: false,
      code: 'amount-outside-mint-limits',
      error: 'This mint accepts 1 to 150,000 sats for each withdrawal. Withdraw in parts.',
      result: {
        direction: 'withdrawal',
        amountMsat: 200_000_000,
        rejection: { kind: 'above-maximum', minSat: 1, maxSat: 150_000 },
      },
    })
  } finally {
    await rm(invoiceDirectory, { recursive: true, force: true })
  }
})

test('wallet pay execute reports a reached mint payment limit with its code', async () => {
  const consentDirectory = await mkdtemp(join(tmpdir(), 'wallet-mint-limits-consent-'))
  try {
    const operationId = `wallet-melt:${'a'.repeat(64)}`
    const consentFile = join(consentDirectory, 'payment-quote.json')
    const consent = {
      operationId,
      walletId: 'b'.repeat(64),
      mintUrl: MINT,
      unit: 'msat',
      method: 'bolt11',
      invoice: 'lnbc10n1pfakeinvoice',
      quoteId: 'payment-quote-1',
      amountMsat: 1_000,
      feeReserveMsat: 22,
      selectedInputFeeMsat: 2,
      totalWalletDebitMsat: 1_024,
      expiryUnixSeconds: 1_900_000_000,
      state: 'UNPAID',
    }
    await writeFile(consentFile, JSON.stringify({ ok: true, result: consent }), { mode: 0o600 })

    const payResult = { operationId, state: 'unpaid', unpaidReason: 'mint-limit', changeCount: 0 }
    const result = await run(
      ['wallet', 'pay', 'execute', '--fee-consent-file', consentFile],
      payResult,
    )

    assert.equal(result.code, 1, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), {
      ok: false,
      code: 'mint-payment-limit-reached',
      error:
        "The mint's payment limit is reached. No payment was made. Get a new quote and try again later.",
      result: payResult,
    })
  } finally {
    await rm(consentDirectory, { recursive: true, force: true })
  }
})

test('prints the on-chain quote ID and sat amount', async () => {
  const result = await run(['wallet', 'onchain', 'deposit', '--amount', '23'])
  assert.deepEqual(JSON.parse(result.stdout).result, { amountSat: 23, quoteId: 'q11' })
})

test('onchain show adds detected payments to the saved status and prints a text warning', async () => {
  const id = deriveDurableOnchainMintQuoteRecordId({
    mintUrl: MINT,
    unit: 'msat',
    paymentMethod: 'onchain',
    quoteId: 'q11',
  })
  const payments = [
    { outpoint: 'a'.repeat(64) + ':0', amount: 30000000, confirmations: 0, eligible: true },
    { outpoint: 'b'.repeat(64) + ':1', amount: 5000000, confirmations: 2, eligible: false },
  ]
  const args = ['wallet', 'onchain', 'show', id]
  for (const json of [false, true]) {
    const result = await run(json ? ['--json', ...args] : args, { payments })
    assert.equal(result.code, 0, result.stderr)
    const status = JSON.parse(result.stdout).result
    assert.equal(status.amountPaid, '0')
    assert.deepEqual(
      status.payments,
      payments.map(({ amount, ...fields }) => ({ ...fields, amountMsat: amount })),
    )
    if (json) assert.equal(result.stderr, '')
    else {
      assert.match(result.stderr, /a{64}:0 · 30,000 sats · 0 confirmations/)
      assert.match(
        result.stderr,
        /b{64}:1 · 5,000 sats · 2 confirmations · below minimum, no credit/,
      )
    }
  }
  const empty = await run(args, { payments: [] })
  assert.equal(JSON.parse(empty.stdout).result.payments, undefined)
  assert.equal(empty.stderr, '')
  const offline = await run(args)
  assert.equal(offline.code, 0)
  assert.deepEqual(JSON.parse(offline.stdout).result, {
    quoteRecordId: id,
    quoteId: 'q11',
    amountPaid: '0',
    status: 'unpaid',
  })
  const mismatch = await run([...args.slice(0, -1), 'c'.repeat(64)], { payments })
  assert.equal(JSON.parse(mismatch.stdout).result.payments, undefined)
})

test('withdraw previews the fee and returns the pending payment with its outpoint', async (t) => {
  const payment = {
    operationId: 'wallet-melt:' + 'b'.repeat(64),
    state: 'pending',
    outpoint: 'a'.repeat(64) + ':0',
  }
  const address = '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2'
  const args = ['wallet', 'onchain', 'withdraw', '--address', address, '--amount', '2', '--fee']
  const withoutFee = args.slice(0, -1)
  await t.test('uses the only fee index on the same quote', async () => {
    const single = await run(withoutFee, { ...payment, single: true })
    assert.equal(single.code, 0, single.stderr)
    assert.equal(JSON.parse(single.stdout).result.feeIndex, 7)
  })
  const options = [
    { feeIndex: 0, feeReserveMsat: 2000 },
    { feeIndex: 7, feeReserveMsat: 23 },
  ]
  for (const chosen of [false, true]) {
    await t.test(
      chosen ? 'keeps options on insufficient funds' : 'requires --fee for multiple options',
      async () => {
        const refusal = await run(chosen ? [...args, '0'] : withoutFee, { ...payment, options })
        assert.equal(refusal.code, 1, refusal.stderr)
        const failure = JSON.parse(refusal.stdout)
        assert.match(failure.error, chosen ? /Insufficient funds/ : /--fee/)
        assert.deepEqual(failure.result.feeOptions, options)
      },
    )
  }
  const result = await run([...args, '7'], payment)
  assert.equal(result.code, 0, result.stderr)
  const preview = JSON.parse(result.stderr)
  assert.equal(preview.feeReserveMsat, 23)
  assert.equal(preview.feeOptions[0].feeIndex, 7)
  assert.deepEqual(JSON.parse(result.stdout).result, { ...payment, feeIndex: 7 })
  assert.notEqual((await run([...args, '-1'], payment)).code, 0)
})
