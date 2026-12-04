// MCP tool registrations for GitGo: UI entrypoint (open_git_control), 4 read-only structured
// tools for AI Agents, and app-only internal RPC (git_control_rpc) with error sanitization.
import { registerAppTool } from '@modelcontextprotocol/ext-apps/server'
import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { APP_URI, PLUGIN_ROOT, normalizeTabAlias, sanitizeErrorMessage, truncateLines } from './config.mjs'
import { execGit, getConversationContextFromExtra } from './discovery.mjs'

export function registerGitControlTools({
  server,
  panelHandlers,
  discovery,
  warmCache,
  getStorageData,
  pluginRoot = PLUGIN_ROOT,
  dataDir = ''
}) {
  const cleanErr = (err) => sanitizeErrorMessage(err, { pluginRoot, dataDir })

  async function resolveMcpRepo(repoArg, extra) {
    if (repoArg && typeof repoArg === 'string' && fs.existsSync(repoArg)) return path.resolve(repoArg)
    const fast = await warmCache.resolveTargetFast(extra)
    return fast?.repo || null
  }

  const noRepoError = () => ({
    isError: true,
    content: [{ type: 'text', text: '未检测到有效的本地 Git 仓库，请显式传入 repo 绝对路径。' }]
  })

  // ---------- 1. Entrypoint Tool: open_git_control ----------
  registerAppTool(
    server,
    'open_git_control',
    {
      title: 'Git 管理',
      description:
        '打开或精准定位 Git 管理可视化面板：默认进入工作区（变更与提交）模式，支持切换历史与协作模式（提交图谱、MR/PR、CI 流水线、储藏、工作树、引用日志、多仓库总览），并可直接聚焦到指定文件 Diff、提交、冲突、MR 或流水线。',
      inputSchema: {
        repo: z.string().optional().describe('可选：要打开的本地 Git 仓库绝对路径；留空则自动打开当前工作区仓库'),
        mode: z.enum(['workspace', 'history']).optional().describe('可选：工作模式（workspace=工作区变更与提交，history=历史与协作）'),
        tab: z
          .enum(['changes', 'commit', 'workspace', 'history', 'graph', 'reviews', 'mr', 'pipelines', 'ci', 'stash', 'stashes', 'worktrees', 'branches', 'reflog', 'settings', 'overview', 'repos'])
          .optional()
          .describe('可选：初始打开的视图标签页（支持别名如 changes/commit、history/graph、reviews/mr、pipelines/ci、stash/stashes、overview/repos）'),
        file: z.string().optional().describe('可选：精准聚焦并打开指定相对路径文件的 Diff（自动切入工作区视图）'),
        commit: z.string().optional().describe('可选：精准聚焦并打开指定提交 SHA 的详情检视器（自动切入提交图谱）'),
        mr: z.string().optional().describe('可选：精准聚焦并打开指定 MR/PR 编号的审阅抽屉'),
        pipeline: z.string().optional().describe('可选：精准聚焦并打开 CI 流水线检视器'),
        conflict: z.boolean().optional().describe('可选：设为 true 时直接打开合并/变基冲突解决中心')
      },
      _meta: {
        ui: { resourceUri: APP_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Git 管理' },
            { type: 'global', title: 'Git 管理' }
          ]
        }
      }
    },
    async ({ repo, mode, tab, file, commit, mr, pipeline, conflict } = {}, extra) => {
      const { convId } = getConversationContextFromExtra(extra)
      const convKey = convId || '__global__'
      let targetRepo = null
      let focusSeq = Date.now()
      let resolvedConvId = convId
      if (repo && fs.existsSync(repo)) {
        targetRepo = path.resolve(repo)
        discovery.setExplicitRepo(convKey, targetRepo, focusSeq)
        if (!convId) discovery.writeHookActiveWorkspace(targetRepo, null)
        discovery.rememberRepo(targetRepo).catch(() => {})
      } else {
        discovery.clearExplicitRepo(convKey)
        const fast = await warmCache.resolveTargetFast(extra)
        targetRepo = fast.repo
        focusSeq = fast.focusSeq
        resolvedConvId = fast.conversationId
      }

      const storageData = getStorageData()
      const lang = ['zh-CN', 'en', 'ja'].includes(storageData['ui.lang']) ? storageData['ui.lang'] : 'zh-CN'
      const label = targetRepo ? path.basename(targetRepo) : '未检测到仓库'
      const normalizedTab = normalizeTabAlias(tab)
      const focus =
        file || commit || mr || pipeline || conflict
          ? {
              file: file || undefined,
              commit: commit || undefined,
              mr: mr || undefined,
              pipeline: pipeline || undefined,
              conflict: conflict ? true : undefined
            }
          : null

      let bootstrap = null
      if (targetRepo) {
        bootstrap = warmCache.getBootstrapForRepo(targetRepo, focusSeq, resolvedConvId)
        warmCache.prewarmRepoAsync(targetRepo)
      }

      const focusDesc = focus?.file
        ? `，定位文件：${focus.file}`
        : focus?.commit
          ? `，定位提交：${focus.commit.slice(0, 7)}`
          : focus?.mr
            ? `，定位 MR/PR：${focus.mr}`
            : focus?.conflict
              ? '，打开冲突中心'
              : focus?.pipeline
                ? `，定位流水线：${focus.pipeline}`
                : ''

      return {
        content: [
          {
            type: 'text',
            text: `已打开 Git 管理面板（仓库：${label}${normalizedTab ? `，视图：${normalizedTab}` : mode ? `，模式：${mode}` : ''}${focusDesc}）。`
          }
        ],
        structuredContent: {
          repo: targetRepo,
          explicitRepo: Boolean(repo),
          surface: convId ? 'aux_pane' : 'global',
          conversationId: resolvedConvId || null,
          focusSeq,
          mode: mode || null,
          tab: normalizedTab || null,
          focus,
          lang,
          bootstrap
        }
      }
    }
  )

  // ---------- 2. Read-Only Tool: git_control_status ----------
  server.registerTool(
    'git_control_status',
    {
      title: 'Git 仓库结构化状态',
      description: '只读获取指定仓库（或当前活动工作区）的结构化 Git 状态：分支、上游、领先/落后、合并/变基/冲突状态、分类变更文件列表及最近 5 条提交。',
      inputSchema: {
        repo: z.string().optional().describe('可选：本地 Git 仓库绝对路径；留空自动解析当前活动工作区')
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
    },
    async ({ repo } = {}, extra) => {
      const targetRepo = await resolveMcpRepo(repo, extra)
      if (!targetRepo) return noRepoError()
      try {
        const gitHandler = panelHandlers.get('git')
        const [st, commits] = await Promise.all([
          gitHandler({ repo: targetRepo, op: 'status', args: {} }, extra),
          gitHandler({ repo: targetRepo, op: 'log', args: { all: false, limit: 5, skip: 0 } }, extra).catch(() => [])
        ])
        const files = st?.files || []
        const staged = files.filter((f) => !f.conflict && !f.untracked && f.x !== '.').map((f) => ({ path: f.path, status: f.x }))
        const unstaged = files.filter((f) => !f.conflict && !f.untracked && f.y !== '.').map((f) => ({ path: f.path, status: f.y }))
        const untracked = files.filter((f) => f.untracked).map((f) => f.path)
        const conflicts = files.filter((f) => f.conflict).map((f) => f.path)
        const summary = {
          repo: targetRepo,
          branch: st?.branch || null,
          head: st?.oid || null,
          upstream: st?.upstream || null,
          ahead: st?.ahead || 0,
          behind: st?.behind || 0,
          state: st?.state || null,
          stashCount: st?.stashCount || 0,
          clean: files.length === 0,
          counts: { total: files.length, staged: staged.length, unstaged: unstaged.length, untracked: untracked.length, conflicts: conflicts.length },
          staged: staged.slice(0, 60),
          unstaged: unstaged.slice(0, 60),
          untracked: untracked.slice(0, 60),
          conflicts,
          recentCommits: (Array.isArray(commits) ? commits : []).slice(0, 5).map((c) => ({
            hash: c.hash?.slice(0, 10),
            subject: c.subject,
            author: c.author,
            time: c.time
          }))
        }
        return { content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }], structuredContent: summary }
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: cleanErr(err) }] }
      }
    }
  )

  // ---------- 3. Read-Only Tool: git_control_diff ----------
  server.registerTool(
    'git_control_diff',
    {
      title: 'Git 结构化 Diff 读取',
      description: '只读获取工作区、暂存区、单个文件或指定提交的截断安全 Diff 内容（默认上限 300 行），供 AI Agent 精确审阅代码变更。',
      inputSchema: {
        repo: z.string().optional().describe('可选：本地 Git 仓库绝对路径；留空自动解析当前活动工作区'),
        file: z.string().optional().describe('可选：相对于仓库根目录的文件路径；留空返回整体 Diff'),
        staged: z.boolean().optional().describe('可选：设为 true 读取暂存区 (--cached) Diff'),
        commit: z.string().optional().describe('可选：读取指定提交 SHA 的变更 Diff'),
        maxLines: z.number().int().min(20).max(1200).optional().describe('可选：最大返回行数，默认 300')
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
    },
    async ({ repo, file, staged = false, commit, maxLines = 300 } = {}, extra) => {
      const targetRepo = await resolveMcpRepo(repo, extra)
      if (!targetRepo) return noRepoError()
      if (commit && String(commit).trim().startsWith('-')) {
        return { isError: true, content: [{ type: 'text', text: '无效的 commit 参数（不允许以 "-" 开头）。' }] }
      }
      try {
        let rawDiff = ''
        if (commit) {
          const args = ['show', '--no-color', '--format=medium', String(commit).trim()]
          if (file) args.push('--', String(file))
          rawDiff = (await execGit(targetRepo, args)) || ''
        } else if (file) {
          const gitHandler = panelHandlers.get('git')
          const st = await gitHandler({ repo: targetRepo, op: 'status', args: {} }, extra).catch(() => null)
          const match = (st?.files || []).find((f) => f.path === file)
          rawDiff =
            (await gitHandler(
              { repo: targetRepo, op: 'diff', args: { file, staged: Boolean(staged), untracked: Boolean(match?.untracked && !staged) } },
              extra
            )) || ''
        } else {
          const args = ['diff', '--no-color']
          if (staged) args.push('--cached')
          rawDiff = (await execGit(targetRepo, args)) || ''
        }
        const { text, totalLines, truncated } = truncateLines(rawDiff, maxLines)
        const payload = { repo: targetRepo, file: file || null, staged: Boolean(staged), commit: commit || null, totalLines, truncated, diff: text }
        return { content: [{ type: 'text', text: text || '(empty diff)' }], structuredContent: payload }
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: cleanErr(err) }] }
      }
    }
  )

  // ---------- 4. Read-Only Tool: git_control_reviews ----------
  server.registerTool(
    'git_control_reviews',
    {
      title: 'Git MR / PR 审阅列表',
      description: '只读获取当前仓库在 GitHub / GitLab / Bitbucket 上的开放 MR / PR 列表摘要（含作者、源/目标分支、CI 状态、审批状态与链接）。',
      inputSchema: {
        repo: z.string().optional().describe('可选：本地 Git 仓库绝对路径；留空自动解析当前活动工作区'),
        filter: z.enum(['all', 'open', 'todo', 'mine']).optional().describe('可选：筛选范围，默认 open')
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
    },
    async ({ repo, filter = 'open' } = {}, extra) => {
      const targetRepo = await resolveMcpRepo(repo, extra)
      if (!targetRepo) return noRepoError()
      try {
        const listFn = panelHandlers.get('reviews.list')
        const data = await listFn({ repo: targetRepo, fresh: false, currentRepoOnly: true }, extra)
        let items = Array.isArray(data?.items) ? data.items : []
        if (filter === 'open') items = items.filter((it) => it.state === 'open')
        else if (filter === 'todo') items = items.filter((it) => it.state === 'open' && (it.roles || []).includes('reviewer'))
        else if (filter === 'mine') items = items.filter((it) => (it.roles || []).includes('author'))
        const compact = items.slice(0, 30).map((it) => ({
          ref: it.iid != null ? `!${it.iid}` : it.number != null ? `#${it.number}` : String(it.id || ''),
          title: it.title,
          state: it.state,
          draft: Boolean(it.draft),
          author: it.author,
          source: it.source,
          target: it.target,
          ci: it.ci || null,
          roles: it.roles || [],
          url: it.url || null
        }))
        const payload = { repo: targetRepo, filter, total: items.length, items: compact }
        return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], structuredContent: payload }
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: cleanErr(err) }] }
      }
    }
  )

  // ---------- 5. Read-Only Tool: git_control_pipelines ----------
  server.registerTool(
    'git_control_pipelines',
    {
      title: 'Git CI 流水线与失败日志',
      description: '只读获取当前仓库最近的 CI 流水线状态；传入 pipelineId 时可进一步拉取各 Job 状态及失败 Job 的末尾错误日志。',
      inputSchema: {
        repo: z.string().optional().describe('可选：本地 Git 仓库绝对路径；留空自动解析当前活动工作区'),
        pipelineId: z.string().optional().describe('可选：指定流水线 ID 以查询其 Job 详情'),
        includeFailedLogTail: z.boolean().optional().describe('可选：设为 true 且传入 pipelineId 时，附带首个失败 Job 的末尾日志（最多 120 行）')
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
    },
    async ({ repo, pipelineId, includeFailedLogTail = false } = {}, extra) => {
      const targetRepo = await resolveMcpRepo(repo, extra)
      if (!targetRepo) return noRepoError()
      try {
        const gitHandler = panelHandlers.get('git')
        if (!pipelineId) {
          const data = await gitHandler({ repo: targetRepo, op: 'pipelines', args: {} }, extra)
          const list = (data?.pipelines || []).slice(0, 15).map((p) => ({
            id: String(p.id),
            name: p.name,
            state: p.state,
            ref: p.ref,
            sha: p.sha?.slice(0, 10),
            author: p.author,
            at: p.at,
            url: p.url || null
          }))
          const payload = { repo: targetRepo, host: data?.host || null, total: list.length, pipelines: list }
          return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], structuredContent: payload }
        }
        const jobsRes = await gitHandler({ repo: targetRepo, op: 'pipelineJobs', args: { id: pipelineId } }, extra)
        const jobs = (jobsRes?.jobs || []).map((j) => ({
          id: String(j.id),
          name: j.name,
          stage: j.stage,
          state: j.state,
          duration: j.duration,
          url: j.url || null
        }))
        let failedLogTail = null
        if (includeFailedLogTail) {
          const failedJob = jobs.find((j) => j.state === 'failed')
          if (failedJob) {
            const logRes = await gitHandler({ repo: targetRepo, op: 'jobLog', args: { id: failedJob.id } }, extra).catch(() => null)
            if (logRes?.log) {
              const allLines = String(logRes.log).split('\n')
              failedLogTail = {
                jobId: failedJob.id,
                jobName: failedJob.name,
                totalLines: allLines.length,
                tail: allLines.slice(-120).join('\n')
              }
            }
          }
        }
        const payload = { repo: targetRepo, pipelineId: String(pipelineId), jobs, failedLogTail }
        return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], structuredContent: payload }
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: cleanErr(err) }] }
      }
    }
  )

  // ---------- 6. App-Only RPC Tool: git_control_rpc ----------
  registerAppTool(
    server,
    'git_control_rpc',
    {
      title: 'Git 管理内部 RPC',
      description: '仅供 Git 管理前端面板调用的内部 RPC 通道',
      inputSchema: {
        name: z.string().describe('RPC 方法名'),
        input: z.any().optional().describe('RPC 参数对象')
      },
      _meta: { ui: { visibility: ['app'] } }
    },
    async ({ name, input } = {}, extra) => {
      const fn = panelHandlers.get(name)
      if (!fn) {
        return {
          isError: true,
          content: [{ type: 'text', text: `未知的 RPC 方法: ${name}` }],
          structuredContent: { ok: false, error: `未知的 RPC 方法: ${name}`, code: 'method_not_found' }
        }
      }
      try {
        const data = await fn(input ?? {}, extra)
        return {
          content: [{ type: 'text', text: 'ok' }],
          structuredContent: { ok: true, data: data === undefined ? null : data }
        }
      } catch (err) {
        const message = cleanErr(err)
        return {
          isError: true,
          content: [{ type: 'text', text: message }],
          structuredContent: { ok: false, error: message, code: err?.code || 'rpc_error' }
        }
      }
    }
  )

  return { resolveMcpRepo }
}
