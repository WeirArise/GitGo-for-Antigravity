#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { RootsListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js'
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server'
import { z } from 'zod'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFile, execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import activate from '../worker/main.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(__dirname, '..')
const APP_URI = 'ui://git-control/app.html'

function resolveNativeBin() {
  const ext = process.platform === 'win32' ? '.exe' : ''
  const p = path.join(PLUGIN_ROOT, 'bin', 'native', `gitgo-native-${process.platform}-${process.arch}${ext}`)
  try {
    fs.accessSync(p, fs.constants.X_OK)
    return p
  } catch {
    return null
  }
}
const NATIVE_BIN = resolveNativeBin()

function getDataDir() {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith('--data-dir=')) return arg.slice('--data-dir='.length)
  }
  return process.env.GIT_CONTROL_DATA_DIR || path.join(PLUGIN_ROOT, '.data')
}

const DATA_DIR = getDataDir()
fs.mkdirSync(DATA_DIR, { recursive: true })

const STORAGE_FILE = path.join(DATA_DIR, 'storage.json')
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json')
const ACTIVE_WS_FILE = path.join(DATA_DIR, 'active-workspace.json')
const CONV_WS_FILE = path.join(DATA_DIR, 'conversation-workspaces.json')
const KNOWN_WS_FILE = path.join(DATA_DIR, 'known-workspaces.json')
const APP_DATA_DIR = process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity')
const CONV_DB_FILE = path.join(APP_DATA_DIR, 'conversation_summaries.db')

let DatabaseSyncCtor = null
let sqliteChecked = false
async function getDatabaseSync() {
  if (!sqliteChecked) {
    sqliteChecked = true
    try {
      const mod = await import('node:sqlite')
      DatabaseSyncCtor = mod.DatabaseSync || null
    } catch {
      DatabaseSyncCtor = null
    }
  }
  return DatabaseSyncCtor
}

function isEphemeralOrPluginDir(dir) {
  if (!dir || typeof dir !== 'string') return true
  let resolved
  try {
    resolved = path.resolve(dir)
  } catch {
    return true
  }
  if (isInsidePluginRoot(resolved)) return true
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

function parseWorkspaceUris(raw) {
  let list = []
  if (Array.isArray(raw)) {
    list = raw
  } else if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) list = parsed
    } catch {
      list = [raw]
    }
  }
  const out = []
  for (const item of list) {
    if (typeof item !== 'string' || !item.trim()) continue
    let p = item.trim()
    if (p.startsWith('file://')) {
      try {
        p = fileURLToPath(p)
      } catch {
        continue
      }
    }
    const resolved = path.resolve(p)
    if (isEphemeralOrPluginDir(resolved)) continue
    if (!fs.existsSync(resolved)) continue
    if (!out.includes(resolved)) out.push(resolved)
  }
  return out
}

function parseTimestamp(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val
  if (typeof val !== 'string' || !val.trim()) return 0
  const normalized = val.trim().replace(' ', 'T')
  const ms = Date.parse(normalized)
  return Number.isFinite(ms) ? ms : 0
}

function readHookActiveData() {
  const data = readJsonFile(ACTIVE_WS_FILE, null)
  if (!data || typeof data !== 'object') return { at: 0, conversationId: null, paths: [] }
  const paths = []
  if (Array.isArray(data.workspacePaths)) {
    for (const p of data.workspacePaths) {
      if (typeof p === 'string' && fs.existsSync(p)) {
        const r = path.resolve(p)
        if (!isEphemeralOrPluginDir(r) && !paths.includes(r)) paths.push(r)
      }
    }
  }
  if (typeof data.cwd === 'string' && fs.existsSync(data.cwd)) {
    const c = path.resolve(data.cwd)
    if (!isEphemeralOrPluginDir(c) && !paths.includes(c)) paths.push(c)
  }
  return {
    at: Number(data.at) || 0,
    conversationId: typeof data.conversationId === 'string' ? data.conversationId : null,
    paths
  }
}

function readHookConversationData(convId) {
  if (!convId) return { at: 0, paths: [] }
  const map = readJsonFile(CONV_WS_FILE, null)
  const entry = map && typeof map === 'object' ? map[convId] : null
  if (!entry || typeof entry !== 'object') return { at: 0, paths: [] }
  const paths = []
  if (Array.isArray(entry.workspacePaths)) {
    for (const p of entry.workspacePaths) {
      if (typeof p === 'string' && fs.existsSync(p)) {
        const r = path.resolve(p)
        if (!isEphemeralOrPluginDir(r) && !paths.includes(r)) paths.push(r)
      }
    }
  }
  if (typeof entry.cwd === 'string' && fs.existsSync(entry.cwd)) {
    const c = path.resolve(entry.cwd)
    if (!isEphemeralOrPluginDir(c) && !paths.includes(c)) paths.push(c)
  }
  return { at: Number(entry.at) || 0, paths }
}

function readHookActiveWorkspaces() {
  return readHookActiveData().paths
}

function writeHookActiveWorkspace(repoPath, convId = null) {
  if (!repoPath || typeof repoPath !== 'string' || repoPath.startsWith('ssh://')) return
  const resolved = path.resolve(repoPath)
  if (!fs.existsSync(resolved) || isEphemeralOrPluginDir(resolved)) return
  try {
    writeJsonFile(ACTIVE_WS_FILE, {
      at: Date.now(),
      conversationId: convId,
      cwd: resolved,
      workspacePaths: [resolved]
    })
  } catch {}
}

function readHookKnownWorkspaces() {
  const list = readJsonFile(KNOWN_WS_FILE, [])
  if (!Array.isArray(list)) return []
  return list
    .filter((p) => typeof p === 'string' && fs.existsSync(p))
    .map((p) => path.resolve(p))
    .filter((p) => !isEphemeralOrPluginDir(p))
}

const dbConvCache = new Map() // convId -> { fetchedAt, data }
async function lookupConversationInDb(convId, rootConvId = null) {
  if (!convId || !fs.existsSync(CONV_DB_FILE)) return { at: 0, paths: [] }
  const cached = dbConvCache.get(convId)
  if (cached && Date.now() - cached.fetchedAt < 1000) return cached.data
  const DatabaseSync = await getDatabaseSync()
  if (!DatabaseSync) return { at: 0, paths: [] }
  let db = null
  try {
    db = new DatabaseSync(CONV_DB_FILE, { readOnly: true, timeout: 500 })
    const stmt = db.prepare(
      'SELECT conversation_id, workspace_uris, last_modified_time, parent_conversation_id, project_id, source FROM conversation_summaries WHERE conversation_id = ? LIMIT 1'
    )
    const row = stmt.get(convId)
    let paths = row ? parseWorkspaceUris(row.workspace_uris) : []
    let at = row ? parseTimestamp(row.last_modified_time) : 0
    if (!paths.length) {
      const parentId = (row && row.parent_conversation_id) || (rootConvId && rootConvId !== convId ? rootConvId : null)
      if (parentId) {
        const parentRow = stmt.get(parentId)
        if (parentRow) {
          paths = parseWorkspaceUris(parentRow.workspace_uris)
          if (!at) at = parseTimestamp(parentRow.last_modified_time)
        }
      }
    }
    const data = {
      at,
      paths,
      projectId: row?.project_id || null,
      source: row?.source || null
    }
    dbConvCache.set(convId, { fetchedAt: Date.now(), data })
    return data
  } catch {
    return { at: 0, paths: [] }
  } finally {
    try {
      db?.close()
    } catch {}
  }
}

let dbLatestCache = null // { fetchedAt, data }
async function lookupLatestUiConversationInDb() {
  if (!fs.existsSync(CONV_DB_FILE)) return null
  if (dbLatestCache && Date.now() - dbLatestCache.fetchedAt < 1200) return dbLatestCache.data
  const DatabaseSync = await getDatabaseSync()
  if (!DatabaseSync) return null
  let db = null
  try {
    db = new DatabaseSync(CONV_DB_FILE, { readOnly: true, timeout: 500 })
    const rows = db
      .prepare(
        `SELECT conversation_id, workspace_uris, last_modified_time, project_id, source
         FROM conversation_summaries
         WHERE workspace_uris != '' AND workspace_uris != '[]'
           AND source != 'CORTEX_TRAJECTORY_SOURCE_CLI'
           AND project_id != 'default-cli-project'
         ORDER BY last_modified_time DESC
         LIMIT 12`
      )
      .all()
    let data = null
    for (const row of rows) {
      const paths = parseWorkspaceUris(row.workspace_uris)
      if (paths.length) {
        data = {
          conversationId: row.conversation_id || null,
          at: parseTimestamp(row.last_modified_time),
          paths,
          projectId: row.project_id || null
        }
        break
      }
    }
    dbLatestCache = { fetchedAt: Date.now(), data }
    return data
  } catch {
    return null
  } finally {
    try {
      db?.close()
    } catch {}
  }
}

let dbKnownCache = null // { fetchedAt, paths }
async function listRecentDbWorkspaces() {
  if (!fs.existsSync(CONV_DB_FILE)) return []
  if (dbKnownCache && Date.now() - dbKnownCache.fetchedAt < 5000) return dbKnownCache.paths
  const DatabaseSync = await getDatabaseSync()
  if (!DatabaseSync) return []
  let db = null
  try {
    db = new DatabaseSync(CONV_DB_FILE, { readOnly: true, timeout: 500 })
    const rows = db
      .prepare(
        `SELECT workspace_uris
         FROM conversation_summaries
         WHERE workspace_uris != '' AND workspace_uris != '[]'
         ORDER BY last_modified_time DESC
         LIMIT 50`
      )
      .all()
    const paths = []
    for (const row of rows) {
      for (const p of parseWorkspaceUris(row.workspace_uris)) {
        if (!paths.includes(p)) paths.push(p)
      }
    }
    dbKnownCache = { fetchedAt: Date.now(), paths }
    return paths
  } catch {
    return []
  } finally {
    try {
      db?.close()
    } catch {}
  }
}

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJsonFile(file, data) {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tmp, file)
}

const storageData = readJsonFile(STORAGE_FILE, { 'ui.lang': 'zh-CN', recentRepos: [] })
const settingsData = readJsonFile(SETTINGS_FILE, {
  aiAgent: 'agy',
  aiModel: '',
  scanFolders: '',
  keepGraphOpen: false
})

function saveStorage() {
  try {
    writeJsonFile(STORAGE_FILE, storageData)
  } catch (e) {
    console.error('[git-control] saveStorage error:', e.message)
  }
}

function saveSettings() {
  try {
    writeJsonFile(SETTINGS_FILE, settingsData)
  } catch (e) {
    console.error('[git-control] saveSettings error:', e.message)
  }
}

let activeRepo = null
let cachedRoots = []
let rootsFetchedAt = 0

function isInsidePluginRoot(dir) {
  const rel = path.relative(PLUGIN_ROOT, path.resolve(dir))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function hasDotGit(dir) {
  try {
    return fs.existsSync(path.join(dir, '.git'))
  } catch {
    return false
  }
}

function execGit(dir, args) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd: dir, timeout: 4000 }, (err, stdout) => {
      if (err) return resolve(null)
      const out = String(stdout || '').trim()
      resolve(out || null)
    })
  })
}

const repoInfoCache = new Map() // dir -> { at, info }
async function inspectGitRepo(dir) {
  if (!dir || typeof dir !== 'string' || !fs.existsSync(dir)) return null
  const resolved = path.resolve(dir)
  const cached = repoInfoCache.get(resolved)
  if (cached && Date.now() - cached.at < 8000) return cached.info
  const top = await execGit(resolved, ['rev-parse', '--show-toplevel'])
  if (!top) {
    repoInfoCache.set(resolved, { at: Date.now(), info: null })
    return null
  }
  const branch = (await execGit(top, ['rev-parse', '--abbrev-ref', 'HEAD'])) || 'HEAD'
  let mtime = 0
  try {
    const gitPath = path.join(top, '.git')
    mtime = fs.statSync(fs.existsSync(gitPath) ? gitPath : top).mtimeMs
  } catch {}
  const info = {
    path: path.resolve(top),
    name: path.basename(top),
    repoName: path.basename(top),
    branch,
    mtime
  }
  repoInfoCache.set(resolved, { at: Date.now(), info })
  return info
}

function scanDirForGitRepos(rootDir, maxDepth = 2) {
  if (!rootDir || !fs.existsSync(rootDir)) return []
  if (NATIVE_BIN) {
    try {
      const out = execFileSync(NATIVE_BIN, ['scan-repos', `--max-depth=${maxDepth}`, '--meta', rootDir], {
        encoding: 'utf8',
        timeout: 3000,
        windowsHide: true
      })
      const items = JSON.parse(out)
      if (Array.isArray(items)) {
        const now = Date.now()
        const paths = []
        for (const it of items) {
          if (!it?.path) continue
          const resolved = path.resolve(it.path)
          paths.push(resolved)
          repoInfoCache.set(resolved, {
            at: now,
            info: {
              path: resolved,
              name: it.name || path.basename(resolved),
              repoName: it.repoName || path.basename(resolved),
              branch: it.branch || 'HEAD',
              mtime: Number(it.mtime) || 0
            }
          })
        }
        return paths
      }
    } catch {
      // Fall through to pure JS scanner
    }
  }
  const found = []
  const walk = (dir, depth) => {
    if (hasDotGit(dir)) {
      found.push(path.resolve(dir))
      return
    }
    if (depth >= maxDepth) return
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue
      if (ent.name.startsWith('.') || ent.name === 'node_modules') continue
      walk(path.join(dir, ent.name), depth + 1)
    }
  }
  walk(rootDir, 0)
  return found
}

// Clean invalid / non-git entries from recentRepos on startup
function cleanRecentReposSync() {
  if (!Array.isArray(storageData.recentRepos)) {
    storageData.recentRepos = []
    return
  }
  const before = storageData.recentRepos.length
  storageData.recentRepos = storageData.recentRepos.filter(
    (p) => typeof p === 'string' && !p.startsWith('ssh://') && !isInsidePluginRoot(p) && fs.existsSync(p) && hasDotGit(p)
  )
  if (storageData.recentRepos.length !== before) saveStorage()
}
cleanRecentReposSync()

async function rememberRepo(repoPath) {
  if (!repoPath || typeof repoPath !== 'string' || repoPath.startsWith('ssh://')) return null
  if (isInsidePluginRoot(repoPath) && !hasDotGit(repoPath)) return null
  const info = await inspectGitRepo(repoPath)
  if (!info) return null
  activeRepo = info.path
  const list = Array.isArray(storageData.recentRepos) ? storageData.recentRepos : []
  storageData.recentRepos = [info.path, ...list.filter((p) => p !== info.path)].slice(0, 20)
  saveStorage()
  return info.path
}

const server = new McpServer(
  {
    name: 'antigravity-git-control',
    version: '1.0.0'
  },
  {
    capabilities: {
      tools: {},
      resources: {}
    }
  }
)

server.server.setNotificationHandler(RootsListChangedNotificationSchema, async () => {
  rootsFetchedAt = 0
  cachedRoots = []
  await getClientRoots()
})

async function getClientRoots(force = false) {
  if (!force && Date.now() - rootsFetchedAt < 2000 && cachedRoots.length) return cachedRoots
  if (!server.server.getClientCapabilities()?.roots) return cachedRoots
  try {
    const res = await Promise.race([
      server.server.listRoots(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('listRoots timeout')), 1500))
    ])
    if (res && Array.isArray(res.roots)) {
      cachedRoots = res.roots
        .map((r) => r.uri)
        .filter((u) => typeof u === 'string' && u.startsWith('file://'))
        .map((u) => {
          try {
            return fileURLToPath(u)
          } catch {
            return null
          }
        })
        .filter((p) => p && fs.existsSync(p))
      rootsFetchedAt = Date.now()
    }
  } catch {
    // Client may not support roots/list
  }
  return cachedRoots
}

async function discoverWorkspaces(priorityPaths = []) {
  const candidates = []

  // 0. Priority paths from the calling conversation/context
  for (const r of priorityPaths) {
    if (!r || typeof r !== 'string' || !fs.existsSync(r)) continue
    if (hasDotGit(r)) candidates.push(r)
    else candidates.push(...scanDirForGitRepos(r, 2))
  }

  // 1. Client MCP roots (highest priority when host supports MCP roots)
  const roots = await getClientRoots()
  for (const r of roots) {
    if (hasDotGit(r)) candidates.push(r)
    else candidates.push(...scanDirForGitRepos(r, 2))
  }

  // 2. Active workspace captured live by plugin SessionStart / PreInvocation hooks
  const hookActive = readHookActiveWorkspaces()
  for (const r of hookActive) {
    if (hasDotGit(r)) candidates.push(r)
    else candidates.push(...scanDirForGitRepos(r, 2))
  }

  // 3. Workspaces from Antigravity's local conversation_summaries.db
  for (const r of await listRecentDbWorkspaces()) {
    if (hasDotGit(r)) candidates.push(r)
    else candidates.push(...scanDirForGitRepos(r, 2))
  }

  // 4. Currently active repo (if any)
  if (activeRepo && fs.existsSync(activeRepo)) {
    candidates.push(activeRepo)
  }

  // 5. All workspaces ever seen by plugin hooks
  for (const r of readHookKnownWorkspaces()) {
    if (hasDotGit(r)) candidates.push(r)
    else candidates.push(...scanDirForGitRepos(r, 2))
  }

  // 6. Process CWD (only if it is a real git repo and not the plugin directory itself)
  const cwd = process.cwd()
  if (cwd && cwd !== '/' && cwd !== os.homedir() && !isEphemeralOrPluginDir(cwd) && fs.existsSync(cwd)) {
    candidates.push(cwd)
  }

  // 7. Recent repos stored in plugin data
  if (Array.isArray(storageData.recentRepos)) {
    for (const r of storageData.recentRepos) {
      if (typeof r === 'string' && !isEphemeralOrPluginDir(r) && fs.existsSync(r)) {
        candidates.push(r)
      }
    }
  }

  // 8. Configured scanFolders
  if (settingsData.scanFolders) {
    const dirs = String(settingsData.scanFolders)
      .split(/[;\n]/)
      .map((s) => s.trim())
      .filter(Boolean)
    for (const d of dirs) {
      candidates.push(...scanDirForGitRepos(d, 2))
    }
  }

  // 9. Default Antigravity workspaces directory (~/Documents/antigravity)
  const agyDocsDir = path.join(os.homedir(), 'Documents', 'antigravity')
  if (fs.existsSync(agyDocsDir)) {
    const agyRepos = scanDirForGitRepos(agyDocsDir, 2)
    // Sort discovered Antigravity repos by most recently modified .git first
    agyRepos.sort((a, b) => {
      try {
        const ma = fs.statSync(path.join(a, '.git')).mtimeMs
        const mb = fs.statSync(path.join(b, '.git')).mtimeMs
        return mb - ma
      } catch {
        return 0
      }
    })
    candidates.push(...agyRepos)
  }

  const uniqueCandidates = []
  const preSeen = new Set()
  for (const dir of candidates) {
    const resolved = path.resolve(dir)
    if (isEphemeralOrPluginDir(resolved)) continue
    const preKey = resolved.toLowerCase()
    if (preSeen.has(preKey)) continue
    preSeen.add(preKey)
    uniqueCandidates.push(resolved)
  }

  // Inspect candidates in parallel (capped at 6 concurrent) instead of serial git spawns
  const infos = new Array(uniqueCandidates.length)
  let nextIdx = 0
  await Promise.all(
    Array.from({ length: Math.min(6, uniqueCandidates.length) }, async () => {
      while (nextIdx < uniqueCandidates.length) {
        const idx = nextIdx++
        infos[idx] = await inspectGitRepo(uniqueCandidates[idx])
      }
    })
  )

  const seen = new Set()
  const workspaces = []
  for (const info of infos) {
    if (!info) continue
    const key = info.path.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)

    workspaces.push({
      id: `local:${info.path}`,
      name: info.name,
      repoName: info.repoName,
      branch: info.branch,
      path: info.path,
      kind: 'worktree',
      hostId: 'local',
      main: true
    })
  }
  return workspaces
}

function getConversationContextFromExtra(extra) {
  const meta = extra?._meta && typeof extra._meta === 'object' ? extra._meta : {}
  const convId =
    typeof meta['antigravity.google/conversation_id'] === 'string' && meta['antigravity.google/conversation_id'].trim()
      ? meta['antigravity.google/conversation_id'].trim()
      : null
  const rootConvId =
    typeof meta['antigravity.google/root_conversation_id'] === 'string' && meta['antigravity.google/root_conversation_id'].trim()
      ? meta['antigravity.google/root_conversation_id'].trim()
      : null
  return { convId, rootConvId }
}

function hasDirectChildGitRepo(dir) {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith('.') || ent.name === 'node_modules') continue
      if (hasDotGit(path.join(dir, ent.name))) return true
    }
  } catch {}
  return false
}

async function resolveRepoFromPaths(paths) {
  if (!Array.isArray(paths) || !paths.length) return null
  // 1. Direct Git repo (or subdirectory inside a Git repo)
  for (const r of paths) {
    if (!r || !fs.existsSync(r)) continue
    const info = await inspectGitRepo(r)
    if (info) return info.path
  }
  // 2. Folder containing direct child Git repos -> return folder so UI shows multi-repo tab bar
  for (const r of paths) {
    if (!r || !fs.existsSync(r)) continue
    if (hasDirectChildGitRepo(r)) return path.resolve(r)
  }
  // 3. Deeper nested Git repo (depth 2)
  for (const r of paths) {
    if (!r || !fs.existsSync(r)) continue
    const inner = scanDirForGitRepos(r, 2)
    if (inner.length) return inner[0]
  }
  // 4. Existing non-Git workspace directory -> return it accurately instead of showing a wrong project
  for (const r of paths) {
    if (r && fs.existsSync(r) && !isEphemeralOrPluginDir(r)) return path.resolve(r)
  }
  return null
}

const explicitRepoByConv = new Map() // convKey -> { repo, at }
let lastVisibleAuxFocus = null // { at, conversationId, paths }

async function resolveFocusForExtra(extra, { clearExplicit = false } = {}) {
  const { convId, rootConvId } = getConversationContextFromExtra(extra)
  const convKey = convId || '__global__'
  if (clearExplicit) explicitRepoByConv.delete(convKey)

  const roots = await getClientRoots(true)
  let focused = null
  let focusSeq = 0
  let resolvedConvId = convId
  let focusSource = 'fallback'
  const priorityPaths = [...roots]

  // 1. MCP Client roots (if supported by host)
  if (roots.length) {
    focused = await resolveRepoFromPaths(roots)
    if (focused) {
      focusSeq = rootsFetchedAt || Date.now()
      focusSource = 'roots'
    }
  }

  // 2. Explicit repo requested via open_git_control({ repo }) for this conversation
  if (!focused) {
    const exp = explicitRepoByConv.get(convKey)
    if (exp && exp.repo && fs.existsSync(exp.repo)) {
      focused = exp.repo
      focusSeq = exp.at
      focusSource = 'explicit'
      priorityPaths.push(exp.repo)
    }
  }

  // 3. Exact per-conversation workspace (for any aux_pane / conversation tool call!)
  if (!focused && convId) {
    const hookConv = readHookConversationData(convId)
    const dbConv = await lookupConversationInDb(convId, rootConvId)
    let chosenPaths = []
    let chosenAt = 0
    if (hookConv.paths.length && dbConv.paths.length) {
      chosenPaths = hookConv.at >= dbConv.at ? [...hookConv.paths, ...dbConv.paths] : [...dbConv.paths, ...hookConv.paths]
      chosenAt = Math.max(hookConv.at, dbConv.at)
    } else if (hookConv.paths.length) {
      chosenPaths = hookConv.paths
      chosenAt = hookConv.at
    } else if (dbConv.paths.length) {
      chosenPaths = dbConv.paths
      chosenAt = dbConv.at
    }
    if (chosenPaths.length) {
      priorityPaths.push(...chosenPaths)
      focused = await resolveRepoFromPaths(chosenPaths)
      if (focused) {
        focusSeq = chosenAt || Date.now()
        focusSource = 'conversation'
        lastVisibleAuxFocus = { at: Date.now(), conversationId: convId, paths: chosenPaths }
      }
    }
  }

  // 4. Global view (no convId) or brand-new empty conversation without recorded workspace yet:
  // pick the freshest real workspace across hook active state, Antigravity DB, and last visible aux pane.
  if (!focused) {
    const hookActive = readHookActiveData()
    const dbLatest = await lookupLatestUiConversationInDb()
    const candidates = []
    if (hookActive.paths.length) {
      candidates.push({ at: hookActive.at, conversationId: hookActive.conversationId, paths: hookActive.paths, source: 'hook' })
    }
    if (dbLatest && dbLatest.paths.length) {
      candidates.push({ at: dbLatest.at, conversationId: dbLatest.conversationId, paths: dbLatest.paths, source: 'db' })
    }
    if (lastVisibleAuxFocus && lastVisibleAuxFocus.paths.length) {
      candidates.push({
        at: lastVisibleAuxFocus.at,
        conversationId: lastVisibleAuxFocus.conversationId,
        paths: lastVisibleAuxFocus.paths,
        source: 'aux_recent'
      })
    }
    candidates.sort((a, b) => (b.at || 0) - (a.at || 0))
    for (const c of candidates) {
      priorityPaths.push(...c.paths)
      const hit = await resolveRepoFromPaths(c.paths)
      if (hit) {
        focused = hit
        focusSeq = c.at || Date.now()
        resolvedConvId = resolvedConvId || c.conversationId || null
        focusSource = c.source
        break
      }
    }
  }

  const workspaces = await discoverWorkspaces(priorityPaths)
  if (!focused && activeRepo && workspaces.some((w) => w.path === activeRepo)) {
    focused = activeRepo
  }
  if (!focused && workspaces.length) {
    focused = workspaces[0].path
  }
  return {
    focused,
    workspaces,
    focusSeq,
    conversationId: resolvedConvId,
    focusSource
  }
}

// ---------- Orca Host Compatibility Shim ----------
const panelHandlers = new Map()
const commands = new Map()

const orcaHostCapabilities = new Set([
  'workspace.list',
  'workspace.readContext',
  'storage.get',
  'storage.set',
  'settings.get',
  'settings.set'
])

const orcaShim = {
  log: (...args) => console.error('[git-control]', ...args),
  panels: {
    handle: (name, fn) => {
      panelHandlers.set(name, fn)
    },
    post: () => {}
  },
  commands: {
    register: (id, fn) => {
      commands.set(id, fn)
    }
  },
  events: {
    on: () => {}
  },
  host: {
    has: (method) => orcaHostCapabilities.has(method),
    call: async (method, params = {}) => {
      switch (method) {
        case 'workspace.list':
          return { workspaces: await discoverWorkspaces() }
        case 'workspace.readContext': {
          const ws = await discoverWorkspaces()
          const target = (activeRepo && ws.find((w) => w.path === activeRepo)) || ws[0]
          if (!target) return null
          return { displayName: target.name, branch: target.branch, path: target.path, terminals: [] }
        }
        case 'storage.get':
          return { value: params.key in storageData ? storageData[params.key] : null }
        case 'storage.set':
          storageData[params.key] = params.value
          saveStorage()
          return { ok: true }
        case 'settings.get':
          return { settings: { ...settingsData } }
        case 'settings.set':
          if (params.key) {
            settingsData[params.key] = params.value
            saveSettings()
          }
          return { ok: true }
        default:
          throw new Error(`Host method not supported in Antigravity: ${method}`)
      }
    }
  }
}

// Activate upstream worker/main.mjs with our Antigravity shim
activate(orcaShim)

// Override repo.resolve so focused repo accurately tracks the calling conversation's workspace
// via MCP _meta["antigravity.google/conversation_id"], live hooks, and read-only conversation DB.
panelHandlers.set('repo.resolve', async (input = {}, extra) => {
  return resolveFocusForExtra(extra, { clearExplicit: Boolean(input?.unpin) })
})

// Override file.open to return a file:// URI for Antigravity's native toggle-aux-pane
panelHandlers.set('file.open', async ({ repo, file } = {}) => {
  if (!repo || !file) throw new Error('缺少仓库或文件路径')
  if (String(repo).startsWith('ssh://')) {
    throw new Error('暂不支持在侧边栏直接打开 SSH 远程服务器上的文件')
  }
  const top = (await execGit(repo, ['rev-parse', '--show-toplevel'])) || path.resolve(repo)
  const target = path.resolve(top, file)
  const rel = path.relative(top, target)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('文件路径超出仓库范围')
  }
  if (!fs.existsSync(target)) {
    throw new Error('该文件不在当前工作区中（可能已被删除或位于其他分支）')
  }
  return { opened: true, fileUri: pathToFileURL(target).href }
})

// Override tab.open (no Git.control file needed in Antigravity)
panelHandlers.set('tab.open', async ({ repo } = {}) => {
  if (repo) await rememberRepo(repo)
  return { opened: true }
})

// Override repo.ignoreGraphFiles: Antigravity never writes *.gitgraph / Git.control marker files
panelHandlers.set('repo.ignoreGraphFiles', async () => ({ ok: true }))

// Override ai.resolve: Antigravity MCP Apps have no terminal.create API; guide user to per-file AI resolve or chat
panelHandlers.set('ai.resolve', async () => {
  throw new Error('Antigravity 暂不支持从面板自动新建终端执行整库 AI 冲突解决。请点击单个冲突文件的「AI 解决」，或直接在 Antigravity 对话中让我帮你解决当前冲突。')
})

const origRepoCheck = panelHandlers.get('repo.check')
if (origRepoCheck) {
  panelHandlers.set('repo.check', async (input) => {
    const res = await origRepoCheck(input)
    if (res?.ok && res.toplevel) await rememberRepo(res.toplevel)
    return res
  })
}

const origGitHandler = panelHandlers.get('git')
if (origGitHandler) {
  panelHandlers.set('git', async (input) => {
    const out = await origGitHandler(input)
    if (input?.repo && !String(input.repo).startsWith('ssh://')) {
      rememberRepo(input.repo).catch(() => {})
    }
    return out
  })
}

// ---------- Register MCP App UI Resource ----------
let cachedHtml = { path: null, mtimeMs: 0, text: '' }
const localeCache = new Map()
function loadLocaleDict(lang) {
  if (!lang || lang === 'en' || !['zh-CN', 'ja'].includes(lang)) return {}
  const locPath = path.join(PLUGIN_ROOT, 'panel', 'locales', `${lang}.json`)
  let mtimeMs = 0
  try {
    mtimeMs = fs.statSync(locPath).mtimeMs
  } catch {
    return {}
  }
  const hit = localeCache.get(lang)
  if (hit && hit.mtimeMs === mtimeMs) return hit.dict
  try {
    const raw = JSON.parse(fs.readFileSync(locPath, 'utf8'))
    const dict = Object.fromEntries(Object.entries(raw).filter(([, v]) => typeof v === 'string' && v))
    localeCache.set(lang, { mtimeMs, dict })
    return dict
  } catch {
    return {}
  }
}
panelHandlers.set('ui.locale', async ({ lang } = {}) => loadLocaleDict(lang))

function readPanelHtmlCached() {
  const htmlPath = process.env.GIT_CONTROL_HTML || path.join(PLUGIN_ROOT, 'panel', 'graph.html')
  let mtimeMs = 0
  try {
    mtimeMs = fs.statSync(htmlPath).mtimeMs
  } catch {}
  if (cachedHtml.path !== htmlPath || cachedHtml.mtimeMs !== mtimeMs || !cachedHtml.text) {
    cachedHtml = { path: htmlPath, mtimeMs, text: fs.readFileSync(htmlPath, 'utf8') }
  }
  return cachedHtml.text
}

registerAppResource(
  server,
  'Git 管理',
  APP_URI,
  {
    description: 'Antigravity Git 管理可视化界面（提交图谱、提交暂存、MR/PR、CI 流水线、多仓库总览与 SSH 远程管理）',
    mimeType: RESOURCE_MIME_TYPE,
    _meta: {
      ui: {
        prefersBorder: false
      }
    }
  },
  async () => {
    const savedLang = ['zh-CN', 'en', 'ja'].includes(storageData['ui.lang']) ? storageData['ui.lang'] : 'zh-CN'
    const activeDict = savedLang === 'en' ? {} : { [savedLang]: loadLocaleDict(savedLang) }
    const initScript = `window.__AGY_INITIAL_LANG__=${JSON.stringify(savedLang)};window.__AGY_LOCALES__=${JSON.stringify(activeDict).replace(/<\/script/gi, '<\\/script')};`
    const html = readPanelHtmlCached().replace('/*@initial_lang*/', () => initScript)
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: html,
          _meta: {
            ui: {
              prefersBorder: false
            }
          }
        }
      ]
    }
  }
)

const warmSnapshots = new Map() // repoPath -> { at, status, refs, commits }
const prewarmInFlight = new Set()

function updateWarmSnapshot(repoPath, patch) {
  if (!repoPath || String(repoPath).startsWith('ssh://')) return
  const key = path.resolve(repoPath)
  const prev = warmSnapshots.get(key) || { at: 0, status: null, refs: null, commits: null }
  warmSnapshots.set(key, { ...prev, ...patch, at: Date.now() })
}

function prewarmRepoAsync(repoPath) {
  if (!repoPath || String(repoPath).startsWith('ssh://')) return
  const key = path.resolve(repoPath)
  if (prewarmInFlight.has(key)) return
  const gitFn = panelHandlers.get('git')
  if (!gitFn) return
  prewarmInFlight.add(key)
  Promise.all([
    gitFn({ repo: key, op: 'status', args: {} }).catch(() => null),
    gitFn({ repo: key, op: 'refs', args: {} }).catch(() => null),
    gitFn({ repo: key, op: 'log', args: { all: true, limit: 60, skip: 0 } }).catch(() => null)
  ])
    .then(([status, refs, commits]) => {
      if (status) {
        updateWarmSnapshot(key, {
          status,
          refs,
          commits: Array.isArray(commits) ? commits : []
        })
      }
    })
    .catch(() => {})
    .finally(() => prewarmInFlight.delete(key))
}

async function resolveTargetFast(extra) {
  const { convId, rootConvId } = getConversationContextFromExtra(extra)
  const convKey = convId || '__global__'
  const exp = explicitRepoByConv.get(convKey)
  if (exp?.repo && fs.existsSync(exp.repo)) {
    return { repo: exp.repo, conversationId: convId, focusSeq: exp.at }
  }
  if (convId) {
    const hookConv = readHookConversationData(convId)
    if (hookConv.paths.length) {
      return { repo: hookConv.paths[0], conversationId: convId, focusSeq: hookConv.at || Date.now() }
    }
    const dbConv = await lookupConversationInDb(convId, rootConvId)
    if (dbConv.paths.length) {
      return { repo: dbConv.paths[0], conversationId: convId, focusSeq: dbConv.at || Date.now() }
    }
  }
  const hookActive = readHookActiveData()
  if (hookActive.paths.length) {
    return { repo: hookActive.paths[0], conversationId: hookActive.conversationId || convId, focusSeq: hookActive.at || Date.now() }
  }
  const dbLatest = await lookupLatestUiConversationInDb()
  if (dbLatest?.paths?.length) {
    return { repo: dbLatest.paths[0], conversationId: dbLatest.conversationId || convId, focusSeq: dbLatest.at || Date.now() }
  }
  const fallback = activeRepo || (Array.isArray(storageData.recentRepos) ? storageData.recentRepos[0] : null) || null
  return { repo: fallback, conversationId: convId, focusSeq: Date.now() }
}

// Keep warmSnapshots automatically fresh whenever normal panel git RPCs run
const origGitForWarm = panelHandlers.get('git')
if (origGitForWarm) {
  panelHandlers.set('git', async (input, extra) => {
    const out = await origGitForWarm(input, extra)
    if (input?.repo && !String(input.repo).startsWith('ssh://') && out) {
      if (input.op === 'status') updateWarmSnapshot(input.repo, { status: out })
      else if (input.op === 'refs') updateWarmSnapshot(input.repo, { refs: out })
      else if (input.op === 'log' && !input.args?.search && !input.args?.file && !(input.args?.skip > 0) && Array.isArray(out)) {
        updateWarmSnapshot(input.repo, { commits: out.slice(0, 60) })
      }
    }
    return out
  })
}

// Background pre-warm of the most likely active workspace on server startup (non-blocking)
setTimeout(() => {
  resolveTargetFast({})
    .then((r) => r?.repo && prewarmRepoAsync(r.repo))
    .catch(() => {})
}, 80)

// ---------- Normalize tab aliases & precision focus for open_git_control ----------
const MCP_TAB_ALIASES = {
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
}

async function resolveMcpRepo(repoArg, extra) {
  if (repoArg && fs.existsSync(repoArg)) return path.resolve(repoArg)
  const fast = await resolveTargetFast(extra)
  return fast?.repo || null
}

function truncateLines(text, maxLines = 300) {
  const limit = Math.max(20, Math.min(1200, Number(maxLines) || 300))
  const lines = String(text || '').split('\n')
  if (lines.length <= limit) return { text: lines.join('\n'), totalLines: lines.length, truncated: false }
  return {
    text: lines.slice(0, limit).join('\n') + `\n… (truncated ${lines.length - limit} lines)`,
    totalLines: lines.length,
    truncated: true
  }
}

// ---------- Register Entrypoint Tool: open_git_control ----------
registerAppTool(
  server,
  'open_git_control',
  {
    title: 'Git 管理',
    description:
      '打开或精准定位 Git 管理可视化面板：默认进入工作区（变更与提交）模式，支持切换历史与协作模式（提交图谱、MR/PR、CI 流水线、储藏、工作树、引用日志、多仓库总览），并可直接聚焦到指定文件 Diff、提交、冲突、MR 或流水线。',
    inputSchema: {
      repo: z.string().optional().describe('可选：要打开的本地 Git 仓库绝对路径；留空则自动打开当前工作区仓库'),
      mode: z.enum(['workspace', 'history']).optional().describe('可选：工作模式（workspace=工作区变更与提交，history=历史与协作）'),
      tab: z
        .enum(['changes', 'commit', 'workspace', 'history', 'graph', 'reviews', 'mr', 'pipelines', 'ci', 'stash', 'stashes', 'worktrees', 'branches', 'reflog', 'settings', 'overview', 'repos'])
        .optional()
        .describe('可选：初始打开的视图标签页（支持别名如 changes/commit、history/graph、reviews/mr、pipelines/ci、stash/stashes、overview/repos）'),
      file: z.string().optional().describe('可选：精准聚焦并打开指定相对路径文件的 Diff（自动切入工作区视图）'),
      commit: z.string().optional().describe('可选：精准聚焦并打开指定提交 SHA 的详情检视器（自动切入提交图谱）'),
      mr: z.string().optional().describe('可选：精准聚焦并打开指定 MR/PR 编号的审阅抽屉'),
      pipeline: z.string().optional().describe('可选：精准聚焦并打开 CI 流水线检视器'),
      conflict: z.boolean().optional().describe('可选：设为 true 时直接打开合并/变基冲突解决中心')
    },
    _meta: {
      ui: {
        resourceUri: APP_URI
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Git 管理' },
          { type: 'global', title: 'Git 管理' }
        ]
      }
    }
  },
  async ({ repo, mode, tab, file, commit, mr, pipeline, conflict } = {}, extra) => {
    const { convId } = getConversationContextFromExtra(extra)
    const convKey = convId || '__global__'
    let targetRepo = null
    let focusSeq = Date.now()
    let resolvedConvId = convId
    if (repo && fs.existsSync(repo)) {
      targetRepo = path.resolve(repo)
      explicitRepoByConv.set(convKey, { repo: targetRepo, at: focusSeq })
      if (!convId) writeHookActiveWorkspace(targetRepo, null)
      rememberRepo(targetRepo).catch(() => {})
    } else {
      explicitRepoByConv.delete(convKey)
      // Return in < 5ms so Antigravity opens the UI frame immediately without waiting on disk/git scans
      const fast = await resolveTargetFast(extra)
      targetRepo = fast.repo
      focusSeq = fast.focusSeq
      resolvedConvId = fast.conversationId
    }
    const lang = ['zh-CN', 'en', 'ja'].includes(storageData['ui.lang']) ? storageData['ui.lang'] : 'zh-CN'
    const label = targetRepo ? path.basename(targetRepo) : '未检测到仓库'
    const normalizedTab = tab ? MCP_TAB_ALIASES[String(tab).toLowerCase()] || null : null
    const focus =
      file || commit || mr || pipeline || conflict
        ? {
            file: file || undefined,
            commit: commit || undefined,
            mr: mr || undefined,
            pipeline: pipeline || undefined,
            conflict: conflict ? true : undefined
          }
        : null

    // If we already have a fresh warm snapshot (< 30s) in memory, include it with 0ms wait;
    // otherwise trigger background prewarm so the panel's immediate RPC hits warm cache.
    let bootstrap = null
    if (targetRepo) {
      const warm = warmSnapshots.get(path.resolve(targetRepo))
      if (warm && warm.status && Date.now() - warm.at < 30_000) {
        let commits = Array.isArray(warm.commits) ? warm.commits : []
        if (commits.length > 40 && JSON.stringify(commits).length > 120_000) commits = commits.slice(0, 40)
        bootstrap = {
          repo: path.resolve(targetRepo),
          status: warm.status,
          refs: warm.refs,
          commits,
          focusSeq,
          conversationId: resolvedConvId
        }
      }
      prewarmRepoAsync(targetRepo)
    }

    const focusDesc = focus?.file
      ? `，定位文件：${focus.file}`
      : focus?.commit
        ? `，定位提交：${focus.commit.slice(0, 7)}`
        : focus?.mr
          ? `，定位 MR/PR：${focus.mr}`
          : focus?.conflict
            ? '，打开冲突中心'
            : focus?.pipeline
              ? `，定位流水线：${focus.pipeline}`
              : ''

    return {
      content: [
        {
          type: 'text',
          text: `已打开 Git 管理面板（仓库：${label}${normalizedTab ? `，视图：${normalizedTab}` : mode ? `，模式：${mode}` : ''}${focusDesc}）。`
        }
      ],
      structuredContent: {
        repo: targetRepo,
        explicitRepo: Boolean(repo),
        surface: convId ? 'aux_pane' : 'global',
        conversationId: resolvedConvId || null,
        focusSeq,
        mode: mode || null,
        tab: normalizedTab || null,
        focus,
        lang,
        bootstrap
      }
    }
  }
)

// ---------- Register Read-Only Structured MCP Tools for AI Agents ----------
server.registerTool(
  'git_control_status',
  {
    title: 'Git 仓库结构化状态',
    description: '只读获取指定仓库（或当前活动工作区）的结构化 Git 状态：分支、上游、领先/落后、合并/变基/冲突状态、分类变更文件列表及最近 5 条提交。',
    inputSchema: {
      repo: z.string().optional().describe('可选：本地 Git 仓库绝对路径；留空自动解析当前活动工作区')
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
  },
  async ({ repo } = {}, extra) => {
    const targetRepo = await resolveMcpRepo(repo, extra)
    if (!targetRepo) {
      return { isError: true, content: [{ type: 'text', text: '未检测到有效的本地 Git 仓库，请显式传入 repo 绝对路径。' }] }
    }
    const gitHandler = panelHandlers.get('git')
    const [st, commits] = await Promise.all([
      gitHandler({ repo: targetRepo, op: 'status', args: {} }, extra),
      gitHandler({ repo: targetRepo, op: 'log', args: { all: false, limit: 5, skip: 0 } }, extra).catch(() => [])
    ])
    const files = st?.files || []
    const staged = files.filter((f) => !f.conflict && !f.untracked && f.x !== '.').map((f) => ({ path: f.path, status: f.x }))
    const unstaged = files.filter((f) => !f.conflict && !f.untracked && f.y !== '.').map((f) => ({ path: f.path, status: f.y }))
    const untracked = files.filter((f) => f.untracked).map((f) => f.path)
    const conflicts = files.filter((f) => f.conflict).map((f) => f.path)
    const summary = {
      repo: targetRepo,
      branch: st?.branch || null,
      head: st?.oid || null,
      upstream: st?.upstream || null,
      ahead: st?.ahead || 0,
      behind: st?.behind || 0,
      state: st?.state || null,
      stashCount: st?.stashCount || 0,
      clean: files.length === 0,
      counts: { total: files.length, staged: staged.length, unstaged: unstaged.length, untracked: untracked.length, conflicts: conflicts.length },
      staged: staged.slice(0, 60),
      unstaged: unstaged.slice(0, 60),
      untracked: untracked.slice(0, 60),
      conflicts,
      recentCommits: (Array.isArray(commits) ? commits : []).slice(0, 5).map((c) => ({
        hash: c.hash?.slice(0, 10),
        subject: c.subject,
        author: c.author,
        time: c.time
      }))
    }
    return {
      content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }],
      structuredContent: summary
    }
  }
)

server.registerTool(
  'git_control_diff',
  {
    title: 'Git 结构化 Diff 读取',
    description: '只读获取工作区、暂存区、单个文件或指定提交的截断安全 Diff 内容（默认上限 300 行），供 AI Agent 精确审阅代码变更。',
    inputSchema: {
      repo: z.string().optional().describe('可选：本地 Git 仓库绝对路径；留空自动解析当前活动工作区'),
      file: z.string().optional().describe('可选：相对于仓库根目录的文件路径；留空返回整体 Diff'),
      staged: z.boolean().optional().describe('可选：设为 true 读取暂存区 (--cached) Diff'),
      commit: z.string().optional().describe('可选：读取指定提交 SHA 的变更 Diff'),
      maxLines: z.number().int().min(20).max(1200).optional().describe('可选：最大返回行数，默认 300')
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
  },
  async ({ repo, file, staged = false, commit, maxLines = 300 } = {}, extra) => {
    const targetRepo = await resolveMcpRepo(repo, extra)
    if (!targetRepo) {
      return { isError: true, content: [{ type: 'text', text: '未检测到有效的本地 Git 仓库，请显式传入 repo 绝对路径。' }] }
    }
    let rawDiff = ''
    if (commit) {
      const args = ['show', '--no-color', '--format=medium', String(commit)]
      if (file) args.push('--', String(file))
      rawDiff = (await execGit(targetRepo, args)) || ''
    } else if (file) {
      const gitHandler = panelHandlers.get('git')
      const st = await gitHandler({ repo: targetRepo, op: 'status', args: {} }, extra).catch(() => null)
      const match = (st?.files || []).find((f) => f.path === file)
      rawDiff = (await gitHandler({ repo: targetRepo, op: 'diff', args: { file, staged: Boolean(staged), untracked: Boolean(match?.untracked && !staged) } }, extra)) || ''
    } else {
      const args = ['diff', '--no-color']
      if (staged) args.push('--cached')
      rawDiff = (await execGit(targetRepo, args)) || ''
    }
    const { text, totalLines, truncated } = truncateLines(rawDiff, maxLines)
    const payload = { repo: targetRepo, file: file || null, staged: Boolean(staged), commit: commit || null, totalLines, truncated, diff: text }
    return {
      content: [{ type: 'text', text: text || '(empty diff)' }],
      structuredContent: payload
    }
  }
)

server.registerTool(
  'git_control_reviews',
  {
    title: 'Git MR / PR 审阅列表',
    description: '只读获取当前仓库在 GitHub / GitLab / Bitbucket 上的开放 MR / PR 列表摘要（含作者、源/目标分支、CI 状态、审批状态与链接）。',
    inputSchema: {
      repo: z.string().optional().describe('可选：本地 Git 仓库绝对路径；留空自动解析当前活动工作区'),
      filter: z.enum(['all', 'open', 'todo', 'mine']).optional().describe('可选：筛选范围，默认 open')
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
  },
  async ({ repo, filter = 'open' } = {}, extra) => {
    const targetRepo = await resolveMcpRepo(repo, extra)
    if (!targetRepo) {
      return { isError: true, content: [{ type: 'text', text: '未检测到有效的本地 Git 仓库，请显式传入 repo 绝对路径。' }] }
    }
    const listFn = panelHandlers.get('reviews.list')
    const data = await listFn({ repo: targetRepo, fresh: false, currentRepoOnly: true }, extra)
    let items = Array.isArray(data?.items) ? data.items : []
    if (filter === 'open') items = items.filter((it) => it.state === 'open')
    else if (filter === 'todo') items = items.filter((it) => it.state === 'open' && (it.roles || []).includes('reviewer'))
    else if (filter === 'mine') items = items.filter((it) => (it.roles || []).includes('author'))
    const compact = items.slice(0, 30).map((it) => ({
      ref: it.iid != null ? `!${it.iid}` : it.number != null ? `#${it.number}` : String(it.id || ''),
      title: it.title,
      state: it.state,
      draft: Boolean(it.draft),
      author: it.author,
      source: it.source,
      target: it.target,
      ci: it.ci || null,
      roles: it.roles || [],
      url: it.url || null
    }))
    const payload = { repo: targetRepo, filter, total: items.length, items: compact }
    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload
    }
  }
)

server.registerTool(
  'git_control_pipelines',
  {
    title: 'Git CI 流水线与失败日志',
    description: '只读获取当前仓库最近的 CI 流水线状态；传入 pipelineId 时可进一步拉取各 Job 状态及失败 Job 的末尾错误日志。',
    inputSchema: {
      repo: z.string().optional().describe('可选：本地 Git 仓库绝对路径；留空自动解析当前活动工作区'),
      pipelineId: z.string().optional().describe('可选：指定流水线 ID 以查询其 Job 详情'),
      includeFailedLogTail: z.boolean().optional().describe('可选：设为 true 且传入 pipelineId 时，附带首个失败 Job 的末尾日志（最多 120 行）')
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
  },
  async ({ repo, pipelineId, includeFailedLogTail = false } = {}, extra) => {
    const targetRepo = await resolveMcpRepo(repo, extra)
    if (!targetRepo) {
      return { isError: true, content: [{ type: 'text', text: '未检测到有效的本地 Git 仓库，请显式传入 repo 绝对路径。' }] }
    }
    const gitHandler = panelHandlers.get('git')
    if (!pipelineId) {
      const data = await gitHandler({ repo: targetRepo, op: 'pipelines', args: {} }, extra)
      const list = (data?.pipelines || []).slice(0, 15).map((p) => ({
        id: String(p.id),
        name: p.name,
        state: p.state,
        ref: p.ref,
        sha: p.sha?.slice(0, 10),
        author: p.author,
        at: p.at,
        url: p.url || null
      }))
      const payload = { repo: targetRepo, host: data?.host || null, total: list.length, pipelines: list }
      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload
      }
    }
    const jobsRes = await gitHandler({ repo: targetRepo, op: 'pipelineJobs', args: { id: pipelineId } }, extra)
    const jobs = (jobsRes?.jobs || []).map((j) => ({
      id: String(j.id),
      name: j.name,
      stage: j.stage,
      state: j.state,
      duration: j.duration,
      url: j.url || null
    }))
    let failedLogTail = null
    if (includeFailedLogTail) {
      const failedJob = jobs.find((j) => j.state === 'failed')
      if (failedJob) {
        const logRes = await gitHandler({ repo: targetRepo, op: 'jobLog', args: { id: failedJob.id } }, extra).catch(() => null)
        if (logRes?.log) {
          const allLines = String(logRes.log).split('\n')
          failedLogTail = {
            jobId: failedJob.id,
            jobName: failedJob.name,
            totalLines: allLines.length,
            tail: allLines.slice(-120).join('\n')
          }
        }
      }
    }
    const payload = { repo: targetRepo, pipelineId: String(pipelineId), jobs, failedLogTail }
    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload
    }
  }
)

// ---------- Register App-Only RPC Tool: git_control_rpc ----------
registerAppTool(
  server,
  'git_control_rpc',
  {
    title: 'Git 管理内部 RPC',
    description: '仅供 Git 管理前端面板调用的内部 RPC 通道',
    inputSchema: {
      name: z.string().describe('RPC 方法名'),
      input: z.any().optional().describe('RPC 参数对象')
    },
    _meta: {
      ui: {
        visibility: ['app']
      }
    }
  },
  async ({ name, input } = {}, extra) => {
    const fn = panelHandlers.get(name)
    if (!fn) {
      return {
        isError: true,
        content: [{ type: 'text', text: `未知的 RPC 方法: ${name}` }],
        structuredContent: { ok: false, error: `未知的 RPC 方法: ${name}`, code: 'method_not_found' }
      }
    }
    try {
      const data = await fn(input ?? {}, extra)
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: { ok: true, data: data === undefined ? null : data }
      }
    } catch (err) {
      const message = err?.message || String(err)
      return {
        isError: true,
        content: [{ type: 'text', text: message }],
        structuredContent: { ok: false, error: message, code: err?.code || 'rpc_error' }
      }
    }
  }
)

const transport = new StdioServerTransport()
await server.connect(transport)
console.error('[git-control] MCP App server started. Data dir:', DATA_DIR)

// Watch panel/graph.html for rebuilds and notify Antigravity Host so global/sidebar views stay in sync
try {
  const htmlPath = process.env.GIT_CONTROL_HTML || path.join(PLUGIN_ROOT, 'panel', 'graph.html')
  let watchTimer = 0
  let lastNotifiedMtime = 0
  try {
    lastNotifiedMtime = fs.statSync(htmlPath).mtimeMs
  } catch {}
  fs.watch(path.dirname(htmlPath), (_, filename) => {
    if (filename && filename !== path.basename(htmlPath)) return
    clearTimeout(watchTimer)
    watchTimer = setTimeout(() => {
      try {
        const m = fs.statSync(htmlPath).mtimeMs
        if (m && m !== lastNotifiedMtime) {
          lastNotifiedMtime = m
          cachedHtml = { path: null, mtimeMs: 0, text: '' }
          server.server?.sendResourceUpdated?.({ uri: APP_URI }).catch?.(() => {})
        }
      } catch {}
    }, 150)
  }).unref?.()
} catch {}
