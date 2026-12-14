import assert from 'node:assert/strict'
import test from 'node:test'
import {
  Amount,
  MintOperationError,
  OutputData,
  StaleKeysetError,
  hashToCurve,
  type MeltPreview,
  type Proof,
  type ProofState,
} from '@cashu/cashu-ts'
import {
  DurableWalletMeltForeignQuoteError,
  DurableWalletMeltUnsettledError,
  runDurableWalletMeltOperation,
  decodeDurableWalletMeltFailureAnswer,
  runDurableWalletOnchainMeltOperation,
  type DurableWalletMeltExecutionInput,
  type DurableWalletMeltUnpaidReason,
  type DurableWalletOnchainMeltExecutionInput,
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
  let suppliedOptions: unknown = null
  const input = meltInput(operation, {
    calls,
    async completeMelt(preview, options) {
      suppliedPreview = preview
      suppliedOptions = options
      return { quote: { quote: 'quote-1', state: 'PAID' }, change: [CHANGE] }
    },
  })

  const result = await runDurableWalletMeltOperation(input)

  assert.equal(result.state, 'paid')
  assert.deepEqual(result.proofs, [CHANGE])
  assert.deepEqual(calls, ['complete', 'stage-paid'])
  assert.equal(suppliedPreview?.quote.quote, 'quote-1')
  assert.equal(suppliedPreview?.outputData[0] instanceof OutputData, true)
  assert.deepEqual(suppliedOptions, { preferAsync: false, extraPayload: {} })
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
  assert.deepEqual(calls, ['complete', 'record-answer:payment-failed', 'states', 'release-unpaid'])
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
  assert.deepEqual(calls, [
    'check:quote-1',
    'complete',
    'record-answer:payment-failed',
    'states',
    'release-unpaid',
  ])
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
  assert.deepEqual(calls, [
    'complete',
    'record-answer:mint-limit',
    'check:quote-1',
    'states',
    'release-unpaid',
  ])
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
  assert.deepEqual(calls, [
    'check:quote-1',
    'complete',
    'record-answer:mint-limit',
    'check:quote-1',
    'states',
    'release-unpaid',
  ])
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
    assert.deepEqual(calls, ['complete', 'record-answer:mint-limit', 'check:quote-1'], state)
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
  assert.deepEqual(calls, [
    'complete',
    'record-answer:mint-limit',
    'check:quote-1',
    'restore-change',
    'stage-paid',
  ])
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
    assert.deepEqual(calls, ['complete', 'record-answer:mint-limit', 'check:quote-1'])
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
    // A wrapped keyset code outside the definite refusals, and no mint answer.
    new StaleKeysetError(false, { cause: new MintOperationError(12999, 'refused') }),
    new StaleKeysetError(false),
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
  assert.deepEqual(calls, [
    'complete',
    'record-answer:payment-failed',
    'check:quote-1',
    'states',
    'release-unpaid',
  ])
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
  assert.deepEqual(calls, [
    'check:quote-1',
    'complete',
    'record-answer:payment-failed',
    'check:quote-1',
    'states',
    'release-unpaid',
  ])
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
    assert.deepEqual(calls, ['complete', 'record-answer:payment-failed', 'check:quote-1'], state)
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

// A final failure answer ends the request. A stop before the release must not
// let recovery send the saved request again (the mint would try to pay again).
const FINAL_ANSWERS = [
  {
    name: 'payment failure (20004)',
    reason: 'payment-failed',
    completeMelt: async (): Promise<never> => {
      throw PAYMENT_FAILED
    },
    before: ['complete', 'record-answer:payment-failed', 'check:quote-1', 'states'],
  },
  {
    name: 'UNPAID response',
    reason: 'payment-failed',
    completeMelt: async () => ({ quote: { quote: 'quote-1', state: 'UNPAID' }, change: [] }),
    before: ['complete', 'record-answer:payment-failed', 'states'],
  },
  {
    name: 'limit refusal (11006)',
    reason: 'mint-limit',
    completeMelt: async (): Promise<never> => {
      throw LIMIT_REFUSAL
    },
    before: ['complete', 'record-answer:mint-limit', 'check:quote-1', 'states'],
  },
  {
    name: 'definite refusal (11001)',
    reason: 'mint-refused',
    completeMelt: async (): Promise<never> => {
      throw new MintOperationError(11001, 'Token already spent')
    },
    before: ['complete', 'record-answer:mint-refused', 'check:quote-1', 'states'],
  },
  {
    name: 'keyset refusal (12002) that cashu-ts wraps',
    reason: 'mint-refused',
    completeMelt: async (): Promise<never> => {
      throw new StaleKeysetError(true, { cause: new MintOperationError(12002, 'inactive') })
    },
    before: ['complete', 'record-answer:mint-refused', 'check:quote-1', 'states'],
  },
] as const

test('a stop after a final failure answer gives one release on restart and no second request', async () => {
  for (const answer of FINAL_ANSWERS) {
    let saved: DurableWalletMeltUnpaidReason | null = null
    const calls: string[] = []
    // The stop: the NUT-07 reading before the release never finishes.
    await assert.rejects(
      runDurableWalletMeltOperation(
        meltInput(meltOperation(), {
          calls,
          completeMelt: answer.completeMelt,
          async checkMeltQuote(_method, quote) {
            return { quote, state: 'UNPAID' }
          },
          async checkProofsStates() {
            throw new Error('the app stopped')
          },
          async recordFailureAnswer(reason) {
            saved = reason
          },
        }),
      ),
      DurableWalletMeltUnsettledError,
      answer.name,
    )
    assert.deepEqual(calls, answer.before, answer.name)
    assert.equal(saved, answer.reason, answer.name)

    // The restart reads the saved answer back.
    for (const mode of ['recover', 'execute'] as const) {
      const restart: string[] = []
      const result = await runDurableWalletMeltOperation(
        meltInput(meltOperation(), {
          mode,
          failureAnswer: saved,
          calls: restart,
          async completeMelt() {
            throw new Error('the saved request must not go out again')
          },
          async checkMeltQuote(_method, quote) {
            return { quote, state: 'UNPAID' }
          },
        }),
      )
      assert.deepEqual(
        result,
        { state: 'unpaid', unpaidReason: answer.reason, proofs: [] },
        `${answer.name} ${mode}`,
      )
      assert.deepEqual(restart, ['check:quote-1', 'states', 'release-unpaid'], answer.name)
    }
  }
})

test('a saved failure answer keeps the reservation while the quote is not unpaid', async () => {
  for (const state of ['PENDING', 'UNKNOWN']) {
    const calls: string[] = []
    await assert.rejects(
      runDurableWalletMeltOperation(
        meltInput(meltOperation(), {
          mode: 'recover',
          failureAnswer: 'payment-failed',
          calls,
          async checkMeltQuote(_method, quote) {
            return { quote, state }
          },
        }),
      ),
      DurableWalletMeltUnsettledError,
      state,
    )
    assert.deepEqual(calls, ['check:quote-1'], state)
  }
  // A paid quote still restores its saved change.
  const calls: string[] = []
  const paid = await runDurableWalletMeltOperation(
    meltInput(meltOperation(), {
      mode: 'recover',
      failureAnswer: 'payment-failed',
      calls,
      async checkMeltQuote(_method, quote) {
        return { quote, state: 'PAID', change: [{ id: KEYSET_ID, amount: 0, C_: 'signature' }] }
      },
    }),
  )
  assert.deepEqual(paid, { state: 'paid', proofs: [CHANGE] })
  assert.deepEqual(calls, ['check:quote-1', 'restore-change', 'stage-paid'])
})

test('a failure answer that cannot be saved keeps the reservation and releases nothing', async () => {
  const storage = new Error('IndexedDB write failed')
  for (const answer of FINAL_ANSWERS) {
    const calls: string[] = []
    await assert.rejects(
      runDurableWalletMeltOperation(
        meltInput(meltOperation(), {
          calls,
          completeMelt: answer.completeMelt,
          async checkMeltQuote(_method, quote) {
            return { quote, state: 'UNPAID' }
          },
          async recordFailureAnswer() {
            throw storage
          },
        }),
      ),
      DurableWalletMeltUnsettledError,
      answer.name,
    )
    assert.deepEqual(calls, ['complete', `record-answer:${answer.reason}`], answer.name)
  }
})

test('a saved failure answer decodes strictly', async () => {
  for (const value of [null, 'payment-failed', 'mint-limit', 'mint-refused'] as const) {
    assert.equal(decodeDurableWalletMeltFailureAnswer(value), value)
  }
  for (const value of [undefined, '', 'paid', 'PAYMENT-FAILED', 0, {}]) {
    assert.throws(() => decodeDurableWalletMeltFailureAnswer(value), /failure answer is invalid/)
    await assert.rejects(
      runDurableWalletMeltOperation({
        ...meltInput(meltOperation(), { calls: [] }),
        failureAnswer: value as never,
      }),
      /failure answer is invalid/,
    )
  }
})

// NUT codes that the CDK melt handler returns before it dispatches the payment.
const DEFINITE_REFUSAL_CODES = [
  10001, 11001, 11005, 11007, 11008, 11009, 11010, 11014, 11015, 12001, 12002, 12003, 13017, 20006,
  20008,
] as const

test('a definite mint refusal with an unpaid status releases the reservation', async () => {
  for (const code of DEFINITE_REFUSAL_CODES) {
    for (const [mode, expected] of [
      [
        'execute',
        ['complete', 'record-answer:mint-refused', 'check:quote-1', 'states', 'release-unpaid'],
      ],
      [
        'recover',
        [
          'check:quote-1',
          'complete',
          'record-answer:mint-refused',
          'check:quote-1',
          'states',
          'release-unpaid',
        ],
      ],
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

const ALREADY_SPENT = new MintOperationError(11001, 'Token already spent')

test('an unpaid release retires the inputs that NUT-07 reads spent', async () => {
  for (const [refusal, unpaidReason] of [
    [ALREADY_SPENT, 'mint-refused'],
    [LIMIT_REFUSAL, 'mint-limit'],
  ] as const) {
    for (const [state, release] of [
      ['SPENT', 'release-unpaid:melt-input'],
      ['UNSPENT', 'release-unpaid'],
    ] as const) {
      for (const [mode, expected] of [
        [
          'execute',
          ['complete', `record-answer:${unpaidReason}`, 'check:quote-1', 'states', release],
        ],
        [
          'recover',
          [
            'check:quote-1',
            'complete',
            `record-answer:${unpaidReason}`,
            'check:quote-1',
            'states',
            release,
          ],
        ],
      ] as const) {
        const calls: string[] = []
        const result = await runDurableWalletMeltOperation(
          meltInput(meltOperation(), {
            mode,
            calls,
            async completeMelt() {
              throw refusal
            },
            async checkMeltQuote(_method, quote) {
              return { quote, state: 'UNPAID' }
            },
            async checkProofsStates(proofs) {
              return proofStates(proofs, state)
            },
          }),
        )
        const label = `${refusal.code} ${state} ${mode}`
        assert.deepEqual(result, { state: 'unpaid', unpaidReason, proofs: [] }, label)
        assert.deepEqual(calls, expected, label)
      }
    }
  }
})

test('an unpaid release keeps the reservation without an exact NUT-07 reading', async () => {
  const readings: ReadonlyArray<
    readonly [string, DurableWalletMeltExecutionInput['transport']['checkProofsStates']]
  > = [
    ['pending', async (proofs) => proofStates(proofs, 'PENDING')],
    ['another proof', async () => proofStates([CHANGE], 'SPENT')],
    [
      'no reading',
      async () => {
        throw new Error('mint unreachable')
      },
    ],
  ]
  for (const [name, checkProofsStates] of readings) {
    const calls: string[] = []
    await assert.rejects(
      runDurableWalletMeltOperation(
        meltInput(meltOperation(), {
          calls,
          async completeMelt() {
            throw ALREADY_SPENT
          },
          async checkMeltQuote(_method, quote) {
            return { quote, state: 'UNPAID' }
          },
          checkProofsStates,
        }),
      ),
      unsettledBy(ALREADY_SPENT),
      name,
    )
    assert.deepEqual(
      calls,
      ['complete', 'record-answer:mint-refused', 'check:quote-1', 'states'],
      name,
    )

    const answered: string[] = []
    await assert.rejects(
      runDurableWalletMeltOperation(
        meltInput(meltOperation(), {
          calls: answered,
          async completeMelt() {
            return { quote: { quote: 'quote-1', state: 'UNPAID' }, change: [] }
          },
          checkProofsStates,
        }),
      ),
      DurableWalletMeltUnsettledError,
      `unpaid answer, ${name}`,
    )
    assert.deepEqual(
      answered,
      ['complete', 'record-answer:payment-failed', 'states'],
      `unpaid answer, ${name}`,
    )
  }
})

test('a later refusal for another reason still retires an input that NUT-07 reads spent', async () => {
  // The first refusal says an input is spent, but its reading fails.
  const execute: string[] = []
  await assert.rejects(
    runDurableWalletMeltOperation(
      meltInput(meltOperation(), {
        calls: execute,
        async completeMelt() {
          throw ALREADY_SPENT
        },
        async checkMeltQuote(_method, quote) {
          return { quote, state: 'UNPAID' }
        },
        async checkProofsStates() {
          throw new Error('mint unreachable')
        },
      }),
    ),
    unsettledBy(ALREADY_SPENT),
  )
  assert.deepEqual(execute, ['complete', 'record-answer:mint-refused', 'check:quote-1', 'states'])

  // An operation without the saved answer (written before release 10) sends
  // the saved request again, and the mint refuses it for its limit.
  const recover: string[] = []
  const result = await runDurableWalletMeltOperation(
    meltInput(meltOperation(), {
      mode: 'recover',
      calls: recover,
      async completeMelt() {
        throw LIMIT_REFUSAL
      },
      async checkMeltQuote(_method, quote) {
        return { quote, state: 'UNPAID' }
      },
      async checkProofsStates(proofs) {
        return proofStates(proofs, 'SPENT')
      },
    }),
  )
  assert.deepEqual(result, { state: 'unpaid', unpaidReason: 'mint-limit', proofs: [] })
  assert.deepEqual(recover, [
    'check:quote-1',
    'complete',
    'record-answer:mint-limit',
    'check:quote-1',
    'states',
    'release-unpaid:melt-input',
  ])
})

/** A NUT-07 reading that gives `state` for each proof. */
function proofStates(
  proofs: ReadonlyArray<Pick<Proof, 'secret'>>,
  state: ProofState['state'],
): ProofState[] {
  return proofs.map(({ secret }) => ({
    Y: hashToCurve(new TextEncoder().encode(secret)).toHex(true),
    state,
    witness: null,
  }))
}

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
  assert.deepEqual(calls, [
    'complete',
    'check:quote-1',
    'check:quote-1',
    'record-answer:payment-failed',
    'states',
    'release-unpaid',
  ])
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

const TXID = 'ab'.repeat(32)

test('an on-chain melt sends its fee index and stays pending with its inputs reserved', async () => {
  const calls: string[] = []
  const sent: unknown[] = []
  const result = await runDurableWalletOnchainMeltOperation(
    onchainInput({
      calls,
      async completeMelt(preview, options) {
        sent.push(options)
        assert.equal(preview.method, 'onchain')
        return { quote: { quote: 'quote-1', state: 'PENDING', outpoint: null }, change: [] }
      },
    }),
  )

  assert.deepEqual(result, { state: 'pending', outpoint: null, proofs: [] })
  assert.deepEqual(sent, [{ preferAsync: false, extraPayload: { fee_index: 1 } }])
  assert.deepEqual(calls, ['complete', 'record-pending'])
})

test('on-chain recovery of a pending melt reads the quote and sends nothing', async () => {
  for (const [outpoint, expected] of [
    [`${TXID}:1`, `${TXID}:1`],
    ['not-an-outpoint', null],
    [undefined, null],
  ] as const) {
    const calls: string[] = []
    const result = await runDurableWalletOnchainMeltOperation(
      onchainInput({
        mode: 'recover',
        calls,
        async checkMeltQuote(_method, quote) {
          return { quote, state: 'PENDING', ...(outpoint === undefined ? {} : { outpoint }) }
        },
      }),
    )
    assert.deepEqual(result, { state: 'pending', outpoint: expected, proofs: [] })
    assert.deepEqual(calls, ['check:quote-1', 'record-pending'])
  }
  // A saved fact is not written again.
  const calls: string[] = []
  await runDurableWalletOnchainMeltOperation(
    onchainInput({
      mode: 'recover',
      pendingSeen: true,
      calls,
      async checkMeltQuote(_method, quote) {
        return { quote, state: 'PENDING' }
      },
    }),
  )
  assert.deepEqual(calls, ['check:quote-1'])
})

test('the PENDING fact is written before the pending result, and a failed write still returns pending', async () => {
  const calls: string[] = []
  let finishWrite!: () => void
  let writeStarted!: () => void
  const started = new Promise<void>((resolve) => (writeStarted = resolve))
  let settled = false
  const running = runDurableWalletOnchainMeltOperation(
    onchainInput({
      calls,
      async completeMelt() {
        return { quote: { quote: 'quote-1', state: 'PENDING' }, change: [] }
      },
      recordPendingSeen: () =>
        new Promise<void>((resolve) => {
          finishWrite = resolve
          writeStarted()
        }),
    }),
  ).then((result) => {
    settled = true
    return result
  })
  // The run must start the write before it returns a result.
  assert.equal(
    await Promise.race([started.then(() => 'write'), running.then(() => 'result')]),
    'write',
  )
  // Drain every queued microtask: the result must still wait for the write.
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(settled, false)
  finishWrite()
  assert.deepEqual(await running, { state: 'pending', outpoint: null, proofs: [] })

  const failedCalls: string[] = []
  const result = await runDurableWalletOnchainMeltOperation(
    onchainInput({
      mode: 'recover',
      calls: failedCalls,
      async checkMeltQuote(_method, quote) {
        return { quote, state: 'PENDING' }
      },
      async recordPendingSeen() {
        throw new Error('storage is full')
      },
    }),
  )
  assert.deepEqual(result, { state: 'pending', outpoint: null, proofs: [] })
  assert.deepEqual(failedCalls, ['check:quote-1', 'record-pending'])
})

test('on-chain recovery releases once without a request when the quote reads unpaid after PENDING', async () => {
  const calls: string[] = []
  const input = onchainInput({
    mode: 'recover',
    pendingSeen: true,
    calls,
    async checkMeltQuote(_method, quote) {
      return { quote, state: 'UNPAID' }
    },
  })
  const expected = { state: 'unpaid', unpaidReason: 'payment-failed', proofs: [] }

  assert.deepEqual(await runDurableWalletOnchainMeltOperation(input), expected)
  assert.deepEqual(calls, ['check:quote-1', 'states', 'release-unpaid'])
  // A second recovery sends nothing. It repeats only the idempotent release.
  assert.deepEqual(await runDurableWalletOnchainMeltOperation(input), expected)
  assert.deepEqual(calls, [
    'check:quote-1',
    'states',
    'release-unpaid',
    'check:quote-1',
    'states',
    'release-unpaid',
  ])
})

test('an on-chain execute after PENDING runs the recovery and sends no request', async () => {
  const calls: string[] = []
  const input = onchainInput({
    mode: 'execute',
    pendingSeen: true,
    calls,
    async checkMeltQuote(_method, quote) {
      return { quote, state: 'UNPAID' }
    },
  })

  assert.deepEqual(await runDurableWalletOnchainMeltOperation(input), {
    state: 'unpaid',
    unpaidReason: 'payment-failed',
    proofs: [],
  })
  assert.deepEqual(calls, ['check:quote-1', 'states', 'release-unpaid'])
})

test('an on-chain execute after a saved failure answer releases and sends no request', async () => {
  const calls: string[] = []
  const result = await runDurableWalletOnchainMeltOperation(
    onchainInput({
      mode: 'execute',
      failureAnswer: 'mint-refused',
      calls,
      async completeMelt() {
        throw new Error('the saved request must not go out again')
      },
      async checkMeltQuote(_method, quote) {
        return { quote, state: 'UNPAID' }
      },
    }),
  )

  assert.deepEqual(result, { state: 'unpaid', unpaidReason: 'mint-refused', proofs: [] })
  assert.deepEqual(calls, ['check:quote-1', 'states', 'release-unpaid'])
})

test('on-chain recovery of a paid melt restores change from the saved blank outputs', async () => {
  for (const pendingSeen of [false, true]) {
    const calls: string[] = []
    const operation = meltOperation('onchain')
    const signatures = [{ id: KEYSET_ID, amount: 1, C_: 'change-signature' }]
    let restored: unknown = null
    const result = await runDurableWalletOnchainMeltOperation(
      onchainInput({
        operation,
        mode: 'recover',
        pendingSeen,
        calls,
        async checkMeltQuote(method, quote) {
          assert.equal(method, 'onchain')
          return { quote, state: 'PAID', outpoint: `${TXID}:0`, change: signatures }
        },
        createMeltChangeProofs(outputs, changeSigs) {
          calls.push('restore-change')
          restored = { blindedMessages: outputs.map((o) => o.blindedMessage.B_), changeSigs }
          return [CHANGE]
        },
      }),
    )

    assert.deepEqual(result, { state: 'paid', proofs: [CHANGE] })
    assert.deepEqual(calls, ['check:quote-1', 'restore-change', 'stage-paid'])
    assert.deepEqual(restored, {
      blindedMessages: [operation.preview.outputData[0]?.blindedMessage.B_],
      changeSigs: signatures,
    })
  }
})

test('without the PENDING fact, a lost on-chain answer resends only the exact saved request', async () => {
  const operation = meltOperation('onchain')
  const sent: unknown[] = []
  const lost = new Error('network connection lost')
  const transport = {
    async completeMelt(preview: MeltPreview<{ quote: string }>, options: unknown) {
      sent.push({
        preview: JSON.stringify(preview, (_key, v) => (typeof v === 'bigint' ? `${v}` : v)),
        options,
      })
      if (sent.length === 1) throw lost
      return { quote: { quote: 'quote-1', state: 'PENDING', outpoint: `${TXID}:2` }, change: [] }
    },
    async checkMeltQuote(_method: string, quote: string) {
      return { quote, state: 'UNPAID' }
    },
  }
  const calls: string[] = []
  await assert.rejects(
    runDurableWalletOnchainMeltOperation(onchainInput({ operation, calls, ...transport })),
    unsettledBy(lost),
  )
  const result = await runDurableWalletOnchainMeltOperation(
    onchainInput({ operation, mode: 'recover', calls, ...transport }),
  )

  assert.deepEqual(result, { state: 'pending', outpoint: `${TXID}:2`, proofs: [] })
  assert.deepEqual(calls, [
    'complete',
    'check:quote-1',
    'check:quote-1',
    'complete',
    'record-pending',
  ])
  assert.equal(sent.length, 2)
  assert.deepEqual(sent[1], sent[0])
  assert.deepEqual((sent[0] as { options: unknown }).options, {
    preferAsync: false,
    extraPayload: { fee_index: 1 },
  })
})

// cdk adds the inputs before it reads the quote state, so a second request
// for a PENDING quote fails as a duplicate input: 11002, token pending.
test('a resend that the mint refuses as token pending (11002) stays pending and reserved', async () => {
  const calls: string[] = []
  let reads = 0
  const tokenPending = new MintOperationError(11002, 'Token is pending')
  const result = await runDurableWalletOnchainMeltOperation(
    onchainInput({
      mode: 'recover',
      calls,
      async completeMelt() {
        throw tokenPending
      },
      async checkMeltQuote(_method, quote) {
        reads += 1
        // Another run sent the request between the two reads.
        return { quote, state: reads === 1 ? 'UNPAID' : 'PENDING' }
      },
    }),
  )

  assert.deepEqual(result, { state: 'pending', outpoint: null, proofs: [] })
  assert.deepEqual(calls, ['check:quote-1', 'complete', 'check:quote-1', 'record-pending'])
})

test('an on-chain melt keeps its reservation after a generic mint error', async () => {
  for (const state of ['UNPAID', 'PENDING']) {
    const calls: string[] = []
    const generic = new MintOperationError(50000, 'internal error')
    const running = runDurableWalletOnchainMeltOperation(
      onchainInput({
        calls,
        async completeMelt() {
          throw generic
        },
        async checkMeltQuote(_method, quote) {
          return { quote, state }
        },
      }),
    )
    if (state === 'UNPAID') {
      await assert.rejects(running, unsettledBy(generic))
      assert.deepEqual(calls, ['complete', 'check:quote-1'], state)
    } else {
      assert.deepEqual(await running, { state: 'pending', outpoint: null, proofs: [] })
      assert.deepEqual(calls, ['complete', 'check:quote-1', 'record-pending'], state)
    }
  }
})

test('each melt runner refuses an operation of the other method', async () => {
  await assert.rejects(
    runDurableWalletMeltOperation(meltInput(meltOperation('onchain'), { calls: [] })),
    /bolt11/,
  )
  await assert.rejects(
    runDurableWalletOnchainMeltOperation(onchainInput({ operation: meltOperation(), calls: [] })),
    /onchain/,
  )
})

function onchainInput(
  options: Parameters<typeof meltInput>[1] & {
    operation?: DurableWalletMeltOperation
    pendingSeen?: boolean
    recordPendingSeen?: () => Promise<void>
  },
): DurableWalletOnchainMeltExecutionInput {
  const input = meltInput(options.operation ?? meltOperation('onchain'), options)
  return {
    ...input,
    pendingSeen: options.pendingSeen ?? false,
    store: {
      ...input.store,
      async recordPendingSeen() {
        options.calls.push('record-pending')
        await options.recordPendingSeen?.()
      },
    },
  }
}

function meltInput(
  operation: DurableWalletMeltOperation,
  options: {
    mode?: 'execute' | 'recover'
    resultState?: 'none' | 'verified-staged' | 'applied'
    calls: string[]
    completeMelt?: DurableWalletMeltExecutionInput['transport']['completeMelt']
    checkMeltQuote?: DurableWalletMeltExecutionInput['transport']['checkMeltQuote']
    createMeltChangeProofs?: DurableWalletMeltExecutionInput['transport']['createMeltChangeProofs']
    checkProofsStates?: DurableWalletMeltExecutionInput['transport']['checkProofsStates']
    readAppliedResult?: DurableWalletMeltExecutionInput['store']['readAppliedResult']
    applyStagedResult?: DurableWalletMeltExecutionInput['store']['applyStagedResult']
    stageAndApplyPaidChange?: DurableWalletMeltExecutionInput['store']['stageAndApplyPaidChange']
    releaseUnpaidReservation?: DurableWalletMeltExecutionInput['store']['releaseUnpaidReservation']
    failureAnswer?: DurableWalletMeltUnpaidReason | null
    recordFailureAnswer?: DurableWalletMeltExecutionInput['store']['recordFailureAnswer']
    statusWatch?: DurableWalletMeltExecutionInput['statusWatch']
  },
): DurableWalletMeltExecutionInput {
  return {
    mode: options.mode ?? 'execute',
    ...(options.statusWatch === undefined ? {} : { statusWatch: options.statusWatch }),
    operation,
    resultState: options.resultState ?? 'none',
    failureAnswer: options.failureAnswer ?? null,
    transport: {
      async completeMelt(preview, requestOptions) {
        options.calls.push('complete')
        if (options.completeMelt !== undefined) return options.completeMelt(preview, requestOptions)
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
      async checkProofsStates(proofs) {
        options.calls.push('states')
        if (options.checkProofsStates !== undefined) return options.checkProofsStates(proofs)
        return proofStates(proofs, 'UNSPENT')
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
      async releaseUnpaidReservation(spentInputs) {
        const spent = spentInputs.map(({ secret }) => `:${secret}`).join('')
        options.calls.push(`release-unpaid${spent}`)
        if (options.releaseUnpaidReservation !== undefined) {
          return options.releaseUnpaidReservation(spentInputs)
        }
      },
      async recordFailureAnswer(reason) {
        options.calls.push(`record-answer:${reason}`)
        await options.recordFailureAnswer?.(reason)
      },
    },
  }
}

function meltOperation(method: 'bolt11' | 'onchain' = 'bolt11'): DurableWalletMeltOperation {
  const output = OutputData.createSingleData(0, KEYSET_ID, 'planned-change', 7n)
  const serializedOutput = serializeDurableCustodyOutput(output)
  return decodeDurableWalletOperation({
    schemaVersion: 1,
    operationId: 'wallet-melt-1',
    kind: 'wallet-melt',
    mintUrl: 'https://mint.example',
    unit: 'msat',
    preview: {
      method,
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
      requestOptions: {
        preferAsync: false,
        extraPayload: method === 'onchain' ? { fee_index: 1 } : {},
      },
    },
  }) as DurableWalletMeltOperation
}
