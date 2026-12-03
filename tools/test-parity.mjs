#!/usr/bin/env node
/**
 * Behavior-parity gate (inspired by rust-anything):
 * Verifies that Rust `gitgo-native` matches the pure Node.js implementation
 * across sync-workspace, scan-repos, and parse-status, and measures speedup.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const ext = process.platform === 'win32' ? '.exe' : ''
const NATIVE_BIN = path.join(ROOT, 'bin', 'native', `gitgo-native-${process.platform}-${process.arch}${ext}`)

if (!fs.existsSync(NATIVE_BIN)) {
  console.error(`Native binary missing: ${NATIVE_BIN}. Run "npm run build:native" first.`)
  process.exit(1)
}

// ---------- 1. sync-workspace parity ----------
function runSyncPair(cases) {
  const dirJs = fs.mkdtempSync(path.join(os.tmpdir(), 'gitgo-parity-js-'))
  const dirRs = fs.mkdtempSync(path.join(os.tmpdir(), 'gitgo-parity-rs-'))
  try {
    for (const c of cases) {
      const envBase = { ...process.env, PLUGIN_ROOT: ROOT, ...(c.env || {}) }
      const outJs = execFileSync(process.execPath, [path.join(ROOT, 'hooks', 'sync-workspace.mjs')], {
        input: c.input,
        env: { ...envBase, PLUGIN_DATA: dirJs },
        encoding: 'utf8'
      })
      const outRs = execFileSync(NATIVE_BIN, ['sync-workspace'], {
        input: c.input,
        env: { ...envBase, PLUGIN_DATA: dirRs },
        encoding: 'utf8'
      })
      assert.equal(outRs.trim(), outJs.trim(), `stdout mismatch on ${c.name}`)
    }

    for (const fname of ['active-workspace.json', 'conversation-workspaces.json', 'known-workspaces.json']) {
      const fJs = path.join(dirJs, fname)
      const fRs = path.join(dirRs, fname)
      assert.equal(fs.existsSync(fRs), fs.existsSync(fJs), `existence mismatch for ${fname}`)
      if (!fs.existsSync(fJs)) continue
      const j = JSON.parse(fs.readFileSync(fJs, 'utf8'))
      const r = JSON.parse(fs.readFileSync(fRs, 'utf8'))
      // Normalize timestamps (`at`) since JS and Rust ran a few ms apart
      const stripAt = (v) => {
        if (Array.isArray(v)) return v.map(stripAt)
        if (v && typeof v === 'object') {
          const out = {}
          for (const [k, val] of Object.entries(v)) out[k] = k === 'at' ? '<ts>' : stripAt(val)
          return out
        }
        return v
      }
      assert.deepEqual(stripAt(r), stripAt(j), `JSON parity mismatch in ${fname}`)
    }
  } finally {
    fs.rmSync(dirJs, { recursive: true, force: true })
    fs.rmSync(dirRs, { recursive: true, force: true })
  }
}

runSyncPair([
  { name: 'empty', input: '' },
  { name: 'tmp-ignored', input: JSON.stringify({ conversationId: 'c0', cwd: '/tmp', workspacePaths: ['/tmp'] }) },
  {
    name: 'internal-ai-ignored',
    input: JSON.stringify({ conversationId: 'c-ai', cwd: '/Users/example/repo', workspacePaths: ['/Users/example/repo'] }),
    env: { GIT_CONTROL_INTERNAL_AI: '1' }
  },
  { name: 'plugin-root-ignored', input: JSON.stringify({ conversationId: 'c-plug', cwd: ROOT, workspacePaths: [ROOT] }) },
  {
    name: 'unicode-multi-workspace',
    input: JSON.stringify({
      conversationId: 'conv-1',
      cwd: '/Users/example/中文项目/demo-app',
      workspacePaths: ['/Users/example/中文项目/demo-app', '/Users/example/repo-two']
    })
  },
  {
    name: 'second-conversation',
    input: JSON.stringify({
      conversationId: 'conv-2',
      cwd: '/Users/example/repo-three',
      workspacePaths: ['/Users/example/repo-three']
    })
  }
])
console.log('[parity] 1/3 sync-workspace: PASS')

// ---------- 2. scan-repos parity ----------
const scanRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gitgo-parity-scan-'))
try {
  const mkRepo = (rel, branch = 'main') => {
    const dir = path.join(scanRoot, rel)
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true })
    fs.writeFileSync(path.join(dir, '.git', 'HEAD'), `ref: refs/heads/${branch}\n`)
    return path.resolve(dir)
  }
  const r1 = mkRepo('alpha', 'main')
  const r2 = mkRepo('group/beta', 'feature/rust')
  const r3 = mkRepo('中文目录/gamma', 'dev')
  // Should be skipped: inside node_modules, hidden dir, depth 3
  mkRepo('node_modules/ignored-pkg')
  mkRepo('.hidden/ignored-hidden')
  mkRepo('a/b/c/too-deep')

  const rsPaths = JSON.parse(execFileSync(NATIVE_BIN, ['scan-repos', '--max-depth=2', scanRoot], { encoding: 'utf8' })).sort()
  const expected = [r1, r2, r3].sort()
  assert.deepEqual(rsPaths, expected, 'scan-repos paths mismatch')

  const rsMeta = JSON.parse(execFileSync(NATIVE_BIN, ['scan-repos', '--max-depth=2', '--meta', scanRoot], { encoding: 'utf8' }))
  const byPath = Object.fromEntries(rsMeta.map((m) => [m.path, m]))
  assert.equal(byPath[r1].branch, 'main')
  assert.equal(byPath[r2].branch, 'feature/rust')
  assert.equal(byPath[r3].branch, 'dev')
} finally {
  fs.rmSync(scanRoot, { recursive: true, force: true })
}
console.log('[parity] 2/3 scan-repos (+ .git/HEAD meta): PASS')

// ---------- 3. parse-status parity ----------
function jsParseStatus(raw) {
  const parts = raw.split('\0')
  const res = { branch: null, oid: null, upstream: null, ahead: 0, behind: 0, files: [] }
  for (let i = 0; i < parts.length; i++) {
    const line = parts[i]
    if (!line) continue
    if (line.startsWith('# ')) {
      const [, key, ...rest] = line.split(' ')
      const val = rest.join(' ')
      if (key === 'branch.head') res.branch = val === '(detached)' ? null : val
      else if (key === 'branch.oid') res.oid = val === '(initial)' ? null : val
      else if (key === 'branch.upstream') res.upstream = val
      else if (key === 'branch.ab') {
        const m = val.match(/\+(\d+) -(\d+)/)
        if (m) [res.ahead, res.behind] = [+m[1], +m[2]]
      }
      continue
    }
    const kind = line[0]
    if (kind === '?') {
      res.files.push({ path: line.slice(2), x: '?', y: '?', untracked: true })
    } else if (kind === '1') {
      const f = line.split(' ')
      res.files.push({ path: f.slice(8).join(' '), x: f[1][0], y: f[1][1] })
    } else if (kind === '2') {
      const f = line.split(' ')
      const orig = parts[++i]
      res.files.push({ path: f.slice(9).join(' '), orig, x: f[1][0], y: f[1][1] })
    } else if (kind === 'u') {
      const f = line.split(' ')
      res.files.push({ path: f.slice(10).join(' '), x: f[1][0], y: f[1][1], conflict: true })
    }
  }
  return res
}

const statusSamples = [
  '# branch.oid (initial)\x00# branch.head main\x00? README.md\x00',
  '# branch.oid 5e668d6111111111111111111111111111111111\x00# branch.head (detached)\x001 .M N... 100644 100644 100644 aaa bbb src/app.js\x00',
  [
    '# branch.oid 5e668d6111111111111111111111111111111111',
    '# branch.head feat/rust-加速',
    '# branch.upstream origin/feat/rust-加速',
    '# branch.ab +12 -4',
    '1 MM N... 100644 100644 100644 aaa bbb src/with space/中文文件.ts',
    '2 R. N... 100644 100644 100644 aaa bbb R100 new path.js',
    'old path.js',
    'u UU N... 100644 100644 100644 100644 a b c conflict/file.md',
    '? notes/新文件.txt',
    ''
  ].join('\0')
]
for (const sample of statusSamples) {
  const j = jsParseStatus(sample)
  const r = JSON.parse(execFileSync(NATIVE_BIN, ['parse-status'], { input: sample, encoding: 'utf8' }))
  assert.deepEqual(r, j, 'parse-status parity mismatch')
}
console.log('[parity] 3/3 parse-status: PASS')

// ---------- 4. Hook Cold-Start Benchmark (20 iterations) ----------
const benchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitgo-bench-'))
const benchPayload = JSON.stringify({
  conversationId: 'bench-conv',
  cwd: '/Users/example/project',
  workspacePaths: ['/Users/example/project']
})
const N = 20
try {
  const t0 = performance.now()
  for (let i = 0; i < N; i++) {
    execFileSync(process.execPath, [path.join(ROOT, 'hooks', 'sync-workspace.mjs')], {
      input: benchPayload,
      env: { ...process.env, PLUGIN_DATA: benchDir, PLUGIN_ROOT: ROOT },
      stdio: ['pipe', 'ignore', 'ignore']
    })
  }
  const jsMs = (performance.now() - t0) / N

  const t1 = performance.now()
  for (let i = 0; i < N; i++) {
    execFileSync(NATIVE_BIN, ['sync-workspace'], {
      input: benchPayload,
      env: { ...process.env, PLUGIN_DATA: benchDir, PLUGIN_ROOT: ROOT },
      stdio: ['pipe', 'ignore', 'ignore']
    })
  }
  const rsMs = (performance.now() - t1) / N

  console.log(`[bench] sync-workspace hook (${N}x avg): Node.js = ${jsMs.toFixed(1)} ms | Rust = ${rsMs.toFixed(1)} ms (${(jsMs / rsMs).toFixed(1)}x faster)`)
} finally {
  fs.rmSync(benchDir, { recursive: true, force: true })
}
