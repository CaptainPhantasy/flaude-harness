/**
 * The mod's way to the control plane: this session's router, on loopback.
 * The router's address and control token are read from the session's file for every call,
 * so a router restarted under the same session is found again, and no token is ever kept
 * in `$.state` or `$.store`. Requests go through the host (`$.http.fetch`), so no `node`
 * needs to be on PATH and nothing is assumed about the platform beyond its state folder.
 */
import type { EngineInterface } from 'claude-code'

import { redact } from './core'

export interface RouterFile {
  baseUrl?: string
  controlToken?: string
}

export interface ControlErrorShape {
  status: number
  message: string
}

export class ControlError extends Error {
  status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'ControlError'
    this.status = status
  }
}

function join(...parts: string[]): string {
  return parts.filter(Boolean).join('/')
}

/** Where FLAUDE keeps state on this machine, from what the launcher set, then the platform's default. */
export async function stateDir($: EngineInterface): Promise<string | null> {
  const explicit = await $.env.get('FLAUDE_STATE_DIR')
  if (explicit) return explicit
  const data = await $.env.get('FLAUDE_DATA_DIR')
  if (data) return data
  const local = await $.env.get('LOCALAPPDATA')
  if (local) return join(local, 'flaude')
  const home = await $.env.get('FLAUDE_HOME')
  if (home) return join(home, 'state')
  const user = (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE'))
  return user ? join(user, '.config', 'flaude', 'state') : null
}

async function readJson($: EngineInterface, path: string): Promise<unknown | undefined> {
  try {
    return JSON.parse(await $.fs.read(path))
  } catch {
    return undefined
  }
}

export async function sessionId($: EngineInterface, dir: string): Promise<string | null> {
  const named = await $.env.get('FLAUDE_SESSION')
  if (named) return named
  const current = await readJson($, join(dir, 'current.json'))
  const id = (current as { sessionId?: unknown } | null)?.sessionId
  return typeof id === 'string' && id ? id : null
}

/** This session's router as its file names it now, or null when none is live for this session. */
export async function findRouter($: EngineInterface): Promise<{ baseUrl: string; controlToken: string } | null> {
  const dir = await stateDir($)
  if (!dir) return null
  const id = await sessionId($, dir)
  if (!id) return null
  const file = (await readJson($, join(dir, 'sessions', id, 'router.json'))) as RouterFile | undefined
  if (!file || typeof file.baseUrl !== 'string' || typeof file.controlToken !== 'string') return null
  return { baseUrl: file.baseUrl.replace(/\/+$/, ''), controlToken: file.controlToken }
}

/** One call to the control plane. Throws ControlError, with a message that is already redacted. */
export async function control<T>(
  $: EngineInterface,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  secret?: string | null,
): Promise<T> {
  const router = await findRouter($)
  if (!router) {
    throw new ControlError(0, 'No live FLAUDE session answered on this machine.')
  }
  // From here on the session exists: a failure is the router's, not a missing session.
  let status = 0
  let text = ''
  try {
    const response = await $.http.fetch(`${router.baseUrl}${path}`, {
      method,
      headers: { 'x-flaude-control': router.controlToken, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    status = response.status
    text = response.text
  } catch (error) {
    throw new ControlError(-1, `The session’s router did not answer (${redact((error as Error)?.message || 'no answer', secret)}).`)
  }
  let parsed: unknown = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = null
  }
  const reply = (parsed ?? {}) as { error?: unknown }
  if (status < 200 || status >= 300) {
    const message = typeof reply.error === 'string' && reply.error ? reply.error : `The router answered HTTP ${status}.`
    throw new ControlError(status, redact(message, secret))
  }
  return parsed as T
}
