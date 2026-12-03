#!/usr/bin/env node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Always emit valid empty JSON object on stdout so the agent loop is never disturbed
function finish() {
  process.stdout.write('{}\n')
}

function isEphemeralOrPluginDir(dir) {
  if (!dir || typeof dir !== 'string') return true
  let resolved
  try {
    resolved = path.resolve(dir)
  } catch {
    return true
  }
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
  if (process.env.PLUGIN_ROOT) {
    const rel = path.relative(path.resolve(process.env.PLUGIN_ROOT), resolved)
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) return true
  }
  return false
}

function atomicWriteJson(file, data) {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tmp, file)
}

try {
  // Never let internal agy -p calls from git-control overwrite user workspace state
  if (process.env.GIT_CONTROL_INTERNAL_AI === '1') {
    finish()
    process.exit(0)
  }

  const raw = fs.readFileSync(0, 'utf8').trim()
  if (!raw) {
    finish()
    process.exit(0)
  }
  const payload = JSON.parse(raw)
  const dataDir = process.env.PLUGIN_DATA || path.join(process.env.PLUGIN_ROOT || process.cwd(), '.data')
  fs.mkdirSync(dataDir, { recursive: true })

  const paths = []
  if (Array.isArray(payload.workspacePaths)) {
    for (const p of payload.workspacePaths) {
      if (typeof p === 'string' && p.trim()) {
        const resolved = path.resolve(p.trim())
        if (!isEphemeralOrPluginDir(resolved) && !paths.includes(resolved)) paths.push(resolved)
      }
    }
  }
  if (typeof payload.cwd === 'string' && payload.cwd.trim()) {
    const c = path.resolve(payload.cwd.trim())
    if (!isEphemeralOrPluginDir(c) && !paths.includes(c)) paths.push(c)
  }

  if (paths.length > 0) {
    const now = Date.now()
    const convId = typeof payload.conversationId === 'string' && payload.conversationId.trim() ? payload.conversationId.trim() : null

    // 1. Update global latest active workspace (for global view / fallback)
    const outFile = path.join(dataDir, 'active-workspace.json')
    atomicWriteJson(outFile, {
      at: now,
      conversationId: convId,
      cwd: paths[0],
      workspacePaths: paths
    })

    // 2. Update per-conversation workspace map so parallel conversations never clobber each other
    if (convId) {
      const convMapFile = path.join(dataDir, 'conversation-workspaces.json')
      let convMap = {}
      try {
        const prev = JSON.parse(fs.readFileSync(convMapFile, 'utf8'))
        if (prev && typeof prev === 'object' && !Array.isArray(prev)) convMap = prev
      } catch {}
      convMap[convId] = { at: now, cwd: paths[0], workspacePaths: paths }
      // Keep the 120 most recently active conversations
      const entries = Object.entries(convMap)
        .filter(([, v]) => v && typeof v === 'object' && Array.isArray(v.workspacePaths))
        .sort((a, b) => (Number(b[1].at) || 0) - (Number(a[1].at) || 0))
        .slice(0, 120)
      atomicWriteJson(convMapFile, Object.fromEntries(entries))
    }

    // 3. Accumulate every seen real workspace path into known-workspaces.json
    const knownFile = path.join(dataDir, 'known-workspaces.json')
    let known = []
    try {
      const prev = JSON.parse(fs.readFileSync(knownFile, 'utf8'))
      if (Array.isArray(prev)) known = prev.filter((p) => typeof p === 'string' && !isEphemeralOrPluginDir(p))
    } catch {}
    const merged = [...paths, ...known.filter((p) => !paths.includes(p))].slice(0, 60)
    atomicWriteJson(knownFile, merged)
  }
} catch {
  // Never fail a hook
}

finish()
