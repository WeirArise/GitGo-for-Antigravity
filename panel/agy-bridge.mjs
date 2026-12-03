// Lightweight, zero-dependency MCP Apps (SEP-1865) postMessage bridge for GitGo.
// Replaces the 371 KB ext-apps + zod runtime with a ~3.5 KB wire-compatible JSON-RPC 2.0 client.

const PROTOCOL_VERSION = '2026-01-26'
const pluginListeners = new Map()
const hostListeners = new Map()

function emit(map, event, payload) {
  const list = map.get(event)
  if (!list) return
  for (const fn of list) {
    try {
      fn(payload)
    } catch (e) {
      console.error('[gitgo-bridge] listener error:', e)
    }
  }
}

let hostCapabilities = null
let hostContext = null
let initialResult = null
let initialTabConsumed = false
let resolveInitial = null
const initialReady = new Promise((resolve) => {
  resolveInitial = resolve
})

function getSurface() {
  if (hostCapabilities && (hostCapabilities.message || hostCapabilities.updateModelContext)) return 'aux_pane'
  if (initialResult?.surface === 'aux_pane') return 'aux_pane'
  return 'global'
}

function syncSurfaceAttr() {
  try {
    document.documentElement.dataset.surface = getSurface()
  } catch {}
}

function applyHostContext(ctx) {
  if (!ctx || typeof ctx !== 'object') return
  hostContext = { ...(hostContext || {}), ...ctx }
  if (ctx.theme === 'light' || ctx.theme === 'dark') {
    const root = document.documentElement
    root.setAttribute('data-theme', ctx.theme)
    root.style.colorScheme = ctx.theme
    root.classList.toggle('light', ctx.theme === 'light')
  }
  const vars = ctx.styles?.variables
  if (vars && typeof vars === 'object') {
    const root = document.documentElement
    for (const [k, v] of Object.entries(vars)) {
      if (v !== undefined) root.style.setProperty(k, String(v))
    }
  }
}

// Minimal JSON-RPC 2.0 over window.parent.postMessage
let nextId = 1
const pending = new Map()

function post(msg) {
  try {
    window.parent.postMessage(msg, '*')
  } catch (e) {
    console.error('[gitgo-bridge] postMessage failed:', e)
  }
}

function sendNotification(method, params = {}) {
  post({ jsonrpc: '2.0', method, params })
}

function sendRequest(method, params = {}, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const id = nextId++
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`RPC timeout (${method})`))
    }, timeoutMs)
    pending.set(id, {
      resolve: (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      reject: (e) => {
        clearTimeout(timer)
        reject(e)
      }
    })
    post({ jsonrpc: '2.0', id, method, params })
  })
}

window.addEventListener('message', (ev) => {
  if (ev.source && ev.source !== window.parent) return
  const msg = ev.data
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return

  // Response to our request
  if ('id' in msg && !('method' in msg)) {
    const slot = pending.get(msg.id)
    if (!slot) return
    pending.delete(msg.id)
    if (msg.error) slot.reject(new Error(msg.error.message || 'MCP host error'))
    else slot.resolve(msg.result)
    return
  }

  // Incoming request from host (e.g. ping / ui/resource-teardown)
  if ('id' in msg && typeof msg.method === 'string') {
    post({ jsonrpc: '2.0', id: msg.id, result: {} })
    return
  }

  // Incoming notification from host
  if (msg.method === 'ui/notifications/tool-result') {
    const sc = msg.params?.structuredContent || null
    const isFirst = !initialResult
    initialResult = sc
    syncSurfaceAttr()
    resolveInitial?.(sc)
    if (!isFirst && sc) {
      if (sc.repo) emit(hostListeners, 'workspace.changed', { repo: sc.repo, explicit: Boolean(sc.explicitRepo) })
      if (sc.tab || sc.mode || sc.focus) {
        emit(pluginListeners, 'ui.show', {
          overview: sc.tab === 'overview' || sc.tab === 'repos',
          tab: sc.tab || null,
          mode: sc.mode || null,
          focus: sc.focus || null
        })
      }
    }
  } else if (msg.method === 'ui/notifications/host-context-changed') {
    applyHostContext(msg.params)
    emit(hostListeners, 'workspace.changed', {})
  }
})

function setupAutoResize() {
  let scheduled = false
  let lastW = 0
  let lastH = 0
  const sendSize = () => {
    if (scheduled) return
    scheduled = true
    requestAnimationFrame(() => {
      scheduled = false
      const w = Math.ceil(window.innerWidth)
      const h = Math.ceil(window.innerHeight)
      if (w !== lastW || h !== lastH) {
        lastW = w
        lastH = h
        sendNotification('ui/notifications/size-changed', { width: w, height: h })
      }
    })
  }
  sendSize()
  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(sendSize)
    ro.observe(document.documentElement)
  }
}

const connectPromise = sendRequest(
  'ui/initialize',
  {
    appCapabilities: {},
    appInfo: { name: 'GitGo', version: '1.0.0' },
    protocolVersion: PROTOCOL_VERSION
  },
  15000
)
  .then((res) => {
    hostCapabilities = res?.hostCapabilities || null
    applyHostContext(res?.hostContext)
    syncSurfaceAttr()
    sendNotification('ui/notifications/initialized', {})
    setupAutoResize()
    // Start fast fallback AFTER handshake completes so host has a clean window to deliver tool-result
    setTimeout(() => resolveInitial?.(initialResult), 50)
  })
  .catch((err) => {
    console.error('[gitgo-bridge] connect failed:', err)
    syncSurfaceAttr()
    resolveInitial?.(initialResult)
  })

window.__AGY_BOOTSTRAP__ = {
  getInitial: async () => {
    await connectPromise
    return initialReady
  },
  getSurface,
  isSidePane: () => getSurface() === 'aux_pane'
}

// Concurrency queue: Antigravity enforces at most 4 in-flight tools/call per app.
const MAX_IN_FLIGHT = 3
let inFlight = 0
const queue = []

function pumpQueue() {
  while (inFlight < MAX_IN_FLIGHT && queue.length > 0) {
    const job = queue.shift()
    inFlight++
    job
      .run()
      .then(job.resolve, job.reject)
      .finally(() => {
        inFlight--
        pumpQueue()
      })
  }
}

function enqueueCall(fn) {
  return new Promise((resolve, reject) => {
    queue.push({ run: fn, resolve, reject })
    pumpQueue()
  })
}

async function rpcRequest(name, input = {}, opts = {}) {
  await connectPromise

  if (name === 'shell.open' && input?.url && hostCapabilities?.openLinks) {
    try {
      await sendRequest('ui/open-link', { url: String(input.url) }, 10000)
      return { opened: true }
    } catch {}
  }

  if (name === 'ui.pending') {
    const init = await initialReady
    if (initialTabConsumed) return null
    initialTabConsumed = true
    if (init?.tab || init?.mode || init?.focus) {
      return {
        overview: init.tab === 'overview' || init.tab === 'repos',
        tab: init.tab || null,
        mode: init.mode || null,
        focus: init.focus || null
      }
    }
    return null
  }

  const timeoutMs = opts?.timeoutMs || 60000
  const res = await enqueueCall(async () => {
    const toolRes = await sendRequest(
      'tools/call',
      { name: 'git_control_rpc', arguments: { name, input: input ?? {} } },
      timeoutMs
    )
    const sc = toolRes?.structuredContent
    if (sc && typeof sc === 'object' && 'ok' in sc) {
      if (!sc.ok) {
        const err = new Error(sc.error || 'RPC 请求失败')
        if (sc.code) err.code = sc.code
        throw err
      }
      return sc.data
    }
    if (toolRes?.isError) {
      const msg = toolRes?.content?.[0]?.text || 'RPC 请求失败'
      throw new Error(msg)
    }
    return sc ?? null
  })

  if (name === 'file.open' && res?.fileUri) {
    try {
      await sendRequest(
        'com.google.antigravity/toggle-aux-pane',
        { tabType: 'fileView', uri: res.fileUri },
        10000
      )
    } catch {}
  }

  return res
}

// Expose Antigravity-native AI collaboration helpers
window.__AGY_AI__ = {
  canMessage: () => Boolean(hostCapabilities?.message),
  canUpdateContext: () => Boolean(hostCapabilities?.updateModelContext),
  getMode: () => (hostCapabilities?.message ? 'chat' : hostCapabilities?.updateModelContext ? 'context' : 'standalone'),
  sendMessage: async (text) => {
    await connectPromise
    if (!hostCapabilities?.message) {
      throw new Error('当前全页视图无关联对话，请在右侧边栏打开「Git 管理」使用此功能')
    }
    return sendRequest('ui/message', { role: 'user', content: [{ type: 'text', text: String(text) }] }, 15000)
  },
  attachContext: async (text) => {
    await connectPromise
    if (!hostCapabilities?.updateModelContext) {
      throw new Error('当前视图不支持附加对话上下文')
    }
    return sendRequest('ui/update-model-context', { content: [{ type: 'text', text: String(text) }] }, 15000)
  }
}

// Install native Antigravity GitGo bridge layer for panel/app.js
window.gitgoBridge = {
  plugin: {
    request: rpcRequest,
    on: (event, fn) => {
      if (!pluginListeners.has(event)) pluginListeners.set(event, [])
      pluginListeners.get(event).push(fn)
    }
  },
  host: {
    call: async (method, params) => {
      if (method === 'plugin.request') {
        const output = await rpcRequest(params.name, params.input, { timeoutMs: params.timeoutMs })
        return { output }
      }
      throw new Error(`Unsupported host method: ${method}`)
    }
  },
  on: (event, fn) => {
    if (!hostListeners.has(event)) hostListeners.set(event, [])
    hostListeners.get(event).push(fn)
  },
  document: {
    get: async () => {
      await connectPromise
      await initialReady
      return { content: { text: '{}' } }
    }
  },
  files: {
    saveAs: async ({ suggestedName = 'patch.diff', mimeType = 'text/plain', data = '' }) => {
      const blob = new Blob([data], { type: mimeType })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = suggestedName
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      return { saved: true }
    }
  }
}
