/**
 * Pure business helpers for smart sync split-button state & Antigravity AI context serialization.
 */
import type { AiContextInput, RepoStatus, SyncDescriptorBase, TranslateFn } from './types.ts'

export function buildAiContextSummaryText(input: AiContextInput): string {
  const { repo, status: st, tab, mode, activeFocus } = input
  if (!st || !repo) return ''
  const files = st.files || []
  const staged = files.filter((f) => !f.conflict && !f.untracked && f.x !== '.')
  const unstaged = files.filter((f) => !f.conflict && (f.untracked || f.y !== '.'))
  const conflicts = files.filter((f) => f.conflict)

  const lines = [
    `[GitGo Context]`,
    `Repo: ${repo}`,
    `Branch: ${st.branch || 'detached'} (ahead ${st.ahead || 0}, behind ${st.behind || 0}${st.upstream ? `, upstream: ${st.upstream}` : ', unpublished'})`,
    `Active View: ${mode || tab}/${tab}`,
    `Working Tree: ${files.length} changed (${staged.length} staged, ${unstaged.length} unstaged${conflicts.length ? `, ${conflicts.length} conflicts` : ''})`
  ]
  if (st.state) lines.push(`Operation In Progress: ${st.state}`)
  if (activeFocus?.kind === 'file' && activeFocus.file) {
    lines.push(`Inspecting File: ${activeFocus.file} (${activeFocus.staged ? 'staged' : 'unstaged'})`)
  } else if (activeFocus?.kind === 'commit' && activeFocus.commit) {
    lines.push(`Inspecting Commit: ${activeFocus.commit.slice(0, 10)} ${activeFocus.subject || ''}`.trim())
  } else if (activeFocus?.kind === 'mr' && activeFocus.ref) {
    lines.push(`Inspecting MR/PR: ${activeFocus.ref} ${activeFocus.title || ''}`.trim())
  } else if (activeFocus?.kind === 'job' && activeFocus.jobName) {
    lines.push(`Inspecting CI Job: ${activeFocus.pipelineName || ''} / ${activeFocus.jobName} (${activeFocus.state || ''})`.trim())
  }
  if (files.length) {
    lines.push('Changed Files:')
    for (const item of files.slice(0, 18)) {
      const tag = item.conflict
        ? 'conflict'
        : item.untracked
          ? 'untracked'
          : item.x !== '.' && item.y !== '.'
            ? 'staged+unstaged'
            : item.x !== '.'
              ? 'staged'
              : 'unstaged'
      lines.push(`- [${tag}] ${item.path}`)
    }
    if (files.length > 18) lines.push(`… and ${files.length - 18} more files`)
  }
  return lines.join('\n')
}

export function computeSyncDescriptor(st: RepoStatus | null | undefined, t: TranslateFn): SyncDescriptorBase {
  const ahead = st?.ahead || 0
  const behind = st?.behind || 0
  const unpublished = Boolean(st && !st.upstream && st.branch)

  if (ahead > 0 && behind > 0) {
    return {
      kind: 'diverged',
      op: 'pull',
      icon: 'swap',
      label: t('Sync'),
      badge: `↓${behind} ↑${ahead}`,
      tone: 'warn',
      title: t('Branch diverged ({behind} behind, {ahead} ahead) — click to choose rebase or merge', { behind, ahead })
    }
  }
  if (behind > 0) {
    return {
      kind: 'pull',
      op: 'pull',
      icon: 'pull',
      label: t('Pull'),
      badge: `↓${behind}`,
      tone: 'pull',
      title:
        behind > 1
          ? t('Pull {n} commits from {upstream}', { n: behind, upstream: st?.upstream || t('remote') })
          : t('Pull 1 commit from {upstream}', { upstream: st?.upstream || t('remote') })
    }
  }
  if (ahead > 0) {
    return {
      kind: 'push',
      op: 'push',
      icon: 'push',
      label: t('Push'),
      badge: `↑${ahead}`,
      tone: 'push',
      title:
        ahead > 1
          ? t('Push {n} commits to {upstream}', { n: ahead, upstream: st?.upstream || t('remote') })
          : t('Push 1 commit to {upstream}', { upstream: st?.upstream || t('remote') })
    }
  }
  if (unpublished) {
    return {
      kind: 'publish',
      op: 'push',
      icon: 'push',
      label: t('Publish'),
      badge: '',
      tone: 'push',
      title: t('Publish branch {branch} to remote', { branch: st?.branch || '' })
    }
  }
  return {
    kind: 'fetch',
    op: 'fetch',
    icon: 'fetch',
    label: t('Fetch'),
    badge: '',
    tone: 'idle',
    title: t('Fetch all (prune)')
  }
}
