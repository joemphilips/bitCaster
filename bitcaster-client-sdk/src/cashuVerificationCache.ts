import type { Proof } from '@cashu/cashu-ts'

const LIMIT = 4096
export const checked = new Map<string, true | string | Proof>()

export function remember(key: string, value: true | string | Proof) {
  if (checked.size >= LIMIT) checked.delete(checked.keys().next().value!)
  checked.set(key, value)
}

export function exactKey(...fields: unknown[]): string {
  if (!fields.every((field) => typeof field === 'string')) throw new Error('Invalid Cashu field')
  return JSON.stringify(fields)
}
