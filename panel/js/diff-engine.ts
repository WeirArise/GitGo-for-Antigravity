/**
 * Pure unified diff parser, line pairing, word-level change bounds & hunk splitter.
 * Zero DOM dependency: runs identically in Web Worker, browser main thread, and Node unit tests.
 */
import type { DiffFile, DiffHunk, DiffLine, PairedDiffLine, WordMarkSegment } from './types.ts'

/** Default per-file progressive render budget for chunked lazy diff mounting. */
export const DIFF_INITIAL_LINES = 400
export const DIFF_CHUNK_LINES = 400

const LOCKFILE_RE =
  /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|composer\.lock|Gemfile\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|go\.sum|shrinkwrap\.yaml)$|\.min\.(?:js|css)$/i

/** Detect bulky dependency lockfiles or minified bundles suitable for 1-line default collapse. */
export function isGeneratedLockfile(filePath: string): boolean {
  return LOCKFILE_RE.test(String(filePath || '').trim())
}

/** Split a unified diff into individual apply-ready hunk patches. */
export function splitHunks(text: string): string[] {
  const hunks: Array<{ lines: string[]; header: string[] }> = []
  let header: string[] = []
  let cur: { lines: string[]; header: string[] } | null = null
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git')) {
      header = [line]
      cur = null
    } else if (line.startsWith('@@')) {
      cur = { lines: [line], header: header.slice() }
      hunks.push(cur)
    } else if (cur) {
      if (line !== '') cur.lines.push(line)
    } else {
      header.push(line)
    }
  }
  return hunks.map((x) => [...x.header, ...x.lines].join('\n') + '\n')
}

/** Parse a unified diff into structured files -> hunks -> lines. */
export function parseDiff(text: string): DiffFile[] {
  const files: DiffFile[] = []
  let file: DiffFile | null = null
  let hunk: DiffHunk | null = null
  let o = 0
  let n = 0
  let patch = -1

  const createFile = (): DiffFile => {
    const f: DiffFile = { path: '', oldPath: '', badges: [], hunks: [], add: 0, del: 0, binary: false }
    files.push(f)
    hunk = null
    return f
  }

  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git')) {
      file = createFile()
      const m = line.match(/^diff --git a\/(.*) b\/(.*)$/)
      if (m) {
        file.oldPath = m[1]
        file.path = m[2]
      }
    } else if (!file && (line.startsWith('--- ') || line.startsWith('@@'))) {
      file = createFile()
    }
    if (!file) continue
    if (line.startsWith('diff --git') || line.startsWith('index ')) continue
    if (line.startsWith('--- ')) {
      const p = line.slice(4).replace(/^a\//, '')
      if (p !== '/dev/null' && p !== 'NUL') file.oldPath = p
    } else if (line.startsWith('+++ ')) {
      const p = line.slice(4).replace(/^b\//, '')
      if (p !== '/dev/null' && p !== 'NUL') file.path = p
      else file.path = file.oldPath
    } else if (line.startsWith('new file')) {
      file.badges.push('new')
    } else if (line.startsWith('deleted file')) {
      file.badges.push('deleted')
    } else if (line.startsWith('rename from') || line.startsWith('similarity')) {
      if (!file.badges.includes('renamed')) file.badges.push('renamed')
    } else if (line.startsWith('Binary files')) {
      file.binary = true
    } else if (line.startsWith('@@')) {
      const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/)
      if (m) {
        o = +m[1]
        n = +m[3]
      }
      hunk = {
        oldStart: o,
        newStart: n,
        newCount: m ? +(m[4] ?? 1) : 0,
        oldCount: m ? +(m[2] ?? 1) : 0,
        context: m ? m[5] : line,
        lines: [],
        patch: ++patch
      }
      file.hunks.push(hunk)
    } else if (hunk && line.startsWith('+')) {
      hunk.lines.push({ k: 'add', n: n++, t: line.slice(1) })
      file.add++
    } else if (hunk && line.startsWith('-')) {
      hunk.lines.push({ k: 'del', o: o++, t: line.slice(1) })
      file.del++
    } else if (hunk && line.startsWith(' ')) {
      hunk.lines.push({ k: 'ctx', o: o++, n: n++, t: line.slice(1) })
    } else if (hunk && line.startsWith('\\')) {
      const last = hunk.lines[hunk.lines.length - 1]
      if (last) last.noEol = true
    }
  }
  return files.filter((f) => f.hunks.length || f.binary || f.badges.length)
}

/** Compute the changed middle segment against its paired line; returns null if identical or near-total rewrite (>85%). */
export function computeWordMark(text: string, other: string | null | undefined): WordMarkSegment | null {
  if (other == null || text === other) return null
  let p = 0
  while (p < text.length && p < other.length && text[p] === other[p]) p++
  let q = 0
  while (q < text.length - p && q < other.length - p && text[text.length - 1 - q] === other[other.length - 1 - q]) q++
  const mid = text.slice(p, text.length - q)
  if (!mid || mid.length > text.length * 0.85) return null
  return {
    prefix: text.slice(0, p),
    mid,
    suffix: text.slice(text.length - q)
  }
}

/** Pair consecutive deleted and added runs for side-by-side alignment and word-level diffing. */
export function pairLines(lines: readonly DiffLine[]): PairedDiffLine[] {
  const out: PairedDiffLine[] = []
  for (let i = 0; i < lines.length; ) {
    if (lines[i].k !== 'del') {
      out.push({ left: lines[i].k === 'ctx' ? lines[i] : null, right: lines[i] })
      i++
      continue
    }
    const dels: DiffLine[] = []
    while (i < lines.length && lines[i].k === 'del') dels.push(lines[i++])
    const adds: DiffLine[] = []
    while (i < lines.length && lines[i].k === 'add') adds.push(lines[i++])
    const maxLen = Math.max(dels.length, adds.length)
    for (let k = 0; k < maxLen; k++) {
      out.push({ left: dels[k] || null, right: adds[k] || null, changed: true })
    }
  }
  return out
}
