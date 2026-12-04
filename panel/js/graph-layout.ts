/**
 * Pure commit graph swimlane layout & branch metadata extraction.
 * Zero DOM or global-state dependency: runs identically in Web Worker, browser main thread, and Node unit tests.
 */
import type {
  CommitItem,
  GraphEdge,
  GraphRow,
  GraphRowsWithMeta,
  LaneMeta,
  PickedRef,
  SerializedGraphLayout
} from './types.ts'

export const LANE_COLORS = [
  '#f97316',
  '#10b981',
  '#06b6d4',
  '#a855f7',
  '#eab308',
  '#ec4899',
  '#3b82f6',
  '#84cc16'
] as const

export function pickBranchFromRefs(refs: string[] = [], localNames?: ReadonlySet<string> | null): PickedRef | null {
  if (!Array.isArray(refs) || !refs.length) return null
  for (const r of refs) {
    if (r.startsWith('HEAD -> ')) return { name: r.slice(8), isHead: true, isRemote: false, isTag: false }
  }
  for (const r of refs) {
    if (r === 'HEAD' || r.startsWith('tag: ')) continue
    if (localNames?.has(r)) return { name: r, isHead: false, isRemote: false, isTag: false }
  }
  for (const r of refs) {
    if (r === 'HEAD' || r.startsWith('tag: ')) continue
    const isRemote = r.includes('/') && !localNames?.has(r)
    return { name: r, isHead: false, isRemote, isTag: false }
  }
  for (const r of refs) {
    if (r.startsWith('tag: ')) return { name: r.slice(5), isHead: false, isRemote: false, isTag: true }
  }
  return null
}

export function extractMergedBranchName(subject = ''): string {
  const s = String(subject || '').trim()
  let m = /^Merge (?:remote-tracking )?branch ['"]([^'"]+)['"]/i.exec(s)
  if (m) return m[1]
  m = /^Merge pull request #\d+ from [^\s/]+\/([^\s]+)/i.exec(s)
  if (m) return m[1]
  m = /^Merge branch ([^\s]+) into /i.exec(s)
  if (m) return m[1]
  return ''
}

interface ActiveLane {
  h: string
  c: number
  id: number
}

export function computeGraphLayout(
  commits: readonly CommitItem[],
  currentBranch = '',
  localNames?: ReadonlySet<string> | null
): SerializedGraphLayout {
  let lanes: ActiveLane[] = []
  let nextColor = 0
  let nextLaneId = 1
  const laneMeta = new Map<number, LaneMeta>()
  const rows: GraphRow[] = []

  for (const c of commits) {
    const top = lanes
    let col = top.findIndex((l) => l.h === c.hash)
    const hadTop = col !== -1
    const work: Array<ActiveLane | null> = top.slice()
    const picked = pickBranchFromRefs(c.refs, localNames)

    if (!hadTop) {
      col = work.length
      const lid = nextLaneId++
      const ci = nextColor++
      work.push({ h: c.hash, c: ci, id: lid })
      laneMeta.set(lid, {
        id: lid,
        name: picked?.name || (col === 0 && currentBranch ? currentBranch : ''),
        isHead: Boolean(picked?.isHead),
        isRemote: Boolean(picked?.isRemote),
        isTag: Boolean(picked?.isTag),
        isMergedTrack: false,
        mergedInto: '',
        color: ci,
        tipHash: c.hash,
        tipSubject: c.subject || '',
        tipAuthor: c.author || '',
        tipTime: c.time || 0,
        commits: 1
      })
    } else {
      const active = work[col]!
      const m = laneMeta.get(active.id)
      if (m) {
        m.commits++
        if (!m.tipHash) {
          m.tipHash = c.hash
          m.tipSubject = c.subject || ''
          m.tipAuthor = c.author || ''
          m.tipTime = c.time || 0
        }
        if (
          picked &&
          (!m.name || (m.isRemote && !picked.isRemote) || (m.isTag && !picked.isTag) || picked.isHead)
        ) {
          m.name = picked.name
          m.isHead = m.isHead || Boolean(picked.isHead)
          m.isRemote = Boolean(picked.isRemote)
          m.isTag = Boolean(picked.isTag)
        }
      }
    }

    const curLane = work[col]!
    const color = curLane.c
    const laneId = curLane.id
    const curMeta = laneMeta.get(laneId)
    const edges: GraphEdge[] = []
    const merging: number[] = []
    for (let i = 0; i < top.length; i++) {
      if (i !== col && top[i].h === c.hash) merging.push(i)
    }
    if (hadTop) edges.push([col, 0, col, 'mid', color, laneId])
    for (const i of merging) edges.push([i, 0, col, 'mid', top[i].c, top[i].id])
    for (const i of merging) work[i] = null

    const targets: Array<[number, number, number]> = []
    if (c.parents.length) {
      const p0 = c.parents[0]
      const k = work.findIndex((l, i) => l !== null && i !== col && l.h === p0)
      if (k !== -1) {
        work[col] = null
        targets.push([k, work[k]!.c, laneId])
      } else {
        work[col] = { h: p0, c: color, id: laneId }
        targets.push([col, color, laneId])
      }
      for (let pi = 1; pi < c.parents.length; pi++) {
        const p = c.parents[pi]
        let j = work.findIndex((l) => l !== null && l.h === p)
        if (j === -1) {
          j = work.length
          const subLid = nextLaneId++
          const subColor = nextColor++
          work.push({ h: p, c: subColor, id: subLid })
          const mergedName = extractMergedBranchName(c.subject)
          laneMeta.set(subLid, {
            id: subLid,
            name: mergedName,
            isHead: false,
            isRemote: false,
            isTag: false,
            isMergedTrack: true,
            mergedInto: curMeta?.name || '',
            color: subColor,
            tipHash: '',
            tipSubject: '',
            tipAuthor: '',
            tipTime: 0,
            commits: 0
          })
        }
        targets.push([j, work[j]!.c, work[j]!.id])
      }
    } else {
      work[col] = null
    }

    const newIdx: number[] = []
    const next: ActiveLane[] = []
    for (let i = 0; i < work.length; i++) {
      const l = work[i]
      if (l) {
        newIdx[i] = next.length
        next.push(l)
      }
    }
    for (let i = 0; i < top.length; i++) {
      const l = top[i]
      if (i === col || merging.includes(i) || !work[i] || work[i] !== l) continue
      edges.push([i, 0, newIdx[i], 'bottom', l.c, l.id])
    }
    for (const [t, tc, tlid] of targets) {
      const edgeColor = t === col || tc === color ? color : tc
      const edgeLid = t === col ? laneId : tlid
      edges.push([col, 'mid', newIdx[t], 'bottom', edgeColor, edgeLid])
    }

    rows.push({
      col,
      color,
      laneId,
      edges,
      before: top.map((l) => l.h),
      after: next.map((l) => l.h),
      lanes: Math.max(top.length, next.length, col + 1)
    })
    lanes = next
  }

  return { rows, laneMetaEntries: [...laneMeta.entries()] }
}

export function hydrateGraphLayout(serialized: SerializedGraphLayout): GraphRowsWithMeta {
  const rows: GraphRowsWithMeta = serialized.rows
  rows.laneMeta = new Map(serialized.laneMetaEntries)
  return rows
}

export function layoutGraphSync(
  commits: readonly CommitItem[],
  currentBranch = '',
  localNames?: ReadonlySet<string> | null
): GraphRowsWithMeta {
  return hydrateGraphLayout(computeGraphLayout(commits, currentBranch, localNames))
}

/** Stack-safe O(n) graph width calculation (safe for 10,000+ commits). */
export function computeGraphWidth(rows: readonly GraphRow[], maxLanes: number, laneW: number): number {
  let maxRowLanes = 1
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].lanes > maxRowLanes) maxRowLanes = rows[i].lanes
  }
  return 9 + (Math.min(maxLanes, maxRowLanes) - 1) * laneW + 12
}

export function computeRowSignature(
  c: CommitItem,
  row: GraphRow | null | undefined,
  width: number,
  open: boolean,
  names: string,
  agoText: string,
  wipAbove: boolean,
  pickTag: string
): string {
  return [
    c.refs.join(','),
    open ? 1 : 0,
    width,
    names,
    agoText,
    wipAbove ? 1 : 0,
    pickTag || '',
    row ? `${row.color}:${row.col}:${JSON.stringify(row.edges)}` : '-'
  ].join('|')
}
