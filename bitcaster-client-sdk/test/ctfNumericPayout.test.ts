import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { computeNumericPayout, ctfNumericPayout } from '../src/ctfNumericPayout.ts'
import {
  classifyHeldPosition,
  ctfCollectionPayout,
  deriveWinner,
} from '../src/heldPositionStatus.ts'

// The tests of NUT-CTF-numeric and the unit tests of the mint.
const vectors = JSON.parse(
  readFileSync(new URL('../../test-vectors/numeric-payout-v1.json', import.meta.url), 'utf8'),
) as {
  readonly payouts: readonly Record<
    'name' | 'amount' | 'value' | 'lo_bound' | 'hi_bound' | 'hi' | 'lo',
    string
  >[]
  readonly invalid_ranges: readonly Record<'lo_bound' | 'hi_bound', string>[]
}

/** The rule of the mint, written a second time with a remainder in place of a division. */
function mintRule(amount: bigint, value: bigint, lo: bigint, hi: bigint, side: 'HI' | 'LO') {
  const limited = value < lo ? lo : value > hi ? hi : value
  const product = amount * (side === 'HI' ? limited - lo : hi - limited)
  return (product - (product % (hi - lo))) / (hi - lo)
}

/** A fixed pseudo-random sequence (mulberry32), so each failure repeats. */
function random(seed: number) {
  let state = seed
  const next = () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return { integer: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)) }
}

test('the payout is the payout of the mint for each of its vectors', () => {
  assert.equal(vectors.payouts.length, 17)
  for (const row of vectors.payouts) {
    const [amount, value, lo, hi] = [row.amount, row.value, row.lo_bound, row.hi_bound].map(BigInt)
    assert.deepEqual(
      computeNumericPayout(amount!, value!, lo!, hi!),
      { HI: BigInt(row.hi), LO: BigInt(row.lo) },
      row.name,
    )
  }
  for (const range of vectors.invalid_ranges)
    assert.throws(
      () => computeNumericPayout(100n, 50n, BigInt(range.lo_bound), BigInt(range.hi_bound)),
      /CTF numeric payout input is invalid/,
    )
  assert.throws(() => computeNumericPayout(-1n, 50n, 0n, 100n), /invalid/)
  assert.deepEqual(computeNumericPayout(0n, 50n, 0n, 100n), { HI: 0n, LO: 0n })
})

test('each side pays its ratio rounded down, and both sides never pay more than the amount', () => {
  const { integer } = random(11)
  for (let round = 0; round < 4_000; round++) {
    const lo = BigInt(integer(-50, 2_000_000))
    const hi = lo + BigInt(integer(1, round % 2 === 0 ? 7 : 4_294_967_295))
    const span = hi - lo
    // Values below, at, inside and above the range.
    const inside = lo + (span * BigInt(integer(0, 100))) / 100n
    const value = [lo - 3n, lo, lo + 1n, inside, hi - 1n, hi, hi + 9n][round % 7]!
    const amount = BigInt(integer(0, round % 3 === 0 ? 9 : Number.MAX_SAFE_INTEGER))
    const payout = computeNumericPayout(amount, value, lo, hi)
    assert.equal(payout.HI, mintRule(amount, value, lo, hi, 'HI'))
    assert.equal(payout.LO, mintRule(amount, value, lo, hi, 'LO'))
    assert.ok(payout.HI >= 0n && payout.LO >= 0n)
    // Each side is rounded down alone, so both together lose at most 1.
    assert.ok(payout.HI + payout.LO <= amount)
    assert.ok(payout.HI + payout.LO >= amount - 1n || amount === 0n)
    if (value <= lo) assert.deepEqual(payout, { HI: 0n, LO: amount })
    if (value >= hi) assert.deepEqual(payout, { HI: amount, LO: 0n })
    // A larger value never pays HI less or LO more.
    const above = computeNumericPayout(amount, value + 1n, lo, hi)
    assert.ok(above.HI >= payout.HI && above.LO <= payout.LO)
  }
})

test('pages of more than one keyset never pay more than one request of the whole position', () => {
  const { integer } = random(23)
  for (let round = 0; round < 1_500; round++) {
    const result = {
      loBound: integer(0, 1_000),
      hiBound: integer(1_001, 3_000_000),
      attestedValue: integer(0, 3_000_100),
    }
    for (const side of ['HI', 'LO'] as const) {
      // Each keyset is redeemed alone, in pages of at most 64 proofs.
      const pages = Array.from({ length: integer(1, 2) }, () => {
        const proofs = Array.from({ length: integer(1, 150) }, () => 2 ** integer(0, 20))
        const paged: number[] = []
        for (let offset = 0; offset < proofs.length; offset += 64)
          paged.push(proofs.slice(offset, offset + 64).reduce((sum, amount) => sum + amount, 0))
        return paged
      }).flat()
      const face = pages.reduce((sum, amount) => sum + amount, 0)
      const whole = ctfNumericPayout(side, BigInt(face), result)
      const paid = pages.reduce(
        (sum, amount) => sum + ctfNumericPayout(side, BigInt(amount), result),
        0n,
      )
      // Each page loses less than 1 to the rounding.
      assert.ok(paid <= whole)
      assert.ok(paid > whole - BigInt(pages.length))
      const other = pages.reduce(
        (sum, amount) =>
          sum + ctfNumericPayout(side === 'HI' ? 'LO' : 'HI', BigInt(amount), result),
        0n,
      )
      assert.ok(paid + other <= BigInt(face))
    }
  }
})

test('a numeric payout refuses a side or a result that it cannot calculate exactly', () => {
  const result = { attestedValue: 2_222_222, loBound: 2_000_000, hiBound: 2_444_445 }
  assert.equal(ctfNumericPayout('HI', 444_445n, result), 222_222n)
  assert.equal(ctfNumericPayout('LO', 444_445n, result), 222_223n)
  assert.equal(ctfNumericPayout('HI', 1_000n, result), 499n)
  assert.equal(ctfNumericPayout('LO', 1_000n, result), 500n)
  for (const side of ['hi', 'HI|LO', 'YES', '', undefined])
    assert.throws(() => ctfNumericPayout(side as string, 1n, result), /invalid/)
  for (const change of [
    { attestedValue: 1.5 },
    { attestedValue: '2222222' },
    { loBound: undefined },
    { hiBound: Number.MAX_SAFE_INTEGER + 1 },
    { hiBound: result.loBound },
    { hiBound: Number.NaN },
  ])
    assert.throws(
      () => ctfNumericPayout('HI', 1n, { ...result, ...change } as typeof result),
      /invalid/,
      JSON.stringify(change),
    )
  assert.throws(() => ctfNumericPayout('HI', 1n, null as unknown as typeof result), /invalid/)
})

test('one function gives the payout of a collection for an enum and for a numeric result', () => {
  assert.equal(ctfCollectionPayout('YES', 7n, 'YES'), 7n)
  assert.equal(ctfCollectionPayout('YES|MAYBE', 7n, 'MAYBE'), 7n)
  assert.equal(ctfCollectionPayout('NO', 7n, 'YES'), 0n)
  // The name of a numeric side decides nothing: "HI" as an enum result pays the name only.
  assert.equal(ctfCollectionPayout('HI', 7n, 'HI'), 7n)
  assert.equal(ctfCollectionPayout('LO', 7n, 'HI'), 0n)
  const result = { attestedValue: 25, loBound: 0, hiBound: 100 }
  assert.equal(ctfCollectionPayout('HI', 7n, result), 1n)
  assert.equal(ctfCollectionPayout('LO', 7n, result), 5n)
  assert.throws(() => ctfCollectionPayout('YES', 7n, result), /invalid/)
})

test('a numeric position wins by its payout and not by a name', () => {
  const legs = [
    { outcomeCollection: 'HI', amount: 1_000 },
    { outcomeCollection: 'LO', amount: 400 },
  ]
  const at = (attestedValue: number) => ({ attestedValue, loBound: 100, hiBound: 200 })
  assert.deepEqual(deriveWinner({ isClosed: true, finalOutcome: at(125), legs }), {
    status: 'winner',
    claimableValue: 250 + 300,
  })
  assert.deepEqual(deriveWinner({ isClosed: true, finalOutcome: at(100), legs }), {
    status: 'winner',
    claimableValue: 400,
  })
  assert.deepEqual(deriveWinner({ isClosed: true, finalOutcome: at(100), legs: [legs[0]!] }), {
    status: 'loser',
    claimableValue: 0,
  })
  assert.deepEqual(deriveWinner({ isClosed: true, finalOutcome: at(250), legs: [legs[1]!] }), {
    status: 'loser',
    claimableValue: 0,
  })
  // The attested number 0 is a result. Only a missing result is pending.
  assert.deepEqual(
    deriveWinner({
      isClosed: true,
      finalOutcome: { attestedValue: 0, loBound: 0, hiBound: 8 },
      legs,
    }),
    { status: 'winner', claimableValue: 400 },
  )
  for (const finalOutcome of [null, undefined, '', '  '])
    assert.deepEqual(deriveWinner({ isClosed: true, finalOutcome, legs }), {
      status: 'pending',
      claimableValue: 1_400,
    })
  assert.deepEqual(deriveWinner({ isClosed: false, finalOutcome: at(125), legs }), {
    status: 'active',
    claimableValue: 0,
  })
  // A payout that rounds down to 0 is not claimable.
  assert.deepEqual(
    deriveWinner({
      isClosed: true,
      finalOutcome: at(150),
      legs: [{ outcomeCollection: 'HI', amount: 1 }],
    }),
    { status: 'loser', claimableValue: 0 },
  )

  const custody = {
    amount: 1_000,
    outcomeCollection: 'LO',
    retainedUnverifiedAmount: 0,
    allVerifiedLosing: false,
    claimRecoveryPending: false,
  }
  assert.deepEqual(classifyHeldPosition(custody, { state: 'Closed', finalOutcome: at(175) }), {
    closed: true,
    result: 'winner',
    claimableAmount: 250,
  })
  assert.deepEqual(classifyHeldPosition(custody, { state: 'Closed', finalOutcome: at(200) }), {
    closed: true,
    result: 'loser',
    claimableAmount: 0,
  })
  assert.deepEqual(classifyHeldPosition(custody, { state: 'Closed', finalOutcome: ' LO ' }), {
    closed: true,
    result: 'winner',
    claimableAmount: 1_000,
  })
  assert.deepEqual(classifyHeldPosition(custody, { state: 'Closed', finalOutcome: null }), {
    closed: true,
    result: 'pending',
    claimableAmount: 0,
  })
})
