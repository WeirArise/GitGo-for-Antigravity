// =========================================================================
// open-code-review (alibaba/open-code-review, `ocr` CLI) bridge for GitGo.
//
// Zero external npm dependencies. Supports two complementary modes:
//   1) Delegation Mode (`ocr delegate preview` + `ocr delegate rule`)
//      LLM-free on OCR side: uses OCR's deterministic file filtering and
//      multi-language rule resolution, then hands off to Antigravity chat.
//   2) Native Mode (`ocr review --format json --audience agent`)
//      Runs OCR's full hybrid review pipeline and parses structured findings
//      for in-panel rendering with graceful config guidance & fallback.
// =========================================================================

import { spawn } from 'node:child_process'
import { accessSync, chmodSync, constants as fsConstants, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const OCR_INSTALL_NPM = 'npm install -g @alibaba-group/open-code-review'
export const OCR_INSTALL_BREW = 'brew install open-code-review'
export const REVIEW_ENGINES = new Set(['auto', 'ocr-native', 'ocr-agy', 'ocr-delegate', 'builtin'])
export const OCR_EFFORTS = new Set(['low', 'medium', 'high'])
export const OCR_PROTOCOLS = new Set(['openai', 'anthropic', 'openai-responses'])

export const OCR_BUILTIN_PROVIDERS = [
  { id: 'anthropic', label: 'Anthropic (Claude)', protocol: 'anthropic', defaultUrl: 'https://api.anthropic.com', placeholderModel: 'claude-sonnet-4-6', presetModels: ['claude-sonnet-4-6', 'claude-opus-4-6', 'claude-haiku-4-5'] },
  { id: 'openai', label: 'OpenAI (Chat Completions)', protocol: 'openai', defaultUrl: 'https://api.openai.com/v1', placeholderModel: 'gpt-4.1', presetModels: ['gpt-4.1', 'gpt-4.1-mini', 'gpt-4o', 'o4-mini'] },
  { id: 'openai-responses', label: 'OpenAI (Responses API)', protocol: 'openai-responses', defaultUrl: 'https://api.openai.com/v1', placeholderModel: 'gpt-5.4', presetModels: ['gpt-5.4', 'gpt-5.4-mini', 'gpt-4.1', 'o4-mini'] },
  { id: 'gemini', label: 'Google Gemini', protocol: 'openai', defaultUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', placeholderModel: 'gemini-2.5-pro', presetModels: ['gemini-2.5-pro', 'gemini-2.5-flash'] },
  { id: 'deepseek', label: 'DeepSeek', protocol: 'openai', defaultUrl: 'https://api.deepseek.com', placeholderModel: 'deepseek-chat', presetModels: ['deepseek-chat', 'deepseek-reasoner'] },
  { id: 'dashscope', label: '阿里云百炼 (DashScope)', protocol: 'openai', defaultUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', placeholderModel: 'qwen3-coder-plus', presetModels: ['qwen3-coder-plus', 'qwen3-max', 'qwen-plus', 'deepseek-v3', 'deepseek-r1'] },
  { id: 'dashscope-tokenplan', label: '阿里云百炼 TokenPlan', protocol: 'openai', defaultUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', placeholderModel: 'qwen3.6-plus', presetModels: ['qwen3.6-plus', 'qwen3-coder-plus', 'qwen3-max'] },
  { id: 'volcengine', label: '火山方舟 (Volcengine)', protocol: 'openai', defaultUrl: 'https://ark.cn-beijing.volces.com/api/v3', placeholderModel: 'doubao-seed-code', presetModels: ['doubao-seed-code', 'deepseek-v3', 'deepseek-r1'] },
  { id: 'kimi', label: 'Moonshot Kimi', protocol: 'openai', defaultUrl: 'https://api.moonshot.cn/v1', placeholderModel: 'kimi-k2-0905-preview', presetModels: ['kimi-k2-0905-preview', 'moonshot-v1-128k'] },
  { id: 'z-ai', label: '智谱 GLM (Z.AI)', protocol: 'openai', defaultUrl: 'https://open.bigmodel.cn/api/paas/v4', placeholderModel: 'glm-4.7', presetModels: ['glm-4.7', 'glm-4.5', 'glm-4-plus'] },
  { id: 'minimax-cn', label: 'MiniMax (国内)', protocol: 'openai', defaultUrl: 'https://api.minimaxi.com/v1', placeholderModel: 'MiniMax-M2.5', presetModels: ['MiniMax-M2.5', 'MiniMax-M2'] },
  { id: 'siliconflow-cn', label: '硅基流动 (SiliconFlow)', protocol: 'openai', defaultUrl: 'https://api.siliconflow.cn/v1', placeholderModel: 'Pro/deepseek-ai/DeepSeek-V3', presetModels: ['Pro/deepseek-ai/DeepSeek-V3', 'Pro/deepseek-ai/DeepSeek-R1', 'Qwen/Qwen3-Coder-480B-A35B-Instruct'] },
  { id: 'openrouter', label: 'OpenRouter', protocol: 'openai', defaultUrl: 'https://openrouter.ai/api/v1', placeholderModel: 'anthropic/claude-sonnet-4', presetModels: ['anthropic/claude-sonnet-4', 'openai/gpt-4.1', 'deepseek/deepseek-chat-v3-0324', 'google/gemini-2.5-pro'] },
  { id: 'litellm', label: 'LiteLLM 本地/自建代理', protocol: 'openai', defaultUrl: 'http://localhost:4000/v1', placeholderModel: 'openai/gpt-4.1', presetModels: ['openai/gpt-4.1', 'anthropic/claude-sonnet-4-6'] },
  { id: 'custom', label: '自定义 OpenAI / Anthropic 兼容网关', protocol: 'openai', defaultUrl: '', placeholderModel: 'model-id', presetModels: [] }
]
const BUILTIN_PROVIDER_SET = new Set(OCR_BUILTIN_PROVIDERS.filter((p) => p.id !== 'custom').map((p) => p.id))

const OCR_DETECT_TTL_MS = 300_000
const MAX_RULE_FILES = 40
const MAX_RULE_CHARS = 18_000

let detectCache = null

/** Locate the `ocr` executable across standard PATH and macOS/Windows user bins. */
export function findOcrBin({ env = process.env, platform = process.platform, homedir = os.homedir() } = {}) {
  const dirs = new Set(String(env.PATH || '').split(path.delimiter).filter(Boolean))
  if (platform === 'darwin') {
    dirs.add('/opt/homebrew/bin')
    dirs.add('/usr/local/bin')
    dirs.add(path.join(homedir, '.local', 'bin'))
    dirs.add(path.join(homedir, '.npm-global', 'bin'))
  } else if (platform === 'linux') {
    dirs.add('/usr/local/bin')
    dirs.add(path.join(homedir, '.local', 'bin'))
    dirs.add(path.join(homedir, '.npm-global', 'bin'))
  } else if (platform === 'win32') {
    if (env.APPDATA) dirs.add(path.join(env.APPDATA, 'npm'))
    dirs.add(path.join(homedir, '.local', 'bin'))
  }
  const exts = platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, 'ocr' + ext)
      try {
        accessSync(candidate, platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK)
        return candidate
      } catch {}
    }
  }
  return ''
}

/** Mask an API key for display so raw credentials are never returned to the panel. */
export function maskApiKey(key) {
  const s = String(key || '').trim()
  if (!s) return ''
  if (s.length <= 8) return '••••'
  return `${s.slice(0, 3)}••••${s.slice(-4)}`
}

/** Scrub secret-looking tokens from CLI stderr/stdout before returning to UI. */
export function scrubSecretText(text) {
  return String(text || '')
    .replace(/\b(sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._-]{12,})/gi, '[REDACTED]')
    .replace(/(api_?key|token|authorization)\s*[:=]\s*["']?[^\s"',}]{8,}["']?/gi, '$1=[REDACTED]')
}

export function getOcrConfigFile(homedir = os.homedir()) {
  return path.join(homedir, '.opencodereview', 'config.json')
}

function readRawOcrConfig(homedir = os.homedir()) {
  const file = getOcrConfigFile(homedir)
  if (!existsSync(file)) return {}
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

/** Best-effort check whether OCR has a valid local LLM config (never exposes secrets). */
export function hasOcrProviderConfig({ env = process.env, homedir = os.homedir() } = {}) {
  if (env.OCR_LLM_URL && env.OCR_LLM_TOKEN) return true
  if (env.ANTHROPIC_BASE_URL && env.ANTHROPIC_AUTH_TOKEN) return true
  const authPath = path.join(homedir, '.opencodereview', 'auth.json')
  if (existsSync(authPath)) return true
  const cfg = readRawOcrConfig(homedir)
  const active = String(cfg.provider || '').trim()
  if (!active) return Boolean(cfg.llm?.url && cfg.llm?.token)
  const entry = cfg.providers?.[active] || cfg.custom_providers?.[active]
  if (!entry || typeof entry !== 'object') return false
  if (active === 'bedrock' || active === 'chatgpt') return true
  return Boolean(String(entry.api_key || '').trim() || String(entry.api_key_cmd || '').trim())
}

/** Read sanitized OCR provider configuration for Settings UI (NEVER returns plaintext api_key). */
export function readOcrConfigSafe({ env = process.env, homedir = os.homedir() } = {}) {
  const cfg = readRawOcrConfig(homedir)
  const active = String(cfg.provider || '').trim()
  const isCustom = Boolean(active && !BUILTIN_PROVIDER_SET.has(active) && cfg.custom_providers?.[active])
  const entry = (isCustom ? cfg.custom_providers?.[active] : cfg.providers?.[active]) || {}
  const rawKey = String(entry.api_key || '').trim()
  return {
    configured: hasOcrProviderConfig({ env, homedir }),
    provider: active || '',
    isCustom,
    customName: isCustom ? active : '',
    model: String(entry.model || cfg.model || '').trim(),
    url: String(entry.url || '').trim(),
    protocol: String(entry.protocol || OCR_BUILTIN_PROVIDERS.find((p) => p.id === active)?.protocol || 'openai').trim(),
    hasApiKey: Boolean(rawKey),
    maskedKey: maskApiKey(rawKey),
    configPath: '~/.opencodereview/config.json',
    providers: OCR_BUILTIN_PROVIDERS
  }
}

/** Normalize a user-supplied LLM Base URL (strip trailing slashes and accidental endpoint suffixes). */
export function normalizeOcrBaseUrl(rawUrl) {
  let u = String(rawUrl || '').trim()
  if (!u) return ''
  u = u.replace(/\/+$/, '')
  u = u.replace(/\/(chat\/completions|completions|responses|messages|models)$/i, '')
  u = u.replace(/\/+$/, '')
  return u
}

function isLocalhostUrl(url) {
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(\/|$)/i.test(String(url || '').trim())
}

/** Resolve effective OCR endpoint settings from an optional form draft + saved ~/.opencodereview/config.json. */
function resolveOcrEffectiveDraft(
  { provider = '', customName = '', protocol = '', model = '', url = '', apiKey = '' } = {},
  { homedir = os.homedir(), env = process.env } = {}
) {
  const cfg = readRawOcrConfig(homedir)
  const savedActive = String(cfg.provider || '').trim()
  const rawProvider = String(provider || savedActive || '').trim()
  const isCustom =
    rawProvider === 'custom' ||
    (Boolean(rawProvider) && !BUILTIN_PROVIDER_SET.has(rawProvider))
  const targetName = isCustom
    ? String(customName || (rawProvider && rawProvider !== 'custom' ? rawProvider : '') || (savedActive && !BUILTIN_PROVIDER_SET.has(savedActive) ? savedActive : '') || 'custom-gateway').trim()
    : rawProvider
  const providerMeta = OCR_BUILTIN_PROVIDERS.find((p) => p.id === (isCustom ? 'custom' : targetName)) || null
  const savedEntry = (isCustom ? cfg.custom_providers?.[targetName] : cfg.providers?.[targetName]) || {}
  const sameAsSaved = Boolean(targetName && savedActive === targetName)
  const effectiveProtocol = isCustom
    ? OCR_PROTOCOLS.has(String(protocol || '').trim())
      ? String(protocol).trim()
      : String(savedEntry.protocol || 'openai').trim()
    : String(providerMeta?.protocol || 'openai')
  const explicitUrl = normalizeOcrBaseUrl(url)
  const savedUrl = normalizeOcrBaseUrl(savedEntry.url)
  const baseUrl = explicitUrl || savedUrl || normalizeOcrBaseUrl(providerMeta?.defaultUrl || '')
  const enteredKey = String(apiKey || '').trim()
  const savedKey = String(savedEntry.api_key || '').trim()
  const effectiveKey = enteredKey || (sameAsSaved || !provider ? savedKey : '') || (!provider ? String(env.OCR_LLM_TOKEN || env.ANTHROPIC_AUTH_TOKEN || '').trim() : '')
  const effectiveModel = String(model || '').trim() || String(savedEntry.model || cfg.model || '').trim() || String(providerMeta?.placeholderModel || '')
  const presets = Array.isArray(providerMeta?.presetModels) ? [...providerMeta.presetModels] : []
  return {
    rawProvider,
    targetName,
    isCustom,
    providerMeta,
    protocol: effectiveProtocol,
    baseUrl,
    explicitUrl,
    apiKey: effectiveKey,
    model: effectiveModel,
    presets
  }
}

/**
 * Safely persist OCR provider settings to `~/.opencodereview/config.json` with strict 0700/0600 permissions.
 * Writes directly in Node (atomic temp + rename) so API keys NEVER appear in process argv (`ps aux`).
 */
export function saveOcrConfigSafe(
  { provider = '', customName = '', model = '', apiKey = '', clearApiKey = false, url = '', protocol = 'openai' } = {},
  { homedir = os.homedir(), env = process.env } = {}
) {
  const rawProvider = String(provider || '').trim()
  const isCustom = rawProvider === 'custom' || (Boolean(rawProvider) && !BUILTIN_PROVIDER_SET.has(rawProvider))
  const targetName = isCustom ? String(customName || (rawProvider !== 'custom' ? rawProvider : '') || 'custom-gateway').trim() : rawProvider
  if (!targetName || /[\r\n\0/\\]/.test(targetName) || targetName.startsWith('.') || targetName.endsWith('.') || targetName.includes('..')) {
    throw new Error('Invalid provider name')
  }
  const cleanUrl = normalizeOcrBaseUrl(url)
  if (cleanUrl && !/^https?:\/\/[^\s]+$/i.test(cleanUrl)) {
    throw new Error('Base URL must start with http:// or https://')
  }
  const cleanProto = OCR_PROTOCOLS.has(String(protocol || '').trim()) ? String(protocol).trim() : 'openai'
  if (isCustom && !cleanUrl) {
    throw new Error('Custom provider requires a Base URL (e.g. https://api.example.com/v1)')
  }

  const cfg = readRawOcrConfig(homedir)
  cfg.provider = targetName
  if (!cfg.providers || typeof cfg.providers !== 'object') cfg.providers = {}
  if (!cfg.custom_providers || typeof cfg.custom_providers !== 'object') cfg.custom_providers = {}
  if (!cfg.llm || typeof cfg.llm !== 'object') cfg.llm = {}

  const bucket = isCustom ? cfg.custom_providers : cfg.providers
  const prev = bucket[targetName] && typeof bucket[targetName] === 'object' ? { ...bucket[targetName] } : {}

  const cleanModel = String(model || '').trim()
  if (cleanModel) prev.model = cleanModel
  else delete prev.model

  if (cleanUrl) prev.url = cleanUrl
  else delete prev.url

  if (isCustom) prev.protocol = cleanProto

  const nextKey = String(apiKey || '').trim()
  if (clearApiKey) {
    delete prev.api_key
  } else if (nextKey) {
    prev.api_key = nextKey
  }
  bucket[targetName] = prev

  const file = getOcrConfigFile(homedir)
  const dir = path.dirname(file)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    chmodSync(dir, 0o700)
  } catch {}
  const tmpFile = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmpFile, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 })
  try {
    chmodSync(tmpFile, 0o600)
  } catch {}
  renameSync(tmpFile, file)
  try {
    chmodSync(file, 0o600)
  } catch {}

  resetOcrDetectCache()
  return readOcrConfigSafe({ env, homedir })
}

/**
 * Run `ocr llm test` safely to verify connectivity without exposing secrets.
 * Supports testing unsaved form drafts by writing an isolated temporary 0600 HOME config
 * so every provider protocol (OpenAI, DashScope, Anthropic, custom) is verified accurately
 * without mutating `~/.opencodereview/config.json`.
 */
export async function testOcrConnection({
  provider = '',
  customName = '',
  protocol = '',
  model = '',
  url = '',
  apiKey = '',
  runner = execOcr,
  env = process.env,
  homedir = os.homedir()
} = {}) {
  const status = await detectOcrStatus({ fresh: true, runner, env })
  if (!status.available) {
    return { ok: false, message: `open-code-review (ocr) CLI not found. Install via: ${OCR_INSTALL_NPM}` }
  }

  const hasDraft = Boolean(
    String(provider || '').trim() ||
      String(apiKey || '').trim() ||
      String(url || '').trim() ||
      String(model || '').trim()
  )

  if (!hasDraft) {
    const r = await runner(status.bin, ['llm', 'test', '--color', 'never'], { timeout: 25_000, env })
    const out = scrubSecretText((r.stdout || r.stderr || '').trim())
    if (r.code === 0) return { ok: true, message: out || 'Connection test successful' }
    return { ok: false, message: out || `ocr llm test exited with code ${r.code}` }
  }

  const eff = resolveOcrEffectiveDraft({ provider, customName, protocol, model, url, apiKey }, { homedir, env })
  if (!eff.targetName) {
    return { ok: false, message: 'Please select a provider before testing connection.' }
  }
  if (eff.isCustom && !eff.baseUrl) {
    return { ok: false, message: 'Custom provider requires a Base URL (e.g. https://api.example.com/v1).' }
  }
  if (!eff.apiKey && eff.targetName !== 'litellm' && eff.targetName !== 'bedrock' && eff.targetName !== 'chatgpt' && !isLocalhostUrl(eff.baseUrl)) {
    return { ok: false, message: 'Please enter an API Key before testing connection.' }
  }

  const tmpHome = mkdtempSync(path.join(os.tmpdir(), 'gitgo-ocr-test-'))
  try {
    try {
      chmodSync(tmpHome, 0o700)
    } catch {}
    saveOcrConfigSafe(
      {
        provider: eff.isCustom ? 'custom' : eff.targetName,
        customName: eff.isCustom ? eff.targetName : '',
        protocol: eff.protocol,
        model: eff.model,
        url: eff.explicitUrl || (eff.isCustom ? eff.baseUrl : ''),
        apiKey: eff.apiKey
      },
      { homedir: tmpHome, env }
    )
    const testEnv = { ...env, HOME: tmpHome, USERPROFILE: tmpHome }
    delete testEnv.OCR_LLM_URL
    delete testEnv.OCR_LLM_TOKEN
    delete testEnv.OCR_LLM_MODEL
    delete testEnv.ANTHROPIC_BASE_URL
    delete testEnv.ANTHROPIC_AUTH_TOKEN
    delete testEnv.ANTHROPIC_MODEL

    const r = await runner(status.bin, ['llm', 'test', '--color', 'never'], { timeout: 25_000, env: testEnv })
    const out = scrubSecretText((r.stdout || r.stderr || '').trim())
    if (r.code === 0) {
      return { ok: true, testedDraft: true, message: out || 'Connection test successful' }
    }
    return { ok: false, testedDraft: true, message: out || `ocr llm test exited with code ${r.code}` }
  } catch (e) {
    return { ok: false, testedDraft: true, message: scrubSecretText(e?.message || 'Connection test failed') }
  } finally {
    try {
      rmSync(tmpHome, { recursive: true, force: true })
    } catch {}
    resetOcrDetectCache()
  }
}

/** Parse OpenAI / Anthropic / Gemini / Ollama `/models` JSON responses into deduplicated model IDs. */
export function parseOcrModelsPayload(payload) {
  const rawList = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload?.models)
        ? payload.models
        : []
  const seen = new Set()
  const out = []
  for (const item of rawList) {
    let id = ''
    if (typeof item === 'string') id = item.trim()
    else if (item && typeof item === 'object') id = String(item.id || item.name || item.model || '').trim()
    if (!id) continue
    id = id.replace(/^models\//, '')
    if (!seen.has(id)) {
      seen.add(id)
      out.push(id)
      if (out.length >= 200) break
    }
  }
  return out
}

/**
 * Fetch available model IDs from the configured or draft LLM endpoint (`/models`),
 * falling back cleanly to curated provider presets when the endpoint doesn't expose `/models`.
 */
export async function fetchOcrModels({
  provider = '',
  customName = '',
  protocol = '',
  url = '',
  apiKey = '',
  homedir = os.homedir(),
  env = process.env,
  fetchImpl = globalThis.fetch,
  timeout = 10_000
} = {}) {
  const eff = resolveOcrEffectiveDraft({ provider, customName, protocol, url, apiKey }, { homedir, env })
  if (!eff.baseUrl || !/^https?:\/\/[^\s]+$/i.test(eff.baseUrl)) {
    return {
      ok: false,
      source: 'preset',
      models: eff.presets,
      message: 'Please enter a valid Base URL (http:// or https://) to fetch models.'
    }
  }
  if (!eff.apiKey && !isLocalhostUrl(eff.baseUrl)) {
    return {
      ok: false,
      source: 'preset',
      needsApiKey: true,
      models: eff.presets,
      message: 'Enter an API Key to fetch live models (showing built-in presets).'
    }
  }
  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      source: 'preset',
      models: eff.presets,
      message: 'HTTP fetch is unavailable in this Node runtime.'
    }
  }

  const isAnthropic = eff.protocol === 'anthropic'
  const candidates = []
  if (isAnthropic) {
    if (/\/v\d+$/i.test(eff.baseUrl)) candidates.push(`${eff.baseUrl}/models`)
    else {
      candidates.push(`${eff.baseUrl}/v1/models`)
      candidates.push(`${eff.baseUrl}/models`)
    }
  } else {
    candidates.push(`${eff.baseUrl}/models`)
    if (!/\/(v\d+|v\d+beta|openai|compatible-mode\/v\d+)$/i.test(eff.baseUrl)) {
      candidates.push(`${eff.baseUrl}/v1/models`)
    }
  }

  const headers = isAnthropic
    ? {
        Accept: 'application/json',
        'anthropic-version': '2023-06-01',
        ...(eff.apiKey ? { 'x-api-key': eff.apiKey } : {})
      }
    : {
        Accept: 'application/json',
        ...(eff.apiKey ? { Authorization: `Bearer ${eff.apiKey}` } : {})
      }

  let lastErr = ''
  for (const endpoint of candidates) {
    try {
      const res = await fetchImpl(endpoint, {
        method: 'GET',
        headers,
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeout) : undefined
      })
      const text = await res.text()
      if (!res.ok) {
        const snippet = scrubSecretText(text.replace(/\s+/g, ' ').trim().slice(0, 180))
        lastErr = `HTTP ${res.status}${snippet ? `: ${snippet}` : ''}`
        if (res.status === 404 && candidates.length > 1) continue
        break
      }
      let json = null
      try {
        json = JSON.parse(text)
      } catch {
        lastErr = 'Invalid JSON response from /models endpoint'
        continue
      }
      const models = parseOcrModelsPayload(json)
      if (models.length > 0) {
        return {
          ok: true,
          source: 'remote',
          count: models.length,
          models,
          endpoint
        }
      }
      lastErr = 'Endpoint returned an empty model list'
    } catch (e) {
      lastErr = scrubSecretText(e?.name === 'TimeoutError' ? `Request timed out after ${Math.round(timeout / 1000)}s` : e?.message || 'Failed to fetch models')
    }
  }

  return {
    ok: false,
    source: 'preset',
    models: eff.presets,
    message: lastErr || 'Could not fetch remote model list (using built-in presets).'
  }
}

/** Validate a git ref / hash passed to `ocr` so flag injection (leading `-`) is rejected. */
export function sanitizeGitRef(ref, label = 'ref') {
  const s = String(ref || '').trim()
  if (!s) throw new Error(`Missing ${label}`)
  if (s.startsWith('-') || /[\r\n\0]/.test(s)) throw new Error(`Invalid ${label}`)
  return s
}

/** Validate a relative repo file path passed to `ocr delegate rule`. */
export function sanitizeRelPath(p) {
  const s = String(p || '').trim()
  if (!s || s.startsWith('-') || /[\r\n\0]/.test(s) || path.isAbsolute(s)) return ''
  return s
}

/** Default subprocess runner for `ocr` (no shell, bounded timeout, AbortSignal cancellation). */
export function execOcr(bin, args, { cwd, timeout = 30_000, env = process.env, signal } = {}) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve({ code: -3, stdout: '', stderr: 'Canceled by user', aborted: true })
    let stdout = ''
    let stderr = ''
    let done = false
    let killTimer = null
    const cleanup = () => {
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
    }
    const finish = (code, errMsg, aborted = false) => {
      if (done) return
      done = true
      cleanup()
      resolve({ code, stdout, stderr: errMsg ? (stderr ? `${stderr}\n${errMsg}` : errMsg) : stderr, aborted })
    }
    let child
    try {
      child = spawn(bin, args, {
        cwd: cwd || os.tmpdir(),
        env: { ...env, NO_COLOR: '1' },
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch (e) {
      return finish(-1, e?.message || 'Failed to spawn ocr')
    }
    const terminate = () => {
      try {
        child.kill('SIGTERM')
      } catch {}
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {}
      }, 2000)
      killTimer.unref?.()
    }
    const onAbort = () => {
      terminate()
      finish(-3, 'Canceled by user', true)
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 4_000_000) stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 512_000) stderr += chunk.toString('utf8')
    })
    child.on('error', (e) => finish(-1, e?.message || 'ocr spawn error'))
    child.on('close', (code) => finish(code ?? -1))
    const timer = setTimeout(() => {
      terminate()
      finish(-2, `ocr timed out after ${Math.round(timeout / 1000)}s`)
    }, timeout)
    timer.unref?.()
  })
}

/** Detect `ocr` CLI availability, version, and provider-config presence (cached). */
export async function detectOcrStatus({ fresh = false, runner = execOcr, env = process.env } = {}) {
  if (!fresh && detectCache && Date.now() - detectCache.at < OCR_DETECT_TTL_MS) {
    return detectCache.value
  }
  const bin = findOcrBin({ env })
  if (!bin) {
    const value = { available: false, bin: '', version: '', configured: false }
    detectCache = { at: Date.now(), value }
    return value
  }
  let version = ''
  try {
    const r = await runner(bin, ['--version'], { timeout: 5_000, env })
    const raw = (r.stdout || r.stderr || '').trim()
    const m = raw.match(/v?(\d+\.\d+\.\d+)/i)
    version = m ? `v${m[1]}` : raw.split(/\r?\n/)[0]?.slice(0, 24) || ''
  } catch {}
  const value = {
    available: true,
    bin,
    version,
    configured: hasOcrProviderConfig({ env })
  }
  detectCache = { at: Date.now(), value }
  return value
}

export function resetOcrDetectCache() {
  detectCache = null
}

/** Parse JSON safely even if CLI prints progress lines before/after the JSON payload. */
export function extractJsonPayload(raw) {
  const text = String(raw || '').trim()
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {}
  const firstObj = text.indexOf('{')
  const lastObj = text.lastIndexOf('}')
  if (firstObj !== -1 && lastObj > firstObj) {
    try {
      return JSON.parse(text.slice(firstObj, lastObj + 1))
    } catch {}
  }
  const firstArr = text.indexOf('[')
  const lastArr = text.lastIndexOf(']')
  if (firstArr !== -1 && lastArr > firstArr) {
    try {
      return JSON.parse(text.slice(firstArr, lastArr + 1))
    } catch {}
  }
  return null
}

/** Normalize severity labels across OCR versions & formats. */
function normalizeSeverity(raw) {
  const s = String(raw || '').trim().toLowerCase()
  if (/^(critical|blocker|p0|fatal|error)$/.test(s)) return 'critical'
  if (/^(high|major|p1|must|severe)$/.test(s)) return 'high'
  if (/^(medium|moderate|warning|warn|p2|should)$/.test(s)) return 'medium'
  if (/^(low|minor|info|note|nit|suggestion|p3)$/.test(s)) return 'low'
  return 'medium'
}

const SEV_RANK = { critical: 0, high: 1, medium: 2, low: 3 }

/** Convert raw `ocr review --format json` (or text fallback) into normalized GitGo review payload. */
export function parseOcrReviewOutput(stdout, stderr = '', { zh = true } = {}) {
  const data = extractJsonPayload(stdout)
  if (!data || typeof data !== 'object') {
    const cleanText = String(stdout || '').trim()
    if (!cleanText) {
      return {
        engine: 'ocr-native',
        verdict: 'ready',
        summary: zh ? 'open-code-review 未发现需要修复的问题。' : 'open-code-review found no issues.',
        findings: [],
        review: zh ? '## 总结\n\n未发现需要修复的问题。' : '## Summary\n\nNo issues found.',
        files: 0,
        excluded: [],
        sessionId: ''
      }
    }
    return {
      engine: 'ocr-native',
      verdict: /\b(critical|high|error|bug|vulnerability)\b/i.test(cleanText) ? 'fix' : 'notes',
      summary: '',
      findings: [],
      review: cleanText,
      files: 0,
      excluded: [],
      sessionId: ''
    }
  }

  // Collect findings from common OCR schema shapes (top-level comments/issues/findings or per-file results).
  const rawItems = []
  const pushAll = (arr, fallbackFile = '') => {
    if (!Array.isArray(arr)) return
    for (const item of arr) {
      if (item && typeof item === 'object') {
        rawItems.push(fallbackFile && !item.file && !item.path && !item.file_path ? { ...item, file: fallbackFile } : item)
      }
    }
  }
  if (Array.isArray(data)) {
    pushAll(data)
  } else {
    pushAll(data.comments)
    pushAll(data.issues)
    pushAll(data.findings)
    pushAll(data.review_comments)
    if (Array.isArray(data.results)) {
      for (const r of data.results) {
        if (!r || typeof r !== 'object') continue
        if (Array.isArray(r.comments) || Array.isArray(r.issues) || Array.isArray(r.findings)) {
          const fp = r.file || r.path || r.file_path || ''
          pushAll(r.comments, fp)
          pushAll(r.issues, fp)
          pushAll(r.findings, fp)
        } else if (r.message || r.body || r.comment || r.description) {
          rawItems.push(r)
        }
      }
    }
    if (Array.isArray(data.files)) {
      for (const f of data.files) {
        if (!f || typeof f !== 'object') continue
        const fp = f.path || f.file || f.file_path || ''
        pushAll(f.comments, fp)
        pushAll(f.issues, fp)
        pushAll(f.findings, fp)
      }
    }
  }

  const findings = rawItems
    .map((it) => {
      const file = String(it.file || it.path || it.file_path || it.filename || '').trim()
      const lineNum = Number(it.line ?? it.start_line ?? it.new_line ?? it.line_number ?? 0)
      const endLineNum = Number(it.end_line ?? it.endLine ?? 0)
      const severity = normalizeSeverity(it.severity || it.level || it.priority)
      const category = String(it.category || it.type || it.rule || it.rule_id || '').trim()
      const title = String(it.title || it.summary || '').trim()
      const message = String(it.message || it.body || it.comment || it.description || it.content || '').trim()
      const suggestion = String(it.suggestion || it.fix || it.recommendation || '').trim()
      return {
        file,
        line: Number.isFinite(lineNum) && lineNum > 0 ? lineNum : 0,
        endLine: Number.isFinite(endLineNum) && endLineNum > lineNum ? endLineNum : 0,
        severity,
        category,
        title,
        message: message || title,
        suggestion
      }
    })
    .filter((f) => f.message || f.title)
    .sort((a, b) => (SEV_RANK[a.severity] ?? 9) - (SEV_RANK[b.severity] ?? 9))

  const hasCriticalOrHigh = findings.some((f) => f.severity === 'critical' || f.severity === 'high')
  const verdict = findings.length === 0 ? 'ready' : hasCriticalOrHigh ? 'fix' : 'notes'

  const reviewedCount =
    Number(data.reviewed_count ?? data.reviewable_count ?? data.stats?.reviewed_files ?? data.stats?.files_reviewed ?? (Array.isArray(data.files) ? data.files.length : 0)) ||
    new Set(findings.map((f) => f.file).filter(Boolean)).size

  const excluded = Array.isArray(data.excluded_files)
    ? data.excluded_files.map((x) => (typeof x === 'string' ? x : x?.path || '')).filter(Boolean)
    : []

  const summaryText =
    String(data.summary || data.analysis?.summary || data.overview || '').trim() ||
    (findings.length === 0
      ? zh
        ? `open-code-review 已完成审阅${reviewedCount ? `（共 ${reviewedCount} 个文件）` : ''}，未发现需要修复的问题。`
        : `open-code-review completed${reviewedCount ? ` (${reviewedCount} files)` : ''} with no issues found.`
      : zh
        ? `open-code-review 共发现 ${findings.length} 条审阅意见（严重/高危 ${findings.filter((f) => f.severity === 'critical' || f.severity === 'high').length} 条，中危 ${findings.filter((f) => f.severity === 'medium').length} 条，低危/建议 ${findings.filter((f) => f.severity === 'low').length} 条）。`
        : `open-code-review reported ${findings.length} finding(s) (${findings.filter((f) => f.severity === 'critical' || f.severity === 'high').length} critical/high, ${findings.filter((f) => f.severity === 'medium').length} medium, ${findings.filter((f) => f.severity === 'low').length} low).`)

  const md = formatFindingsMarkdown({ summary: summaryText, findings, zh })
  return {
    engine: 'ocr-native',
    verdict,
    summary: summaryText,
    findings,
    review: md,
    files: reviewedCount,
    excluded,
    left: excluded,
    sessionId: String(data.session_id || data.sessionId || '').trim(),
    stderr: String(stderr || '').trim()
  }
}

/** Format normalized OCR findings as GitGo-compatible Markdown (clickable `path:line` tokens). */
export function formatFindingsMarkdown({ summary = '', findings = [], zh = true } = {}) {
  const lines = []
  if (summary) {
    lines.push(zh ? '## 总结' : '## Summary', summary, '')
  }
  const must = findings.filter((f) => f.severity === 'critical' || f.severity === 'high')
  const should = findings.filter((f) => f.severity === 'medium')
  const notes = findings.filter((f) => f.severity === 'low')

  const fmtItem = (f) => {
    const loc = f.file ? (f.line ? `\`${f.file}:${f.line}${f.endLine ? `-${f.endLine}` : ''}\`` : `\`${f.file}\``) : ''
    const tag = f.category ? `[${f.category}] ` : ''
    const head = [loc, `${tag}${f.title && f.title !== f.message ? `**${f.title}**: ` : ''}${f.message}`].filter(Boolean).join(' ')
    const sug = f.suggestion ? `\n  - ${zh ? '建议' : 'Suggestion'}: ${f.suggestion}` : ''
    return `- ${head}${sug}`
  }

  lines.push(zh ? '## 必须修复' : '## Must fix')
  if (must.length) lines.push(...must.map(fmtItem))
  else lines.push(zh ? '未发现严重问题。' : 'None found.')
  lines.push('')

  if (should.length) {
    lines.push(zh ? '## 建议修复' : '## Should fix', ...should.map(fmtItem), '')
  }
  if (notes.length) {
    lines.push(zh ? '## 优化建议' : '## Suggestions', ...notes.map(fmtItem), '')
  }
  return lines.join('\n').trim()
}

/** Detect whether an OCR CLI failure is caused by a missing LLM provider / API key configuration. */
export function isOcrConfigError(text) {
  const s = String(text || '')
  return /no valid llm endpoint configured|resolve llm endpoint|OCR_LLM_URL|opencodereview\/config\.json|api[ _-]?key|unauthorized|authentication required/i.test(s)
}

/** Format OCR rule groups with bounded length so prompts stay crisp and high-signal. */
function formatRuleGroups(ruleData, zh) {
  const groups = Array.isArray(ruleData?.groups) ? ruleData.groups : []
  if (!groups.length) return ''
  const parts = []
  let used = 0
  for (const g of groups) {
    const files = Array.isArray(g.files) ? g.files : []
    const rule = String(g.rule || '').trim()
    if (!rule) continue
    const header = zh
      ? `### 规则组 #${g.group_id || parts.length + 1}（来源: ${g.source || 'system'}，适用文件: ${files.slice(0, 12).join(', ')}${files.length > 12 ? ` 等共 ${files.length} 个` : ''}）`
      : `### Rule Group #${g.group_id || parts.length + 1} (source: ${g.source || 'system'}, files: ${files.slice(0, 12).join(', ')}${files.length > 12 ? ` (+${files.length - 12} more)` : ''})`
    const block = `${header}\n${rule}`
    if (used + block.length > MAX_RULE_CHARS) {
      const remain = MAX_RULE_CHARS - used
      if (remain > 200) parts.push(block.slice(0, remain) + '\n… (rules truncated)')
      break
    }
    parts.push(block)
    used += block.length
  }
  return parts.join('\n\n')
}

/**
 * Build a deterministic, LLM-free `open-code-review` Delegation prompt using
 * `ocr delegate preview` + `ocr delegate rule`.
 *
 * Works for:
 *   - mode: 'commit'    (all files in a commit)
 *   - mode: 'file'      (single file in a commit or working tree)
 *   - mode: 'range'     (branch comparison from..to)
 *   - mode: 'workspace' (staged + unstaged + untracked changes)
 */
export async function buildOcrDelegatePrompt(
  {
    repo,
    mode = 'commit',
    commit = '',
    from = '',
    to = '',
    file = '',
    subject = '',
    files = [],
    diffText = '',
    staged = false,
    instructions = '',
    zh = true
  } = {},
  { runner = execOcr, env = process.env } = {}
) {
  const status = await detectOcrStatus({ runner, env })
  if (!status.available) {
    return {
      ok: false,
      engine: 'builtin',
      available: false,
      reason: 'ocr_not_installed'
    }
  }
  if (!repo || String(repo).startsWith('ssh://')) {
    return {
      ok: false,
      engine: 'builtin',
      available: true,
      version: status.version,
      reason: 'remote_repo_unsupported'
    }
  }

  const scopeArgs = ['--repo', repo, '--format', 'json']
  if (mode === 'commit' || (mode === 'file' && commit)) {
    scopeArgs.push('-c', sanitizeGitRef(commit, 'commit'))
  } else if (mode === 'range') {
    scopeArgs.push('--from', sanitizeGitRef(from, 'from ref'))
    if (to) scopeArgs.push('--to', sanitizeGitRef(to, 'to ref'))
  }

  // Single-file mode: resolve rules directly for that specific file path and pair with its diff.
  if (mode === 'file') {
    const cleanFile = sanitizeRelPath(file)
    let ruleData = null
    if (cleanFile) {
      const ruleRes = await runner(status.bin, ['delegate', 'rule', ...scopeArgs, '--', cleanFile], { cwd: repo, timeout: 15_000, env })
      if (ruleRes.code === 0) ruleData = extractJsonPayload(ruleRes.stdout)
    }
    const rulesMd = formatRuleGroups(ruleData, zh)
    const lines = String(diffText || '').split('\n')
    const cappedDiff = lines.slice(0, 320).join('\n') + (lines.length > 320 ? `\n… (truncated ${lines.length - 320} lines)` : '')
    const shortSha = commit ? commit.slice(0, 7) : ''
    const targetDesc = commit
      ? zh
        ? `提交 \`${shortSha}\`${subject ? `（${subject}）` : ''} 中的单文件 \`${cleanFile || file}\``
        : `file \`${cleanFile || file}\` in commit \`${shortSha}\`${subject ? ` (${subject})` : ''}`
      : zh
        ? `工作区${staged ? '已暂存' : '未暂存'}变更中的单文件 \`${cleanFile || file}\``
        : `${staged ? 'staged' : 'unstaged'} file \`${cleanFile || file}\``

    const gitCmd = commit
      ? `git --no-pager show --no-ext-diff --no-textconv --no-color ${sanitizeGitRef(commit, 'commit')} -- "${cleanFile || file}"`
      : `git --no-pager diff --no-ext-diff --no-textconv --no-color ${staged ? '--cached ' : ''}-- "${cleanFile || file}"`

    const promptParts = [
      zh
        ? `请使用 **Alibaba Open Code Review（Delegation 委托模式）** 审阅仓库 \`${repo}\` 中${targetDesc}：`
        : `Please review ${targetDesc} in repository \`${repo}\` using the **Alibaba Open Code Review (Delegation Mode)** methodology:`,
      '',
      zh
        ? `> 审阅引擎：\`open-code-review ${status.version}\` 规则解析 + 当前对话模型执行`
        : `> Review Engine: \`open-code-review ${status.version}\` deterministic rules + host agent execution`,
      instructions ? (zh ? `\n补充审阅要求：${instructions}` : `\nAdditional instructions: ${instructions}`) : '',
      rulesMd ? `\n${zh ? '## OCR 匹配到的审查规则' : '## Resolved OCR Review Rules'}\n\n${rulesMd}` : '',
      `\n${zh ? '## 文件 Diff' : '## File Diff'}\n\n\`\`\`diff\n${cappedDiff || '(diff unavailable)'}\n\`\`\``,
      lines.length > 320
        ? zh
          ? `\n如需查看完整上下文，可执行：\`${gitCmd}\``
          : `\nFor full context, run: \`${gitCmd}\``
        : '',
      '',
      zh
        ? '## 输出要求\n1. 先给出简短结论（`READY` / `FIX FIRST` / `OK WITH NOTES`）与变更影响说明。\n2. 仅列出真实缺陷（逻辑错误、边界条件、安全/并发/资源泄漏等），按严重级别（高 / 中 / 低）标注精确的 `文件:行号`、触发路径与修复方案。\n3. 不要空泛表扬或复述 diff；若无明显问题请明确说明。'
        : '## Output Format\n1. Start with a concise verdict (`READY` / `FIX FIRST` / `OK WITH NOTES`) and behavior impact summary.\n2. Report real defects only (bugs, edge cases, security, concurrency, resource leaks), grouped by severity with exact `path:line`, trigger path, and suggested fix.\n3. Avoid generic praise or restating the diff; state clearly if no issues are found.'
    ]

    return {
      ok: true,
      engine: 'ocr-delegate',
      available: true,
      version: status.version,
      prompt: promptParts.filter((x) => x !== '').join('\n'),
      reviewableCount: 1,
      excludedCount: 0,
      rulesMatched: Array.isArray(ruleData?.groups) ? ruleData.groups.length : 0
    }
  }

  // Multi-file mode (commit / range / workspace): Step 1 preview -> Step 2 rules.
  const previewRes = await runner(status.bin, ['delegate', 'preview', ...scopeArgs], { cwd: repo, timeout: 20_000, env })
  if (previewRes.code !== 0) {
    return {
      ok: false,
      engine: 'builtin',
      available: true,
      version: status.version,
      reason: 'ocr_preview_failed',
      error: (previewRes.stderr || previewRes.stdout || '').trim().slice(0, 300)
    }
  }
  const preview = extractJsonPayload(previewRes.stdout)
  if (!preview || typeof preview !== 'object') {
    return {
      ok: false,
      engine: 'builtin',
      available: true,
      version: status.version,
      reason: 'ocr_preview_invalid_json'
    }
  }

  const reviewable = Array.isArray(preview.reviewable_files) ? preview.reviewable_files : []
  const excluded = Array.isArray(preview.excluded_files) ? preview.excluded_files : []

  // Critical edge case: if OCR filters out every file (e.g. a commit changing only .md / .jinja2),
  // fall back to reviewing the excluded/changed files so the user never gets an empty review.
  const fallbackAllExcluded = reviewable.length === 0 && (excluded.length > 0 || files.length > 0)
  const targetFiles = reviewable.length
    ? reviewable
    : excluded.length
      ? excluded
      : files.map((f) => ({ path: typeof f === 'string' ? f : f.path, status: f.status || 'M', insertions: f.add || 0, deletions: f.del || 0 }))

  const rulePaths = targetFiles
    .map((f) => sanitizeRelPath(f.path))
    .filter(Boolean)
    .slice(0, MAX_RULE_FILES)

  let ruleData = null
  if (rulePaths.length) {
    const ruleRes = await runner(status.bin, ['delegate', 'rule', ...scopeArgs, '--', ...rulePaths], { cwd: repo, timeout: 20_000, env })
    if (ruleRes.code === 0) ruleData = extractJsonPayload(ruleRes.stdout)
  }

  const rulesMd = formatRuleGroups(ruleData, zh)
  const shortSha = commit ? commit.slice(0, 7) : ''
  const targetTitle =
    mode === 'commit'
      ? zh
        ? `提交 \`${shortSha}\`${subject ? `（${subject}）` : ''} 中的全部变更文件`
        : `all changed files in commit \`${shortSha}\`${subject ? ` (${subject})` : ''}`
      : mode === 'range'
        ? zh
          ? `分支范围 \`${from} → ${to || 'HEAD'}\` 的全部变更`
          : `branch range \`${from} → ${to || 'HEAD'}\``
        : zh
          ? '当前工作区的未提交变更'
          : 'uncommitted workspace changes'

  const fileListLines = targetFiles.slice(0, 50).map((f) => {
    const ins = f.insertions ?? f.add ?? 0
    const del = f.deletions ?? f.del ?? 0
    const st = f.status ? `[${f.status}] ` : ''
    const note = fallbackAllExcluded && f.exclude_reason ? ` (${f.exclude_reason})` : ''
    return `- ${st}\`${f.path}\` (+${ins} / -${del})${note}`
  })
  if (targetFiles.length > 50) {
    fileListLines.push(zh ? `- … 其余 ${targetFiles.length - 50} 个文件` : `- … and ${targetFiles.length - 50} more files`)
  }

  const excludedSection =
    !fallbackAllExcluded && excluded.length
      ? (zh ? '\n### OCR 自动排除的非核心/生成文件\n' : '\n### Files Automatically Excluded by OCR\n') +
        excluded
          .slice(0, 20)
          .map((f) => `- \`${f.path}\` (${f.exclude_reason || 'excluded'})`)
          .join('\n') +
        (excluded.length > 20 ? `\n- … (+${excluded.length - 20})` : '')
      : ''

  const diffCommandHint =
    mode === 'commit'
      ? `git --no-pager show --no-ext-diff --no-textconv --no-color ${sanitizeGitRef(commit, 'commit')} -- "<path>"`
      : mode === 'range'
        ? `git --no-pager diff --no-ext-diff --no-textconv --no-color ${preview.merge_base || sanitizeGitRef(from, 'from ref')}..${to ? sanitizeGitRef(to, 'to ref') : 'HEAD'} -- "<path>"`
        : `git --no-pager diff --no-ext-diff --no-textconv --no-color HEAD -- "<path>"`

  const promptParts = [
    zh
      ? `请使用 **Alibaba Open Code Review（Delegation 委托模式）** 审阅仓库 \`${repo}\` 中${targetTitle}：`
      : `Please review ${targetTitle} in repository \`${repo}\` using **Alibaba Open Code Review (Delegation Mode)**:`,
    '',
    zh
      ? `> 引擎：\`open-code-review ${status.version}\`（确定性文件筛选 + 多语言规则解析）+ 当前 Antigravity 对话模型执行`
      : `> Engine: \`open-code-review ${status.version}\` (deterministic file selection & rules) + Antigravity host agent`,
    preview.background
      ? `\n${zh ? '## 变更背景（Commit / Context）' : '## Change Background'}\n${String(preview.background).trim().slice(0, 1200)}`
      : '',
    instructions ? `\n${zh ? '## 补充审阅要求' : '## Additional Instructions'}\n${instructions}` : '',
    `\n${zh ? `## 待审阅文件（共 ${targetFiles.length} 个，+${preview.total_insertions || 0} / -${preview.total_deletions || 0}）` : `## Files to Review (${targetFiles.length} files, +${preview.total_insertions || 0} / -${preview.total_deletions || 0})`}`,
    fallbackAllExcluded
      ? zh
        ? '> 注：OCR 默认后缀过滤器跳过了这些非标准代码文件（如模板/文档），已自动保留全部变更文件供你逐一审阅。'
        : '> Note: OCR default extension filters skipped these non-standard files; all changed files are kept below for review.'
      : '',
    fileListLines.join('\n'),
    excludedSection,
    rulesMd ? `\n${zh ? '## OCR 匹配到的审查规则' : '## Resolved OCR Review Rules'}\n\n${rulesMd}` : '',
    `\n${zh ? '## 执行步骤与输出要求' : '## Review Steps & Output Format'}`,
    zh
      ? [
          `1. 在仓库 \`${repo}\` 中按需使用 \`${diffCommandHint}\` 读取上述每个待审文件的 diff，并在需要时查看关联调用方上下文。`,
          '2. 严格对照上方 OCR 审查规则检查每个文件，重点关注正确性、边界条件、并发/安全、资源释放及跨文件回归。',
          '3. 输出结构化中文审阅报告：',
          '   - **总体结论**：`READY` / `FIX FIRST` / `OK WITH NOTES` + 2–3 句变更影响总结；',
          '   - **必须修复（Critical / High）** 与 **建议改进（Medium / Low）**：每条必须包含精确的 `` `path:line` ``、问题触发原因和具体修复建议；',
          '   - 若无真实缺陷请明确说明，不要空泛夸奖或复述 diff。'
        ].join('\n')
      : [
          `1. Inspect each file's diff in \`${repo}\` via \`${diffCommandHint}\` and read surrounding callers when needed.`,
          '2. Evaluate every file against the resolved OCR review rules above (correctness, edge cases, security, concurrency, regressions).',
          '3. Output a structured Markdown review:',
          '   - **Verdict**: `READY` / `FIX FIRST` / `OK WITH NOTES` + concise 2–3 sentence impact summary;',
          '   - **Must fix (Critical / High)** and **Should fix / Suggestions (Medium / Low)**: each item with exact `` `path:line` ``, root cause, and concrete fix;',
          '   - State clearly if no real issues are found; do not praise or restate the diff.'
        ].join('\n')
  ]

  return {
    ok: true,
    engine: 'ocr-delegate',
    available: true,
    version: status.version,
    prompt: promptParts.filter(Boolean).join('\n'),
    preview,
    reviewableCount: targetFiles.length,
    excludedCount: fallbackAllExcluded ? 0 : excluded.length,
    rulesMatched: Array.isArray(ruleData?.groups) ? ruleData.groups.length : 0
  }
}

/**
 * Collect OCR deterministic file selection + resolved rules (100% LLM-free) for in-panel
 * hybrid execution ("OCR Rules + Antigravity Model") inside `worker/main.mjs`.
 */
export async function collectOcrRulesContext(
  { repo, mode = 'commit', commit = '', from = '', to = '', file = '', files = [], zh = true } = {},
  { runner = execOcr, env = process.env, signal } = {}
) {
  if (signal?.aborted) return { ok: false, aborted: true }
  const status = await detectOcrStatus({ runner, env })
  if (!status.available || !repo || String(repo).startsWith('ssh://')) {
    return { ok: false, available: Boolean(status.available), version: status.version || '' }
  }

  const scopeArgs = ['--repo', repo, '--format', 'json']
  if (mode === 'commit' || (mode === 'file' && commit)) {
    scopeArgs.push('-c', sanitizeGitRef(commit, 'commit'))
  } else if (mode === 'range') {
    scopeArgs.push('--from', sanitizeGitRef(from, 'from ref'))
    if (to) scopeArgs.push('--to', sanitizeGitRef(to, 'to ref'))
  }

  if (mode === 'file') {
    const cleanFile = sanitizeRelPath(file)
    let ruleData = null
    if (cleanFile) {
      const ruleRes = await runner(status.bin, ['delegate', 'rule', ...scopeArgs, '--', cleanFile], { cwd: repo, timeout: 15_000, env, signal })
      if (ruleRes.code === 0) ruleData = extractJsonPayload(ruleRes.stdout)
    }
    return {
      ok: true,
      version: status.version,
      reviewablePaths: cleanFile ? [cleanFile] : [],
      excludedPaths: [],
      rulesMd: formatRuleGroups(ruleData, zh),
      rulesMatched: Array.isArray(ruleData?.groups) ? ruleData.groups.length : 0
    }
  }

  const previewRes = await runner(status.bin, ['delegate', 'preview', ...scopeArgs], { cwd: repo, timeout: 20_000, env, signal })
  if (previewRes.aborted) return { ok: false, aborted: true }
  if (previewRes.code !== 0) return { ok: false, available: true, version: status.version }
  const preview = extractJsonPayload(previewRes.stdout)
  if (!preview || typeof preview !== 'object') return { ok: false, available: true, version: status.version }

  const reviewable = Array.isArray(preview.reviewable_files) ? preview.reviewable_files : []
  const excluded = Array.isArray(preview.excluded_files) ? preview.excluded_files : []
  const fallbackAllExcluded = reviewable.length === 0 && (excluded.length > 0 || files.length > 0)
  const targetList = reviewable.length ? reviewable : excluded.length ? excluded : files
  const reviewablePaths = targetList
    .map((f) => sanitizeRelPath(typeof f === 'string' ? f : f?.path))
    .filter(Boolean)
  const excludedPaths = fallbackAllExcluded
    ? []
    : excluded.map((f) => (typeof f === 'string' ? f : f?.path || '')).filter(Boolean)

  let ruleData = null
  if (reviewablePaths.length) {
    const ruleRes = await runner(status.bin, ['delegate', 'rule', ...scopeArgs, '--', ...reviewablePaths.slice(0, MAX_RULE_FILES)], {
      cwd: repo,
      timeout: 20_000,
      env,
      signal
    })
    if (ruleRes.code === 0) ruleData = extractJsonPayload(ruleRes.stdout)
  }

  return {
    ok: true,
    version: status.version,
    reviewablePaths,
    excludedPaths,
    rulesMd: formatRuleGroups(ruleData, zh),
    rulesMatched: Array.isArray(ruleData?.groups) ? ruleData.groups.length : 0
  }
}

/**
 * Run OCR's native hybrid pipeline (`ocr review --format json --audience agent`)
 * and return normalized findings + GitGo Markdown.
 */
export async function runOcrNativeReview(
  {
    repo,
    mode = 'commit',
    commit = '',
    from = '',
    to = '',
    file = '',
    background = '',
    effort = 'medium',
    instructions = '',
    zh = true,
    timeout = 480_000
  } = {},
  { runner = execOcr, env = process.env, signal } = {}
) {
  if (signal?.aborted) return { ok: false, aborted: true, engine: 'ocr-native', error: 'Canceled by user' }
  const status = await detectOcrStatus({ runner, env })
  if (!status.available) {
    return {
      ok: false,
      needsInstall: true,
      engine: 'ocr-native',
      error: zh
        ? `未检测到 open-code-review (ocr) CLI。请先安装：${OCR_INSTALL_NPM}`
        : `open-code-review (ocr) CLI not found. Install via: ${OCR_INSTALL_NPM}`
    }
  }
  if (!repo || String(repo).startsWith('ssh://')) {
    return {
      ok: false,
      engine: 'ocr-native',
      error: zh
        ? 'SSH 远程仓库暂不支持本地 ocr 原生流水线，请使用内置 AI 引擎审阅。'
        : 'Local ocr native pipeline is unavailable for SSH remote repositories; use the built-in AI engine instead.'
    }
  }

  let args
  if (mode === 'file') {
    const cleanFile = sanitizeRelPath(file)
    if (!cleanFile) {
      return {
        ok: false,
        engine: 'ocr-native',
        error: zh ? '缺少有效的文件相对路径。' : 'Missing valid relative file path.'
      }
    }
    args = ['scan', '--repo', repo, '--path', cleanFile, '--audience', 'agent', '--format', 'json', '--color', 'never']
  } else {
    args = ['review', '--repo', repo, '--audience', 'agent', '--format', 'json', '--color', 'never']
    if (mode === 'commit') {
      args.push('-c', sanitizeGitRef(commit, 'commit'))
    } else if (mode === 'range') {
      args.push('--from', sanitizeGitRef(from, 'from ref'))
      if (to) args.push('--to', sanitizeGitRef(to, 'to ref'))
    }
    const cleanEffort = OCR_EFFORTS.has(effort) ? effort : 'medium'
    args.push('--effort', cleanEffort)
  }

  const commitHint = mode === 'file' && commit ? `Focus especially on changes from commit ${commit.slice(0, 7)} in ${file}.` : ''
  const bgText = [commitHint, String(background || '').trim(), String(instructions || '').trim()].filter(Boolean).join('\n\n')
  if (bgText) args.push('--background', bgText.slice(0, 4000))

  const res = await runner(status.bin, args, { cwd: repo, timeout, env, signal })
  if (res.aborted || signal?.aborted) {
    return { ok: false, aborted: true, engine: 'ocr-native', error: 'Canceled by user' }
  }
  const combinedErr = `${res.stderr || ''}\n${res.stdout || ''}`.trim()
  if (res.code !== 0) {
    const needsConfig = isOcrConfigError(combinedErr)
    return {
      ok: false,
      needsConfig,
      engine: 'ocr-native',
      version: status.version,
      error: needsConfig
        ? zh
          ? 'open-code-review 原生模式尚未配置 LLM 接口（需运行 `ocr config provider` / `ocr auth` 或设置 `OCR_LLM_URL` / `OCR_LLM_TOKEN`）。你也可以一键改用免 Key 的「OCR 委托模式（发到 Antigravity 对话）」。'
          : 'open-code-review native mode has no LLM provider configured (run `ocr config provider` / `ocr auth` or set `OCR_LLM_URL` / `OCR_LLM_TOKEN`). You can switch to zero-key OCR Delegation Mode (Antigravity chat).'
        : (res.stderr || res.stdout || `ocr review exited with code ${res.code}`).trim().slice(0, 600)
    }
  }

  const parsed = parseOcrReviewOutput(res.stdout, res.stderr, { zh })
  return {
    ok: true,
    ...parsed,
    version: status.version,
    agent: `open-code-review ${status.version}`.trim()
  }
}
