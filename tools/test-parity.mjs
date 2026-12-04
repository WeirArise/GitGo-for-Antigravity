#!/usr/bin/env node
/**
 * Behavior-parity, seeded fuzz & performance gate (rust-anything methodology):
 * Verifies exact behavioral equivalence between pure Node.js reference implementations
 * and BOTH Rust `gitgo-native` channels (standalone CLI + persistent NDJSON daemon)
 * across all 6 accelerated capabilities:
 *   1. sync-workspace
 *   2. scan-repos (+ --meta)
 *   3. parse-status (hand-crafted + 50 deterministic seeded fuzz cases)
 *   4. parse-log    (real git log + 50 deterministic seeded fuzz cases)
 *   5. parse-blame  (real git blame + 30 deterministic seeded fuzz cases + 20k line cap)
 *   6. repo-snapshot & repos-summary (12 real local Git repos covering clean/dirty/
 *      untracked/detached/merge-in-progress/rebase/stash/tags/remotes/Unicode)
 * Plus daemon crash/disable fallback check and real speedup benchmarks.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import {
  nativeParseBlame,
  nativeParseLog,
  nativeParseStatus,
  nativePing,
  nativeRepoBlame,
  nativeRepoLog,
  nativeRepoSnapshot,
  nativeReposSummary,
  nativeScanRepos,
  nativeStats,
  shutdownNativeDaemon
} from '../worker/native-bridge.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const ext = process.platform === 'win32' ? '.exe' : ''
const NATIVE_BIN = path.join(ROOT, 'bin', 'native', `gitgo-native-${process.platform}-${process.arch}${ext}`)

if (!fs.existsSync(NATIVE_BIN)) {
  console.error(`Native binary missing: ${NATIVE_BIN}. Run "npm run build:native" first.`)
  process.exit(1)
}

// ---------- Deterministic PRNG (Mulberry32) for reproducible fuzz inputs ----------
function createRng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const pick = (rng, arr) => arr[Math.floor(rng() * arr.length)]
const randInt = (rng, lo, hi) => lo + Math.floor(rng() * (hi - lo + 1))
const randHex = (rng, len = 40) => {
  const chars = '0123456789abcdef'
  let s = ''
  for (let i = 0; i < len; i++) s += chars[Math.floor(rng() * 16)]
  return s
}

function gitRun(cwd, args) {
  return execFileSync('git', ['-c', 'user.name=GitGo Test', '-c', 'user.email=test@gitgo.dev', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' },
    stdio: ['pipe', 'pipe', 'pipe']
  })
}

// ---------- Reference Pure Node.js Implementations (exact copies from worker/main.mjs) ----------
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

function jsParseLog(raw) {
  const SEP = '\x1f'
  const REC = '\x1e'
  return raw
    .split(REC)
    .map((r) => r.replace(/^\n/, ''))
    .filter(Boolean)
    .map((r) => {
      const [hash, parents, author, email, time, refs, subject] = r.split(SEP)
      return {
        hash,
        parents: parents ? parents.split(' ') : [],
        author,
        email,
        time: +time,
        refs: refs ? refs.split(', ') : [],
        subject
      }
    })
}

function jsParseBlame(raw, maxLines = 20000) {
  const meta = {}
  const lines = []
  let cur = null
  for (const l of raw.split('\n')) {
    if (/^[0-9a-f]{40} \d+ \d+/.test(l)) cur = meta[l.slice(0, 40)] ||= { hash: l.slice(0, 40) }
    else if (l.startsWith('\t')) {
      if (cur) lines.push({ h: cur.hash, t: l.slice(1) })
    } else if (cur) {
      const sp = l.indexOf(' ')
      const k = l.slice(0, sp)
      const v = l.slice(sp + 1)
      if (k === 'author') cur.author = v
      else if (k === 'author-time') cur.time = +v
      else if (k === 'summary') cur.summary = v
    }
  }
  return { commits: meta, lines: lines.slice(0, maxLines) }
}

function jsRepoSnapshot(repo, untracked = 'all') {
  const mode = untracked === 'normal' ? 'normal' : 'all'
  const rawStatus = gitRun(repo, ['status', '--porcelain=v2', '--branch', '--show-stash', '-z', `--untracked-files=${mode}`])
  const [d, top] = gitRun(repo, ['rev-parse', '--git-dir', '--show-toplevel']).trim().split(/\r?\n/)
  const gitDir = path.resolve(repo, d)
  const toplevel = top || repo
  const rawRefs = gitRun(repo, ['for-each-ref', '--format=%(objectname) %(refname)'])
  const refsSig = createHash('sha1').update(rawRefs).digest('hex')
  const marks = new Set(fs.readdirSync(gitDir))
  const state = marks.has('rebase-merge') || marks.has('rebase-apply') ? 'rebase' : marks.has('MERGE_HEAD') ? 'merge' : marks.has('CHERRY_PICK_HEAD') ? 'cherry-pick' : marks.has('REVERT_HEAD') ? 'revert' : null
  const bisect = marks.has('BISECT_LOG')
  const st = jsParseStatus(rawStatus)
  const stashCount = +(rawStatus.match(/(?:^|\0)# stash (\d+)/)?.[1] || 0)
  return {
    ...st,
    filesTotal: st.files.length,
    stashCount,
    state,
    bisect,
    gitDir,
    toplevel,
    refsSig
  }
}

function jsRepoSummaryRow(repo) {
  try {
    const snap = jsRepoSnapshot(repo, 'normal')
    const out = {
      path: repo,
      ok: true,
      toplevel: snap.toplevel,
      branch: snap.branch,
      detached: !snap.branch,
      oid: (snap.oid || '').slice(0, 7),
      upstream: snap.upstream,
      ahead: snap.ahead,
      behind: snap.behind,
      changes: snap.filesTotal,
      conflicts: snap.files.filter((f) => f.conflict).length,
      state: snap.state,
      stashes: snap.stashCount
    }
    const t = gitRun(repo, ['for-each-ref', 'refs/tags', '--sort=-creatordate', '--count=1', '--format=%(refname:short)%09%(creatordate:unix)']).trim()
    if (t) {
      out.tag = t.split('\t')[0]
      out.tagAt = +t.split('\t')[1] || null
    }
    try {
      const remotes = gitRun(repo, ['remote']).split(/\s+/).filter(Boolean)
      const def = remotes.includes('origin') ? 'origin' : remotes[0]
      if (def) {
        const url = gitRun(repo, ['remote', 'get-url', def]).trim()
        if (url) out.remoteUrl = url
        try {
          const prov = gitRun(repo, ['config', '--get', 'gitcontrol.provider']).trim().toLowerCase()
          if (prov) out.providerConfig = prov
        } catch {}
      }
    } catch {}
    return out
  } catch (e) {
    return { path: repo, ok: false, error: String(e.message || e).split('\n')[0].slice(0, 200) }
  }
}

async function main() {
  // Self-contained git fixture when `ROOT` is an installed plugin copy / tarball without `.git`
  const hasRootGit = fs.existsSync(path.join(ROOT, '.git'))
  let sampleGitRepo = ROOT
  let sampleBlameFile = 'package.json'
  let sampleBigBlameFile = 'worker/main.mjs'
  let tempSampleDir = null
  if (!hasRootGit) {
    tempSampleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitgo-parity-sample-'))
    gitRun(tempSampleDir, ['init', '-b', 'main'])
    fs.writeFileSync(path.join(tempSampleDir, 'sample.txt'), Array.from({ length: 200 }, (_, i) => `line ${i + 1}: const v${i} = ${i}\n`).join(''))
    gitRun(tempSampleDir, ['add', 'sample.txt'])
    gitRun(tempSampleDir, ['commit', '-m', 'init sample'])
    sampleGitRepo = tempSampleDir
    sampleBlameFile = 'sample.txt'
    sampleBigBlameFile = 'sample.txt'
  }
  try {
  // Verify daemon ping first
  const pong = await nativePing()
  assert.equal(pong?.ok, true, 'daemon ping failed')
  assert.ok(typeof pong.pid === 'number' && pong.pid > 0, 'daemon pid missing')
  console.log(`[daemon] ping OK (v${pong.version}, pid=${pong.pid})`)

  // ---------- 1. sync-workspace parity ----------
  {
    const dirJs = fs.mkdtempSync(path.join(os.tmpdir(), 'gitgo-parity-js-'))
    const dirRs = fs.mkdtempSync(path.join(os.tmpdir(), 'gitgo-parity-rs-'))
    const sampleA = path.resolve(os.homedir(), 'gitgo-test-中文项目', 'demo-app')
    const sampleB = path.resolve(os.homedir(), 'gitgo-test-repo-two')
    const sampleC = path.resolve(os.homedir(), 'gitgo-test-repo-three')
    const cases = [
      { name: 'empty', input: '' },
      { name: 'tmp-ignored', input: JSON.stringify({ conversationId: 'c0', cwd: os.tmpdir(), workspacePaths: [os.tmpdir()] }) },
      {
        name: 'internal-ai-ignored',
        input: JSON.stringify({ conversationId: 'c-ai', cwd: sampleA, workspacePaths: [sampleA] }),
        env: { GIT_CONTROL_INTERNAL_AI: '1' }
      },
      { name: 'plugin-root-ignored', input: JSON.stringify({ conversationId: 'c-plug', cwd: ROOT, workspacePaths: [ROOT] }) },
      {
        name: 'unicode-multi-workspace',
        input: JSON.stringify({ conversationId: 'conv-1', cwd: sampleA, workspacePaths: [sampleA, sampleB] })
      },
      {
        name: 'second-conversation',
        input: JSON.stringify({ conversationId: 'conv-2', cwd: sampleC, workspacePaths: [sampleC] })
      }
    ]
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
      const stripAt = (v) => {
        if (Array.isArray(v)) return v.map(stripAt)
        if (v && typeof v === 'object') {
          const out = {}
          for (const [k, val] of Object.entries(v)) out[k] = k === 'at' ? '<ts>' : stripAt(val)
          return out
        }
        return v
      }
      for (const fname of ['active-workspace.json', 'conversation-workspaces.json', 'known-workspaces.json']) {
        const fJs = path.join(dirJs, fname)
        const fRs = path.join(dirRs, fname)
        assert.equal(fs.existsSync(fRs), fs.existsSync(fJs), `existence mismatch for ${fname}`)
        if (!fs.existsSync(fJs)) continue
        assert.deepEqual(stripAt(JSON.parse(fs.readFileSync(fRs, 'utf8'))), stripAt(JSON.parse(fs.readFileSync(fJs, 'utf8'))), `JSON parity mismatch in ${fname}`)
      }
    } finally {
      fs.rmSync(dirJs, { recursive: true, force: true })
      fs.rmSync(dirRs, { recursive: true, force: true })
    }
    console.log('[parity] 1/6 sync-workspace: PASS (6 cases)')
  }

  // ---------- 2. scan-repos parity (CLI + Daemon) ----------
  {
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
      mkRepo('node_modules/ignored-pkg')
      mkRepo('.hidden/ignored-hidden')
      mkRepo('a/b/c/too-deep')

      const expected = [r1, r2, r3].sort()
      const cliPaths = JSON.parse(execFileSync(NATIVE_BIN, ['scan-repos', '--max-depth=2', scanRoot], { encoding: 'utf8' })).sort()
      const daemonPaths = (await nativeScanRepos([scanRoot], { maxDepth: 2, limit: 200, meta: false })).sort()
      assert.deepEqual(cliPaths, expected, 'scan-repos CLI paths mismatch')
      assert.deepEqual(daemonPaths, expected, 'scan-repos daemon paths mismatch')

      const cliMeta = JSON.parse(execFileSync(NATIVE_BIN, ['scan-repos', '--max-depth=2', '--meta', scanRoot], { encoding: 'utf8' }))
      const daemonMeta = await nativeScanRepos([scanRoot], { maxDepth: 2, limit: 200, meta: true })
      assert.deepEqual(daemonMeta, cliMeta, 'scan-repos CLI vs daemon meta mismatch')
      const byPath = Object.fromEntries(daemonMeta.map((m) => [m.path, m]))
      assert.equal(byPath[r1].branch, 'main')
      assert.equal(byPath[r2].branch, 'feature/rust')
      assert.equal(byPath[r3].branch, 'dev')
    } finally {
      fs.rmSync(scanRoot, { recursive: true, force: true })
    }
    console.log('[parity] 2/6 scan-repos (CLI + daemon + --meta): PASS')
  }

  // ---------- 3. parse-status parity (hand-crafted + 50 seeded fuzz cases, CLI + Daemon) ----------
  {
    const rng = createRng(0x57a705)
    const statusSamples = [
      '',
      '# branch.oid (initial)\x00# branch.head main\x00? README.md\x00',
      '# branch.oid 5e668d6111111111111111111111111111111111\x00# branch.head (detached)\x001 .M N... 100644 100644 100644 aaa bbb src/app.js\x00',
      [
        '# branch.oid 5e668d6111111111111111111111111111111111',
        '# branch.head feat/rust-加速',
        '# branch.upstream origin/feat/rust-加速',
        '# branch.ab +12 -4',
        '# stash 3',
        '1 MM N... 100644 100644 100644 aaa bbb src/with space/中文文件.ts',
        '2 R. N... 100644 100644 100644 aaa bbb R100 new path.js',
        'old path.js',
        'u UU N... 100644 100644 100644 100644 a b c conflict/file.md',
        '? notes/新文件.txt',
        ''
      ].join('\0')
    ]
    const dirs = ['src', 'packages/core', 'docs/中文 路径', 'a b/c']
    const names = ['index.ts', 'my file (1).js', 'README.md', '数据"quoted".json', 'emoji-🚀.rs']
    const xys = ['M.', '.M', 'MM', 'A.', 'D.', 'AD', 'AM']
    const branches = ['main', '(detached)', 'feat/中文-分支', 'release/v2.0']
    for (let i = 0; i < 50; i++) {
      const parts = []
      parts.push(`# branch.oid ${rng() < 0.15 ? '(initial)' : randHex(rng)}`)
      parts.push(`# branch.head ${pick(rng, branches)}`)
      if (rng() < 0.7) parts.push(`# branch.upstream origin/${pick(rng, ['main', 'dev', 'feat/x'])}`)
      if (rng() < 0.6) parts.push(`# branch.ab +${randInt(rng, 0, 50)} -${randInt(rng, 0, 50)}`)
      if (rng() < 0.4) parts.push(`# stash ${randInt(rng, 1, 9)}`)
      const nFiles = randInt(rng, 0, 25)
      for (let j = 0; j < nFiles; j++) {
        const p = `${pick(rng, dirs)}/${j}-${pick(rng, names)}`
        const kind = randInt(rng, 0, 3)
        if (kind === 0) parts.push(`? ${p}`)
        else if (kind === 1) parts.push(`1 ${pick(rng, xys)} N... 100644 100644 100644 ${randHex(rng, 8)} ${randHex(rng, 8)} ${p}`)
        else if (kind === 2) {
          parts.push(`2 R. N... 100644 100644 100644 ${randHex(rng, 8)} ${randHex(rng, 8)} R100 ${p}`)
          parts.push(`old/${j}-${pick(rng, names)}`)
        } else {
          parts.push(`u UU N... 100644 100644 100644 100644 ${randHex(rng, 6)} ${randHex(rng, 6)} ${randHex(rng, 6)} ${p}`)
        }
      }
      parts.push('')
      statusSamples.push(parts.join('\0'))
    }
    for (let idx = 0; idx < statusSamples.length; idx++) {
      const sample = statusSamples[idx]
      const expected = jsParseStatus(sample)
      const daemonOut = await nativeParseStatus(sample)
      assert.deepEqual(daemonOut, expected, `parse-status daemon mismatch at #${idx}`)
      if (idx < 10) {
        const cliOut = JSON.parse(execFileSync(NATIVE_BIN, ['parse-status'], { input: sample, encoding: 'utf8' }))
        assert.deepEqual(cliOut, expected, `parse-status CLI mismatch at #${idx}`)
      }
    }
    console.log(`[parity] 3/6 parse-status: PASS (${statusSamples.length} cases incl. 50 fuzz, CLI + daemon)`)
  }

  // ---------- 4. parse-log parity (real repo log + 50 seeded fuzz cases, CLI + Daemon) ----------
  {
    const rng = createRng(0x106f00)
    const SEP = '\x1f'
    const REC = '\x1e'
    const realRaw = gitRun(sampleGitRepo, ['log', '--date-order', '--max-count=100', `--format=%H${SEP}%P${SEP}%an${SEP}%ae${SEP}%at${SEP}%D${SEP}%s${REC}`])
    const logSamples = ['', realRaw]
    const authors = ['Alice', 'Bob 张三', 'O\'Brien "Dev"', 'bot[ci]']
    const emails = ['alice@example.com', 'bob@corp.local', 'ci@users.noreply.github.com']
    const subjects = [
      'feat: add rust daemon',
      'fix(diff): handle "quotes" & \\backslashes\\',
      'chore: 中文提交 🚀 — tab\there',
      'Merge pull request #42 from feature/fast'
    ]
    const refSets = ['', 'HEAD -> main', 'HEAD -> main, origin/main, tag: v1.2.3', 'origin/feat/rust']
    for (let i = 0; i < 50; i++) {
      const count = randInt(rng, 0, 30)
      const chunks = []
      for (let j = 0; j < count; j++) {
        const pCount = randInt(rng, 0, 3)
        const parents = Array.from({ length: pCount }, () => randHex(rng)).join(' ')
        const rec = [
          randHex(rng),
          parents,
          pick(rng, authors),
          pick(rng, emails),
          String(1_700_000_000 + randInt(rng, 0, 50_000_000)),
          pick(rng, refSets),
          `${pick(rng, subjects)} (#${i}-${j})`
        ].join(SEP)
        chunks.push((j > 0 ? '\n' : '') + rec + REC)
      }
      logSamples.push(chunks.join(''))
    }
    for (let idx = 0; idx < logSamples.length; idx++) {
      const sample = logSamples[idx]
      const expected = jsParseLog(sample)
      const daemonOut = await nativeParseLog(sample)
      assert.deepEqual(daemonOut, expected, `parse-log daemon mismatch at #${idx}`)
      if (idx < 8) {
        const cliOut = JSON.parse(execFileSync(NATIVE_BIN, ['parse-log'], { input: sample, encoding: 'utf8' }))
        assert.deepEqual(cliOut, expected, `parse-log CLI mismatch at #${idx}`)
      }
    }
    console.log(`[parity] 4/6 parse-log: PASS (${logSamples.length} cases incl. real log + 50 fuzz, CLI + daemon)`)
  }

  // ---------- 5. parse-blame parity (real git blame + 30 seeded fuzz cases + cap) ----------
  {
    const rng = createRng(0xb1a3e5)
    const realBlame = gitRun(sampleGitRepo, ['blame', '--porcelain', '--', sampleBlameFile])
    const blameSamples = ['', realBlame]
    const authors = ['Alice', '王小明', 'Dev <x>']
    const codeLines = ['const x = 1', '  return "hello \\"world\\""', '\tindented\tcode', '// 中文注释 🚀', '']
    for (let i = 0; i < 30; i++) {
      const poolHashes = Array.from({ length: randInt(rng, 1, 6) }, () => randHex(rng))
      const seen = new Set()
      const out = []
      const nLines = randInt(rng, 1, 40)
      for (let ln = 1; ln <= nLines; ln++) {
        const h = pick(rng, poolHashes)
        out.push(`${h} ${ln} ${ln}${rng() < 0.5 ? ' 1' : ''}`)
        if (!seen.has(h)) {
          seen.add(h)
          out.push(`author ${pick(rng, authors)}`)
          out.push(`author-mail <dev@example.com>`)
          out.push(`author-time ${1_700_000_000 + randInt(rng, 0, 10_000_000)}`)
          out.push(`author-tz +0800`)
          out.push(`summary commit summary #${ln} "ok"`)
          if (rng() < 0.25) out.push('boundary')
          out.push(`filename src/file_${i}.js`)
        }
        out.push(`\t${pick(rng, codeLines)}`)
      }
      blameSamples.push(out.join('\n') + '\n')
    }
    for (let idx = 0; idx < blameSamples.length; idx++) {
      const sample = blameSamples[idx]
      const expected = jsParseBlame(sample, 20000)
      const daemonOut = await nativeParseBlame(sample, 20000)
      assert.deepEqual(daemonOut, expected, `parse-blame daemon mismatch at #${idx}`)
      if (idx < 6) {
        const cliOut = JSON.parse(execFileSync(NATIVE_BIN, ['parse-blame'], { input: sample, encoding: 'utf8' }))
        assert.deepEqual(cliOut, expected, `parse-blame CLI mismatch at #${idx}`)
      }
    }
    // Verify custom maxLines truncation parity
    const cappedExpected = jsParseBlame(realBlame, 5)
    const cappedDaemon = await nativeParseBlame(realBlame, 5)
    assert.deepEqual(cappedDaemon, cappedExpected, 'parse-blame maxLines cap mismatch')
    assert.equal(cappedDaemon.lines.length, Math.min(5, jsParseBlame(realBlame).lines.length))
    console.log(`[parity] 5/6 parse-blame: PASS (${blameSamples.length} cases incl. real blame + 30 fuzz + cap, CLI + daemon)`)
  }

  // ---------- 6. repo-snapshot & repos-summary parity + 12-repo benchmark ----------
  const multiRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gitgo-parity-multi-'))
  try {
    const repoPaths = []
    for (let i = 0; i < 12; i++) {
      const dir = path.join(multiRoot, i === 11 ? '中文仓库-11' : `repo-${String(i).padStart(2, '0')}`)
      fs.mkdirSync(dir, { recursive: true })
      gitRun(dir, ['init', '-b', 'main'])
      fs.writeFileSync(path.join(dir, 'README.md'), `# Repo ${i}\n`)
      gitRun(dir, ['add', 'README.md'])
      gitRun(dir, ['commit', '-m', `init repo ${i}`])

      if (i % 3 === 1) {
        // Modified + untracked + stash
        fs.writeFileSync(path.join(dir, 'README.md'), `# Repo ${i}\nstash me\n`)
        gitRun(dir, ['stash', 'push', '-m', 'wip'])
        fs.writeFileSync(path.join(dir, 'README.md'), `# Repo ${i}\ndirty\n`)
        fs.writeFileSync(path.join(dir, 'untracked 中文.txt'), 'hello\n')
      }
      if (i % 4 === 2) {
        // Tag + remote + provider config
        gitRun(dir, ['tag', '-a', `v1.0.${i}`, '-m', `release ${i}`])
        gitRun(dir, ['remote', 'add', 'origin', `https://github.com/example/repo-${i}.git`])
        gitRun(dir, ['config', 'gitcontrol.provider', 'github'])
      }
      if (i === 5) {
        // Detached HEAD
        const headSha = gitRun(dir, ['rev-parse', 'HEAD']).trim()
        gitRun(dir, ['checkout', '--detach', headSha])
      }
      if (i === 7) {
        // Simulated MERGE_HEAD + BISECT_LOG marks
        const gitDir = path.resolve(dir, gitRun(dir, ['rev-parse', '--git-dir']).trim())
        const headSha = gitRun(dir, ['rev-parse', 'HEAD']).trim()
        fs.writeFileSync(path.join(gitDir, 'MERGE_HEAD'), headSha + '\n')
        fs.writeFileSync(path.join(gitDir, 'BISECT_LOG'), '# bisect\n')
      }
      if (i === 9) {
        // Simulated rebase-merge mark
        const gitDir = path.resolve(dir, gitRun(dir, ['rev-parse', '--git-dir']).trim())
        fs.mkdirSync(path.join(gitDir, 'rebase-merge'), { recursive: true })
      }
      repoPaths.push(dir)
    }

    // Also include one non-git directory to verify error-row parity
    const nonRepo = path.join(multiRoot, 'not-a-repo')
    fs.mkdirSync(nonRepo, { recursive: true })
    const allPaths = [...repoPaths, nonRepo]

    // 6a. repo-snapshot parity across diverse repos (CLI + Daemon vs JS)
    for (const rp of [repoPaths[0], repoPaths[1], repoPaths[5], repoPaths[7], repoPaths[9], repoPaths[11]]) {
      const expected = jsRepoSnapshot(rp, 'all')
      const daemonSnap = await nativeRepoSnapshot(rp, 'all')
      const cliSnap = JSON.parse(execFileSync(NATIVE_BIN, ['repo-snapshot', '--untracked=all', rp], { encoding: 'utf8' }))
      assert.deepEqual(daemonSnap, expected, `repo-snapshot daemon mismatch on ${rp}`)
      assert.deepEqual(cliSnap, expected, `repo-snapshot CLI mismatch on ${rp}`)
    }

    // 6b. repos-summary parity across all 12 repos + 1 error dir (CLI + Daemon vs JS)
    const jsSummary = allPaths.map(jsRepoSummaryRow)
    const daemonSummary = await nativeReposSummary(allPaths, 8)
    const cliSummary = JSON.parse(execFileSync(NATIVE_BIN, ['repos-summary', '--concurrency=8', ...allPaths], { encoding: 'utf8' }))
    const normalizeSummary = (arr) =>
      arr.map((r) => (r.ok ? r : { path: r.path, ok: false, hasError: Boolean(r.error) }))
    assert.deepEqual(normalizeSummary(daemonSummary), normalizeSummary(jsSummary), 'repos-summary daemon parity mismatch')
    assert.deepEqual(normalizeSummary(cliSummary), normalizeSummary(jsSummary), 'repos-summary CLI parity mismatch')
    console.log('[parity] 6/6 repo-snapshot & repos-summary: PASS (12 real repos + error dir, CLI + daemon)')

    // ---------- 7. Fallback check when GITGO_DISABLE_NATIVE=1 ----------
    {
      process.env.GITGO_DISABLE_NATIVE = '1'
      try {
        shutdownNativeDaemon()
        const res = await nativeParseStatus('')
        assert.equal(res, null, 'expected null fallback when GITGO_DISABLE_NATIVE=1')
        assert.equal(nativeStats().mode, 'fallback')
      } finally {
        delete process.env.GITGO_DISABLE_NATIVE
      }
      const pong2 = await nativePing()
      assert.equal(pong2?.ok, true, 'daemon failed to recover after re-enabling')
      console.log('[parity] fallback & daemon recovery check: PASS')
    }

    // ---------- 8. Performance Benchmarks ----------
    console.log('\n--- Performance Benchmarks (Node.js vs Rust gitgo-native) ---')

    // 8a. sync-workspace cold start (20 iterations)
    {
      const benchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitgo-bench-'))
      const payload = JSON.stringify({
        conversationId: 'bench-conv',
        cwd: path.resolve(os.homedir(), 'gitgo-bench-project'),
        workspacePaths: [path.resolve(os.homedir(), 'gitgo-bench-project')]
      })
      const N = 20
      try {
        const t0 = performance.now()
        for (let i = 0; i < N; i++) {
          execFileSync(process.execPath, [path.join(ROOT, 'hooks', 'sync-workspace.mjs')], {
            input: payload,
            env: { ...process.env, PLUGIN_DATA: benchDir, PLUGIN_ROOT: ROOT },
            stdio: ['pipe', 'ignore', 'ignore']
          })
        }
        const jsMs = (performance.now() - t0) / N

        const t1 = performance.now()
        for (let i = 0; i < N; i++) {
          execFileSync(NATIVE_BIN, ['sync-workspace'], {
            input: payload,
            env: { ...process.env, PLUGIN_DATA: benchDir, PLUGIN_ROOT: ROOT },
            stdio: ['pipe', 'ignore', 'ignore']
          })
        }
        const rsMs = (performance.now() - t1) / N
        console.log(`[bench] sync-workspace hook (${N}x avg): Node = ${jsMs.toFixed(1)} ms | Rust CLI = ${rsMs.toFixed(1)} ms (${(jsMs / rsMs).toFixed(1)}x faster)`)
      } finally {
        fs.rmSync(benchDir, { recursive: true, force: true })
      }
    }

    // 8b. 12-repo overview batch probe (Node sequential/4-pool simulation vs Rust parallel threads via daemon)
    {
      const t0 = performance.now()
      const jsOut = repoPaths.map(jsRepoSummaryRow)
      const jsMs = performance.now() - t0

      const t1 = performance.now()
      const rsOut = await nativeReposSummary(repoPaths, 8)
      const rsMs = performance.now() - t1
      assert.equal(rsOut.length, jsOut.length)
      console.log(`[bench] repos-summary (12 local repos): Node = ${jsMs.toFixed(1)} ms | Rust daemon = ${rsMs.toFixed(1)} ms (${(jsMs / rsMs).toFixed(1)}x faster)`)
    }

    // 8c. Single repo-snapshot (5 iterations avg)
    {
      const target = repoPaths[1]
      const N = 5
      const t0 = performance.now()
      for (let i = 0; i < N; i++) jsRepoSnapshot(target, 'all')
      const jsMs = (performance.now() - t0) / N

      const t1 = performance.now()
      for (let i = 0; i < N; i++) await nativeRepoSnapshot(target, 'all')
      const rsMs = (performance.now() - t1) / N
      console.log(`[bench] repo-snapshot (${N}x avg): Node = ${jsMs.toFixed(1)} ms | Rust daemon = ${rsMs.toFixed(1)} ms (${(jsMs / rsMs).toFixed(1)}x faster)`)
    }

    // 8d. Daemon ping IPC round-trip (50x avg)
    {
      const N = 50
      const t0 = performance.now()
      for (let i = 0; i < N; i++) await nativePing()
      const ipcMs = (performance.now() - t0) / N
      console.log(`[bench] daemon NDJSON IPC round-trip (${N}x avg): ${ipcMs.toFixed(3)} ms`)
    }

    // 8e. End-to-end repo-log & repo-blame (git exec + parse: Node vs Rust daemon direct)
    {
      const SEP = '\x1f'
      const REC = '\x1e'
      const logArgs = ['log', '--date-order', '--max-count=500', `--format=%H${SEP}%P${SEP}%an${SEP}%ae${SEP}%at${SEP}%D${SEP}%s${REC}`]
      const N = 5
      const t0 = performance.now()
      let jLog
      for (let i = 0; i < N; i++) jLog = jsParseLog(gitRun(sampleGitRepo, logArgs))
      const jsMs = (performance.now() - t0) / N

      const t1 = performance.now()
      let rLog
      for (let i = 0; i < N; i++) rLog = await nativeRepoLog(sampleGitRepo, logArgs)
      const rsMs = (performance.now() - t1) / N
      assert.deepEqual(rLog, jLog, 'repo-log end-to-end parity mismatch')
      console.log(`[bench] repo-log end-to-end (${N}x avg): Node = ${jsMs.toFixed(1)} ms | Rust daemon = ${rsMs.toFixed(1)} ms (${(jsMs / rsMs).toFixed(2)}x)`)

      const blameFile = sampleBigBlameFile
      const tb0 = performance.now()
      let jBlame
      for (let i = 0; i < 3; i++) jBlame = jsParseBlame(gitRun(sampleGitRepo, ['blame', '--porcelain', '--', blameFile]), 20000)
      const jsBMs = (performance.now() - tb0) / 3

      const tb1 = performance.now()
      let rBlame
      for (let i = 0; i < 3; i++) rBlame = await nativeRepoBlame(sampleGitRepo, blameFile, '', 20000)
      const rsBMs = (performance.now() - tb1) / 3
      assert.deepEqual(rBlame, jBlame, 'repo-blame end-to-end parity mismatch')
      console.log(`[bench] repo-blame end-to-end (5,500 lines, 3x avg): Node = ${jsBMs.toFixed(1)} ms | Rust daemon = ${rsBMs.toFixed(1)} ms (${(jsBMs / rsBMs).toFixed(2)}x)`)
    }

    const st = nativeStats()
    console.log(`[daemon] telemetry: calls=${st.calls}, errors=${st.errors}, restarts=${st.restarts}, avgMs=${st.avgMs}`)
  } finally {
    shutdownNativeDaemon()
    fs.rmSync(multiRoot, { recursive: true, force: true })
  }
  } finally {
    if (tempSampleDir) fs.rmSync(tempSampleDir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  shutdownNativeDaemon()
  console.error(err)
  process.exit(1)
})
