// Workspace discovery (9-layer priority waterfall), zero-spawn `.git/HEAD` inspection,
// and conversation-aware focus resolution.
import { execFile, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  BoundedCache,
  GIT_INSPECT_TIMEOUT_MS,
  MAX_CONCURRENT_INSPECTS,
  MAX_EXPLICIT_CONVS,
  MAX_RECENT_REPOS,
  MAX_REPO_INFO_CACHE,
  NATIVE_SCAN_TIMEOUT_MS,
  PLUGIN_ROOT,
  REPO_INFO_CACHE_TTL_MS,
  isEphemeralOrPluginDir,
  isInsidePluginRoot,
  resolveNativeBin
} from './config.mjs'
import { createWorkspaceSources } from './sources.mjs'

export function hasDotGit(dir) {
  try {
    return fs.existsSync(path.join(dir, '.git'))
  } catch {
    return false
  }
}

export function execGit(dir, args) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd: dir, timeout: GIT_INSPECT_TIMEOUT_MS, windowsHide: true }, (err, stdout) => {
      if (err) return resolve(null)
      const out = String(stdout || '').trim()
      resolve(out || null)
    })
  })
}

/**
 * Read branch directly from `.git/HEAD` (supports both standard `.git/` directories and
 * linked worktree `.git` gitdir pointers) with zero subprocess overhead.
 */
export function readGitHeadDirect(repoDir) {
  try {
    const dotGit = path.join(repoDir, '.git')
    const stat = fs.statSync(dotGit)
    let gitDir = dotGit
    if (stat.isFile()) {
      const line = fs.readFileSync(dotGit, 'utf8').split(/\r?\n/)[0]?.trim() || ''
      if (!line.startsWith('gitdir:')) return null
      const rawRef = line.slice('gitdir:'.length).trim()
      gitDir = path.isAbsolute(rawRef) ? rawRef : path.resolve(repoDir, rawRef)
    } else if (!stat.isDirectory()) {
      return null
    }
    const headRaw = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim()
    let branch = 'HEAD'
    if (headRaw.startsWith('ref:')) {
      const ref = headRaw.slice('ref:'.length).trim()
      branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref || 'HEAD'
    }
    return { branch, mtime: stat.mtimeMs }
  } catch {
    return null
  }
}

export function getConversationContextFromExtra(extra) {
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

/**
 * Create an isolated discovery engine bound to the provided data directory, SQLite path,
 * and host callbacks. Dependency injection makes every waterfall layer deterministically testable.
 */
export function createDiscovery({
  dataDir,
  convDbFile,
  pluginRoot = PLUGIN_ROOT,
  nativeBin = resolveNativeBin(pluginRoot),
  getStorageData,
  saveStorage,
  getSettingsData,
  getClientRoots = async () => [],
  getRootsFetchedAt = () => 0,
  agyDocsDir = path.join(os.homedir(), 'Documents', 'antigravity'),
  filterEphemeral = (dir) => isEphemeralOrPluginDir(dir, pluginRoot),
  perf = null
}) {
  const sources = createWorkspaceSources({ dataDir, convDbFile, filterEphemeral })
  let activeRepo = null
  let lastVisibleAuxFocus = null

  const repoInfoCache = new BoundedCache(MAX_REPO_INFO_CACHE, REPO_INFO_CACHE_TTL_MS)
  const explicitRepoByConv = new BoundedCache(MAX_EXPLICIT_CONVS, 0)

  async function inspectGitRepo(dir) {
    if (!dir || typeof dir !== 'string' || !fs.existsSync(dir)) return null
    const resolved = path.resolve(dir)
    const cached = repoInfoCache.get(resolved)
    if (cached !== undefined) return cached

    // Zero-spawn fast path when `.git` lives directly in `resolved` (repo root or linked worktree)
    const direct = readGitHeadDirect(resolved)
    if (direct) {
      const info = {
        path: resolved,
        name: path.basename(resolved),
        repoName: path.basename(resolved),
        branch: direct.branch,
        mtime: direct.mtime
      }
      repoInfoCache.set(resolved, info)
      return info
    }

    // Subdirectory inside a Git repo: single combined rev-parse, falling back for unborn HEAD
    let top = null
    let branch = 'HEAD'
    const combined = await execGit(resolved, ['rev-parse', '--show-toplevel', '--abbrev-ref', 'HEAD'])
    if (combined) {
      const lines = combined.split(/\r?\n/)
      top = lines[0]?.trim() || null
      if (lines[1]?.trim()) branch = lines[1].trim()
    } else {
      top = await execGit(resolved, ['rev-parse', '--show-toplevel'])
      if (top) {
        const directTop = readGitHeadDirect(path.resolve(top))
        if (directTop) branch = directTop.branch
      }
    }
    if (!top) {
      repoInfoCache.set(resolved, null)
      return null
    }
    const resolvedTop = path.resolve(top)
    let mtime = 0
    try {
      const gitPath = path.join(resolvedTop, '.git')
      mtime = fs.statSync(fs.existsSync(gitPath) ? gitPath : resolvedTop).mtimeMs
    } catch {}
    const info = {
      path: resolvedTop,
      name: path.basename(resolvedTop),
      repoName: path.basename(resolvedTop),
      branch,
      mtime
    }
    repoInfoCache.set(resolved, info)
    return info
  }

  function scanDirForGitRepos(rootDir, maxDepth = 2) {
    if (!rootDir || !fs.existsSync(rootDir)) return []
    if (nativeBin && process.env.GITGO_DISABLE_NATIVE !== '1') {
      try {
        const out = execFileSync(nativeBin, ['scan-repos', `--max-depth=${maxDepth}`, '--meta', rootDir], {
          encoding: 'utf8',
          timeout: NATIVE_SCAN_TIMEOUT_MS,
          windowsHide: true
        })
        const items = JSON.parse(out)
        if (Array.isArray(items)) {
          const paths = []
          for (const it of items) {
            if (!it?.path) continue
            const resolved = path.resolve(it.path)
            paths.push(resolved)
            repoInfoCache.set(resolved, {
              path: resolved,
              name: it.name || path.basename(resolved),
              repoName: it.repoName || path.basename(resolved),
              branch: it.branch || 'HEAD',
              mtime: Number(it.mtime) || 0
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
        if (!ent.isDirectory() || ent.name.startsWith('.') || ent.name === 'node_modules') continue
        walk(path.join(dir, ent.name), depth + 1)
      }
    }
    walk(rootDir, 0)
    return found
  }

  function cleanRecentReposSync() {
    const storageData = getStorageData()
    if (!Array.isArray(storageData.recentRepos)) {
      storageData.recentRepos = []
      return
    }
    const before = storageData.recentRepos.length
    storageData.recentRepos = storageData.recentRepos.filter(
      (p) => typeof p === 'string' && !p.startsWith('ssh://') && !isInsidePluginRoot(p, pluginRoot) && fs.existsSync(p) && hasDotGit(p)
    )
    if (storageData.recentRepos.length !== before) saveStorage()
  }

  async function rememberRepo(repoPath) {
    if (!repoPath || typeof repoPath !== 'string' || repoPath.startsWith('ssh://')) return null
    if (isInsidePluginRoot(repoPath, pluginRoot) && !hasDotGit(repoPath)) return null
    const info = await inspectGitRepo(repoPath)
    if (!info) return null
    activeRepo = info.path
    const storageData = getStorageData()
    const list = Array.isArray(storageData.recentRepos) ? storageData.recentRepos : []
    storageData.recentRepos = [info.path, ...list.filter((p) => p !== info.path)].slice(0, MAX_RECENT_REPOS)
    saveStorage()
    return info.path
  }

  // ---------- Modularized discoverWorkspaces sub-stages ----------
  function expandRootsToCandidates(dirs, out) {
    for (const r of dirs) {
      if (!r || typeof r !== 'string' || !fs.existsSync(r)) continue
      if (hasDotGit(r)) out.push(r)
      else out.push(...scanDirForGitRepos(r, 2))
    }
  }

  function gatherPriorityCandidates(priorityPaths, out) {
    expandRootsToCandidates(priorityPaths, out)
  }

  async function gatherMcpRoots(out) {
    expandRootsToCandidates(await getClientRoots(false), out)
  }

  function gatherHookWorkspaces(out) {
    expandRootsToCandidates(sources.readHookActiveData().paths, out)
  }

  async function gatherDbWorkspaces(out) {
    expandRootsToCandidates(await sources.listRecentDbWorkspaces(), out)
  }

  function gatherConfiguredAndDefaultCandidates(out) {
    if (activeRepo && fs.existsSync(activeRepo)) out.push(activeRepo)
    expandRootsToCandidates(sources.readHookKnownWorkspaces(), out)

    const cwd = process.cwd()
    if (cwd && cwd !== '/' && cwd !== os.homedir() && !filterEphemeral(cwd) && fs.existsSync(cwd)) out.push(cwd)

    const storageData = getStorageData()
    if (Array.isArray(storageData.recentRepos)) {
      for (const r of storageData.recentRepos) {
        if (typeof r === 'string' && !filterEphemeral(r) && fs.existsSync(r)) out.push(r)
      }
    }

    const settingsData = getSettingsData()
    if (settingsData?.scanFolders) {
      const dirs = String(settingsData.scanFolders)
        .split(/[;\n]/)
        .map((s) => s.trim())
        .filter(Boolean)
      for (const d of dirs) out.push(...scanDirForGitRepos(d, 2))
    }

    if (agyDocsDir && fs.existsSync(agyDocsDir)) {
      const agyRepos = scanDirForGitRepos(agyDocsDir, 2)
      agyRepos.sort((a, b) => {
        try {
          return fs.statSync(path.join(b, '.git')).mtimeMs - fs.statSync(path.join(a, '.git')).mtimeMs
        } catch {
          return 0
        }
      })
      out.push(...agyRepos)
    }
  }

  async function deduplicateAndInspect(candidates) {
    const uniqueCandidates = []
    const preSeen = new Set()
    for (const dir of candidates) {
      const resolved = path.resolve(dir)
      if (filterEphemeral(resolved)) continue
      const preKey = resolved.toLowerCase()
      if (preSeen.has(preKey)) continue
      preSeen.add(preKey)
      uniqueCandidates.push(resolved)
    }

    const infos = new Array(uniqueCandidates.length)
    let nextIdx = 0
    await Promise.all(
      Array.from({ length: Math.min(MAX_CONCURRENT_INSPECTS, uniqueCandidates.length) }, async () => {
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

  async function discoverWorkspaces(priorityPaths = []) {
    const run = async () => {
      const candidates = []
      gatherPriorityCandidates(priorityPaths, candidates)
      await gatherMcpRoots(candidates)
      gatherHookWorkspaces(candidates)
      await gatherDbWorkspaces(candidates)
      gatherConfiguredAndDefaultCandidates(candidates)
      return deduplicateAndInspect(candidates)
    }
    return perf ? perf.measure('discoverWorkspaces', run) : run()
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
    const existing = paths.filter((r) => r && typeof r === 'string' && fs.existsSync(r))
    for (const r of existing) {
      const info = await inspectGitRepo(r)
      if (info) return info.path
    }
    for (const r of existing) {
      if (hasDirectChildGitRepo(r)) return path.resolve(r)
    }
    for (const r of existing) {
      const inner = scanDirForGitRepos(r, 2)
      if (inner.length) return inner[0]
    }
    for (const r of existing) {
      if (!filterEphemeral(r)) return path.resolve(r)
    }
    return null
  }

  async function resolveFocusForExtra(extra, { clearExplicit = false } = {}) {
    const run = async () => {
      const { convId, rootConvId } = getConversationContextFromExtra(extra)
      const convKey = convId || '__global__'
      if (clearExplicit) explicitRepoByConv.delete(convKey)

      const roots = await getClientRoots(true)
      let focused = null
      let focusSeq = 0
      let resolvedConvId = convId
      let focusSource = 'fallback'
      const priorityPaths = [...roots]

      if (roots.length) {
        focused = await resolveRepoFromPaths(roots)
        if (focused) {
          focusSeq = getRootsFetchedAt() || Date.now()
          focusSource = 'roots'
        }
      }

      if (!focused) {
        const exp = explicitRepoByConv.get(convKey)
        if (exp?.repo && fs.existsSync(exp.repo)) {
          focused = exp.repo
          focusSeq = exp.at
          focusSource = 'explicit'
          priorityPaths.push(exp.repo)
        }
      }

      if (!focused && convId) {
        const hookConv = sources.readHookConversationData(convId)
        const dbConv = await sources.lookupConversationInDb(convId, rootConvId)
        const chosenPaths =
          hookConv.paths.length && dbConv.paths.length
            ? hookConv.at >= dbConv.at
              ? [...hookConv.paths, ...dbConv.paths]
              : [...dbConv.paths, ...hookConv.paths]
            : hookConv.paths.length
              ? hookConv.paths
              : dbConv.paths
        const chosenAt = Math.max(hookConv.at, dbConv.at)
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

      if (!focused) {
        const hookActive = sources.readHookActiveData()
        const dbLatest = await sources.lookupLatestUiConversationInDb()
        const candidates = []
        if (hookActive.paths.length) candidates.push({ at: hookActive.at, conversationId: hookActive.conversationId, paths: hookActive.paths, source: 'hook' })
        if (dbLatest?.paths?.length) candidates.push({ at: dbLatest.at, conversationId: dbLatest.conversationId, paths: dbLatest.paths, source: 'db' })
        if (lastVisibleAuxFocus?.paths?.length) {
          candidates.push({ at: lastVisibleAuxFocus.at, conversationId: lastVisibleAuxFocus.conversationId, paths: lastVisibleAuxFocus.paths, source: 'aux_recent' })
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
      if (!focused && activeRepo && workspaces.some((w) => w.path === activeRepo)) focused = activeRepo
      if (!focused && workspaces.length) focused = workspaces[0].path
      return { focused, workspaces, focusSeq, conversationId: resolvedConvId, focusSource }
    }
    return perf ? perf.measure('resolveFocusForExtra', run) : run()
  }

  return {
    getActiveRepo: () => activeRepo,
    setActiveRepo: (p) => {
      activeRepo = p
    },
    setExplicitRepo: (convKey, repo, at = Date.now()) => explicitRepoByConv.set(convKey, { repo, at }),
    getExplicitRepo: (convKey) => explicitRepoByConv.get(convKey),
    clearExplicitRepo: (convKey) => explicitRepoByConv.delete(convKey),
    ...sources,
    inspectGitRepo,
    scanDirForGitRepos,
    cleanRecentReposSync,
    rememberRepo,
    discoverWorkspaces,
    resolveRepoFromPaths,
    resolveFocusForExtra,
    getCacheSizes: () => ({
      dbConvCache: sources.getDbConvCacheSize(),
      repoInfoCache: repoInfoCache.size,
      explicitRepoByConv: explicitRepoByConv.size
    })
  }
}
