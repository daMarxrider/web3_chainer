/**
 * A small property-test helper for the invariant tests: a rule is checked against many generated
 * inputs instead of a few worked examples. The inputs come from a seeded generator, so every run
 * sees the same cases and a failure names the case that broke the rule.
 *
 * No dependency on purpose (see "Decisions" in docs/PLAN.md: the tests use Node's own runner).
 */
export interface Gen {
  /** Whole number from min to max, both included. */
  int(min: number, max: number): number
  /** From min to max, both included. The ends and small values come up more often than their share. */
  bigint(min: bigint, max: bigint): bigint
  float(min: number, max: number): number
  bool(chance?: number): boolean
  pick<T>(items: readonly T[]): T
  /** A string of `min` to `max` characters taken from `alphabet`. */
  text(alphabet: string | readonly string[], min: number, max: number): string
  list<T>(min: number, max: number, make: (index: number) => T): T[]
  /** Some of the items, in their order. */
  subset<T>(items: readonly T[]): T[]
  /** The same items in another order. */
  shuffle<T>(items: readonly T[]): T[]
  bytes(length: number): Uint8Array
  hex(bytes: number): string
}

/** mulberry32: 32 bits of state, good enough to spread test cases and the same on every machine. */
function generator(seed: number): Gen {
  let state = seed >>> 0
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1))
  const g: Gen = {
    int,
    bigint(min, max) {
      const span = max - min
      const roll = next()
      if (roll < 0.08 || span === 0n) return min
      if (roll < 0.16) return max
      // A random size first, so 7 and 7 * 10^30 are equally likely to come up.
      const bits = int(1, span.toString(2).length)
      let value = 0n
      for (let i = 0; i < bits; i += 30) value = (value << 30n) | BigInt(int(0, 2 ** 30 - 1))
      return min + ((value & ((1n << BigInt(bits)) - 1n)) % (span + 1n))
    },
    float: (min, max) => min + next() * (max - min),
    bool: (chance = 0.5) => next() < chance,
    pick: (items) => items[int(0, items.length - 1)],
    text: (alphabet, min, max) => Array.from({ length: int(min, max) }, () => alphabet[int(0, alphabet.length - 1)]).join(''),
    list: (min, max, make) => Array.from({ length: int(min, max) }, (_, i) => make(i)),
    subset: (items) => items.filter(() => next() < 0.5),
    shuffle: (items) =>
      items
        .map((item) => ({ item, at: next() }))
        .sort((a, b) => a.at - b.at)
        .map((entry) => entry.item),
    bytes: (length) => Uint8Array.from({ length }, () => int(0, 255)),
    hex: (bytes) => Array.from({ length: bytes }, () => int(0, 255).toString(16).padStart(2, '0')).join(''),
  }
  return g
}

/** JSON cannot hold big integers, bytes or functions; they are written as short text instead. */
function printable(_key: string, value: unknown): unknown {
  if (typeof value === 'bigint') return `${value.toString()}n`
  if (value instanceof Uint8Array) return `bytes(${String(value.length)})`
  if (typeof value === 'function') return '[function]'
  return value
}
const show = (value: unknown) => JSON.stringify(value, printable).slice(0, 1500)

/**
 * Checks `rule` against `runs` generated inputs. The first input that breaks it fails the test,
 * with the case number and the input in the message; the same seed gives the same inputs again.
 */
export async function forAll<T>(make: (g: Gen) => T, rule: (input: T, g: Gen) => void | Promise<void>, options: { runs?: number; seed?: number } = {}): Promise<void> {
  const { runs = 200, seed = 1 } = options
  for (let i = 0; i < runs; i++) {
    const g = generator(seed * 1_000_003 + i)
    const input = make(g)
    try {
      await rule(input, g)
    } catch (err) {
      const e = err as Error
      e.message = `Rule broken by case ${String(i)} of ${String(runs)} (seed ${String(seed)}): ${show(input)}\n${e.message}`
      throw e
    }
  }
}
