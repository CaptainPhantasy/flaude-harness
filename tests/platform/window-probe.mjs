#!/usr/bin/env node
// What Claude Code itself reports as its compaction window after FLAUDE hands it a model's window.
// A scripted vendor stands in for the model, so no token is spent and no real model is needed.
// Usage: node tests/platform/window-probe.mjs            (from the repository root, after `npm run build`)
//        node tests/platform/window-probe.mjs <claude binary>
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

// A `claude` named on the command line, else the newest native build, else whatever PATH holds.
function defaultClaude() {
  const versions = path.join(os.homedir(), '.local', 'share', 'claude', 'versions')
  try {
    const names = fs.readdirSync(versions).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    const usable = names.filter(name => {
      try {
        fs.accessSync(path.join(versions, name), fs.constants.X_OK)
        return true
      } catch {
        return false
      }
    })
    if (usable.length) return path.join(versions, usable[usable.length - 1])
  } catch {
    /* no native install: PATH */
  }
  return 'claude'
}
const claude = process.argv[2] || defaultClaude()
const root = process.cwd()
const launcher = path.join(root, 'dist', 'src', 'launcher', 'flaude.js')

function sse(text) {
  const frame = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
  return (
    frame('message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1 } } }) +
    frame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }) +
    frame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }) +
    frame('content_block_stop', { type: 'content_block_stop', index: 0 }) +
    frame('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } }) +
    frame('message_stop', { type: 'message_stop' })
  )
}

const server = http.createServer((req, res) => {
  const chunks = []
  req.on('data', c => chunks.push(c))
  req.on('end', () => {
    if (req.url.startsWith('/v1/messages/count_tokens')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ input_tokens: 12 }))
      return
    }
    let body = {}
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      /* answer anyway */
    }
    if (body.stream === true) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(sse('OK'))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1 } }))
  })
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port

async function probe(label, tokens) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flaude-window-probe-'))
  const home = path.join(dir, 'home')
  const data = path.join(dir, 'data')
  const work = path.join(dir, 'work')
  for (const d of [home, data, work]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true }), { mode: 0o600 })
  fs.writeFileSync(
    path.join(data, 'registry.json'),
    JSON.stringify({
      version: 1,
      alias: { flaude: 'mock/m' },
      chain: ['mock/m'],
      // Local, so the launcher does not start a background certification against the scripted vendor.
      providers: [{ id: 'mock', name: 'Mock', protocol: 'anthropic', baseUrl: `http://127.0.0.1:${port}`, auth: { type: 'none' }, local: true }],
      models: [{ id: 'mock/m', providerId: 'mock', upstream: 'm', local: true, context: tokens ? { tokens, source: 'catalog' } : { tokens: null, source: 'unknown' } }],
    }),
    { mode: 0o600 },
  )
  // Only what a terminal gives a program: nothing of the session that runs this probe leaks into the child.
  const env = {}
  for (const key of ['PATH', 'TMPDIR', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TERM']) if (process.env[key]) env[key] = process.env[key]
  Object.assign(env, { HOME: home, FLAUDE_HOME: home, FLAUDE_DATA_DIR: data, FLAUDE_CLAUDE_BIN: claude, STEWARD_PROMPT: '0', HERDR_AGENT: 'claude' })
  // Not spawnSync: it would block this process, and the scripted vendor runs inside it.
  const run = await new Promise(resolve => {
    // Its own process group, so a run that will not end can be stopped with everything it started.
    const child = spawn(process.execPath, [launcher, '--debug', '-p', 'Reply with the single word OK.'], { cwd: work, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => (stdout += chunk))
    child.stderr.on('data', chunk => (stderr += chunk))
    const timer = setTimeout(() => {
      if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
      else {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          child.kill('SIGKILL')
        }
      }
    }, 90_000)
    child.on('close', (status, signal) => {
      clearTimeout(timer)
      resolve({ status, signal, stdout, stderr })
    })
  })
  let reported = 'not reported'
  try {
    const files = fs.readdirSync(path.join(home, 'debug')).filter(name => name.endsWith('.txt')).sort()
    const log = files.length ? fs.readFileSync(path.join(home, 'debug', files[files.length - 1]), 'utf8') : ''
    const windows = [...new Set([...log.matchAll(/effectiveWindow=(\d+)/g)].map(m => m[1]))]
    if (windows.length) reported = windows.join(',')
  } catch {
    /* no debug log was written */
  }
  if (run.status !== 0) console.log(String(run.stderr || '').slice(0, 600))
  console.log(`${label}: window given ${tokens ?? 'none'} -> Claude Code reports effectiveWindow ${reported}; exit ${run.status}; reply ${JSON.stringify((run.stdout || '').trim().slice(0, 40))}`)
  fs.rmSync(dir, { recursive: true, force: true })
}

try {
  await probe('small local window', 65536)
  await probe('large window      ', 400000)
  await probe('unknown window     ', null)
} finally {
  server.close()
}
