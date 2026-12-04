/**
 * A few building blocks to say what a JSON value must look like. A rule looks at a value and
 * returns what is wrong with it, with the place ("routes[0].steps[0].tool"); nothing wrong is
 * an empty list.
 */
export type Rule = (value: unknown, path: string) => string[]

function kind(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'a list'
  return typeof value === 'object' ? 'an object' : `${typeof value} ${JSON.stringify(value)}`
}
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const typed =
  (type: 'string' | 'number' | 'boolean'): Rule =>
  (value, path) =>
    typeof value === type ? [] : [`${path} should be a ${type}, is ${kind(value)}`]

export const text = typed('string')
export const number = typed('number')
export const flag = typed('boolean')

/** A string that matches the pattern; `what` names it in the message ("a whole number as text"). */
export const matching =
  (pattern: RegExp, what: string): Rule =>
  (value, path) =>
    typeof value === 'string' && pattern.test(value) ? [] : [`${path} should be ${what}, is ${kind(value)}`]

/** A whole number written as text, the way the services send token amounts. */
export const digits = matching(/^\d+$/, 'a whole number as text')
export const evmAddress = matching(/^0x[0-9a-fA-F]{40}$/, 'an EVM address')
export const exactly =
  (expected: string | number | boolean): Rule =>
  (value, path) =>
    value === expected ? [] : [`${path} should be ${JSON.stringify(expected)}, is ${kind(value)}`]

/** May be absent (or null); when present it must follow the rule. */
export const opt =
  (rule: Rule): Rule =>
  (value, path) =>
    value === undefined || value === null ? [] : rule(value, path)

export const list =
  (rule: Rule): Rule =>
  (value, path) =>
    Array.isArray(value) ? value.flatMap((item, i) => rule(item, `${path}[${String(i)}]`)) : [`${path} should be a list, is ${kind(value)}`]

/** An object whose keys are free and whose values all follow the rule. */
export const record =
  (rule: Rule): Rule =>
  (value, path) =>
    isObject(value) ? Object.entries(value).flatMap(([key, item]) => rule(item, `${path}.${key}`)) : [`${path} should be an object, is ${kind(value)}`]

const inside = (path: string, key: string) => (path ? `${path}.${key}` : key)

/**
 * An object with these fields. Fields it has beyond them are fine in an answer (services add
 * fields all the time) and a fault in a request the app builds: there, pass `exact`.
 */
export function fields(rules: Record<string, Rule>, exact = false): Rule {
  return (value, path) => {
    if (!isObject(value)) return [`${path} should be an object, is ${kind(value)}`]
    const known = Object.entries(rules).flatMap(([key, rule]) => rule(value[key], inside(path, key)))
    const extra = exact ? Object.keys(value).filter((key) => !(key in rules) && value[key] !== undefined) : []
    return [...known, ...extra.map((key) => `${inside(path, key)} is not part of the format`)]
  }
}
