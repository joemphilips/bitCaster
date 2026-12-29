import assert from 'node:assert/strict'

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** The text of a scalar, or a container that can hold one name more than once. */
type Node = string | { object: boolean; items: Item[] }
type Item = { name: string; node: Node }
type Slot = { items: Item[]; at: number; path: string }
type Edit = { kind: number; place: number; value: number }
type Sample = { valid: unknown; other: unknown; limit: number; repair: (value: any) => void }

const kinds = 20
const limits = [
  ...['0', '-0', '-1', '1.5', '4.0', '4e0', '1e400', '1e1000000', '255', '256', '2147483647'],
  ...['2147483648', '9007199254740991', '9007199254740992', '9223372036854775808', '007'],
  ...['null', 'true', '""', '"4"', '"04"', '"\\ud800"', '{}', '[]', '[null]'],
]

function read(value: unknown): Node {
  if (typeof value !== 'object' || value === null) return JSON.stringify(value)
  const items = Object.entries(value).map(([name, item]) => ({ name, node: read(item) }))
  return { object: !Array.isArray(value), items }
}

function write(node: Node): string {
  if (typeof node === 'string') return node
  const items = node.items.map((item) =>
    node.object ? JSON.stringify(item.name) + ':' + write(item.node) : write(item.node),
  )
  return node.object ? '{' + items.join() + '}' : '[' + items.join() + ']'
}

function slots(node: Node, path = ''): Slot[] {
  if (typeof node === 'string') return []
  return node.items.flatMap((item, at) => {
    const here = path + '/' + item.name
    return [{ items: node.items, at, path: here }, ...slots(item.node, here)]
  })
}

/** A value of the same form that is not equal, or equal in another spelling. */
function near(text: string, value: number): string {
  const spelled = [text + '.0', text + 'e0', '0' + text, ' ' + text, '"' + text + '"', '-' + text]
  if (!text.startsWith('"')) {
    return [...spelled, String(Number(text) + 1), String(Number(text) - 1)][value % 8]
  }
  const inner = text.slice(1, -1)
  const last = inner.endsWith('0') ? '1' : '0'
  const changed = [inner.slice(0, -1) + last, inner.slice(1), inner + '0', inner.toUpperCase()]
  changed.push(' ' + inner, inner + '\\n', '0x' + inner, inner.slice(0, -1) + '\\ud800')
  return '"' + changed[value % 8] + '"'
}

function apply(root: Node, other: Node, { kind, place, value }: Edit): void {
  const all = slots(root)
  const chosen = kind < 6 ? all.filter(({ items, at }) => typeof items[at].node === 'string') : all
  if (chosen.length === 0) return
  const { items, at, path } = chosen[place % chosen.length]
  const item = items[at]
  const swap = items[value % items.length]
  if (kind < 4) item.node = near(item.node as string, value)
  else if (kind < 6) item.node = limits[value % limits.length]
  else if (kind < 8) items.splice(at, 1)
  else if (kind === 8) items.splice(value % (items.length + 1), 0, structuredClone(item))
  else if (kind === 9) [item.node, swap.node] = [swap.node, item.node]
  else if (kind < 13) {
    const donor = slots(other).find((slot) => slot.path === path)
    if (donor) item.node = structuredClone(donor.items[donor.at].node)
  } else if (kind === 13) {
    const named = all.filter((slot) => slot.items[slot.at].name === item.name)
    const from = named[value % named.length]
    item.node = structuredClone(from.items[from.at].node)
  } else if (kind === 14) items.push({ name: item.name, node: limits[value % limits.length] })
  else if (kind === 15) item.name = value % 2 ? item.name + ' ' : item.name.toUpperCase()
  else if (kind === 16) {
    for (let depth = value % 40; depth >= 0; depth--)
      item.node = { object: false, items: [{ name: '0', node: item.node }] }
  }
}

function changed({ valid, other, limit, repair }: Sample, edits: Edit[], repaired: boolean) {
  const root = read(valid)
  for (const edit of edits) apply(root, read(other), edit)
  let text = write(root)
  if (repaired) {
    try {
      const value = JSON.parse(text)
      repair(value)
      text = JSON.stringify(value)
    } catch {
      // The change left nothing to repair.
    }
  }
  let bytes = Buffer.from(text)
  for (const { kind, place, value } of edits) {
    const at = place % (bytes.length + 1)
    if (kind === 17) bytes = bytes.subarray(0, at)
    if (kind === 18)
      bytes = Buffer.concat([bytes.subarray(0, at), Buffer.of(value % 256), bytes.subarray(at)])
    if (kind === 19)
      bytes = Buffer.concat([
        bytes,
        Buffer.alloc(Math.max(0, limit + (value % 2) - bytes.length), 32),
      ])
  }
  return bytes
}

/**
 * Checks changed copies of valid samples. `check` returns whether the copy passed the first parser, and it must not
 * depend on an earlier case. The first samples are examples, which stay as they are. A build checks the same cases each
 * time. CHANGED_SAMPLE_SECONDS sets the time of a long run from a random seed. CHANGED_SAMPLE_SEED repeats a failure.
 */
export async function checkChangedSamples(
  { examples, cases, floor, limit }: Record<'examples' | 'cases' | 'floor' | 'limit', number>,
  sample: (random: (n: number) => number, seed: number) => Omit<Sample, 'limit'>,
  check: (bytes: Buffer) => Promise<boolean>,
): Promise<string> {
  const seconds = Number(process.env.CHANGED_SAMPLE_SECONDS ?? 0)
  const first = Number(process.env.CHANGED_SAMPLE_SEED ?? (seconds && Date.now() % 2 ** 31))
  const until = Date.now() + 1000 * seconds
  let count = 0
  let parsed = 0
  for (; count < examples + cases || Date.now() < until; count++) {
    const seed = first + count
    const next = mulberry32(seed)
    const random = (n: number) => Math.floor(next() * n)
    const source = { ...sample(random, seed), limit }
    const repaired = random(2) === 1
    const edits = Array.from({ length: seed < examples ? 0 : 1 + random(3) }, () => ({
      kind: random(kinds),
      place: random(2 ** 31),
      value: random(2 ** 31),
    }))
    const attempt = (some: Edit[]) => check(changed(source, some, repaired))
    try {
      if (await attempt(edits)) parsed++
    } catch (error) {
      let shortest = { edits, error }
      const pairs = edits.map((edit) => edits.filter((other) => other !== edit))
      for (const some of [[], ...edits.map((edit) => [edit]), ...pairs]) {
        if (some.length >= shortest.edits.length) continue
        await attempt(some).catch((e) => (shortest = { edits: some, error: e }))
      }
      const input = changed(source, shortest.edits, repaired)
      const text = `Seed ${seed}, changes ${JSON.stringify(shortest.edits)}, ${input.length} bytes: `
      const message = text + input.toString('latin1').trimEnd() + '\n' + String(shortest.error)
      throw new Error(message, { cause: shortest.error })
    }
  }
  // A share means something only for many cases.
  const few = count >= 500 && parsed < floor * count
  assert.ok(!few, `Only ${parsed} of ${count} samples passed the first parser`)
  return `${count} cases, ${parsed} passed the first parser`
}
