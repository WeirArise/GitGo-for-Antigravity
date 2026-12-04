/**
 * Lightweight fixed-row-height virtual scroll controller for Commit Graph lists.
 * Activates automatically for >= VIRTUAL_THRESHOLD commits when no inline non-dock detail is expanded.
 */
import type { VirtualRange } from './types.ts'

export const VIRTUAL_THRESHOLD = 80
export const VIRTUAL_OVERSCAN = 18

export function computeVirtualRange(
  total: number,
  rowHeight: number,
  scrollTop: number,
  viewportHeight: number,
  overscan = VIRTUAL_OVERSCAN
): VirtualRange {
  if (total <= 0 || rowHeight <= 0) {
    return { start: 0, end: 0, topPx: 0, bottomPx: 0 }
  }
  const safeScroll = Math.max(0, scrollTop)
  const safeView = Math.max(rowHeight * 6, viewportHeight)
  const firstVisible = Math.floor(safeScroll / rowHeight)
  const visibleCount = Math.ceil(safeView / rowHeight)
  const start = Math.max(0, firstVisible - overscan)
  const end = Math.min(total, firstVisible + visibleCount + overscan)
  return {
    start,
    end,
    topPx: start * rowHeight,
    bottomPx: Math.max(0, (total - end) * rowHeight)
  }
}

export interface VirtualListOptions {
  listEl: HTMLElement
  scrollEl: HTMLElement
  total: number
  rowHeight: number
  overscan?: number
  topNode?: HTMLElement | null
  renderItem: (index: number) => HTMLElement
}

export interface VirtualListHandle {
  update: (force?: boolean) => void
  scrollToIndex: (index: number) => void
  destroy: () => void
  getRange: () => VirtualRange
}

export function mountVirtualCommitList(opts: VirtualListOptions): VirtualListHandle {
  const { listEl, scrollEl, total, rowHeight, overscan = VIRTUAL_OVERSCAN, topNode = null, renderItem } = opts
  const topSpacer = document.createElement('div')
  topSpacer.className = 'gg-vlist-spacer'
  topSpacer.setAttribute('aria-hidden', 'true')

  const bottomSpacer = document.createElement('div')
  bottomSpacer.className = 'gg-vlist-spacer'
  bottomSpacer.setAttribute('aria-hidden', 'true')

  const body = document.createElement('div')
  body.className = 'gg-vlist-body'

  listEl.replaceChildren()
  if (topNode) listEl.append(topNode)
  listEl.append(topSpacer, body, bottomSpacer)

  let lastRange: VirtualRange = { start: -1, end: -1, topPx: 0, bottomPx: 0 }
  let rafId = 0
  let destroyed = false

  const measureOffsetTop = (): number => {
    const listRect = listEl.getBoundingClientRect()
    const scrollRect = scrollEl.getBoundingClientRect()
    const topNodeH = topNode ? topNode.offsetHeight || rowHeight : 0
    return Math.max(0, scrollEl.scrollTop + (listRect.top - scrollRect.top) + topNodeH)
  }

  const render = (force = false): void => {
    if (destroyed) return
    const offsetTop = measureOffsetTop()
    const relScroll = Math.max(0, scrollEl.scrollTop - offsetTop)
    const next = computeVirtualRange(total, rowHeight, relScroll, scrollEl.clientHeight || 640, overscan)
    if (!force && next.start === lastRange.start && next.end === lastRange.end) return
    lastRange = next
    topSpacer.style.height = `${next.topPx}px`
    bottomSpacer.style.height = `${next.bottomPx}px`
    const frag = document.createDocumentFragment()
    for (let i = next.start; i < next.end; i++) {
      frag.append(renderItem(i))
    }
    body.replaceChildren(frag)
  }

  const onScroll = (): void => {
    if (rafId || destroyed) return
    rafId = requestAnimationFrame(() => {
      rafId = 0
      render(false)
    })
  }

  const onResize = (): void => onScroll()
  scrollEl.addEventListener('scroll', onScroll, { passive: true })
  window.addEventListener('resize', onResize, { passive: true })

  // Initial synchronous mount so first paint has live rows immediately (zero flash)
  render(true)

  return {
    update: (force = true) => render(force),
    scrollToIndex: (index: number) => {
      const clamped = Math.max(0, Math.min(total - 1, index))
      const offsetTop = measureOffsetTop()
      const targetTop = offsetTop + clamped * rowHeight - (scrollEl.clientHeight || 640) * 0.35
      scrollEl.scrollTop = Math.max(0, targetTop)
      render(true)
    },
    destroy: () => {
      destroyed = true
      if (rafId) cancelAnimationFrame(rafId)
      scrollEl.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', onResize)
    },
    getRange: () => ({ ...lastRange })
  }
}
