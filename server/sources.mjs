// External workspace data sources: Hook JSON snapshots + read-only Antigravity SQLite DB
// (conversation_summaries.db with 150ms busy timeout and bounded LRU caching).
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BoundedCache,
  CONV_DB_CACHE_TTL_MS,
  KNOWN_DB_CACHE_TTL_MS,
  LATEST_DB_CACHE_TTL_MS,
  MAX_CONV_CACHE,
  SQLITE_READ_TIMEOUT_MS,
  readJsonFile,
  writeJsonFile
} from './config.mjs'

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

export function parseTimestamp(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val
  if (typeof val !== 'string' || !val.trim()) return 0
  const normalized = val.trim().replace(' ', 'T')
  const ms = Date.parse(normalized)
  return Number.isFinite(ms) ? ms : 0
}

export function createWorkspaceSources({ dataDir, convDbFile, filterEphemeral }) {
  const activeWsFile = path.join(dataDir, 'active-workspace.json')
  const convWsFile = path.join(dataDir, 'conversation-workspaces.json')
  const knownWsFile = path.join(dataDir, 'known-workspaces.json')

  let dbLatestCache = null
  let dbKnownCache = null
  const dbConvCache = new BoundedCache(MAX_CONV_CACHE, CONV_DB_CACHE_TTL_MS)

  function parseWorkspaceUris(raw) {
    let list = []
    if (Array.isArray(raw)) list = raw
    else if (typeof raw === 'string' && raw.trim()) {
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
      if (filterEphemeral(resolved) || !fs.existsSync(resolved)) continue
      if (!out.includes(resolved)) out.push(resolved)
    }
    return out
  }

  function extractExistingPaths(entry) {
    const paths = []
    if (!entry || typeof entry !== 'object') return paths
    if (Array.isArray(entry.workspacePaths)) {
      for (const p of entry.workspacePaths) {
        if (typeof p === 'string' && fs.existsSync(p)) {
          const r = path.resolve(p)
          if (!filterEphemeral(r) && !paths.includes(r)) paths.push(r)
        }
      }
    }
    if (typeof entry.cwd === 'string' && fs.existsSync(entry.cwd)) {
      const c = path.resolve(entry.cwd)
      if (!filterEphemeral(c) && !paths.includes(c)) paths.push(c)
    }
    return paths
  }

  function readHookActiveData() {
    const data = readJsonFile(activeWsFile, null)
    if (!data || typeof data !== 'object') return { at: 0, conversationId: null, paths: [] }
    return {
      at: Number(data.at) || 0,
      conversationId: typeof data.conversationId === 'string' ? data.conversationId : null,
      paths: extractExistingPaths(data)
    }
  }

  function readHookConversationData(convId) {
    if (!convId) return { at: 0, paths: [] }
    const map = readJsonFile(convWsFile, null)
    const entry = map && typeof map === 'object' ? map[convId] : null
    if (!entry || typeof entry !== 'object') return { at: 0, paths: [] }
    return { at: Number(entry.at) || 0, paths: extractExistingPaths(entry) }
  }

  function writeHookActiveWorkspace(repoPath, convId = null) {
    if (!repoPath || typeof repoPath !== 'string' || repoPath.startsWith('ssh://')) return
    const resolved = path.resolve(repoPath)
    if (!fs.existsSync(resolved) || filterEphemeral(resolved)) return
    try {
      writeJsonFile(activeWsFile, {
        at: Date.now(),
        conversationId: convId,
        cwd: resolved,
        workspacePaths: [resolved]
      })
    } catch {}
  }

  function readHookKnownWorkspaces() {
    const list = readJsonFile(knownWsFile, [])
    if (!Array.isArray(list)) return []
    return list
      .filter((p) => typeof p === 'string' && fs.existsSync(p))
      .map((p) => path.resolve(p))
      .filter((p) => !filterEphemeral(p))
  }

  async function withReadOnlyDb(fn, fallback) {
    if (!convDbFile || !fs.existsSync(convDbFile)) return fallback
    const DatabaseSync = await getDatabaseSync()
    if (!DatabaseSync) return fallback
    let db = null
    try {
      db = new DatabaseSync(convDbFile, { readOnly: true, timeout: SQLITE_READ_TIMEOUT_MS })
      return fn(db)
    } catch {
      return fallback
    } finally {
      try {
        db?.close()
      } catch {}
    }
  }

  async function lookupConversationInDb(convId, rootConvId = null) {
    if (!convId) return { at: 0, paths: [] }
    const cached = dbConvCache.get(convId)
    if (cached !== undefined) return cached
    return withReadOnlyDb(
      (db) => {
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
        const data = { at, paths, projectId: row?.project_id || null, source: row?.source || null }
        dbConvCache.set(convId, data)
        return data
      },
      { at: 0, paths: [] }
    )
  }

  async function lookupLatestUiConversationInDb() {
    if (dbLatestCache && Date.now() - dbLatestCache.fetchedAt < LATEST_DB_CACHE_TTL_MS) return dbLatestCache.data
    return withReadOnlyDb((db) => {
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
    }, null)
  }

  async function listRecentDbWorkspaces() {
    if (dbKnownCache && Date.now() - dbKnownCache.fetchedAt < KNOWN_DB_CACHE_TTL_MS) return dbKnownCache.paths
    return withReadOnlyDb((db) => {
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
    }, [])
  }

  return {
    readHookActiveData,
    readHookConversationData,
    writeHookActiveWorkspace,
    readHookKnownWorkspaces,
    lookupConversationInDb,
    lookupLatestUiConversationInDb,
    listRecentDbWorkspaces,
    getDbConvCacheSize: () => dbConvCache.size
  }
}
