// =========================================================================
// Worker-side asynchronous AI review job registry for GitGo.
//
// Zero external dependencies. Runs long-lived AI reviews (`ocr-agy`,
// `ocr-native`, `builtin`) detached from any single MCP RPC call or modal
// lifecycle so:
//   - Closing the modal or even closing/reopening the GitGo sidebar keeps
//     reviews running and preserves results in memory.
//   - Long reviews (3-7 min on large commits) never hit single-RPC timeouts.
//   - Canceling a job genuinely terminates the underlying `agy` / `ocr`
//     subprocess via AbortSignal.
// =========================================================================

const DEFAULT_MAX_JOBS = 20
const DEFAULT_TTL_MS = 30 * 60_000

export function makeReviewTargetKey({ repo = '', kind = 'commit', commit = '', file = '', source = '', target = '', staged = false, itemKey = '' } = {}) {
  const r = String(repo || '').trim()
  if (kind === 'explain') return `${r}::explain::${String(itemKey || commit || '')}`
  if (kind === 'file' || file) return `${r}::file::${String(commit || '')}::${String(file || '')}`
  if (kind === 'commit' || commit) return `${r}::commit::${String(commit || '')}`
  if (kind === 'staged' || staged) return `${r}::staged`
  return `${r}::range::${String(source || '')}->${String(target || '')}`
}

export function createReviewJobManager({ maxJobs = DEFAULT_MAX_JOBS, ttlMs = DEFAULT_TTL_MS, now = () => Date.now() } = {}) {
  let seq = 0
  /** @type {Map<string, any>} */
  const jobs = new Map()
  /** @type {Map<string, AbortController>} */
  const controllers = new Map()

  function snapshot(job, { includeResult = true } = {}) {
    if (!job) return null
    const end = job.finishedAt || now()
    const base = {
      id: job.id,
      targetKey: job.targetKey,
      kind: job.kind,
      repo: job.repo,
      label: job.label,
      commit: job.commit || '',
      file: job.file || '',
      subject: job.subject || '',
      itemKey: job.itemKey || '',
      item: job.item || null,
      filesCount: job.filesCount || 0,
      source: job.source || '',
      target: job.target || '',
      staged: Boolean(job.staged),
      engine: job.engine,
      mode: job.mode || 'smart',
      agent: job.agent || '',
      agentLabel: job.agentLabel || '',
      effort: job.effort || 'low',
      instructions: job.instructions || '',
      conversationId: job.conversationId || '',
      chatBusy: Boolean(job.chatBusy),
      messagesCount: Array.isArray(job.messages) ? job.messages.length : 0,
      status: job.status,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt || 0,
      elapsedMs: Math.max(0, end - job.startedAt),
      seen: Boolean(job.seen),
      verdict: job.result?.verdict || '',
      error: job.error || '',
      errorCode: job.errorCode || ''
    }
    if (includeResult) {
      if (job.result) base.result = job.result
      base.messages = Array.isArray(job.messages) ? job.messages.map((m) => ({ ...m })) : []
    }
    return base
  }

  function prune() {
    const t = now()
    for (const [id, job] of jobs) {
      if (job.status !== 'running' && job.finishedAt && t - job.finishedAt > ttlMs) {
        jobs.delete(id)
        controllers.delete(id)
      }
    }
    if (jobs.size <= maxJobs) return
    const finished = [...jobs.values()]
      .filter((j) => j.status !== 'running')
      .sort((a, b) => (a.finishedAt || a.startedAt) - (b.finishedAt || b.startedAt))
    for (const j of finished) {
      if (jobs.size <= maxJobs) break
      jobs.delete(j.id)
      controllers.delete(j.id)
    }
  }

  function start(meta, runnerFn, { force = false } = {}) {
    prune()
    const targetKey = meta.targetKey || makeReviewTargetKey(meta)
    if (!force) {
      for (const existing of jobs.values()) {
        if (existing.targetKey === targetKey && existing.status === 'running') {
          return snapshot(existing)
        }
      }
    }

    const id = `rev-${now().toString(36)}-${++seq}`
    const job = {
      id,
      targetKey,
      kind: meta.kind || (meta.file ? 'file' : meta.commit ? 'commit' : meta.staged ? 'staged' : 'range'),
      repo: String(meta.repo || ''),
      label: String(meta.label || meta.file || (meta.commit ? meta.commit.slice(0, 7) : meta.staged ? 'working-tree' : `${meta.source || ''}→${meta.target || ''}`)),
      commit: String(meta.commit || ''),
      file: String(meta.file || ''),
      subject: String(meta.subject || ''),
      itemKey: String(meta.itemKey || ''),
      item: meta.item || null,
      filesCount: Number(meta.filesCount || 0) || 0,
      source: String(meta.source || ''),
      target: String(meta.target || ''),
      staged: Boolean(meta.staged),
      engine: String(meta.engine || 'ocr-agy'),
      mode: meta.mode === 'deep' ? 'deep' : 'smart',
      agent: String(meta.agent || ''),
      agentLabel: String(meta.agentLabel || ''),
      effort: String(meta.effort || (meta.mode === 'deep' ? 'high' : 'low')),
      instructions: String(meta.instructions || ''),
      conversationId: '',
      chatBusy: false,
      messages: [],
      status: 'running',
      startedAt: now(),
      finishedAt: 0,
      seen: false,
      result: null,
      error: '',
      errorCode: ''
    }
    const ac = new AbortController()
    jobs.set(id, job)
    controllers.set(id, ac)

    let runPromise
    try {
      runPromise = Promise.resolve(runnerFn(ac.signal))
    } catch (syncErr) {
      runPromise = Promise.reject(syncErr)
    }
    runPromise.then(
        (res) => {
          controllers.delete(id)
          if (job.status !== 'running') return
          job.status = 'done'
          job.finishedAt = now()
          job.result = res || {}
          if (res?.agent) job.agentLabel = res.agent
          if (res?.conversationId) job.conversationId = String(res.conversationId)
          prune()
        },
        (err) => {
          controllers.delete(id)
          if (job.status !== 'running') return
          if (ac.signal.aborted || err?.code === 'review_canceled') {
            job.status = 'canceled'
            job.error = ''
          } else {
            job.status = 'error'
            job.error = String(err?.message || err || 'AI review failed')
            job.errorCode = String(err?.code || '')
          }
          job.finishedAt = now()
          prune()
        }
      )

    return snapshot(job)
  }

  function list({ includeResult = false } = {}) {
    prune()
    return [...jobs.values()]
      .sort((a, b) => b.startedAt - a.startedAt)
      .map((j) => snapshot(j, { includeResult }))
  }

  function get(id, { markSeen = false } = {}) {
    prune()
    const job = jobs.get(id)
    if (!job) return null
    if (markSeen && job.status !== 'running') job.seen = true
    return snapshot(job, { includeResult: true })
  }

  function cancel(id) {
    const job = jobs.get(id)
    if (!job) return null
    if (job.status === 'running') {
      job.status = 'canceled'
      job.finishedAt = now()
      const ac = controllers.get(id)
      controllers.delete(id)
      try {
        ac?.abort()
      } catch {}
    }
    return snapshot(job, { includeResult: false })
  }

  function dismiss(id, { all = false } = {}) {
    if (all) {
      let removed = 0
      for (const [k, j] of jobs) {
        if (j.status !== 'running') {
          jobs.delete(k)
          controllers.delete(k)
          removed++
        }
      }
      return { removed }
    }
    const job = jobs.get(id)
    if (!job) return { removed: 0 }
    if (job.status === 'running') cancel(id)
    jobs.delete(id)
    controllers.delete(id)
    return { removed: 1 }
  }

  async function askFollowUp(id, question, runnerFn) {
    const job = jobs.get(id)
    if (!job) throw new Error('Review job not found')
    const q = String(question || '').trim()
    if (!q) throw new Error('Question is required')
    if (job.chatBusy) throw new Error('A follow-up question is already running')
    job.chatBusy = true
    job.messages.push({ role: 'user', text: q, at: now() })
    try {
      const res = await runnerFn(job, q)
      if (res?.conversationId) job.conversationId = String(res.conversationId)
      const replyText = String(res?.text || '').trim()
      job.messages.push({ role: 'assistant', text: replyText || '(no response)', at: now(), agent: res?.agent || 'Antigravity' })
      return snapshot(job, { includeResult: true })
    } catch (err) {
      const msg = String(err?.message || err || 'Follow-up failed')
      job.messages.push({ role: 'assistant', text: msg, error: true, at: now() })
      throw err
    } finally {
      job.chatBusy = false
    }
  }

  function cancelAll() {
    for (const id of [...controllers.keys()]) cancel(id)
  }

  return { start, list, get, cancel, dismiss, askFollowUp, cancelAll }
}
