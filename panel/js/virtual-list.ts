/**
 * Lightweight fixed-row-height virtual scroll controller for Commit Graph lists.
 * Uses a fixed-height stage + GPU `translate3d` viewport + incremental DOM reuse
 * so scrolling never mutates spacer heights or triggers Chromium scroll-anchoring jumps.
 */
import type { VirtualRange } from './types.ts'

export const VIRTUAL_THRESHOLD = 80
export const VIRTUAL_OVERSCAN = 20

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

/**
 * Measure `el`'s layout offset relative to `scrollEl` using `offsetParent` walking,
 * avoiding `getBoundingClientRect()` CSS-zoom mismatches and forced reflows.
 */
function offsetWithinScrollHost(el: HTMLElement, scrollEl: HTMLElement): number {
  if (!el.isConnected) return 0
  let y = 0
  let cur: HTMLElement | null = el
  while (cur && cur !== scrollEl) {
    y += cur.offsetTop
    const parent = cur.offsetParent as HTMLElement | null
    if (!parent) break
    // Stop cleanly if offsetParent walked past scrollEl (e.g. non-positioned scroll host)
    if (parent !== scrollEl && !scrollEl.contains(parent)) {
      const rect = el.getBoundingClientRect()
      const hostRect = scrollEl.getBoundingClientRect()
      return Math.max(0, scrollEl.scrollTop + (rect.top - hostRect.top))
    }
    cur = parent
  }
  return Math.max(0, y)
}

export function mountVirtualCommitList(opts: VirtualListOptions): VirtualListHandle {
  const { listEl, scrollEl, total, rowHeight, overscan = VIRTUAL_OVERSCAN, topNode = null, renderItem } = opts

  const stage = document.createElement('div')
  stage.className = 'gg-vlist-stage'
  stage.style.position = 'relative'
  stage.style.height = `${Math.max(0, total * rowHeight)}px`
  stage.style.overflowAnchor = 'none'

  const body = document.createElement('div')
  body.className = 'gg-vlist-body'
  body.style.position = 'absolute'
  body.style.top = '0'
  body.style.left = '0'
  body.style.right = '0'
  body.style.overflowAnchor = 'none'
  stage.append(body)

  listEl.replaceChildren()
  if (topNode) listEl.append(topNode)
  listEl.append(stage)

  let lastRange: VirtualRange = { start: -1, end: -1, topPx: 0, bottomPx: 0 }
  let cachedOffsetTop = -1
  let rafId = 0
  let destroyed = false

  const getOffsetTop = (recompute = false): number => {
    if (!stage.isConnected) return 0
    if (recompute || cachedOffsetTop < 0) {
      cachedOffsetTop = offsetWithinScrollHost(stage, scrollEl)
    }
    return cachedOffsetTop
  }

  const render = (force = false): void => {
    if (destroyed) return
    const offsetTop = getOffsetTop(force)
    const relScroll = Math.max(0, scrollEl.scrollTop - offsetTop)
    const next = computeVirtualRange(total, rowHeight, relScroll, scrollEl.clientHeight || 640, overscan)
    if (!force && next.start === lastRange.start && next.end === lastRange.end) return

    const prev = lastRange
    lastRange = next
    body.style.transform = `translate3d(0, ${next.topPx}px, 0)`

    // Incremental DOM reuse when scrolling smoothly across overlapping windows:
    // keeps mounted rows intact (zero hover flicker, minimal DOM churn).
    const canPatch =
      !force &&
      prev.start >= 0 &&
      prev.end > prev.start &&
      body.childElementCount === prev.end - prev.start &&
      next.start < prev.end &&
      next.end > prev.start

    if (canPatch) {
      // Trim rows scrolled off the top
      for (let i = prev.start; i < next.start; i++) {
        body.firstElementChild?.remove()
      }
      // Trim rows scrolled off the bottom
      for (let i = next.end; i < prev.end; i++) {
        body.lastElementChild?.remove()
      }
      // Prepend newly exposed rows at the top
      if (next.start < prev.start) {
        const topFrag = document.createDocumentFragment()
        for (let i = next.start; i < prev.start; i++) {
          topFrag.append(renderItem(i))
        }
        body.prepend(topFrag)
      }
      // Append newly exposed rows at the bottom
      if (next.end > prev.end) {
        const botFrag = document.createDocumentFragment()
        for (let i = prev.end; i < next.end; i++) {
          botFrag.append(renderItem(i))
        }
        body.append(botFrag)
      }
      return
    }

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

  const onResize = (): void => {
    cachedOffsetTop = -1
    onScroll()
  }

  scrollEl.addEventListener('scroll', onScroll, { passive: true })
  window.addEventListener('resize', onResize, { passive: true })

  // Initial synchronous mount so first paint has live rows immediately (zero flash)
  render(true)

  return {
    update: (force = true) => {
      if (force) cachedOffsetTop = -1
      render(force)
    },
    scrollToIndex: (index: number) => {
      const clamped = Math.max(0, Math.min(total - 1, index))
      const offsetTop = getOffsetTop(true)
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
