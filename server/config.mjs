// Shared constants, bounded LRU cache, safe filesystem helpers, and error sanitization
// for the GitGo MCP server. Zero runtime dependencies outside Node stdlib.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export const PLUGIN_ROOT = path.resolve(__dirname, '..')
export const APP_URI = 'ui://git-control/app.html'

// ---------- Centralized Tunables (eliminating magic numbers) ----------
export const WORKSPACE_CACHE_TTL_MS = 2_000
export const REPO_INFO_CACHE_TTL_MS = 8_000
export const CONV_DB_CACHE_TTL_MS = 1_000
export const LATEST_DB_CACHE_TTL_MS = 1_200
export const KNOWN_DB_CACHE_TTL_MS = 5_000
export const WARM_SNAPSHOT_TTL_MS = 30_000
export const SQLITE_READ_TIMEOUT_MS = 150
export const GIT_INSPECT_TIMEOUT_MS = 4_000
export const LIST_ROOTS_TIMEOUT_MS = 1_500
export const NATIVE_SCAN_TIMEOUT_MS = 3_000
export const MAX_CONCURRENT_INSPECTS = 6
export const MAX_RECENT_REPOS = 20
export const MAX_CONV_CACHE = 200
export const MAX_REPO_INFO_CACHE = 300
export const MAX_WARM_SNAPSHOTS = 32
export const MAX_EXPLICIT_CONVS = 120
export const PREWARM_COMMITS_LIMIT = 60
export const BOOTSTRAP_MAX_COMMITS_BYTES = 120_000

export const MCP_TAB_ALIASES = Object.freeze({
  commit: 'changes',
  workspace: 'changes',
  changes: 'changes',
  graph: 'history',
  history: 'history',
  mr: 'reviews',
  pr: 'reviews',
  reviews: 'reviews',
  ci: 'pipelines',
  pipelines: 'pipelines',
  stashes: 'stash',
  stash: 'stash',
  worktree: 'worktrees',
  worktrees: 'worktrees',
  branch: 'branches',
  branches: 'branches',
  reflog: 'reflog',
  overview: 'repos',
  repos: 'repos',
  settings: 'settings'
})

export function resolveNativeBin(pluginRoot = PLUGIN_ROOT) {
  if (process.env.GITGO_DISABLE_NATIVE === '1') return null
  const ext = process.platform === 'win32' ? '.exe' : ''
  const p = path.join(pluginRoot, 'bin', 'native', `gitgo-native-${process.platform}-${process.arch}${ext}`)
  try {
    fs.accessSync(p, fs.constants.X_OK)
    return p
  } catch {
    return null
  }
}

export function getDataDir(argv = process.argv.slice(2), env = process.env, pluginRoot = PLUGIN_ROOT) {
  for (const arg of argv) {
    if (arg.startsWith('--data-dir=')) return arg.slice('--data-dir='.length)
  }
  return env.GIT_CONTROL_DATA_DIR || path.join(pluginRoot, '.data')
}

export function getConvDbFile(env = process.env) {
  const appDataDir = env.ANTIGRAVITY_APP_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity')
  return path.join(appDataDir, 'conversation_summaries.db')
}

/**
 * Bounded LRU-evicting cache with optional per-entry TTL.
 * Prevents unbounded memory growth in long-running MCP server processes.
 */
export class BoundedCache {
  constructor(maxSize = 200, ttlMs = 0) {
    this.maxSize = Math.max(1, Number(maxSize) || 200)
    this.ttlMs = Math.max(0, Number(ttlMs) || 0)
    this._map = new Map()
  }

  get size() {
    return this._map.size
  }

  get(key) {
    const entry = this._map.get(key)
    if (!entry) return undefined
    if (this.ttlMs > 0 && Date.now() - entry.at >= this.ttlMs) {
      this._map.delete(key)
      return undefined
    }
    // Refresh recency (true LRU)
    this._map.delete(key)
    this._map.set(key, entry)
    return entry.value
  }

  set(key, value, at = Date.now()) {
    this._map.delete(key)
    this._map.set(key, { at, value })
    while (this._map.size > this.maxSize) {
      const oldest = this._map.keys().next().value
      this._map.delete(oldest)
    }
    return value
  }

  delete(key) {
    return this._map.delete(key)
  }

  clear() {
    this._map.clear()
  }
}

export function isInsidePluginRoot(dir, pluginRoot = PLUGIN_ROOT) {
  if (!dir || typeof dir !== 'string') return false
  const rel = path.relative(path.resolve(pluginRoot), path.resolve(dir))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

export function isEphemeralOrPluginDir(dir, pluginRoot = PLUGIN_ROOT) {
  if (!dir || typeof dir !== 'string') return true
  let resolved
  try {
    resolved = path.resolve(dir)
  } catch {
    return true
  }
  if (isInsidePluginRoot(resolved, pluginRoot)) return true
  const tmpRoots = [os.tmpdir(), '/tmp', '/private/tmp']
  try {
    tmpRoots.push(fs.realpathSync(os.tmpdir()))
  } catch {}
  for (const root of tmpRoots) {
    if (!root) continue
    const rel = path.relative(path.resolve(root), resolved)
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) return true
  }
  if (/^\/(?:private\/)?var\/folders\/[^/]+\/[^/]+\/T(?:\/|$)/.test(resolved)) return true
  return false
}

export function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

export function writeJsonFile(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tmp, file)
}

export function normalizeTabAlias(tab) {
  if (!tab) return null
  return MCP_TAB_ALIASES[String(tab).trim().toLowerCase()] || null
}

export function truncateLines(text, maxLines = 300) {
  const limit = Math.max(20, Math.min(1200, Number(maxLines) || 300))
  const lines = String(text || '').split('\n')
  if (lines.length <= limit) return { text: lines.join('\n'), totalLines: lines.length, truncated: false }
  return {
    text: lines.slice(0, limit).join('\n') + `\n… (truncated ${lines.length - limit} lines)`,
    totalLines: lines.length,
    truncated: true
  }
}

const SECRET_PATTERNS = [
  [/\bgh[pousr]_[0-9A-Za-z_]{16,}\b/g, '***'],
  [/\bgithub_pat_[0-9A-Za-z_]{16,}\b/g, '***'],
  [/\bglpat-[0-9A-Za-z_-]{16,}\b/g, '***'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, '***'],
  [/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1***'],
  [/(https?:\/\/[^/\s:@]+:)[^@\s]+@/gi, '$1***@']
]

/**
 * Sanitize error text returned to MCP clients: strips JS stack frames, internal plugin/data
 * directories, and credential/token patterns while preserving actionable repo hints.
 */
export function sanitizeErrorMessage(err, { pluginRoot = PLUGIN_ROOT, dataDir = '' } = {}) {
  const raw = err?.message || String(err || 'Unknown error')
  // Drop stack trace frames
  let msg = raw
    .split('\n')
    .filter((line) => !/^\s+at\s+/.test(line))
    .join('\n')
    .trim()
  if (dataDir) {
    msg = msg.split(path.resolve(dataDir)).join('<plugin-data>')
  }
  if (pluginRoot) {
    msg = msg.split(path.resolve(pluginRoot)).join('<plugin>')
  }
  for (const [re, repl] of SECRET_PATTERNS) {
    msg = msg.replace(re, repl)
  }
  return msg.slice(0, 800) || '操作失败'
}

/** Lightweight zero-dep performance tracker for key server hot paths. */
export function createPerfTracker() {
  const metrics = new Map() // op -> { count, totalMs, lastMs, maxMs }
  return {
    record(op, ms) {
      const prev = metrics.get(op) || { count: 0, totalMs: 0, lastMs: 0, maxMs: 0 }
      prev.count += 1
      prev.totalMs += ms
      prev.lastMs = ms
      if (ms > prev.maxMs) prev.maxMs = ms
      metrics.set(op, prev)
    },
    async measure(op, fn) {
      const t0 = performance.now()
      try {
        return await fn()
      } finally {
        this.record(op, performance.now() - t0)
      }
    },
    snapshot() {
      const out = {}
      for (const [op, m] of metrics) {
        out[op] = {
          count: m.count,
          avgMs: +(m.totalMs / m.count).toFixed(2),
          lastMs: +m.lastMs.toFixed(2),
          maxMs: +m.maxMs.toFixed(2)
        }
      }
      return out
    }
  }
}
