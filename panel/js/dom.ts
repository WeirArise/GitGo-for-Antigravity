/** Core DOM, storage, path & relative-time helpers (zero runtime dependencies). */
import type { TranslateFn } from './types.ts'

export const IS_MAC =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '')

export const MOD = IS_MAC ? '⌘' : 'Ctrl+'

export const $ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document): T | null =>
  root.querySelector<T>(sel)

export function append(el: Element | DocumentFragment, children: unknown[]): Element | DocumentFragment {
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue
    el.append(c instanceof Node ? c : document.createTextNode(String(c)))
  }
  return el
}

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props?: Record<string, unknown> | null,
  ...children: unknown[]
): HTMLElementTagNameMap[K]
export function h(tag: string, props?: Record<string, unknown> | null, ...children: unknown[]): HTMLElement
export function h(tag: string, props?: Record<string, unknown> | null, ...children: unknown[]): HTMLElement {
  const el = document.createElement(tag)
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue
      if (k === 'class') el.className = String(v)
      else if (k === 'style' && typeof v === 'object') {
        for (const [sk, sv] of Object.entries(v as Record<string, string>)) {
          if (sk.startsWith('--')) el.style.setProperty(sk, sv)
          else (el.style as unknown as Record<string, string>)[sk] = sv
        }
      } else if (k.startsWith('on') && typeof v === 'function') {
        el.addEventListener(k.slice(2).toLowerCase(), v as EventListener)
      } else if (k in el && typeof v !== 'string') {
        ;(el as unknown as Record<string, unknown>)[k] = v
      } else {
        el.setAttribute(k, v === true ? '' : String(v))
      }
    }
  }
  append(el, children)
  return el
}

export function clear<T extends Element>(el: T): T {
  el.replaceChildren()
  return el
}

export const store = {
  get<T>(k: string, d: T): T {
    try {
      const v = localStorage.getItem('gitgo.' + k) ?? localStorage.getItem('gitx.' + k)
      return v == null ? d : (JSON.parse(v) as T)
    } catch {
      return d
    }
  },
  set(k: string, v: unknown): void {
    try {
      localStorage.setItem('gitgo.' + k, JSON.stringify(v))
    } catch {}
  }
}

export const basename = (p: string): string => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || ''

export const dirname = (p: string): string => {
  const i = p.lastIndexOf('/')
  return i < 0 ? '' : p.slice(0, i)
}

export function formatAgo(ts: number, t: TranslateFn, nowSec = Date.now() / 1000): string {
  const s = nowSec - ts
  if (s < 60) return t('just now')
  const units: Array<[number, (n: number) => string]> = [
    [31536000, (n) => t('{n}y ago', { n })],
    [2592000, (n) => t('{n}mo ago', { n })],
    [604800, (n) => t('{n}w ago', { n })],
    [86400, (n) => t('{n}d ago', { n })],
    [3600, (n) => t('{n}h ago', { n })],
    [60, (n) => t('{n}m ago', { n })]
  ]
  for (const [n, u] of units) {
    if (s >= n) return u(Math.floor(s / n))
  }
  return ''
}

export const formatFullDate = (ts: number, lang: string): string => new Date(ts * 1000).toLocaleString(lang)
