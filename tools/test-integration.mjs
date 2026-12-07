#!/usr/bin/env node
/**
 * Zero-dependency integration & security test suite (Node 22+ `node:test` + `node:sqlite`).
 * Covers:
 *   1. server/config.mjs       — BoundedCache LRU/TTL, security filters, 0600 JSON, error sanitization, perf tracker
 *   2. server/sources.mjs      — Hook JSONs & real temp SQLite conversation_summaries.db (150ms busy timeout)
 *   3. server/discovery.mjs    — Zero-spawn .git/HEAD (repo + worktree + detached), 9-layer waterfall, focus resolution
 *   4. server/warm-cache.mjs   — Prewarm, bounded bootstrap, git RPC auto-refresh, locale/HTML caching
 *   5. server/mcp-tools.mjs    — All 6 MCP tools end-to-end + commit flag-injection rejection + error redaction
 *   6. worker/hosts.mjs        — SSH kex/closed vs auth classification, stale ControlMaster 1-time retry, symlink write refusal
 *   7. worker/main.mjs + stdio — stashCheckpoint zero-mutation safety + real MCP stdio initialize/tools/list handshake
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

process.env.GITGO_NO_BG_WARM = '1'

import {
  BoundedCache,
  createPerfTracker,
  getConvDbFile,
  getDataDir,
  isEphemeralOrPluginDir,
  isInsidePluginRoot,
  normalizeTabAlias,
  readJsonFile,
  resolveNativeBin,
  sanitizeErrorMessage,
  truncateLines,
  writeJsonFile
} from '../server/config.mjs'
import { createDiscovery, getConversationContextFromExtra, readGitHeadDirect } from '../server/discovery.mjs'
import { registerGitControlTools } from '../server/mcp-tools.mjs'
import { parseTimestamp } from '../server/sources.mjs'
import { createWarmCache } from '../server/warm-cache.mjs'
import { commandLine, fsx, locator, parseLocator, remote, setDestinationResolver, shq, sshDestination } from '../worker/hosts.mjs'
import activate from '../worker/main.mjs'
import { shutdownNativeDaemon } from '../worker/native-bridge.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

function gitRun(cwd, args) {
  return execFileSync('git', ['-c', 'user.name=GitGo Test', '-c', 'user.email=test@gitgo.dev', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' },
    stdio: ['pipe', 'pipe', 'pipe']
  })
}

function makeTempGitRepo(baseDir, name, branch = 'main') {
  const dir = path.join(baseDir, name)
  fs.mkdirSync(dir, { recursive: true })
  gitRun(dir, ['init', '-b', branch])
  gitRun(dir, ['config', 'user.name', 'GitGo Test'])
  gitRun(dir, ['config', 'user.email', 'test@gitgo.dev'])
  fs.writeFileSync(path.join(dir, 'README.md'), `# ${name}\n`)
  gitRun(dir, ['add', 'README.md'])
  gitRun(dir, ['commit', '-m', `init ${name}`])
  return dir
}

async function createTempConvDb(dbPath, rows) {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        workspace_uris TEXT,
        last_modified_time TEXT,
        parent_conversation_id TEXT,
        project_id TEXT,
        source TEXT
      )
    `)
    const ins = db.prepare(
      'INSERT INTO conversation_summaries (conversation_id, workspace_uris, last_modified_time, parent_conversation_id, project_id, source) VALUES (?, ?, ?, ?, ?, ?)'
    )
    for (const r of rows) {
      ins.run(r.id, r.uris, r.time, r.parent || null, r.projectId || 'proj-1', r.source || 'CORTEX_TRAJECTORY_SOURCE_UI')
    }
  } finally {
    db.close()
  }
}

// =========================================================================
// 1. server/config.mjs
// =========================================================================
test('server/config: BoundedCache LRU eviction & TTL expiration', async () => {
  const cache = new BoundedCache(2, 60)
  cache.set('a', 1)
  cache.set('b', 2)
  assert.equal(cache.get('a'), 1) // refreshes 'a' as most recent
  cache.set('c', 3) // evicts 'b', keeps 'a' and 'c'
  assert.equal(cache.size, 2)
  assert.equal(cache.get('b'), undefined)
  assert.equal(cache.get('a'), 1)
  assert.equal(cache.get('c'), 3)

  await new Promise((r) => setTimeout(r, 80))
  assert.equal(cache.get('a'), undefined) // expired
  cache.set('d', 4)
  assert.equal(cache.delete('d'), true)
  cache.clear()
  assert.equal(cache.size, 0)
})

test('server/config: security filters, 0600 JSON, sanitization & helpers', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitgo-cfg-test-'))
  try {
    assert.equal(isInsidePluginRoot(path.join(ROOT, 'server'), ROOT), true)
    assert.equal(isInsidePluginRoot(tmpDir, ROOT), false)
    assert.equal(isEphemeralOrPluginDir(tmpDir, ROOT), true)
    assert.equal(isEphemeralOrPluginDir(ROOT, ROOT), true)
    assert.equal(isEphemeralOrPluginDir('/private/var/folders/aa/bb/T/sub', ROOT), true)
    assert.equal(isEphemeralOrPluginDir(path.resolve(os.homedir(), 'real-project-demo'), ROOT), false)
    assert.equal(isEphemeralOrPluginDir('', ROOT), true)

    const jsonFile = path.join(tmpDir, 'nested', 'secret.json')
    writeJsonFile(jsonFile, { token: 'ok' })
    assert.deepEqual(readJsonFile(jsonFile, null), { token: 'ok' })
    assert.deepEqual(readJsonFile(path.join(tmpDir, 'missing.json'), { fb: true }), { fb: true })
    if (process.platform !== 'win32') {
      const mode = fs.statSync(jsonFile).mode & 0o777
      assert.equal(mode, 0o600)
    }

    assert.equal(normalizeTabAlias('commit'), 'changes')
    assert.equal(normalizeTabAlias('GRAPH'), 'history')
    assert.equal(normalizeTabAlias('mr'), 'reviews')
    assert.equal(normalizeTabAlias('unknown-tab'), null)
    assert.equal(normalizeTabAlias(null), null)

    const longText = Array.from({ length: 50 }, (_, i) => `line-${i}`).join('\n')
    const trunc = truncateLines(longText, 20)
    assert.equal(trunc.truncated, true)
    assert.equal(trunc.totalLines, 50)
    assert.ok(trunc.text.includes('truncated 30 lines'))
    assert.equal(truncateLines('a\nb', 20).truncated, false)

    // Error sanitization strips plugin paths, stack frames & tokens, while keeping user repo path
    const fakeErr = new Error(
      `Failed in /Users/alice/work/my-app using ${ROOT}/server/mcp-server.mjs and ${tmpDir}/storage.json with ghp_1234567890abcdef123456 and Bearer eyJhbGciOiJIUzI1NiJ9 and https://u:pass123@git.example.com/a.git\n    at internalFn (${ROOT}/server/mcp-server.mjs:10:5)`
    )
    const sanitized = sanitizeErrorMessage(fakeErr, { pluginRoot: ROOT, dataDir: tmpDir })
    assert.ok(sanitized.includes('/Users/alice/work/my-app'), 'should preserve user repo path')
    assert.ok(!sanitized.includes(ROOT), 'should strip pluginRoot')
    assert.ok(!sanitized.includes(tmpDir), 'should strip dataDir')
    assert.ok(!sanitized.includes('ghp_1234567890abcdef123456'), 'should redact ghp token')
    assert.ok(!sanitized.includes('eyJhbGciOiJIUzI1NiJ9'), 'should redact bearer token')
    assert.ok(!sanitized.includes('pass123'), 'should redact URL password')
    assert.ok(!sanitized.includes('at internalFn'), 'should strip stack frames')

    assert.equal(getDataDir(['--data-dir=/custom/data'], {}, ROOT), '/custom/data')
    assert.equal(getDataDir([], { GIT_CONTROL_DATA_DIR: '/env/data' }, ROOT), '/env/data')
    assert.ok(getConvDbFile({ ANTIGRAVITY_APP_DATA_DIR: '/app/data' }).endsWith('conversation_summaries.db'))

    const prevDisable = process.env.GITGO_DISABLE_NATIVE
    process.env.GITGO_DISABLE_NATIVE = '1'
    assert.equal(resolveNativeBin(ROOT), null)
    if (prevDisable === undefined) delete process.env.GITGO_DISABLE_NATIVE
    else process.env.GITGO_DISABLE_NATIVE = prevDisable

    const perf = createPerfTracker()
    perf.record('opA', 12.5)
    perf.record('opA', 7.5)
    assert.equal(perf.snapshot().opA.count, 2)
    assert.equal(perf.snapshot().opA.avgMs, 10)
    assert.equal(perf.snapshot().opA.maxMs, 12.5)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// =========================================================================
// 2 & 3. server/sources.mjs + server/discovery.mjs
// =========================================================================
test('server/discovery & sources: zero-spawn .git/HEAD, SQLite DB, 9-layer waterfall & focus resolution', async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'gitgo-disc-test-'))
  try {
    const dataDir = path.join(sandbox, 'data')
    fs.mkdirSync(dataDir, { recursive: true })
    const convDbFile = path.join(sandbox, 'conversation_summaries.db')

    const repoA = makeTempGitRepo(sandbox, 'repo-alpha', 'main')
    const repoB = makeTempGitRepo(sandbox, 'repo-beta', 'feat/fast')
    const repoC = makeTempGitRepo(sandbox, 'repo-gamma', 'dev')
    const containerDir = path.join(sandbox, 'multi-container')
    fs.mkdirSync(containerDir, { recursive: true })
    const childRepo = makeTempGitRepo(containerDir, 'child-one', 'main')
    const plainDir = path.join(sandbox, 'plain-folder')
    fs.mkdirSync(plainDir, { recursive: true })
    const subDirA = path.join(repoA, 'packages', 'sub')
    fs.mkdirSync(subDirA, { recursive: true })

    // Create a linked worktree to test `.git` file (`gitdir: ...`) fast reading
    const wtDir = path.join(sandbox, 'repo-alpha-wt')
    gitRun(repoA, ['worktree', 'add', '-b', 'wt-branch', wtDir])

    // Direct zero-spawn `.git/HEAD` reads
    assert.equal(readGitHeadDirect(repoA)?.branch, 'main')
    assert.equal(readGitHeadDirect(wtDir)?.branch, 'wt-branch')
    assert.equal(readGitHeadDirect(plainDir), null)
    assert.equal(parseTimestamp('2026-12-01 10:00:00Z') > 0, true)
    assert.equal(parseTimestamp(''), 0)

    // Populate temp SQLite conversation_summaries.db
    await createTempConvDb(convDbFile, [
      { id: 'conv-db', uris: JSON.stringify([pathToFileURL(repoB).href]), time: '2026-12-03 12:00:00Z' },
      { id: 'conv-child', uris: '[]', time: '2026-12-03 12:05:00Z', parent: 'conv-db' },
      {
        id: 'conv-cli-ignored',
        uris: JSON.stringify([repoC]),
        time: '2026-12-04 00:00:00Z',
        source: 'CORTEX_TRAJECTORY_SOURCE_CLI'
      }
    ])

    // Populate Hook files
    writeJsonFile(path.join(dataDir, 'active-workspace.json'), {
      at: Date.parse('2026-12-03T11:00:00Z'),
      conversationId: 'conv-hook',
      cwd: repoA,
      workspacePaths: [repoA]
    })
    writeJsonFile(path.join(dataDir, 'conversation-workspaces.json'), {
      'conv-hook': { at: Date.parse('2026-12-03T13:00:00Z'), cwd: repoA, workspacePaths: [repoA] }
    })
    writeJsonFile(path.join(dataDir, 'known-workspaces.json'), [repoC])

    const storageData = { 'ui.lang': 'zh-CN', recentRepos: [repoC, plainDir, 'ssh://host/repo'] }
    const settingsData = { scanFolders: containerDir }
    let mockRoots = []
    const perf = createPerfTracker()

    const disc = createDiscovery({
      dataDir,
      convDbFile,
      pluginRoot: ROOT,
      nativeBin: null, // also tests pure JS scan fallback deterministically
      getStorageData: () => storageData,
      saveStorage: () => {},
      getSettingsData: () => settingsData,
      getClientRoots: async () => mockRoots,
      getRootsFetchedAt: () => Date.now(),
      agyDocsDir: null,
      // Allow our sandbox temp directory in this test while still blocking pluginRoot
      filterEphemeral: (dir) => isInsidePluginRoot(dir, ROOT),
      perf
    })

    // cleanRecentReposSync removes non-git and ssh:// entries
    disc.cleanRecentReposSync()
    assert.deepEqual(storageData.recentRepos, [repoC])

    // inspectGitRepo handles root (0-spawn), worktree (0-spawn), subdir (rev-parse), and non-repo
    assert.equal((await disc.inspectGitRepo(repoA))?.branch, 'main')
    assert.equal((await disc.inspectGitRepo(wtDir))?.branch, 'wt-branch')
    const subInfo = await disc.inspectGitRepo(subDirA)
    assert.equal(fs.realpathSync(subInfo.path), fs.realpathSync(repoA))
    assert.equal(await disc.inspectGitRepo(plainDir), null)

    // SQLite lookups including parent inheritance and CLI filtering
    const childDb = await disc.lookupConversationInDb('conv-child', null)
    assert.deepEqual(childDb.paths, [path.resolve(repoB)])
    const latestUi = await disc.lookupLatestUiConversationInDb()
    assert.equal(latestUi?.conversationId, 'conv-db') // CLI row ignored

    // 9-layer discoverWorkspaces finds all repos in priority order without duplicates
    const ws = await disc.discoverWorkspaces([repoA])
    const foundPaths = ws.map((w) => w.path)
    assert.equal(foundPaths[0], path.resolve(repoA))
    assert.ok(foundPaths.includes(path.resolve(repoB)))
    assert.ok(foundPaths.includes(path.resolve(repoC)))
    assert.ok(foundPaths.includes(path.resolve(childRepo)))
    assert.ok(perf.snapshot().discoverWorkspaces.count >= 1)

    // resolveRepoFromPaths: direct git, container with child git, plain dir
    assert.equal(await disc.resolveRepoFromPaths([containerDir]), path.resolve(containerDir))
    assert.equal(await disc.resolveRepoFromPaths([plainDir]), path.resolve(plainDir))

    // Global focus before any aux call picks freshest DB UI conversation over older hook
    const fGlobalDb = await disc.resolveFocusForExtra({})
    assert.equal(fGlobalDb.focusSource, 'db')
    assert.equal(fGlobalDb.focused, path.resolve(repoB))

    // Focus waterfall: conversation DB/Hook > explicit > roots
    const fConv = await disc.resolveFocusForExtra({ _meta: { 'antigravity.google/conversation_id': 'conv-child' } })
    assert.equal(fConv.focusSource, 'conversation')
    assert.equal(fConv.focused, path.resolve(repoB))

    disc.setExplicitRepo('conv-child', path.resolve(repoC))
    const fExp = await disc.resolveFocusForExtra({ _meta: { 'antigravity.google/conversation_id': 'conv-child' } })
    assert.equal(fExp.focusSource, 'explicit')
    assert.equal(fExp.focused, path.resolve(repoC))

    mockRoots = [repoA]
    const fRoots = await disc.resolveFocusForExtra({ _meta: { 'antigravity.google/conversation_id': 'conv-child' } })
    assert.equal(fRoots.focusSource, 'roots')
    assert.equal(fRoots.focused, path.resolve(repoA))

    // Global focus after an aux pane visit prefers fresher aux_recent
    mockRoots = []
    const fGlobalAux = await disc.resolveFocusForExtra({})
    assert.equal(fGlobalAux.focusSource, 'aux_recent')
    assert.equal(fGlobalAux.focused, path.resolve(repoB))
    assert.ok(disc.getCacheSizes().repoInfoCache > 0)
    assert.deepEqual(getConversationContextFromExtra({ _meta: { 'antigravity.google/conversation_id': ' c1 ' } }), {
      convId: 'c1',
      rootConvId: null
    })
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true })
  }
})

// =========================================================================
// 4 & 5. server/warm-cache.mjs + server/mcp-tools.mjs (all 6 MCP tools)
// =========================================================================
test('server/warm-cache & mcp-tools: all 6 MCP tools, warm bootstrap, diff truncation & security redaction', async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'gitgo-mcp-tools-'))
  try {
    const dataDir = path.join(sandbox, 'data')
    fs.mkdirSync(dataDir, { recursive: true })
    const repo = makeTempGitRepo(sandbox, 'demo-mcp', 'main')

    // Create staged, unstaged, and untracked changes
    fs.writeFileSync(path.join(repo, 'staged.txt'), Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n') + '\n')
    gitRun(repo, ['add', 'staged.txt'])
    fs.writeFileSync(path.join(repo, 'README.md'), '# demo-mcp\nmodified line\n')
    fs.writeFileSync(path.join(repo, 'new-file.txt'), 'untracked content\n')

    const panelHandlers = new Map()
    const storageData = { 'ui.lang': 'zh-CN', recentRepos: [repo] }
    const settingsData = { aiAgent: 'agy', scanFolders: '' }
    const shim = {
      log: () => {},
      panels: { handle: (name, fn) => panelHandlers.set(name, fn), post: () => {} },
      commands: { register: () => {} },
      events: { on: () => {} },
      host: {
        has: () => true,
        call: async (method) => {
          if (method === 'storage.get') return { value: null }
          if (method === 'settings.get') return { settings: settingsData }
          if (method === 'workspace.list') return { workspaces: [] }
          return { ok: true }
        }
      }
    }
    activate(shim)

    // Stub Forge network calls for deterministic offline reviews/pipelines tool tests
    panelHandlers.set('reviews.list', async () => ({
      items: [
        { iid: 12, title: 'Fix auth', state: 'open', author: 'alice', source: 'fix/auth', target: 'main', roles: ['reviewer'], ci: 'passed' },
        { iid: 13, title: 'My WIP', state: 'open', draft: true, author: 'me', source: 'feat/wip', target: 'main', roles: ['author'] },
        { iid: 14, title: 'Closed PR', state: 'closed', author: 'bob', source: 'old', target: 'main', roles: [] }
      ]
    }))
    const realGit = panelHandlers.get('git')
    panelHandlers.set('git', async (input, extra) => {
      if (input.op === 'pipelines') {
        return { host: 'github', pipelines: [{ id: 901, name: 'CI', state: 'failed', ref: 'main', sha: '0123456789abcdef', author: 'alice', at: 1700000000 }] }
      }
      if (input.op === 'pipelineJobs') {
        return { jobs: [{ id: 77, name: 'test', stage: 'verify', state: 'failed', duration: 12 }] }
      }
      if (input.op === 'jobLog') {
        return { log: 'step 1 ok\nError: assertion failed on line 42\n' }
      }
      return realGit(input, extra)
    })

    const discovery = createDiscovery({
      dataDir,
      convDbFile: null,
      pluginRoot: ROOT,
      nativeBin: null,
      getStorageData: () => storageData,
      saveStorage: () => {},
      getSettingsData: () => settingsData,
      agyDocsDir: null,
      filterEphemeral: (dir) => isInsidePluginRoot(dir, ROOT)
    })

    const warmCache = createWarmCache({ panelHandlers, discovery, getStorageData: () => storageData, pluginRoot: ROOT })
    warmCache.wrapGitHandlerForWarm()

    // Locale & HTML caching
    assert.ok(Object.keys(warmCache.loadLocaleDict('zh-CN')).length > 50)
    assert.deepEqual(warmCache.loadLocaleDict('en'), {})
    assert.ok(warmCache.readPanelHtmlCached().includes('<html'))
    warmCache.invalidateHtmlCache()

    // Capture all 6 registered MCP tools
    const tools = new Map()
    const mockServer = {
      registerTool: (name, meta, handler) => tools.set(name, { meta, handler })
    }
    registerGitControlTools({
      server: mockServer,
      panelHandlers,
      discovery,
      warmCache,
      getStorageData: () => storageData,
      pluginRoot: ROOT,
      dataDir
    })
    assert.deepEqual(
      [...tools.keys()].sort(),
      ['git_control_diff', 'git_control_pipelines', 'git_control_reviews', 'git_control_rpc', 'git_control_status', 'open_git_control']
    )

    // 1. git_control_status (also warms snapshot via wrapGitHandlerForWarm!)
    const stRes = await tools.get('git_control_status').handler({ repo }, {})
    assert.equal(stRes.isError, undefined)
    assert.equal(stRes.structuredContent.branch, 'main')
    assert.equal(stRes.structuredContent.counts.staged, 1)
    assert.equal(stRes.structuredContent.counts.unstaged, 1)
    assert.equal(stRes.structuredContent.counts.untracked, 1)
    assert.equal(warmCache.getWarmCount(), 1)

    // 2. open_git_control: alias normalization + focus + warm bootstrap + implicit fast resolve
    const openRes = await tools.get('open_git_control').handler({ repo, tab: 'commit', file: 'README.md' }, { _meta: { 'antigravity.google/conversation_id': 'c-1' } })
    assert.equal(openRes.structuredContent.tab, 'changes')
    assert.equal(openRes.structuredContent.surface, 'aux_pane')
    assert.equal(openRes.structuredContent.focus.file, 'README.md')
    assert.ok(openRes.structuredContent.bootstrap?.status, 'should attach warm bootstrap snapshot')

    // Implicit fast resolve falls back cleanly across recentRepos/activeRepo
    const fastTarget = await warmCache.resolveTargetFast({})
    assert.equal(fastTarget.repo, repo)
    const openImplicit = await tools.get('open_git_control').handler({ mode: 'history' }, {})
    assert.equal(openImplicit.structuredContent.repo, repo)
    assert.equal(openImplicit.structuredContent.mode, 'history')

    // 3. git_control_diff: staged truncation, untracked file, commit diff, and flag injection guard
    const diffStaged = await tools.get('git_control_diff').handler({ repo, staged: true, maxLines: 20 }, {})
    assert.equal(diffStaged.structuredContent.truncated, true)
    const diffUntracked = await tools.get('git_control_diff').handler({ repo, file: 'new-file.txt' }, {})
    assert.ok(diffUntracked.structuredContent.diff.includes('untracked content'))
    const headSha = gitRun(repo, ['rev-parse', 'HEAD']).trim()
    const diffCommit = await tools.get('git_control_diff').handler({ repo, commit: headSha }, {})
    assert.ok(diffCommit.structuredContent.diff.includes('init demo-mcp'))
    const badCommit = await tools.get('git_control_diff').handler({ repo, commit: '--exec=evil' }, {})
    assert.equal(badCommit.isError, true)

    // 4. git_control_reviews filters
    const revTodo = await tools.get('git_control_reviews').handler({ repo, filter: 'todo' }, {})
    assert.equal(revTodo.structuredContent.items.length, 1)
    assert.equal(revTodo.structuredContent.items[0].ref, '!12')
    const revMine = await tools.get('git_control_reviews').handler({ repo, filter: 'mine' }, {})
    assert.equal(revMine.structuredContent.items[0].ref, '!13')

    // 5. git_control_pipelines list + failed job tail
    const pipes = await tools.get('git_control_pipelines').handler({ repo }, {})
    assert.equal(pipes.structuredContent.pipelines[0].id, '901')
    const pipeJobs = await tools.get('git_control_pipelines').handler({ repo, pipelineId: '901', includeFailedLogTail: true }, {})
    assert.equal(pipeJobs.structuredContent.jobs.length, 1)
    assert.ok(pipeJobs.structuredContent.failedLogTail.tail.includes('assertion failed'))

    // 6. git_control_rpc: unknown method & error redaction
    const rpcMissing = await tools.get('git_control_rpc').handler({ name: 'nope.fn' }, {})
    assert.equal(rpcMissing.isError, true)
    assert.equal(rpcMissing.structuredContent.code, 'method_not_found')

    panelHandlers.set('boom.test', async () => {
      throw new Error(`secret leak ghp_abcdef0123456789abcdef in ${ROOT}/server/config.mjs`)
    })
    const rpcErr = await tools.get('git_control_rpc').handler({ name: 'boom.test' }, {})
    assert.equal(rpcErr.isError, true)
    assert.ok(!rpcErr.structuredContent.error.includes('ghp_abcdef0123456789abcdef'))
    assert.ok(!rpcErr.structuredContent.error.includes(ROOT))
  } finally {
    shutdownNativeDaemon()
    fs.rmSync(sandbox, { recursive: true, force: true })
  }
})

// =========================================================================
// 6. worker/hosts.mjs SSH Hardening & Symlink Protection
// =========================================================================
test('worker/hosts: SSH error classification, stale ControlMaster 1-time retry & symlink refusal', async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'gitgo-hosts-test-'))
  const prevSsh = process.env.GIT_CONTROL_SSH
  const prevNoMux = process.env.GIT_CONTROL_SSH_NO_MUX
  setDestinationResolver(async (h) => h)
  try {
    // Locator & quoting helpers
    const loc = locator('my-box', '/srv/repo/')
    assert.deepEqual(parseLocator(loc), { host: 'my-box', path: '/srv/repo' })
    assert.equal(sshDestination('user@10.0.0.1:2222'), 'ssh://user@10.0.0.1:2222')
    assert.equal(shq("a'b"), "'a'\\''b'")
    assert.ok(commandLine('git', ['status'], { cwd: '/srv/a b', env: { LC_ALL: 'C' } }).includes("cd '/srv/a b'"))

    // Symlink write refusal on local fsx.write
    if (process.platform !== 'win32') {
      const target = path.join(sandbox, 'real.txt')
      const link = path.join(sandbox, 'link.txt')
      fs.writeFileSync(target, 'original')
      fs.symlinkSync(target, link)
      await assert.rejects(() => fsx.write(link, 'pwned'), /symbolic link/)
      assert.equal(fs.readFileSync(target, 'utf8'), 'original')
    }

    // Mock SSH executable (.mjs runs cross-platform via Node inside collect!)
    const logFile = path.join(sandbox, 'ssh-mock-calls.ndjson')
    const mockSsh = path.join(sandbox, 'mock-ssh.mjs')
    fs.writeFileSync(
      mockSsh,
      `
import fs from 'node:fs'
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n')
if (args.includes('-O') && args.includes('exit')) process.exit(0)
const host = args[args.length - 2]
const cmd = args[args.length - 1]
if (host === 'closed-box') {
  console.error('kex_exchange_identification: Connection closed by remote host')
  console.error('Connection closed by 198.51.100.10 port 22')
  process.exit(255)
}
if (host === 'auth-box') {
  console.error('Permission denied (publickey).')
  process.exit(255)
}
if (host === 'retry-box') {
  if (cmd === 'exit 0') process.exit(0)
  if (cmd === 'prime') { process.stdout.write('primed'); process.exit(0) }
  const lines = fs.readFileSync(${JSON.stringify(logFile)}, 'utf8').trim().split('\\n').filter(Boolean).map((l) => JSON.parse(l))
  const targetCalls = lines.filter((c) => c[c.length - 1] === 'needs-retry')
  if (targetCalls.length === 1) {
    console.error('Connection reset by peer')
    process.exit(255)
  }
  process.stdout.write('recovered-ok')
  process.exit(0)
}
process.exit(0)
`
    )
    fs.writeFileSync(logFile, '')
    process.env.GIT_CONTROL_SSH = mockSsh
    delete process.env.GIT_CONTROL_SSH_NO_MUX

    // Case A: Connection closed during kex -> should NOT suggest ssh-copy-id, SHOULD explain fail2ban/MaxStartups/VPN
    await assert.rejects(
      () => remote('closed-box', 'git --version'),
      (err) => {
        assert.match(err.message, /fail2ban\/MaxStartups|VPN\/proxy/i)
        assert.doesNotMatch(err.message, /ssh-copy-id/)
        return true
      }
    )

    // Case B: Permission denied -> SHOULD suggest ssh-copy-id
    await assert.rejects(
      () => remote('auth-box', 'git --version'),
      (err) => {
        assert.match(err.message, /ssh-copy-id auth-box/)
        return true
      }
    )

    // Case C: Warm cached master drops with exit 255 -> auto-resets & retries once transparently
    const primed = await remote('retry-box', 'prime')
    assert.equal(primed.out.toString('utf8'), 'primed')
    const recovered = await remote('retry-box', 'needs-retry')
    assert.equal(recovered.code, 0)
    assert.equal(recovered.out.toString('utf8'), 'recovered-ok')
  } finally {
    if (prevSsh === undefined) delete process.env.GIT_CONTROL_SSH
    else process.env.GIT_CONTROL_SSH = prevSsh
    if (prevNoMux === undefined) delete process.env.GIT_CONTROL_SSH_NO_MUX
    else process.env.GIT_CONTROL_SSH_NO_MUX = prevNoMux
    fs.rmSync(sandbox, { recursive: true, force: true })
  }
})

// =========================================================================
// 7. worker/main.mjs stashCheckpoint safety + real MCP Stdio handshake
// =========================================================================
test('worker/main: stashCheckpoint zero-mutation safety & malicious ref rejection', async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'gitgo-worker-safe-'))
  try {
    const repo = makeTempGitRepo(sandbox, 'safety-repo', 'main')
    fs.writeFileSync(path.join(repo, 'staged.txt'), 'staged v1\n')
    gitRun(repo, ['add', 'staged.txt'])
    fs.writeFileSync(path.join(repo, 'README.md'), '# safety-repo\nunstaged edit\n')
    fs.writeFileSync(path.join(repo, 'untracked.txt'), 'brand new file\n')

    const handlers = new Map()
    activate({
      log: () => {},
      panels: { handle: (n, fn) => handlers.set(n, fn), post: () => {} },
      commands: { register: () => {} },
      events: { on: () => {} },
      host: { has: () => false, call: async () => ({}) }
    })

    const gitFn = handlers.get('git')
    const beforeStatus = gitRun(repo, ['status', '--porcelain'])
    const res = await gitFn({ repo, op: 'stashCheckpoint', args: { message: 'pre-refactor safety' } })
    assert.ok(res)
    const afterStatus = gitRun(repo, ['status', '--porcelain'])
    assert.equal(afterStatus, beforeStatus, 'stashCheckpoint must NOT mutate working tree or index')
    const stashes = gitRun(repo, ['stash', 'list'])
    assert.ok(stashes.includes('pre-refactor safety'))

    // Reject dash-prefixed ref argument injection
    await assert.rejects(() => gitFn({ repo, op: 'checkout', args: { ref: '--help' } }), /may not start with "-"/)
  } finally {
    shutdownNativeDaemon()
    fs.rmSync(sandbox, { recursive: true, force: true })
  }
})

test('server/mcp-server.mjs: real MCP stdio initialize + tools/list handshake', async () => {
  const tempData = fs.mkdtempSync(path.join(os.tmpdir(), 'gitgo-stdio-test-'))
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'mcp-server.mjs'), `--data-dir=${tempData}`], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, GITGO_DISABLE_NATIVE: '1', GITGO_NO_BG_WARM: '1' },
    windowsHide: true
  })

  try {
    let buf = ''
    const responses = new Map()
    const waiters = new Map()

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      buf += chunk
      let idx = buf.indexOf('\n')
      while (idx !== -1) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        idx = buf.indexOf('\n')
        if (!line) continue
        try {
          const msg = JSON.parse(line)
          if (msg.id != null) {
            responses.set(msg.id, msg)
            const w = waiters.get(msg.id)
            if (w) {
              waiters.delete(msg.id)
              w(msg)
            }
          }
        } catch {}
      }
    })

    const sendRpc = (id, method, params = {}) => {
      const p = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`MCP stdio timeout on ${method}`)), 8000)
        waiters.set(id, (msg) => {
          clearTimeout(timer)
          resolve(msg)
        })
      })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      return p
    }

    const init = await sendRpc(1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'integration-test', version: '1.0.0' }
    })
    assert.equal(init.result?.serverInfo?.name, 'antigravity-git-control')

    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n')

    const listed = await sendRpc(2, 'tools/list', {})
    const names = (listed.result?.tools || []).map((t) => t.name).sort()
    assert.deepEqual(names, [
      'git_control_diff',
      'git_control_pipelines',
      'git_control_reviews',
      'git_control_rpc',
      'git_control_status',
      'open_git_control'
    ])
  } finally {
    try {
      child.stdin.end()
      child.stdout.destroy()
      child.stderr.destroy()
      child.kill('SIGTERM')
      child.unref()
    } catch {}
    fs.rmSync(tempData, { recursive: true, force: true })
  }
})
