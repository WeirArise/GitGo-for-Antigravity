#!/usr/bin/env node
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as esbuild from 'esbuild'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const PANEL_JS = path.join(ROOT, 'panel/js')

// Compile pure TS core modules into a temp ESM bundle once so tests work on Node 18/20/22+ identically
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitgo-unit-'))
const entrySrc = `
export * from ${JSON.stringify(path.join(PANEL_JS, 'dom.ts'))}
export * from ${JSON.stringify(path.join(PANEL_JS, 'graph-layout.ts'))}
export * from ${JSON.stringify(path.join(PANEL_JS, 'diff-engine.ts'))}
export * from ${JSON.stringify(path.join(PANEL_JS, 'virtual-list.ts'))}
export * from ${JSON.stringify(path.join(PANEL_JS, 'compute-worker.ts'))}
export * from ${JSON.stringify(path.join(PANEL_JS, 'ai-sync.ts'))}
`
const outFile = path.join(tmpDir, 'core.mjs')
await esbuild.build({
  stdin: { contents: entrySrc, resolveDir: PANEL_JS, loader: 'ts' },
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: ['es2022'],
  define: { __GITGO_WORKER_SRC__: '""' },
  outfile: outFile
})

const core = await import(pathToFileURL(outFile).href)
test.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }))

const identityT = (s, vars) => (vars ? s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)) : s)

test('dom helpers: basename, dirname, formatAgo', () => {
  assert.equal(core.basename('src/utils/cache.ts'), 'cache.ts')
  assert.equal(core.basename('/a/b/repo/'), 'repo')
  assert.equal(core.dirname('src/utils/cache.ts'), 'src/utils')
  assert.equal(core.dirname('README.md'), '')
  const now = 1_700_000_000
  assert.equal(core.formatAgo(now - 20, identityT, now), 'just now')
  assert.equal(core.formatAgo(now - 7200, identityT, now), '2h ago')
  assert.equal(core.formatAgo(now - 86400 * 3, identityT, now), '3d ago')
})

test('graph-layout: ref priority, merge extraction & multi-branch topology', () => {
  const locals = new Set(['main', 'feat/ai'])
  assert.deepEqual(core.pickBranchFromRefs(['tag: v1.0', 'origin/main', 'HEAD -> main'], locals), {
    name: 'main',
    isHead: true,
    isRemote: false,
    isTag: false
  })
  assert.deepEqual(core.pickBranchFromRefs(['origin/feat/ai', 'feat/ai'], locals), {
    name: 'feat/ai',
    isHead: false,
    isRemote: false,
    isTag: false
  })
  assert.equal(core.extractMergedBranchName("Merge branch 'feat/cache' into main"), 'feat/cache')
  assert.equal(core.extractMergedBranchName('Merge pull request #42 from org/fix-retry'), 'fix-retry')

  const commits = [
    { hash: 'c4', parents: ['c3', 'c2'], refs: ['HEAD -> main'], subject: "Merge branch 'feat/ai'", author: 'Alex', time: 400 },
    { hash: 'c3', parents: ['c1'], refs: [], subject: 'docs: update', author: 'Alex', time: 300 },
    { hash: 'c2', parents: ['c1'], refs: ['feat/ai'], subject: 'feat: ai copilot', author: 'Maya', time: 200 },
    { hash: 'c1', parents: [], refs: ['tag: v1.0.0'], subject: 'chore: init', author: 'Alex', time: 100 }
  ]
  const rows = core.layoutGraphSync(commits, 'main', locals)
  assert.equal(rows.length, 4)
  assert.equal(rows[0].col, 0)
  assert.equal(rows[2].col, 1)
  assert.ok(rows.laneMeta instanceof Map)
  assert.equal(rows.laneMeta.get(rows[0].laneId)?.name, 'main')
  assert.equal(rows.laneMeta.get(rows[2].laneId)?.name, 'feat/ai')
})

test('graph-layout: stack-safe & fast on 2,000 commits', () => {
  const commits = []
  for (let i = 0; i < 2000; i++) {
    const hash = `h${i.toString(16).padStart(6, '0')}`
    const next = i < 1999 ? [`h${(i + 1).toString(16).padStart(6, '0')}`] : []
    commits.push({
      hash,
      parents: next,
      refs: i === 0 ? ['HEAD -> main'] : [],
      subject: `feat(core): commit ${i}`,
      author: 'Alex',
      time: 1_700_000_000 - i * 60
    })
  }
  const t0 = performance.now()
  const rows = core.layoutGraphSync(commits, 'main')
  const ms = performance.now() - t0
  assert.equal(rows.length, 2000)
  assert.ok(core.computeGraphWidth(rows, 14, 13) >= 21)
  assert.ok(ms < 500, `Expected layout of 2,000 commits < 500ms, got ${ms.toFixed(1)}ms`)
})

test('diff-engine: parseDiff, pairLines, computeWordMark, splitHunks & lockfile detection', () => {
  const sample = [
    'diff --git a/src/auth.ts b/src/auth.ts',
    'index 1111111..2222222 100644',
    '--- a/src/auth.ts',
    '+++ b/src/auth.ts',
    '@@ -1,3 +1,4 @@ export function check()',
    ' const a = 1',
    '-const token = oldToken',
    '+const token = newToken',
    '+const ok = true',
    ' return ok',
    'diff --git a/package-lock.json b/package-lock.json',
    '--- a/package-lock.json',
    '+++ b/package-lock.json',
    '@@ -1,1 +1,1 @@',
    '-"version": "1.0.0"',
    '+"version": "1.0.1"'
  ].join('\n')

  const files = core.parseDiff(sample)
  assert.equal(files.length, 2)
  assert.equal(files[0].path, 'src/auth.ts')
  assert.equal(files[0].add, 2)
  assert.equal(files[0].del, 1)

  const pairs = core.pairLines(files[0].hunks[0].lines)
  const changed = pairs.find((p) => p.changed && p.left && p.right)
  assert.ok(changed)
  const seg = core.computeWordMark(changed.left.t, changed.right.t)
  assert.deepEqual(seg, { prefix: 'const token = ', mid: 'old', suffix: 'Token' })
  assert.equal(core.computeWordMark('completely different', 'zzzzzzzzzzzzzzzzzzzz'), null)

  assert.equal(core.splitHunks(sample).length, 2)
  assert.equal(core.isGeneratedLockfile('package-lock.json'), true)
  assert.equal(core.isGeneratedLockfile('rust/gitgo-native/Cargo.lock'), true)
  assert.equal(core.isGeneratedLockfile('dist/app.min.js'), true)
  assert.equal(core.isGeneratedLockfile('src/auth.ts'), false)
})

test('virtual-list: computeVirtualRange window math & bounds', () => {
  assert.deepEqual(core.computeVirtualRange(0, 34, 0, 680), { start: 0, end: 0, topPx: 0, bottomPx: 0 })
  const top = core.computeVirtualRange(1000, 34, 0, 680, 10)
  assert.equal(top.start, 0)
  assert.equal(top.end, 30)
  assert.equal(top.topPx, 0)
  assert.equal(top.bottomPx, (1000 - 30) * 34)

  const mid = core.computeVirtualRange(1000, 34, 34 * 500, 680, 10)
  assert.equal(mid.start, 490)
  assert.equal(mid.end, 530)
  assert.equal(mid.topPx, 490 * 34)
  assert.equal(mid.bottomPx, 470 * 34)
})

test('compute-worker: automatic fallback when Worker API is unavailable (CSP simulation)', async () => {
  const commits = Array.from({ length: 300 }, (_, i) => ({
    hash: `c${i}`,
    parents: i < 299 ? [`c${i + 1}`] : [],
    refs: i === 0 ? ['HEAD -> main'] : [],
    subject: `commit ${i}`,
    author: 'Alex',
    time: 1_700_000_000 - i
  }))
  const rows = await core.computeLayoutAsync(commits, 'main')
  assert.equal(rows.length, 300)
  assert.equal(core.isComputeWorkerActive(), false)
})

test('ai-sync: computeSyncDescriptor states & buildAiContextSummaryText', () => {
  assert.equal(core.computeSyncDescriptor({ branch: 'main', upstream: 'origin/main', ahead: 2, behind: 1 }, identityT).kind, 'diverged')
  assert.equal(core.computeSyncDescriptor({ branch: 'main', upstream: 'origin/main', ahead: 0, behind: 3 }, identityT).kind, 'pull')
  assert.equal(core.computeSyncDescriptor({ branch: 'main', upstream: 'origin/main', ahead: 1, behind: 0 }, identityT).kind, 'push')
  assert.equal(core.computeSyncDescriptor({ branch: 'feat/x', upstream: '', ahead: 0, behind: 0 }, identityT).kind, 'publish')
  assert.equal(core.computeSyncDescriptor({ branch: 'main', upstream: 'origin/main', ahead: 0, behind: 0 }, identityT).kind, 'fetch')

  const summary = core.buildAiContextSummaryText({
    repo: '/demo/aurora-api',
    tab: 'changes',
    mode: 'workspace',
    activeFocus: { kind: 'file', file: 'src/auth.ts', staged: false },
    status: {
      branch: 'main',
      upstream: 'origin/main',
      ahead: 1,
      behind: 0,
      files: Array.from({ length: 20 }, (_, i) => ({ path: `src/f${i}.ts`, x: '.', y: 'M' }))
    }
  })
  assert.match(summary, /\[GitGo Context\]/)
  assert.match(summary, /Inspecting File: src\/auth\.ts \(unstaged\)/)
  assert.match(summary, /and 2 more files/)
})
