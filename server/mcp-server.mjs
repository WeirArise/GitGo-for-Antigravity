#!/usr/bin/env node
// GitGo for Antigravity — thin MCP App server composition root.
// Core logic is cleanly modularized into ./config.mjs, ./discovery.mjs, ./warm-cache.mjs, ./mcp-tools.mjs.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { RootsListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js'
import { registerAppResource, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import activate from '../worker/main.mjs'
import {
  APP_URI,
  LIST_ROOTS_TIMEOUT_MS,
  PLUGIN_ROOT,
  WORKSPACE_CACHE_TTL_MS,
  createPerfTracker,
  getConvDbFile,
  getDataDir,
  readJsonFile,
  resolveNativeBin,
  writeJsonFile
} from './config.mjs'
import { createDiscovery, execGit } from './discovery.mjs'
import { registerGitControlTools } from './mcp-tools.mjs'
import { createWarmCache } from './warm-cache.mjs'

const DATA_DIR = getDataDir()
fs.mkdirSync(DATA_DIR, { recursive: true })

const STORAGE_FILE = path.join(DATA_DIR, 'storage.json')
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json')
const CONV_DB_FILE = getConvDbFile()
const NATIVE_BIN = resolveNativeBin()
const perf = createPerfTracker()

const storageData = readJsonFile(STORAGE_FILE, { 'ui.lang': 'zh-CN', recentRepos: [] })
const settingsData = readJsonFile(SETTINGS_FILE, {
  aiAgent: 'agy',
  aiModel: '',
  aiReviewEngine: 'auto',
  ocrEffort: 'medium',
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

const server = new McpServer(
  { name: 'antigravity-git-control', version: '1.0.0' },
  { capabilities: { tools: {}, resources: {} } }
)

let cachedRoots = []
let rootsFetchedAt = 0

async function getClientRoots(force = false) {
  if (!force && Date.now() - rootsFetchedAt < WORKSPACE_CACHE_TTL_MS && cachedRoots.length) return cachedRoots
  if (!server.server.getClientCapabilities()?.roots) return cachedRoots
  try {
    const res = await Promise.race([
      server.server.listRoots(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('listRoots timeout')), LIST_ROOTS_TIMEOUT_MS))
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

server.server.setNotificationHandler(RootsListChangedNotificationSchema, async () => {
  rootsFetchedAt = 0
  cachedRoots = []
  await getClientRoots()
})

const discovery = createDiscovery({
  dataDir: DATA_DIR,
  convDbFile: CONV_DB_FILE,
  pluginRoot: PLUGIN_ROOT,
  nativeBin: NATIVE_BIN,
  getStorageData: () => storageData,
  saveStorage,
  getSettingsData: () => settingsData,
  getClientRoots,
  getRootsFetchedAt: () => rootsFetchedAt,
  perf
})
discovery.cleanRecentReposSync()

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
    handle: (name, fn) => panelHandlers.set(name, fn),
    post: () => {}
  },
  commands: {
    register: (id, fn) => commands.set(id, fn)
  },
  events: { on: () => {} },
  host: {
    has: (method) => orcaHostCapabilities.has(method),
    call: async (method, params = {}) => {
      switch (method) {
        case 'workspace.list':
          return { workspaces: await discovery.discoverWorkspaces() }
        case 'workspace.readContext': {
          const ws = await discovery.discoverWorkspaces()
          const cur = discovery.getActiveRepo()
          const target = (cur && ws.find((w) => w.path === cur)) || ws[0]
          return target ? { displayName: target.name, branch: target.branch, path: target.path, terminals: [] } : null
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

// Activate worker/main.mjs with our Antigravity shim
activate(orcaShim)

// Antigravity-specific panel handler overrides
panelHandlers.set('repo.resolve', async (input = {}, extra) => discovery.resolveFocusForExtra(extra, { clearExplicit: Boolean(input?.unpin) }))

panelHandlers.set('file.open', async ({ repo, file } = {}) => {
  if (!repo || !file) throw new Error('缺少仓库或文件路径')
  if (String(repo).startsWith('ssh://')) throw new Error('暂不支持在侧边栏直接打开 SSH 远程服务器上的文件')
  const top = path.resolve((await execGit(repo, ['rev-parse', '--show-toplevel'])) || path.resolve(repo))
  const target = path.resolve(top, file)
  const rel = path.relative(top, target)
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('文件路径超出仓库范围')
  if (!fs.existsSync(target)) throw new Error('该文件不在当前工作区中（可能已被删除或位于其他分支）')
  // Prevent symlink escape outside the repository root
  const realTop = fs.realpathSync(top)
  const realTarget = fs.realpathSync(target)
  const realRel = path.relative(realTop, realTarget)
  if (realRel.startsWith('..') || path.isAbsolute(realRel)) throw new Error('文件路径超出仓库范围')
  return { opened: true, fileUri: pathToFileURL(realTarget).href }
})

panelHandlers.set('tab.open', async ({ repo } = {}) => {
  if (repo) await discovery.rememberRepo(repo)
  return { opened: true }
})

panelHandlers.set('repo.ignoreGraphFiles', async () => ({ ok: true }))

panelHandlers.set('ai.resolve', async () => {
  throw new Error('Antigravity 暂不支持从面板自动新建终端执行整库 AI 冲突解决。请点击单个冲突文件的「AI 解决」，或直接在 Antigravity 对话中让我帮你解决当前冲突。')
})

const origRepoCheck = panelHandlers.get('repo.check')
if (origRepoCheck) {
  panelHandlers.set('repo.check', async (input) => {
    const res = await origRepoCheck(input)
    if (res?.ok && res.toplevel) await discovery.rememberRepo(res.toplevel)
    return res
  })
}

const origGitHandler = panelHandlers.get('git')
if (origGitHandler) {
  panelHandlers.set('git', async (input) => {
    const out = await origGitHandler(input)
    if (input?.repo && !String(input.repo).startsWith('ssh://')) {
      discovery.rememberRepo(input.repo).catch(() => {})
    }
    return out
  })
}

// ---------- Warm Cache & MCP App UI Resource ----------
const warmCache = createWarmCache({
  panelHandlers,
  discovery,
  getStorageData: () => storageData,
  pluginRoot: PLUGIN_ROOT
})
warmCache.wrapGitHandlerForWarm()

panelHandlers.set('ui.locale', async ({ lang } = {}) => warmCache.loadLocaleDict(lang))
panelHandlers.set('server.perf', async () => ({
  timings: perf.snapshot(),
  caches: { ...discovery.getCacheSizes(), warmSnapshots: warmCache.getWarmCount() }
}))

registerAppResource(
  server,
  'Git 管理',
  APP_URI,
  {
    description: 'Antigravity Git 管理可视化界面（提交图谱、提交暂存、MR/PR、CI 流水线、多仓库总览与 SSH 远程管理）',
    mimeType: RESOURCE_MIME_TYPE,
    _meta: { ui: { prefersBorder: false } }
  },
  async () => {
    const savedLang = ['zh-CN', 'en', 'ja'].includes(storageData['ui.lang']) ? storageData['ui.lang'] : 'zh-CN'
    const activeDict = savedLang === 'en' ? {} : { [savedLang]: warmCache.loadLocaleDict(savedLang) }
    const initScript = `window.__AGY_INITIAL_LANG__=${JSON.stringify(savedLang)};window.__AGY_LOCALES__=${JSON.stringify(activeDict).replace(/<\/script/gi, '<\\/script')};`
    const html = warmCache.readPanelHtmlCached().replace('/*@initial_lang*/', () => initScript)
    return {
      contents: [{ uri: APP_URI, mimeType: RESOURCE_MIME_TYPE, text: html, _meta: { ui: { prefersBorder: false } } }]
    }
  }
)

// Register all 6 MCP tools (entrypoint + 4 read-only AI tools + app-only RPC)
registerGitControlTools({
  server,
  panelHandlers,
  discovery,
  warmCache,
  getStorageData: () => storageData,
  pluginRoot: PLUGIN_ROOT,
  dataDir: DATA_DIR
})

// Background pre-warm of the most likely active workspace on server startup (non-blocking)
setTimeout(() => {
  warmCache
    .resolveTargetFast({})
    .then((r) => r?.repo && warmCache.prewarmRepoAsync(r.repo))
    .catch(() => {})
}, 80).unref?.()

const transport = new StdioServerTransport()
await server.connect(transport)
console.error('[git-control] MCP App server started. Data dir:', DATA_DIR)

// Watch panel/graph.html for rebuilds and notify Antigravity Host so views stay in sync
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
          warmCache.invalidateHtmlCache()
          server.server?.sendResourceUpdated?.({ uri: APP_URI }).catch?.(() => {})
        }
      } catch {}
    }, 150)
  }).unref?.()
} catch {}
