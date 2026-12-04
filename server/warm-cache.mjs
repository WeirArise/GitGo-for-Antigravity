// Bounded warm-snapshot prewarming, fast target resolution, and cached panel HTML / locale loading.
import fs from 'node:fs'
import path from 'node:path'
import {
  BOOTSTRAP_MAX_COMMITS_BYTES,
  BoundedCache,
  MAX_WARM_SNAPSHOTS,
  PLUGIN_ROOT,
  PREWARM_COMMITS_LIMIT,
  WARM_SNAPSHOT_TTL_MS
} from './config.mjs'
import { getConversationContextFromExtra } from './discovery.mjs'

export function createWarmCache({ panelHandlers, discovery, getStorageData, pluginRoot = PLUGIN_ROOT }) {
  const warmSnapshots = new BoundedCache(MAX_WARM_SNAPSHOTS, WARM_SNAPSHOT_TTL_MS)
  const prewarmInFlight = new Set()
  const localeCache = new Map()
  let cachedHtml = { path: null, mtimeMs: 0, text: '' }

  function loadLocaleDict(lang) {
    if (!lang || lang === 'en' || !['zh-CN', 'ja'].includes(lang)) return {}
    const locPath = path.join(pluginRoot, 'panel', 'locales', `${lang}.json`)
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

  function readPanelHtmlCached(htmlOverride = process.env.GIT_CONTROL_HTML) {
    const htmlPath = htmlOverride || path.join(pluginRoot, 'panel', 'graph.html')
    let mtimeMs = 0
    try {
      mtimeMs = fs.statSync(htmlPath).mtimeMs
    } catch {}
    if (cachedHtml.path !== htmlPath || cachedHtml.mtimeMs !== mtimeMs || !cachedHtml.text) {
      cachedHtml = { path: htmlPath, mtimeMs, text: fs.readFileSync(htmlPath, 'utf8') }
    }
    return cachedHtml.text
  }

  function invalidateHtmlCache() {
    cachedHtml = { path: null, mtimeMs: 0, text: '' }
  }

  function updateWarmSnapshot(repoPath, patch) {
    if (!repoPath || String(repoPath).startsWith('ssh://')) return
    const key = path.resolve(repoPath)
    const prev = warmSnapshots.get(key) || { at: 0, status: null, refs: null, commits: null }
    warmSnapshots.set(key, { ...prev, ...patch, at: Date.now() })
  }

  function getBootstrapForRepo(repoPath, focusSeq, conversationId) {
    if (!repoPath || String(repoPath).startsWith('ssh://')) return null
    const resolved = path.resolve(repoPath)
    const warm = warmSnapshots.get(resolved)
    if (!warm || !warm.status) return null
    let commits = Array.isArray(warm.commits) ? warm.commits : []
    if (commits.length > 40 && JSON.stringify(commits).length > BOOTSTRAP_MAX_COMMITS_BYTES) {
      commits = commits.slice(0, 40)
    }
    return {
      repo: resolved,
      status: warm.status,
      refs: warm.refs,
      commits,
      focusSeq,
      conversationId
    }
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
      gitFn({ repo: key, op: 'log', args: { all: true, limit: PREWARM_COMMITS_LIMIT, skip: 0 } }).catch(() => null)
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
    const exp = discovery.getExplicitRepo(convKey)
    if (exp?.repo && fs.existsSync(exp.repo)) {
      return { repo: exp.repo, conversationId: convId, focusSeq: exp.at }
    }
    if (convId) {
      const hookConv = discovery.readHookConversationData(convId)
      if (hookConv.paths.length) {
        return { repo: hookConv.paths[0], conversationId: convId, focusSeq: hookConv.at || Date.now() }
      }
      const dbConv = await discovery.lookupConversationInDb(convId, rootConvId)
      if (dbConv.paths.length) {
        return { repo: dbConv.paths[0], conversationId: convId, focusSeq: dbConv.at || Date.now() }
      }
    }
    const hookActive = discovery.readHookActiveData()
    if (hookActive.paths.length) {
      return { repo: hookActive.paths[0], conversationId: hookActive.conversationId || convId, focusSeq: hookActive.at || Date.now() }
    }
    const dbLatest = await discovery.lookupLatestUiConversationInDb()
    if (dbLatest?.paths?.length) {
      return { repo: dbLatest.paths[0], conversationId: dbLatest.conversationId || convId, focusSeq: dbLatest.at || Date.now() }
    }
    const storageData = getStorageData()
    const fallback = discovery.getActiveRepo() || (Array.isArray(storageData.recentRepos) ? storageData.recentRepos[0] : null) || null
    return { repo: fallback, conversationId: convId, focusSeq: Date.now() }
  }

  function wrapGitHandlerForWarm() {
    const origGitForWarm = panelHandlers.get('git')
    if (!origGitForWarm) return
    panelHandlers.set('git', async (input, extra) => {
      const out = await origGitForWarm(input, extra)
      if (input?.repo && !String(input.repo).startsWith('ssh://') && out) {
        if (input.op === 'status') updateWarmSnapshot(input.repo, { status: out })
        else if (input.op === 'refs') updateWarmSnapshot(input.repo, { refs: out })
        else if (input.op === 'log' && !input.args?.search && !input.args?.file && !(input.args?.skip > 0) && Array.isArray(out)) {
          updateWarmSnapshot(input.repo, { commits: out.slice(0, PREWARM_COMMITS_LIMIT) })
        }
      }
      return out
    })
  }

  return {
    loadLocaleDict,
    readPanelHtmlCached,
    invalidateHtmlCache,
    updateWarmSnapshot,
    getBootstrapForRepo,
    prewarmRepoAsync,
    resolveTargetFast,
    wrapGitHandlerForWarm,
    getWarmCount: () => warmSnapshots.size
  }
}
