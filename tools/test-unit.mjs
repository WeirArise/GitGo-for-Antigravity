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

test('ocr-bridge: sanitize refs/paths, parse JSON findings & text fallback, config error detection', async () => {
  const ocr = await import(pathToFileURL(path.join(ROOT, 'worker/ocr-bridge.mjs')).href)

  assert.equal(ocr.sanitizeGitRef('9bbb09e'), '9bbb09e')
  assert.throws(() => ocr.sanitizeGitRef('--exec=bad'), /Invalid/)
  assert.throws(() => ocr.sanitizeGitRef(''), /Missing/)
  assert.equal(ocr.sanitizeRelPath('src/app.py'), 'src/app.py')
  assert.equal(ocr.sanitizeRelPath('--bad'), '')
  assert.equal(ocr.sanitizeRelPath('/etc/passwd'), '')

  assert.equal(
    ocr.isOcrConfigError('Error: resolve LLM endpoint: no valid LLM endpoint configured; ~/.opencodereview/config.json'),
    true
  )
  assert.equal(ocr.isOcrConfigError('git exited with code 128'), false)

  const sampleJson = JSON.stringify({
    session_id: 'sess-42',
    reviewed_count: 2,
    excluded_files: [{ path: 'package-lock.json', exclude_reason: 'lockfile' }],
    comments: [
      { file: 'tasks/repair.py', line: 42, severity: 'high', category: 'Correctness', title: 'Missing null guard', message: 'fact_id can be None', suggestion: 'Check `if fact_id is None`' },
      { file: 'tasks/repair.jinja2', line: 12, severity: 'low', category: 'Maintainability', message: 'Consider trimming trailing whitespace' }
    ]
  })
  const parsed = ocr.parseOcrReviewOutput(`progress line\n${sampleJson}\n`, '', { zh: true })
  assert.equal(parsed.verdict, 'fix')
  assert.equal(parsed.files, 2)
  assert.equal(parsed.findings.length, 2)
  assert.equal(parsed.findings[0].severity, 'high')
  assert.equal(parsed.findings[0].file, 'tasks/repair.py')
  assert.equal(parsed.findings[0].line, 42)
  assert.match(parsed.review, /`tasks\/repair\.py:42`/)
  assert.match(parsed.review, /## 必须修复/)
  assert.deepEqual(parsed.excluded, ['package-lock.json'])

  const cleanParsed = ocr.parseOcrReviewOutput(JSON.stringify({ reviewed_count: 3, comments: [] }), '', { zh: false })
  assert.equal(cleanParsed.verdict, 'ready')
  assert.equal(cleanParsed.findings.length, 0)
  assert.match(cleanParsed.review, /None found\./)
})

test('ocr-bridge: buildOcrDelegatePrompt commit, all-excluded fallback, single-file, and SSH guard', async () => {
  const ocr = await import(pathToFileURL(path.join(ROOT, 'worker/ocr-bridge.mjs')).href)
  ocr.resetOcrDetectCache()

  const mockRunner = async (_bin, args) => {
    if (args[0] === '--version') return { code: 0, stdout: 'open-code-review v1.13.0 darwin/arm64', stderr: '' }
    if (args[0] === 'delegate' && args[1] === 'preview') {
      if (args.includes('all-excluded-sha')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            mode: 'commit',
            commit: 'all-excluded-sha',
            total_insertions: 16,
            total_deletions: 0,
            reviewable_files: [],
            excluded_files: [{ path: 'prompts/repair.jinja2', status: 'modified', insertions: 16, deletions: 0, exclude_reason: 'unsupported_ext' }]
          }),
          stderr: ''
        }
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          mode: 'commit',
          commit: '9bbb09e',
          background: 'fix: clinical fact guard',
          total_insertions: 141,
          total_deletions: 3,
          reviewable_files: [{ path: 'stages/repair.py', status: 'modified', insertions: 125, deletions: 3 }],
          excluded_files: [{ path: 'prompts/repair.jinja2', status: 'modified', insertions: 16, deletions: 0, exclude_reason: 'unsupported_ext' }]
        }),
        stderr: ''
      }
    }
    if (args[0] === 'delegate' && args[1] === 'rule') {
      return {
        code: 0,
        stdout: JSON.stringify({
          groups: [{ group_id: 1, source: 'system', files: ['stages/repair.py'], rule: '#### Correctness\nCheck edge cases.' }]
        }),
        stderr: ''
      }
    }
    if (args[0] === 'review' || args[0] === 'scan') {
      if (args[0] === 'scan') {
        assert.ok(args.includes('--path'))
        assert.ok(!args.includes('--effort'), 'ocr scan must not pass --effort')
        return {
          code: 0,
          stdout: JSON.stringify({ reviewed_count: 1, comments: [{ file: 'stages/repair.py', line: 10, severity: 'medium', message: 'Check empty list' }] }),
          stderr: ''
        }
      }
      return { code: 1, stdout: '', stderr: 'Error: resolve LLM endpoint: no valid LLM endpoint configured' }
    }
    return { code: 0, stdout: '', stderr: '' }
  }

  // Create a fake executable `ocr` in a temp dir on PATH so test is 100% deterministic even in CI without ocr
  const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitgo-fake-ocr-'))
  const fakeOcr = path.join(fakeBinDir, process.platform === 'win32' ? 'ocr.cmd' : 'ocr')
  fs.writeFileSync(fakeOcr, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const fakeEnv = { ...process.env, PATH: fakeBinDir }

  try {
    // 1. Standard commit delegation
    const commitRes = await ocr.buildOcrDelegatePrompt(
      { repo: '/tmp/demo', mode: 'commit', commit: '9bbb09e', subject: 'fix: clinical fact guard', zh: true },
      { runner: mockRunner, env: fakeEnv }
    )
    assert.equal(commitRes.ok, true)
    assert.equal(commitRes.engine, 'ocr-delegate')
    assert.equal(commitRes.reviewableCount, 1)
    assert.equal(commitRes.excludedCount, 1)
    assert.match(commitRes.prompt, /stages\/repair\.py/)
    assert.match(commitRes.prompt, /Check edge cases/)
    assert.match(commitRes.prompt, /git --no-pager show/)

    // 2. All-excluded fallback (e.g. only .jinja2 / .md changed)
    const excludedRes = await ocr.buildOcrDelegatePrompt(
      { repo: '/tmp/demo', mode: 'commit', commit: 'all-excluded-sha', zh: true },
      { runner: mockRunner, env: fakeEnv }
    )
    assert.equal(excludedRes.ok, true)
    assert.equal(excludedRes.reviewableCount, 1)
    assert.match(excludedRes.prompt, /prompts\/repair\.jinja2/)

    // 3. Single-file delegation with commit context
    const fileRes = await ocr.buildOcrDelegatePrompt(
      { repo: '/tmp/demo', mode: 'file', commit: '9bbb09e', file: 'stages/repair.py', diffText: '+print(1)', zh: true },
      { runner: mockRunner, env: fakeEnv }
    )
    assert.equal(fileRes.ok, true)
    assert.match(fileRes.prompt, /9bbb09e/)
    assert.match(fileRes.prompt, /\+print\(1\)/)

    // 4. SSH remote repo cleanly falls back
    const sshRes = await ocr.buildOcrDelegatePrompt(
      { repo: 'ssh://host/srv/repo', mode: 'commit', commit: '9bbb09e', zh: true },
      { runner: mockRunner, env: fakeEnv }
    )
    assert.equal(sshRes.ok, false)
    assert.equal(sshRes.reason, 'remote_repo_unsupported')

    // 5. Native mode missing LLM config -> needsConfig = true
    const nativeRes = await ocr.runOcrNativeReview(
      { repo: '/tmp/demo', mode: 'commit', commit: '9bbb09e', zh: true },
      { runner: mockRunner, env: fakeEnv }
    )
    assert.equal(nativeRes.ok, false)
    assert.equal(nativeRes.needsConfig, true)

    // 6. Native single-file scan uses `ocr scan --path` without `--effort`
    const fileNativeRes = await ocr.runOcrNativeReview(
      { repo: '/tmp/demo', mode: 'file', file: 'stages/repair.py', commit: '9bbb09e', zh: true },
      { runner: mockRunner, env: fakeEnv }
    )
    assert.equal(fileNativeRes.ok, true)
    assert.equal(fileNativeRes.findings.length, 1)
    assert.equal(fileNativeRes.findings[0].file, 'stages/repair.py')

    // 7. collectOcrRulesContext for OCR-Rules + Antigravity modal mode
    const ctx = await ocr.collectOcrRulesContext(
      { repo: '/tmp/demo', mode: 'commit', commit: '9bbb09e', zh: true },
      { runner: mockRunner, env: fakeEnv }
    )
    assert.equal(ctx.ok, true)
    assert.deepEqual(ctx.reviewablePaths, ['stages/repair.py'])
    assert.deepEqual(ctx.excludedPaths, ['prompts/repair.jinja2'])
    assert.match(ctx.rulesMd, /Check edge cases/)
  } finally {
    ocr.resetOcrDetectCache()
    fs.rmSync(fakeBinDir, { recursive: true, force: true })
  }
})

test('ocr-bridge: secure 0600 config save/read, key preservation, clear, and secret scrubbing', async () => {
  const ocr = await import(pathToFileURL(path.join(ROOT, 'worker/ocr-bridge.mjs')).href)
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gitgo-ocr-home-'))
  try {
    assert.equal(ocr.maskApiKey('sk-1234567890abcd'), 'sk-••••abcd')
    const scrubbed = ocr.scrubSecretText('Authorization: Bearer sk-abcdefghijklmnop')
    assert.equal(scrubbed.includes('sk-abcdefghijklmnop'), false)
    assert.match(scrubbed, /\[REDACTED\]/)

    // Save built-in provider with API key
    const s1 = ocr.saveOcrConfigSafe(
      { provider: 'deepseek', model: 'deepseek-chat', apiKey: 'sk-secret-test-9988' },
      { homedir: fakeHome, env: {} }
    )
    assert.equal(s1.configured, true)
    assert.equal(s1.provider, 'deepseek')
    assert.equal(s1.hasApiKey, true)
    assert.equal(s1.maskedKey, 'sk-••••9988')
    assert.equal(JSON.stringify(s1).includes('sk-secret-test-9988'), false, 'raw key must never be returned to UI')

    const cfgFile = path.join(fakeHome, '.opencodereview', 'config.json')
    if (process.platform !== 'win32') {
      const mode = fs.statSync(cfgFile).mode & 0o777
      assert.equal(mode, 0o600, `config.json should be 0600, got ${mode.toString(8)}`)
    }

    // Update model without re-entering API key -> key must be preserved
    const s2 = ocr.saveOcrConfigSafe(
      { provider: 'deepseek', model: 'deepseek-reasoner', apiKey: '' },
      { homedir: fakeHome, env: {} }
    )
    assert.equal(s2.model, 'deepseek-reasoner')
    assert.equal(s2.hasApiKey, true)
    assert.equal(s2.maskedKey, 'sk-••••9988')

    // Clear API key
    const s3 = ocr.saveOcrConfigSafe(
      { provider: 'deepseek', model: 'deepseek-reasoner', clearApiKey: true },
      { homedir: fakeHome, env: {} }
    )
    assert.equal(s3.hasApiKey, false)
    assert.equal(s3.configured, false)

    // Custom provider validation
    assert.throws(() => ocr.saveOcrConfigSafe({ provider: 'custom', customName: 'gw', url: 'ftp://bad' }, { homedir: fakeHome, env: {} }), /http/)
    const s4 = ocr.saveOcrConfigSafe(
      { provider: 'custom', customName: 'corp-gw', protocol: 'openai', url: 'https://gw.example.com/v1', model: 'gpt-4.1', apiKey: 'sk-custom-key-4321' },
      { homedir: fakeHome, env: {} }
    )
    assert.equal(s4.isCustom, true)
    assert.equal(s4.provider, 'corp-gw')
    assert.equal(s4.configured, true)
    assert.equal(s4.maskedKey, 'sk-••••4321')
  } finally {
    ocr.resetOcrDetectCache()
    fs.rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('review-jobs: async background execution, deduplication, AbortSignal cancellation & eviction', async () => {
  const { createReviewJobManager, makeReviewTargetKey } = await import(pathToFileURL(path.join(ROOT, 'worker/review-jobs.mjs')).href)

  assert.equal(makeReviewTargetKey({ repo: '/r', commit: 'abc' }), '/r::commit::abc')
  assert.equal(makeReviewTargetKey({ repo: '/r', commit: 'abc', file: 'a.py' }), '/r::file::abc::a.py')

  const mgr = createReviewJobManager({ maxJobs: 3, ttlMs: 60_000 })

  // 1. Start a long-running job & verify deduplication when same target is requested again
  let resolveRun1
  let aborted1 = false
  const j1 = mgr.start({ repo: '/r', commit: 'abc1234', label: 'abc1234', engine: 'ocr-agy' }, (signal) => {
    signal.addEventListener('abort', () => {
      aborted1 = true
    })
    return new Promise((res) => {
      resolveRun1 = res
    })
  })
  assert.equal(j1.status, 'running')
  const j1Dup = mgr.start({ repo: '/r', commit: 'abc1234', label: 'abc1234', engine: 'ocr-agy' }, () => Promise.resolve({}))
  assert.equal(j1Dup.id, j1.id, 'must reuse running job for identical targetKey')

  // Complete job 1 and verify markSeen + native conversationId + side follow-up chat
  await new Promise((r) => setTimeout(r, 10))
  resolveRun1({ review: '## Summary\nLooks good.', verdict: 'ready', files: 2, agent: 'OCR Rules + Antigravity', conversationId: 'conv-native-1234' })
  await new Promise((r) => setTimeout(r, 15))
  const done1 = mgr.get(j1.id, { markSeen: false })
  assert.equal(done1.status, 'done')
  assert.equal(done1.seen, false)
  assert.equal(done1.verdict, 'ready')
  assert.equal(done1.conversationId, 'conv-native-1234')
  const seen1 = mgr.get(j1.id, { markSeen: true })
  assert.equal(seen1.seen, true)

  const afterAsk = await mgr.askFollowUp(j1.id, 'Why line 84?', async (job, q) => {
    assert.equal(job.conversationId, 'conv-native-1234')
    assert.equal(q, 'Why line 84?')
    return { text: 'Because `facts` can be None.', agent: 'Antigravity', conversationId: 'conv-native-1234' }
  })
  assert.equal(afterAsk.messages.length, 2)
  assert.equal(afterAsk.messages[0].role, 'user')
  assert.equal(afterAsk.messages[1].role, 'assistant')
  assert.match(afterAsk.messages[1].text, /facts/)

  // 2. Real cancellation triggers AbortSignal
  let aborted2 = false
  const j2 = mgr.start(
    { repo: '/r', commit: 'def5678', label: 'def5678', engine: 'ocr-native' },
    (signal) =>
      new Promise((_res, rej) => {
        signal.addEventListener('abort', () => {
          aborted2 = true
          const e = new Error('Canceled')
          e.code = 'review_canceled'
          rej(e)
        })
      })
  )
  assert.equal(j2.status, 'running')
  const canceled = mgr.cancel(j2.id)
  assert.equal(canceled.status, 'canceled')
  assert.equal(aborted2, true)
  assert.equal(aborted1, false)

  // 3. Explain target key is isolated from commit review key for the same commit
  const explainKey = makeReviewTargetKey({ repo: '/r', kind: 'explain', commit: 'abc1234' })
  const commitKey = makeReviewTargetKey({ repo: '/r', kind: 'commit', commit: 'abc1234' })
  assert.notEqual(explainKey, commitKey)
  assert.equal(explainKey, '/r::explain::abc1234')

  // 4. Dismiss all finished jobs clears list
  const cleared = mgr.dismiss('', { all: true })
  assert.equal(cleared.removed, 2)
  assert.equal(mgr.list().length, 0)
})

test('sync-plugin: verifyRequiredFiles catches stripped node_modules/*/dist & passes on live repo', async () => {
  const { verifyRequiredFiles } = await import(pathToFileURL(path.join(ROOT, 'tools/sync-plugin.mjs')).href)
  // Live repo has all required runtime files including @modelcontextprotocol/sdk/dist/esm/server/mcp.js
  assert.doesNotThrow(() => verifyRequiredFiles(ROOT))

  // Empty temp dir triggers actionable error mentioning MCP SDK dist & rsync footgun
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitgo-sync-check-'))
  try {
    assert.throws(
      () => verifyRequiredFiles(tmpDir),
      /node_modules\/@modelcontextprotocol\/sdk\/dist\/esm\/server\/mcp\.js/
    )
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('ocr-bridge: normalizeOcrBaseUrl, fetchOcrModels (/models + fallback) & unsaved draft testOcrConnection', async () => {
  const {
    normalizeOcrBaseUrl,
    parseOcrModelsPayload,
    fetchOcrModels,
    testOcrConnection,
    getOcrConfigFile
  } = await import(pathToFileURL(path.join(ROOT, 'worker/ocr-bridge.mjs')).href)

  // 1. Base URL normalization
  assert.equal(normalizeOcrBaseUrl('https://api.example.com/v1/chat/completions/'), 'https://api.example.com/v1')
  assert.equal(normalizeOcrBaseUrl('https://api.example.com/v1/models'), 'https://api.example.com/v1')
  assert.equal(normalizeOcrBaseUrl('https://api.anthropic.com/v1/messages'), 'https://api.anthropic.com/v1')

  // 2. Payload parsing across OpenAI / Gemini / dedup
  assert.deepEqual(
    parseOcrModelsPayload({ data: [{ id: 'deepseek-v4.1-flash-1017' }, { id: 'qwen3-coder-plus' }, { id: 'deepseek-v4.1-flash-1017' }] }),
    ['deepseek-v4.1-flash-1017', 'qwen3-coder-plus']
  )
  assert.deepEqual(
    parseOcrModelsPayload({ models: [{ name: 'models/gemini-2.5-pro' }, { name: 'models/gemini-2.5-flash' }] }),
    ['gemini-2.5-pro', 'gemini-2.5-flash']
  )

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gitgo-ocr-models-'))
  try {
    // 3. Missing key returns curated presets without throwing
    const noKeyRes = await fetchOcrModels({ provider: 'dashscope', homedir: tmpHome, env: {} })
    assert.equal(noKeyRes.ok, false)
    assert.equal(noKeyRes.needsApiKey, true)
    assert.ok(noKeyRes.models.includes('qwen3-coder-plus'))

    // 4. OpenAI-compatible remote fetch with 404 -> /v1/models fallback
    const calledUrls = []
    const mockFetch = async (url, opts) => {
      calledUrls.push({ url, auth: opts?.headers?.Authorization })
      if (url === 'https://gw.example.com/models') {
        return { ok: false, status: 404, text: async () => 'not found' }
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ data: [{ id: 'deepseek-v4.1-flash-1017' }, { id: 'qwen3-coder-plus' }] })
      }
    }
    const fetched = await fetchOcrModels({
      provider: 'dashscope',
      url: 'https://gw.example.com/chat/completions',
      apiKey: 'sk-live-secret-1234567890',
      homedir: tmpHome,
      env: {},
      fetchImpl: mockFetch
    })
    assert.equal(fetched.ok, true)
    assert.equal(fetched.source, 'remote')
    assert.deepEqual(fetched.models, ['deepseek-v4.1-flash-1017', 'qwen3-coder-plus'])
    assert.deepEqual(
      calledUrls.map((c) => c.url),
      ['https://gw.example.com/models', 'https://gw.example.com/v1/models']
    )
    assert.equal(calledUrls[0].auth, 'Bearer sk-live-secret-1234567890')

    // 5. testOcrConnection tests unsaved draft in isolated temp HOME without mutating real homedir
    const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitgo-ocr-bin-'))
    const fakeOcr = path.join(fakeBinDir, process.platform === 'win32' ? 'ocr.cmd' : 'ocr')
    fs.writeFileSync(fakeOcr, process.platform === 'win32' ? '@echo v1.13.0\r\n' : '#!/bin/sh\necho v1.13.0\n', { mode: 0o755 })
    let seenTempHome = ''
    let seenCfg = null
    try {
      const mockRunner = async (_bin, args, opts) => {
        if (args[0] === '--version') return { code: 0, stdout: 'v1.13.0', stderr: '' }
        seenTempHome = opts.env.HOME
        seenCfg = JSON.parse(fs.readFileSync(getOcrConfigFile(seenTempHome), 'utf8'))
        return { code: 0, stdout: 'LLM test succeeded (deepseek-v4.1-flash-1017)', stderr: '' }
      }
      const testRes = await testOcrConnection({
        provider: 'dashscope',
        model: 'deepseek-v4.1-flash-1017',
        url: 'https://gw.example.com/v1/chat/completions',
        apiKey: 'sk-unsaved-key-999999',
        homedir: tmpHome,
        env: { PATH: fakeBinDir },
        runner: mockRunner
      })
      assert.equal(testRes.ok, true)
      assert.equal(testRes.testedDraft, true)
      assert.equal(seenCfg?.provider, 'dashscope')
      assert.equal(seenCfg?.providers?.dashscope?.model, 'deepseek-v4.1-flash-1017')
      assert.equal(seenCfg?.providers?.dashscope?.url, 'https://gw.example.com/v1')
      assert.equal(seenCfg?.providers?.dashscope?.api_key, 'sk-unsaved-key-999999')
      // Real homedir untouched & isolated temp dir cleaned up
      assert.equal(fs.existsSync(getOcrConfigFile(tmpHome)), false)
      assert.equal(fs.existsSync(seenTempHome), false)
    } finally {
      fs.rmSync(fakeBinDir, { recursive: true, force: true })
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})
