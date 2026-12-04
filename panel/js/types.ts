/** Shared TypeScript data contracts for GitGo panel core engines & worker bridge. */

export type TranslateFn = (key: string, vars?: Record<string, string | number>) => string

export interface CommitItem {
  hash: string
  parents: string[]
  refs: string[]
  subject: string
  author: string
  email?: string
  time: number
  match?: string[]
  matchFile?: string
  matchRef?: string
}

export interface PickedRef {
  name: string
  isHead: boolean
  isRemote: boolean
  isTag: boolean
}

export interface LaneMeta {
  id: number
  name: string
  isHead: boolean
  isRemote: boolean
  isTag: boolean
  isMergedTrack: boolean
  mergedInto: string
  color: number
  tipHash: string
  tipSubject: string
  tipAuthor: string
  tipTime: number
  commits: number
}

/** [fromCol, fromY, toCol, toY, colorIdx, laneId] */
export type GraphEdge = [number, number | 'mid' | 'bottom', number, number | 'mid' | 'bottom', number, number]

export interface GraphRow {
  col: number
  color: number
  laneId: number
  edges: GraphEdge[]
  before: string[]
  after: string[]
  lanes: number
}

export interface GraphRowsWithMeta extends Array<GraphRow> {
  laneMeta?: Map<number, LaneMeta>
}

export interface SerializedGraphLayout {
  rows: GraphRow[]
  laneMetaEntries: Array<[number, LaneMeta]>
}

export type DiffLineKind = 'add' | 'del' | 'ctx'

export interface DiffLine {
  k: DiffLineKind
  o?: number
  n?: number
  t: string
  noEol?: boolean
  mark?: unknown[]
}

export interface DiffHunk {
  oldStart: number
  newStart: number
  oldCount: number
  newCount: number
  context: string
  lines: DiffLine[]
  patch: number
}

export interface DiffFile {
  path: string
  oldPath: string
  badges: string[]
  hunks: DiffHunk[]
  add: number
  del: number
  binary: boolean
}

export interface PairedDiffLine {
  left: DiffLine | null
  right: DiffLine | null
  changed?: boolean
}

export interface WordMarkSegment {
  prefix: string
  mid: string
  suffix: string
}

export interface StatusFileItem {
  path: string
  orig?: string
  x: string
  y: string
  conflict?: boolean
  untracked?: boolean
  staged?: boolean
  unstaged?: boolean
}

export interface RepoStatus {
  branch?: string
  oid?: string
  upstream?: string
  ahead?: number
  behind?: number
  state?: string
  files?: StatusFileItem[]
}

export interface FocusTarget {
  kind: 'file' | 'commit' | 'mr' | 'job'
  file?: string
  staged?: boolean
  commit?: string
  subject?: string
  ref?: string
  title?: string
  pipelineName?: string
  jobName?: string
  state?: string
}

export interface SyncDescriptorBase {
  kind: 'diverged' | 'pull' | 'push' | 'publish' | 'fetch'
  op: 'pull' | 'push' | 'fetch'
  icon: string
  label: string
  badge: string
  tone: 'warn' | 'pull' | 'push' | 'idle'
  title: string
}

export interface AiContextInput {
  repo: string
  status: RepoStatus | null
  tab: string
  mode: string
  activeFocus: FocusTarget | null
}

export interface VirtualRange {
  start: number
  end: number
  topPx: number
  bottomPx: number
}

export type ComputeWorkerRequest =
  | { id: number; op: 'layoutGraph'; commits: CommitItem[]; currentBranch: string; localNames: string[] }
  | { id: number; op: 'parseDiff'; text: string }

export type ComputeWorkerResponse =
  | { id: number; ok: true; data: SerializedGraphLayout | DiffFile[] }
  | { id: number; ok: false; error: string }
