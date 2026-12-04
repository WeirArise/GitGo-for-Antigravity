/**
 * Inline Blob Web Worker scheduler with automatic CSP-safe main-thread fallback.
 * Offloads large commit graph layouts (>= 250 commits) and large diffs (>= 40 KB).
 */
import { parseDiff } from './diff-engine.ts'
import { hydrateGraphLayout, layoutGraphSync } from './graph-layout.ts'
import type {
  CommitItem,
  ComputeWorkerRequest,
  ComputeWorkerResponse,
  DiffFile,
  GraphRowsWithMeta,
  SerializedGraphLayout
} from './types.ts'

declare const __GITGO_WORKER_SRC__: string

export const WORKER_COMMIT_THRESHOLD = 250
export const WORKER_DIFF_BYTES_THRESHOLD = 40_000

let worker: Worker | null = null
let workerDisabled = false
let nextReqId = 1
const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>()

function failAllPending(reason: string): void {
  for (const [, p] of pending) {
    clearTimeout(p.timer)
    p.reject(new Error(reason))
  }
  pending.clear()
}

function getWorker(): Worker | null {
  if (workerDisabled) return null
  if (worker) return worker
  if (typeof Worker === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') {
    workerDisabled = true
    return null
  }
  const src = typeof __GITGO_WORKER_SRC__ === 'string' ? __GITGO_WORKER_SRC__ : ''
  if (!src) {
    workerDisabled = true
    return null
  }
  try {
    const blob = new Blob([src], { type: 'text/javascript' })
    const url = URL.createObjectURL(blob)
    const w = new Worker(url)
    URL.revokeObjectURL(url)
    w.onmessage = (ev: MessageEvent<ComputeWorkerResponse>) => {
      const msg = ev.data
      if (!msg || typeof msg.id !== 'number') return
      const entry = pending.get(msg.id)
      if (!entry) return
      pending.delete(msg.id)
      clearTimeout(entry.timer)
      if (msg.ok) entry.resolve(msg.data)
      else entry.reject(new Error(msg.error || 'Worker compute failed'))
    }
    w.onerror = () => {
      workerDisabled = true
      try {
        w.terminate()
      } catch {}
      worker = null
      failAllPending('Worker blocked or crashed; falling back to main thread')
    }
    worker = w
    return worker
  } catch {
    workerDisabled = true
    return null
  }
}

function dispatchToWorker<T>(req: ComputeWorkerRequest, timeoutMs = 6000): Promise<T> {
  const w = getWorker()
  if (!w) return Promise.reject(new Error('Worker unavailable'))
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(req.id)
      reject(new Error('Worker timeout'))
    }, timeoutMs)
    pending.set(req.id, { resolve: resolve as (v: unknown) => void, reject, timer })
    try {
      w.postMessage(req)
    } catch (e) {
      pending.delete(req.id)
      clearTimeout(timer)
      workerDisabled = true
      reject(e instanceof Error ? e : new Error(String(e)))
    }
  })
}

export function isComputeWorkerActive(): boolean {
  return !workerDisabled && worker !== null
}

export async function computeLayoutAsync(
  commits: readonly CommitItem[],
  currentBranch = '',
  localNames?: ReadonlySet<string> | null
): Promise<GraphRowsWithMeta> {
  if (commits.length < WORKER_COMMIT_THRESHOLD) {
    return layoutGraphSync(commits, currentBranch, localNames)
  }
  try {
    const res = await dispatchToWorker<SerializedGraphLayout>({
      id: nextReqId++,
      op: 'layoutGraph',
      commits: commits as CommitItem[],
      currentBranch,
      localNames: localNames ? [...localNames] : []
    })
    return hydrateGraphLayout(res)
  } catch {
    return layoutGraphSync(commits, currentBranch, localNames)
  }
}

export async function parseDiffAsync(text: string): Promise<DiffFile[]> {
  if (text.length < WORKER_DIFF_BYTES_THRESHOLD) {
    return parseDiff(text)
  }
  try {
    return await dispatchToWorker<DiffFile[]>({
      id: nextReqId++,
      op: 'parseDiff',
      text
    })
  } catch {
    return parseDiff(text)
  }
}
