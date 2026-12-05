/**
 * The one place a typed key exists: a module variable, for the length of one request.
 * It is never written to `$.state` or `$.store`, never logged, and gone after the request.
 */
let held = ''

export function setKey(value: string): void {
  held = value
}

export function keyIsHeld(): boolean {
  return held.trim().length > 0
}

/** The key as held, for redacting an answer that might echo it. It stays held. */
export function peekKey(): string {
  return held.trim()
}

/** Hand the key over once. Whatever happens next, it is no longer held here. */
export function takeKey(): string {
  const value = held.trim()
  held = ''
  return value
}
