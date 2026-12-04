import assert from 'node:assert/strict'
import test from 'node:test'
import {
  Amount,
  MintOperationError,
  OutputData,
  type MeltPreview,
  type Proof,
} from '@cashu/cashu-ts'
import {
  DurableWalletMeltForeignQuoteError,
  DurableWalletMeltUnsettledError,
  runDurableWalletMeltOperation,
  type DurableWalletMeltExecutionInput,
} from '../src/durableWalletMelt.ts'
import { serializeDurableCustodyOutput } from '../src/durableCustodyProofOperation.ts'
import {
  decodeDurableWalletOperation,
  type DurableWalletMeltOperation,
} from '../src/durableWalletOperation.ts'

const KEYSET_ID = `01${'aa'.repeat(32)}`
const INPUT: Proof = {
  id: KEYSET_ID,
  amount: Amount.from(1),
  secret: 'melt-input',
  C: 'input-C',
  dleq: null,
}
const CHANGE: Proof = {
  id: KEYSET_ID,
  amount: Amount.from(1),
  secret: 'melt-change',
  C: 'change-C',
  dleq: null,
}

test('executes the saved melt preview and stages only a paid response', async () => {
  const operation = meltOperation()
  const calls: string[] = []
  let suppliedPreview: MeltPreview<{ quote: string }> | null = null
  const input = meltInput(operation, {
    calls,
    async completeMelt(preview) {
      suppliedPreview = preview
      return { quote: { quote: 'quote-1', state: 'PAID' }, change: [CHANGE] }
    },
  })

  const result = await runDurableWalletMeltOperation(input)

  assert.equal(result.state, 'paid')
  assert.deepEqual(result.proofs, [CHANGE])
  assert.deepEqual(calls, ['complete', 'stage-paid'])
  assert.equal(suppliedPreview?.quote.quote, 'quote-1')
  assert.equal(suppliedPreview?.outputData[0] instanceof OutputData, true)
})

test('returns exact applied change without transport calls', async () => {
  const calls: string[] = []
  const saved = [CHANGE]
  const result = await runDurableWalletMeltOperation(
    meltInput(meltOperation(), {
      resultState: 'applied',
      calls,
      async readAppliedResult() {
        return saved
      },
    }),
  )

  assert.equal(result.state, 'paid')
  assert.equal(result.proofs, saved)
  assert.deepEqual(calls, ['read-applied'])
})

test('finishes staged admission without transport calls', async () => {
  const calls: string[] = []
  const saved = [CHANGE]
  const result = await runDurableWalletMeltOperation(
    meltInput(meltOperation(), {
      resultState: 'verified-staged',
      calls,
      async applyStagedResult() {
        return saved
      },
    }),
  )

  assert.equal(result.state, 'paid')
  assert.equal(result.proofs, saved)
  assert.deepEqual(calls, ['apply-staged'])
})

test('keeps a pending quote reserved and does not retry it', async () => {
  const calls: string[] = []
  await assert.rejects(
    runDurableWalletMeltOperation(
      meltInput(meltOperation(), {
        mode: 'recover',
        calls,
        async checkMeltQuote() {
          return { quote: 'quote-1', state: 'PENDING' }
        },
      }),
    ),
    /remains pending/,
  )

  assert.deepEqual(calls, ['check:quote-1'])
})

test('rejects a foreign quote response before changing custody', async () => {
  const calls: string[] = []
  await assert.rejects(
    runDurableWalletMeltOperation(
      meltInput(meltOperation(), {
        calls,
        async completeMelt() {
          return { quote: { quote: 'foreign-quote', state: 'PAID' }, change: [CHANGE] }
        },
      }),
    ),
    (error: unknown) => error instanceof DurableWalletMeltForeignQuoteError,
  )

  assert.deepEqual(calls, ['complete'])
})

test('rejects a foreign quote status before retrying the saved preview', async () => {
  const calls: string[] = []
  await assert.rejects(
    runDurableWalletMeltOperation(
      meltInput(meltOperation(), {
        mode: 'recover',
        calls,
        async checkMeltQuote() {
          return { quote: 'foreign-quote', state: 'UNPAID' }
        },
      }),
    ),
    (error: unknown) => error instanceof DurableWalletMeltForeignQuoteError,
  )

  assert.deepEqual(calls, ['check:quote-1'])
})

test('a paid answer whose change admission fails stays unsettled', async () => {
  const storage = new Error('IndexedDB write failed')
  for (const mode of ['execute', 'recover'] as const) {
    await assert.rejects(
      runDurableWalletMeltOperation(
        meltInput(meltOperation(), {
          mode,
          calls: [],
          async stageAndApplyPaidChange() {
            throw storage
          },
        }),
      ),
      unsettledBy(storage),
    )
  }
})

test('a paid quote whose saved change cannot be restored stays unsettled', async () => {
  const restore = new Error('change signature is invalid')
  await assert.rejects(
    runDurableWalletMeltOperation(
      meltInput(meltOperation(), {
        mode: 'recover',
        calls: [],
        createMeltChangeProofs() {
          throw restore
        },
      }),
    ),
    unsettledBy(restore),
  )
})

test('an unpaid answer whose release fails stays unsettled', async () => {
  // Recovery reads the quote again and can send the saved request again.
  const storage = new Error('IndexedDB write failed')
  await assert.rejects(
    runDurableWalletMeltOperation(
      meltInput(meltOperation(), {
        calls: [],
        async completeMelt() {
          return { quote: { quote: 'quote-1', state: 'UNPAID' }, change: [] }
        },
        async releaseUnpaidReservation() {
          throw storage
        },
      }),
    ),
    unsettledBy(storage),
  )
})

test('a saved paid result that cannot be read stays unsettled', async () => {
  const storage = new Error('IndexedDB read failed')
  const fail = async (): Promise<readonly Proof[]> => {
    throw storage
  }
  await assert.rejects(
    runDurableWalletMeltOperation(
      meltInput(meltOperation(), { resultState: 'applied', calls: [], readAppliedResult: fail }),
    ),
    unsettledBy(storage),
  )
  await assert.rejects(
    runDurableWalletMeltOperation(
      meltInput(meltOperation(), {
        resultState: 'verified-staged',
        calls: [],
        applyStagedResult: fail,
      }),
    ),
    unsettledBy(storage),
  )
})

test('recovers an already paid quote from its saved output plan', async () => {
  const calls: string[] = []
  let suppliedOutputs: readonly OutputData[] | null = null
  const result = await runDurableWalletMeltOperation(
    meltInput(meltOperation(), {
      mode: 'recover',
      calls,
      async checkMeltQuote(_method, quote) {
        return {
          quote,
          state: 'PAID',
          change: [{ id: KEYSET_ID, amount: 0, C_: 'signature' }],
        }
      },
      createMeltChangeProofs(outputs) {
        calls.push('restore-change')
        suppliedOutputs = outputs as OutputData[]
        return [CHANGE]
      },
    }),
  )

  assert.equal(result.state, 'paid')
  assert.deepEqual(result.proofs, [CHANGE])
  assert.equal(suppliedOutputs?.length, 1)
  assert.equal(suppliedOutputs?.[0] instanceof OutputData, true)
  assert.deepEqual(calls, ['check:quote-1', 'restore-change', 'stage-paid'])
})

test('releases only after an explicit unpaid payment response', async () => {
  const calls: string[] = []
  const result = await runDurableWalletMeltOperation(
    meltInput(meltOperation(), {
      calls,
      async completeMelt() {
        return { quote: { quote: 'quote-1', state: 'UNPAID' }, change: [] }
      },
    }),
  )

  assert.deepEqual(result, { state: 'unpaid', unpaidReason: 'payment-failed', proofs: [] })
  assert.deepEqual(calls, ['complete', 'release-unpaid'])
})

test('recovery releases only after the saved-preview retry explicitly returns unpaid', async () => {
  const calls: string[] = []
  const result = await runDurableWalletMeltOperation(
    meltInput(meltOperation(), {
      mode: 'recover',
      calls,
      async checkMeltQuote() {
        return { quote: 'quote-1', state: 'UNPAID' }
      },
      async completeMelt() {
        return { quote: { quote: 'quote-1', state: 'UNPAID' }, change: [] }
      },
    }),
  )

  assert.deepEqual(result, { state: 'unpaid', unpaidReason: 'payment-failed', proofs: [] })
  assert.deepEqual(calls, ['check:quote-1', 'complete', 'release-unpaid'])
})

test('an unpaid status does not release when the saved-preview retry is uncertain', async () => {
  const calls: string[] = []
  let statuses = 0
  await assert.rejects(
    runDurableWalletMeltOperation(
      meltInput(meltOperation(), {
        mode: 'recover',
        calls,
        async checkMeltQuote() {
          statuses += 1
          return { quote: 'quote-1', state: 'UNPAID' }
        },
        async completeMelt() {
          throw new Error('ambiguous retry')
        },
      }),
    ),
    /ambiguous retry/,
  )

  assert.equal(statuses, 2)
  assert.deepEqual(calls, ['check:quote-1', 'complete', 'check:quote-1'])
})

test('rechecks the same quote after an uncertain retry and restores saved paid change', async () => {
  const calls: string[] = []
  let suppliedOutputs: readonly OutputData[] | null = null
  let statusCount = 0
  const result = await runDurableWalletMeltOperation(
    meltInput(meltOperation(), {
      mode: 'recover',
      calls,
      async checkMeltQuote(_method, quote) {
        statusCount += 1
        return {
          quote,
          state: statusCount === 1 ? 'UNPAID' : 'PAID',
          change: [{ id: KEYSET_ID, amount: 0, C_: 'signature' }],
        }
      },
      async completeMelt() {
        throw new Error('lost response')
      },
      createMeltChangeProofs(outputs) {
        calls.push('restore-change')
        suppliedOutputs = outputs as OutputData[]
        return [CHANGE]
      },
    }),
  )

  assert.equal(result.state, 'paid')
  assert.deepEqual(result.proofs, [CHANGE])
  assert.equal(suppliedOutputs?.length, 1)
  assert.equal(suppliedOutputs?.[0] instanceof OutputData, true)
  assert.deepEqual(calls, [
    'check:quote-1',
    'complete',
    'check:quote-1',
    'restore-change',
    'stage-paid',
  ])
})

const LIMIT_REFUSAL = new MintOperationError(11006, 'Melt outflow budget exceeded; try again later')

test('a limit refusal releases the reservation when the quote still reads unpaid', async () => {
  const calls: string[] = []
  const result = await runDurableWalletMeltOperation(
    meltInput(meltOperation(), {
      calls,
      async completeMelt() {
        throw LIMIT_REFUSAL
      },
      async checkMeltQuote(_method, quote) {
        return { quote, state: 'UNPAID' }
      },
    }),
  )

  assert.deepEqual(result, { state: 'unpaid', unpaidReason: 'mint-limit', proofs: [] })
  assert.deepEqual(calls, ['complete', 'check:quote-1', 'release-unpaid'])
})

test('recovery releases after a limit refusal of the saved-preview retry', async () => {
  const calls: string[] = []
  const result = await runDurableWalletMeltOperation(
    meltInput(meltOperation(), {
      mode: 'recover',
      calls,
      async completeMelt() {
        throw LIMIT_REFUSAL
      },
      async checkMeltQuote(_method, quote) {
        return { quote, state: 'UNPAID' }
      },
    }),
  )

  assert.deepEqual(result, { state: 'unpaid', unpaidReason: 'mint-limit', proofs: [] })
  assert.deepEqual(calls, ['check:quote-1', 'complete', 'check:quote-1', 'release-unpaid'])
})

test('a limit refusal keeps the reservation while the quote is not unpaid', async () => {
  for (const state of ['PENDING', 'UNKNOWN', 'unpaid', '']) {
    const calls: string[] = []
    await assert.rejects(
      runDurableWalletMeltOperation(
        meltInput(meltOperation(), {
          calls,
          async completeMelt() {
            throw LIMIT_REFUSAL
          },
          async checkMeltQuote(_method, quote) {
            return { quote, state }
          },
        }),
      ),
      unsettledBy(LIMIT_REFUSAL),
      state,
    )
    assert.deepEqual(calls, ['complete', 'check:quote-1'], state)
  }
})

test('a limit refusal of a paid quote restores the saved change', async () => {
  const calls: string[] = []
  const result = await runDurableWalletMeltOperation(
    meltInput(meltOperation(), {
      calls,
      async completeMelt() {
        throw LIMIT_REFUSAL
      },
      async checkMeltQuote(_method, quote) {
        return { quote, state: 'PAID', change: [{ id: KEYSET_ID, amount: 0, C_: 'signature' }] }
      },
    }),
  )

  assert.equal(result.state, 'paid')
  assert.deepEqual(result.proofs, [CHANGE])
  assert.deepEqual(calls, ['complete', 'check:quote-1', 'restore-change', 'stage-paid'])
})

test('a limit refusal keeps the reservation without a status of the exact quote', async () => {
  const statuses = [
    {
      error: /foreign/,
      checkMeltQuote: async () => ({ quote: 'foreign-quote', state: 'UNPAID' }),
    },
    {
      error: unsettledBy(LIMIT_REFUSAL),
      checkMeltQuote: async (): Promise<never> => {
        throw new Error('status unavailable')
      },
    },
  ]
  for (const { error, checkMeltQuote } of statuses) {
    const calls: string[] = []
    await assert.rejects(
      runDurableWalletMeltOperation(
        meltInput(meltOperation(), {
          calls,
          async completeMelt() {
            throw LIMIT_REFUSAL
          },
          checkMeltQuote,
        }),
      ),
      error,
    )
    assert.deepEqual(calls, ['complete', 'check:quote-1'])
  }
})

test('every other failure keeps the reservation of an unpaid quote', async () => {
  const failures: readonly Error[] = [
    // Proofs pending, melting disabled, quote pending.
    new MintOperationError(11002, 'refused'),
    new MintOperationError(20003, 'refused'),
    new MintOperationError(20005, 'refused'),
    // Not the payment failure code of the mint.
    Object.assign(new Error('refused'), { code: 20004 }),
    // Not an answer of the mint with a code.
    Object.assign(new Error('refused'), { code: 11006 }),
    new Error('lost response'),
  ]
  for (const failure of failures) {
    for (const [mode, expected] of [
      ['execute', ['complete', 'check:quote-1']],
      ['recover', ['check:quote-1', 'complete', 'check:quote-1']],
    ] as const) {
      const calls: string[] = []
      await assert.rejects(
        runDurableWalletMeltOperation(
          meltInput(meltOperation(), {
            mode,
            calls,
            async completeMelt() {
              throw failure
            },
            async checkMeltQuote(_method, quote) {
              return { quote, state: 'UNPAID' }
            },
          }),
        ),
        unsettledBy(failure),
      )
      assert.deepEqual(calls, expected, `${mode} ${failure.message}`)
    }
  }
})

const PAYMENT_FAILED = new MintOperationError(20004, 'Lightning payment failed')

test('a payment failure answer with an unpaid status releases the reservation once', async () => {
  const calls: string[] = []
  const result = await runDurableWalletMeltOperation(
    meltInput(meltOperation(), {
      calls,
      async completeMelt() {
        throw PAYMENT_FAILED
      },
      async checkMeltQuote(_method, quote) {
        return { quote, state: 'UNPAID' }
      },
    }),
  )

  assert.deepEqual(result, { state: 'unpaid', unpaidReason: 'payment-failed', proofs: [] })
  assert.deepEqual(calls, ['complete', 'check:quote-1', 'release-unpaid'])
})

test('recovery sends an interrupted payment once and releases after its failure answer', async () => {
  const calls: string[] = []
  const result = await runDurableWalletMeltOperation(
    meltInput(meltOperation(), {
      mode: 'recover',
      calls,
      async completeMelt() {
        throw PAYMENT_FAILED
      },
      async checkMeltQuote(_method, quote) {
        return { quote, state: 'UNPAID' }
      },
    }),
  )

  assert.deepEqual(result, { state: 'unpaid', unpaidReason: 'payment-failed', proofs: [] })
  assert.deepEqual(calls, ['check:quote-1', 'complete', 'check:quote-1', 'release-unpaid'])
})

test('a payment failure answer keeps the reservation while the quote is not unpaid', async () => {
  for (const state of ['PENDING', 'UNKNOWN']) {
    const calls: string[] = []
    await assert.rejects(
      runDurableWalletMeltOperation(
        meltInput(meltOperation(), {
          calls,
          async completeMelt() {
            throw PAYMENT_FAILED
          },
          async checkMeltQuote(_method, quote) {
            return { quote, state }
          },
        }),
      ),
      unsettledBy(PAYMENT_FAILED),
    )
    assert.deepEqual(calls, ['complete', 'check:quote-1'], state)
  }
})

test('an earlier request still in flight keeps the reservation of an unpaid quote', async () => {
  // The mint answers the repeated request with "quote pending" while it still
  // holds the earlier request. The quote can read unpaid before that request
  // reaches the payment backend.
  const inFlight = new MintOperationError(20005, 'Quote is pending')
  const calls: string[] = []
  await assert.rejects(
    runDurableWalletMeltOperation(
      meltInput(meltOperation(), {
        mode: 'recover',
        calls,
        async completeMelt() {
          throw inFlight
        },
        async checkMeltQuote(_method, quote) {
          return { quote, state: 'UNPAID' }
        },
      }),
    ),
    unsettledBy(inFlight),
  )
  assert.deepEqual(calls, ['check:quote-1', 'complete', 'check:quote-1'])
})

// NUT codes that the CDK melt handler returns before it dispatches the payment.
const DEFINITE_REFUSAL_CODES = [
  10001, 11001, 11005, 11007, 11008, 11009, 11010, 11014, 11015, 12001, 12002, 12003, 13017, 20006,
  20008,
] as const

test('a definite mint refusal with an unpaid status releases the reservation', async () => {
  for (const code of DEFINITE_REFUSAL_CODES) {
    for (const [mode, expected] of [
      ['execute', ['complete', 'check:quote-1', 'release-unpaid']],
      ['recover', ['check:quote-1', 'complete', 'check:quote-1', 'release-unpaid']],
    ] as const) {
      const calls: string[] = []
      const result = await runDurableWalletMeltOperation(
        meltInput(meltOperation(), {
          mode,
          calls,
          async completeMelt() {
            throw new MintOperationError(code, 'refused')
          },
          async checkMeltQuote(_method, quote) {
            return { quote, state: 'UNPAID' }
          },
        }),
      )
      assert.deepEqual(
        result,
        { state: 'unpaid', unpaidReason: 'mint-refused', proofs: [] },
        `${mode} ${code}`,
      )
      assert.deepEqual(calls, expected, `${mode} ${code}`)
    }
  }
})

test('a definite mint refusal keeps the reservation while the quote is not unpaid', async () => {
  for (const code of DEFINITE_REFUSAL_CODES) {
    const refusal = new MintOperationError(code, 'refused')
    const calls: string[] = []
    await assert.rejects(
      runDurableWalletMeltOperation(
        meltInput(meltOperation(), {
          calls,
          async completeMelt() {
            throw refusal
          },
          async checkMeltQuote(_method, quote) {
            return { quote, state: 'PENDING' }
          },
        }),
      ),
      unsettledBy(refusal),
      String(code),
    )
  }
})

test('an unlisted mint code keeps the reservation of an unpaid quote', async () => {
  // Pending inputs, outputs already signed, pending outputs, quote pending,
  // a mint-internal error, and a code unknown to this client.
  for (const code of [11002, 11003, 11004, 20005, 50000, 19999]) {
    const refusal = new MintOperationError(code, 'refused')
    const calls: string[] = []
    await assert.rejects(
      runDurableWalletMeltOperation(
        meltInput(meltOperation(), {
          calls,
          async completeMelt() {
            throw refusal
          },
          async checkMeltQuote(_method, quote) {
            return { quote, state: 'UNPAID' }
          },
        }),
      ),
      unsettledBy(refusal),
      String(code),
    )
    assert.deepEqual(calls, ['complete', 'check:quote-1'], String(code))
  }
})

test('recovery without a first status reading keeps the payment unsettled', async () => {
  const unavailable = new Error('Request timed out after 60000ms at https://mint.example')
  const calls: string[] = []
  await assert.rejects(
    runDurableWalletMeltOperation(
      meltInput(meltOperation(), {
        mode: 'recover',
        calls,
        async checkMeltQuote() {
          throw unavailable
        },
      }),
    ),
    unsettledBy(unavailable),
  )
  assert.deepEqual(calls, ['check:quote-1'])
})

/** The reservation stays: the error names the submission failure without a final quote state. */
function unsettledBy(failure: Error) {
  return (error: unknown) => {
    assert.ok(error instanceof DurableWalletMeltUnsettledError)
    assert.equal(error.cause, failure)
    assert.equal(error.message, failure.message)
    return true
  }
}

/** A controlled delay: each wait settles only when the test releases it or the watch stops. */
function controlledWaits() {
  const queued: { ms: number; signal: AbortSignal; release: () => void }[] = []
  let notify: (() => void) | null = null
  return {
    wait(ms: number, signal: AbortSignal): Promise<void> {
      return new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true })
        queued.push({ ms, signal, release: resolve })
        notify?.()
      })
    },
    async next() {
      while (queued.length === 0) await new Promise<void>((resolve) => (notify = resolve))
      return queued.shift()!
    },
  }
}

test('reads the quote status while the payment request stays open', async () => {
  const calls: string[] = []
  const waits = controlledWaits()
  let answer!: (response: { quote: { quote: string; state: string }; change: [] }) => void
  let reads = 0
  let pendingSeen!: () => void
  const pending = new Promise<void>((resolve) => (pendingSeen = resolve))
  const running = runDurableWalletMeltOperation(
    meltInput(meltOperation(), {
      calls,
      completeMelt: () => new Promise((resolve) => (answer = resolve)),
      async checkMeltQuote(_method, quote) {
        reads += 1
        if (reads === 1) throw new Error('status read failed')
        return { quote, state: 'PENDING' }
      },
      statusWatch: { intervalMs: 3_000, wait: waits.wait, onPending: () => pendingSeen() },
    }),
  )

  const first = await waits.next()
  assert.equal(first.ms, 3_000)
  first.release()
  // A failed status read does not end the watch.
  ;(await waits.next()).release()
  await pending
  answer({ quote: { quote: 'quote-1', state: 'UNPAID' }, change: [] })

  assert.deepEqual(await running, { state: 'unpaid', unpaidReason: 'payment-failed', proofs: [] })
  assert.deepEqual(calls, ['complete', 'check:quote-1', 'check:quote-1', 'release-unpaid'])
  assert.equal((await waits.next()).signal.aborted, true)
})

test('reads no status when the payment request answers first', async () => {
  const calls: string[] = []
  const waits = controlledWaits()
  const result = await runDurableWalletMeltOperation(
    meltInput(meltOperation(), { calls, statusWatch: { wait: waits.wait } }),
  )

  assert.equal(result.state, 'paid')
  assert.deepEqual(calls, ['complete', 'stage-paid'])
  assert.equal((await waits.next()).signal.aborted, true)
})

test('a submitted payment without a final state stays reserved as unsettled', async () => {
  for (const state of ['PENDING', 'UNPAID']) {
    const calls: string[] = []
    const timeout = new Error('Request timed out after 60000ms at https://mint.example')
    await assert.rejects(
      runDurableWalletMeltOperation(
        meltInput(meltOperation(), {
          calls,
          async completeMelt() {
            throw timeout
          },
          async checkMeltQuote(_method, quote) {
            return { quote, state }
          },
        }),
      ),
      unsettledBy(timeout),
    )
    assert.deepEqual(calls, ['complete', 'check:quote-1'], state)
  }
})

test('a pending payment response stays reserved as unsettled', async () => {
  const calls: string[] = []
  await assert.rejects(
    runDurableWalletMeltOperation(
      meltInput(meltOperation(), {
        calls,
        async completeMelt() {
          return { quote: { quote: 'quote-1', state: 'PENDING' }, change: [] }
        },
      }),
    ),
    DurableWalletMeltUnsettledError,
  )
  assert.deepEqual(calls, ['complete'])
})

function meltInput(
  operation: DurableWalletMeltOperation,
  options: {
    mode?: 'execute' | 'recover'
    resultState?: 'none' | 'verified-staged' | 'applied'
    calls: string[]
    completeMelt?: DurableWalletMeltExecutionInput['transport']['completeMelt']
    checkMeltQuote?: DurableWalletMeltExecutionInput['transport']['checkMeltQuote']
    createMeltChangeProofs?: DurableWalletMeltExecutionInput['transport']['createMeltChangeProofs']
    readAppliedResult?: DurableWalletMeltExecutionInput['store']['readAppliedResult']
    applyStagedResult?: DurableWalletMeltExecutionInput['store']['applyStagedResult']
    stageAndApplyPaidChange?: DurableWalletMeltExecutionInput['store']['stageAndApplyPaidChange']
    releaseUnpaidReservation?: DurableWalletMeltExecutionInput['store']['releaseUnpaidReservation']
    statusWatch?: DurableWalletMeltExecutionInput['statusWatch']
  },
): DurableWalletMeltExecutionInput {
  return {
    mode: options.mode ?? 'execute',
    ...(options.statusWatch === undefined ? {} : { statusWatch: options.statusWatch }),
    operation,
    resultState: options.resultState ?? 'none',
    transport: {
      async completeMelt(preview) {
        options.calls.push('complete')
        if (options.completeMelt !== undefined) return options.completeMelt(preview)
        return { quote: { quote: 'quote-1', state: 'PAID' }, change: [CHANGE] }
      },
      async checkMeltQuote(method, quote) {
        options.calls.push(`check:${quote}`)
        if (options.checkMeltQuote !== undefined) return options.checkMeltQuote(method, quote)
        return { quote, state: 'PAID', change: [] }
      },
      createMeltChangeProofs(outputs, signatures) {
        if (options.createMeltChangeProofs !== undefined) {
          return options.createMeltChangeProofs(outputs, signatures)
        }
        options.calls.push('restore-change')
        return [CHANGE]
      },
    },
    store: {
      async readAppliedResult() {
        options.calls.push('read-applied')
        if (options.readAppliedResult !== undefined) return options.readAppliedResult()
        return [CHANGE]
      },
      async applyStagedResult() {
        options.calls.push('apply-staged')
        if (options.applyStagedResult !== undefined) return options.applyStagedResult()
        return [CHANGE]
      },
      async stageAndApplyPaidChange(change) {
        options.calls.push('stage-paid')
        if (options.stageAndApplyPaidChange !== undefined) {
          return options.stageAndApplyPaidChange(change)
        }
        return [...change]
      },
      async releaseUnpaidReservation() {
        options.calls.push('release-unpaid')
        if (options.releaseUnpaidReservation !== undefined) {
          return options.releaseUnpaidReservation()
        }
      },
    },
  }
}

function meltOperation(): DurableWalletMeltOperation {
  const output = OutputData.createSingleData(0, KEYSET_ID, 'planned-change', 7n)
  const serializedOutput = serializeDurableCustodyOutput(output)
  return decodeDurableWalletOperation({
    schemaVersion: 1,
    operationId: 'wallet-melt-1',
    kind: 'wallet-melt',
    mintUrl: 'https://mint.example',
    unit: 'msat',
    preview: {
      method: 'bolt11',
      inputs: [
        {
          id: INPUT.id,
          amount: '1',
          secret: INPUT.secret,
          C: INPUT.C,
          dleq: null,
          p2pkE: null,
          witness: null,
        },
      ],
      outputData: [{ ...serializedOutput, ephemeralE: serializedOutput.ephemeralE ?? null }],
      keysetId: KEYSET_ID,
      quote: { quote: 'quote-1', amount: '1' },
      requestOptions: { preferAsync: false, extraPayload: {} },
    },
  }) as DurableWalletMeltOperation
}
