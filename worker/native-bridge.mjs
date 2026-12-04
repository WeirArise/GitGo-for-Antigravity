// Persistent NDJSON bridge to the zero-dependency Rust `gitgo-native` accelerator.
// Automatically falls back to pure Node.js when the binary is absent, disabled via
// GITGO_DISABLE_NATIVE=1, or encounters repeated failures (circuit breaker).
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const BREAKER_WINDOW_MS = 30_000
const BREAKER_MAX_FAILS = 2

export function nativeBinaryPath() {
  if (process.env.GITGO_DISABLE_NATIVE === '1') return null
  const ext = process.platform === 'win32' ? '.exe' : ''
  const p = path.resolve(__dirname, '..', 'bin', 'native', `gitgo-native-${process.platform}-${process.arch}${ext}`)
  return existsSync(p) ? p : null
}

export function isNativeAvailable() {
  return Boolean(nativeBinaryPath())
}

let child = null
let stdoutBuf = ''
let nextId = 1
const pending = new Map() // id -> { resolve, reject, timer, t0 }
let failTimes = []
let circuitOpenUntil = 0

const stats = {
  calls: 0,
  errors: 0,
  restarts: 0,
  totalMs: 0,
  lastOp: null
}

function recordFailure() {
  const now = Date.now()
  stats.errors += 1
  failTimes = failTimes.filter((t) => now - t < BREAKER_WINDOW_MS)
  failTimes.push(now)
  if (failTimes.length >= BREAKER_MAX_FAILS) {
    circuitOpenUntil = now + BREAKER_WINDOW_MS
  }
}

function rejectAllPending(reason) {
  for (const [id, entry] of pending) {
    clearTimeout(entry.timer)
    entry.reject(new Error(reason))
    pending.delete(id)
  }
}

function teardownChild(reason) {
  const proc = child
  child = null
  stdoutBuf = ''
  if (proc) {
    try {
      proc.stdin?.end()
    } catch {}
    try {
      if (!proc.killed) proc.kill()
    } catch {}
  }
  if (pending.size) rejectAllPending(reason)
}

function setDaemonRef(active) {
  if (!child) return
  const fn = active ? 'ref' : 'unref'
  try {
    child[fn]?.()
    child.stdin?.[fn]?.()
    child.stdout?.[fn]?.()
    child.stderr?.[fn]?.()
  } catch {}
}

function ensureDaemon() {
  if (Date.now() < circuitOpenUntil) return null
  if (child && !child.killed && child.exitCode === null && child.stdin?.writable) return child
  const bin = nativeBinaryPath()
  if (!bin) return null

  const proc = spawn(bin, ['daemon'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  })
  if (stats.calls > 0) stats.restarts += 1
  child = proc
  stdoutBuf = ''

  proc.stdout.setEncoding('utf8')
  proc.stdout.on('data', (chunk) => {
    stdoutBuf += chunk
    let nl = stdoutBuf.indexOf('\n')
    while (nl !== -1) {
      const line = stdoutBuf.slice(0, nl).trim()
      stdoutBuf = stdoutBuf.slice(nl + 1)
      nl = stdoutBuf.indexOf('\n')
      if (!line) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        continue
      }
      const entry = pending.get(msg.id)
      if (!entry) continue
      clearTimeout(entry.timer)
      pending.delete(msg.id)
      if (pending.size === 0) setDaemonRef(false)
      stats.calls += 1
      stats.totalMs += performance.now() - entry.t0
      if (msg.ok) entry.resolve(msg.result)
      else entry.reject(new Error(msg.error || 'gitgo-native daemon error'))
    }
  })

  // Drain stderr silently so the child never blocks on a full stderr pipe.
  proc.stderr.resume()
  setDaemonRef(false)

  proc.on('error', (err) => {
    if (child === proc) {
      recordFailure()
      teardownChild(`gitgo-native daemon error: ${err.message}`)
    }
  })

  proc.on('exit', (code, signal) => {
    if (child === proc) {
      if (pending.size > 0 || (code !== 0 && code !== null)) recordFailure()
      child = null
      stdoutBuf = ''
      if (pending.size) rejectAllPending(`gitgo-native daemon exited (code=${code}, signal=${signal})`)
    }
  })

  return proc
}

let exitHookBound = false
function bindExitHook() {
  if (exitHookBound) return
  exitHookBound = true
  process.once('exit', () => shutdownNativeDaemon())
}

export function shutdownNativeDaemon() {
  const proc = child
  child = null
  stdoutBuf = ''
  rejectAllPending('gitgo-native daemon shut down')
  if (proc) {
    try {
      proc.stdin?.end()
    } catch {}
    try {
      if (!proc.killed) proc.kill()
    } catch {}
  }
}

export function resetNativeCircuit() {
  failTimes = []
  circuitOpenUntil = 0
}

export function nativeStats() {
  const bin = nativeBinaryPath()
  return {
    available: Boolean(bin),
    mode: bin && Date.now() >= circuitOpenUntil ? (child ? 'daemon' : 'ready') : 'fallback',
    binary: bin,
    calls: stats.calls,
    errors: stats.errors,
    restarts: stats.restarts,
    avgMs: stats.calls ? +(stats.totalMs / stats.calls).toFixed(3) : 0,
    lastOp: stats.lastOp
  }
}

export function callNative(op, params = {}, timeoutMs = 10_000) {
  bindExitHook()
  const proc = ensureDaemon()
  if (!proc) return Promise.resolve(null)

  const id = nextId++
  stats.lastOp = op
  return new Promise((resolve) => {
    const t0 = performance.now()
    const timer = setTimeout(() => {
      if (!pending.has(id)) return
      pending.delete(id)
      recordFailure()
      teardownChild(`gitgo-native daemon timeout on ${op} (${timeoutMs}ms)`)
      resolve(null)
    }, timeoutMs)

    pending.set(id, {
      resolve,
      reject: () => resolve(null),
      timer,
      t0
    })
    setDaemonRef(true)

    try {
      proc.stdin.write(JSON.stringify({ id, op, params }) + '\n')
    } catch {
      clearTimeout(timer)
      pending.delete(id)
      recordFailure()
      teardownChild(`gitgo-native daemon write failed on ${op}`)
      resolve(null)
    }
  })
}

export function nativePing() {
  return callNative('ping', {}, 3_000)
}

export function nativeParseStatus(raw) {
  return callNative('parse-status', { raw }, 5_000)
}

export function nativeParseLog(raw) {
  return callNative('parse-log', { raw }, 8_000)
}

export function nativeParseBlame(raw, maxLines = 20_000) {
  return callNative('parse-blame', { raw, maxLines }, 8_000)
}

export function nativeRepoSnapshot(repo, untracked = 'all') {
  return callNative('repo-snapshot', { repo, untracked }, 15_000)
}

export function nativeRepoLog(repo, args) {
  return callNative('repo-log', { repo, args }, 15_000)
}

export function nativeRepoBlame(repo, file, rev = '', maxLines = 20_000) {
  return callNative('repo-blame', { repo, file, rev: rev || undefined, maxLines }, 15_000)
}

export function nativeReposSummary(paths, concurrency = 8) {
  if (!Array.isArray(paths) || !paths.length) return Promise.resolve([])
  return callNative('repos-summary', { paths, concurrency }, 30_000)
}

export function nativeScanRepos(roots, { maxDepth = 2, limit = 200, meta = false } = {}) {
  return callNative('scan-repos', { roots, maxDepth, limit, meta }, 8_000)
}
