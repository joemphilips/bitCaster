/** The result of a numeric condition: the number that the oracle signed, and the range. */
export interface CtfNumericResult {
  readonly attestedValue: number
  readonly loBound: number
  readonly hiBound: number
}

/**
 * The payouts of NUT-CTF-numeric for the summed inputs of one redemption
 * request, as `compute_numeric_payout` of the mint. The value is limited to
 * the range. Each side is rounded down on its own, so the two sides together
 * can pay less than `amount`.
 */
export function computeNumericPayout(
  amount: bigint,
  value: bigint,
  loBound: bigint,
  hiBound: bigint,
): { readonly HI: bigint; readonly LO: bigint } {
  if (amount < 0n || loBound >= hiBound) throw new Error('CTF numeric payout input is invalid')
  const limited = value < loBound ? loBound : value > hiBound ? hiBound : value
  const span = hiBound - loBound
  return { HI: (amount * (limited - loBound)) / span, LO: (amount * (hiBound - limited)) / span }
}

/** The payout of `amount` of one side. Another collection than `HI` or `LO` has no rule. */
export function ctfNumericPayout(side: string, amount: bigint, result: CtfNumericResult): bigint {
  const numbers = [result?.attestedValue, result?.loBound, result?.hiBound] as number[]
  if ((side !== 'HI' && side !== 'LO') || !numbers.every(Number.isSafeInteger))
    throw new Error('CTF numeric payout input is invalid')
  const [value, loBound, hiBound] = numbers.map(BigInt) as [bigint, bigint, bigint]
  return computeNumericPayout(amount, value, loBound, hiBound)[side]
}
