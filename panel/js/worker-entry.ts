/**
 * Standalone Web Worker entry bundled into an inline IIFE string by tools/build.mjs.
 * Executes CPU-heavy graph layout and large unified diff parsing off the UI thread.
 */
import { parseDiff } from './diff-engine.ts'
import { computeGraphLayout } from './graph-layout.ts'
import type { ComputeWorkerRequest, ComputeWorkerResponse } from './types.ts'

const workerScope = self as unknown as DedicatedWorkerGlobalScope

workerScope.onmessage = (ev: MessageEvent<ComputeWorkerRequest>) => {
  const msg = ev.data
  if (!msg || typeof msg.id !== 'number') return
  const reqId = msg.id
  try {
    if (msg.op === 'layoutGraph') {
      const localSet = msg.localNames?.length ? new Set(msg.localNames) : null
      const data = computeGraphLayout(msg.commits, msg.currentBranch || '', localSet)
      const res: ComputeWorkerResponse = { id: reqId, ok: true, data }
      workerScope.postMessage(res)
      return
    }
    if (msg.op === 'parseDiff') {
      const data = parseDiff(msg.text)
      const res: ComputeWorkerResponse = { id: reqId, ok: true, data }
      workerScope.postMessage(res)
      return
    }
    const errRes: ComputeWorkerResponse = { id: reqId, ok: false, error: 'Unsupported compute op' }
    workerScope.postMessage(errRes)
  } catch (e) {
    const errRes: ComputeWorkerResponse = {
      id: reqId,
      ok: false,
      error: e instanceof Error ? e.message : String(e)
    }
    workerScope.postMessage(errRes)
  }
}
