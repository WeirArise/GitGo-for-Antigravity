#!/usr/bin/env node
/**
 * Safe local plugin sync & MCP startup healthcheck for GitGo for Antigravity.
 *
 * Why this script exists (Postmortem: "MCP 错误" / ERR_MODULE_NOT_FOUND):
 *   Running an unanchored `rsync --exclude='dist'` when syncing the workspace into
 *   `~/.gemini/config/plugins/git-control` recursively strips every `dist/` directory
 *   inside `node_modules/` — including `@modelcontextprotocol/sdk/dist/esm/server/mcp.js`,
 *   causing `bin/git-control-server` to crash on startup with `ERR_MODULE_NOT_FOUND`.
 *
 * What this script guarantees:
 *   1. Copies an explicit allowlist of top-level runtime entries (never recursively
 *      excluding `dist` inside `node_modules`), preserving existing plugin `.data/`.
 *   2. Restores POSIX executable bits on `bin/git-control-server`, `hooks/sync-workspace.sh`,
 *      and `bin/native/*`.
 *   3. Verifies critical runtime entrypoints exist (including MCP SDK `dist/esm/server/mcp.js`).
 *   4. Performs a real JSON-RPC `initialize` handshake against the installed MCP server.
 *   5. Runs `agy plugin validate` and `agy plugin enable git-control` when `agy` CLI is available.
 *
 * Usage:
 *   node tools/sync-plugin.mjs                      # Sync repo -> plugin dir & run full verification
 *   node tools/sync-plugin.mjs --check-only         # Verify current repo's MCP runtime & handshake (CI/local doctor)
 *   node tools/sync-plugin.mjs --target=/path/dir   # Sync or verify a custom plugin directory
 */
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

const TOP_LEVEL_SYNC_ITEMS = [
  'plugin.json',
  'package.json',
  'package-lock.json',
  'LICENSE',
  'README.md',
  'mcp_config.json',
  'hooks.json',
  'install.sh',
  'install.ps1',
  'assets',
  'bin',
  'hooks',
  'panel',
  'server',
  'worker',
  'skills',
  'node_modules'
]

const REQUIRED_RUNTIME_FILES = [
  'plugin.json',
  'mcp_config.json',
  'server/mcp-server.mjs',
  'worker/main.mjs',
  'worker/ocr-bridge.mjs',
  'worker/review-jobs.mjs',
  'panel/graph.html',
  'node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js',
  'node_modules/@modelcontextprotocol/ext-apps/package.json',
  'node_modules/zod/package.json'
]

function parseArgs(argv) {
  const opts = { checkOnly: false, target: '' }
  for (const arg of argv) {
    if (arg === '--check-only' || arg === '--doctor') opts.checkOnly = true
    else if (arg.startsWith('--target=')) opts.target = arg.slice('--target='.length)
  }
  return opts
}

function defaultPluginDir() {
  return process.env.GITGO_PLUGIN_DIR || path.join(os.homedir(), '.gemini', 'config', 'plugins', 'git-control')
}

function copyTreeClean(src, dst) {
  if (fs.existsSync(dst)) {
    fs.rmSync(dst, { recursive: true, force: true })
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true })
  fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true })
}

function syncRepoToPluginDir(targetDir) {
  console.log(`[sync-plugin] syncing ${ROOT} -> ${targetDir}`)
  fs.mkdirSync(targetDir, { recursive: true })

  for (const rel of TOP_LEVEL_SYNC_ITEMS) {
    const src = path.join(ROOT, rel)
    if (!fs.existsSync(src)) {
      throw new Error(`Required source path missing: ${src}`)
    }
    const dst = path.join(targetDir, rel)
    copyTreeClean(src, dst)
  }

  // Restore executable permissions on POSIX launchers & native binaries
  if (process.platform !== 'win32') {
    for (const rel of ['bin/git-control-server', 'hooks/sync-workspace.sh', 'hooks/sync-workspace.mjs', 'install.sh']) {
      const p = path.join(targetDir, rel)
      if (fs.existsSync(p)) fs.chmodSync(p, 0o755)
    }
    const nativeDir = path.join(targetDir, 'bin', 'native')
    if (fs.existsSync(nativeDir)) {
      for (const name of fs.readdirSync(nativeDir)) {
        const p = path.join(nativeDir, name)
        if (fs.statSync(p).isFile() && !name.endsWith('.exe')) {
          fs.chmodSync(p, 0o755)
        }
      }
    }
  }
}

export function verifyRequiredFiles(dir) {
  const missing = []
  for (const rel of REQUIRED_RUNTIME_FILES) {
    if (!fs.existsSync(path.join(dir, rel))) {
      missing.push(rel)
    }
  }
  if (missing.length) {
    throw new Error(
      `Missing required runtime file(s) in ${dir}:\n  - ${missing.join('\n  - ')}\n` +
        `Hint: run "npm install --omit=dev" (and never use unanchored "rsync --exclude=dist" which strips node_modules/*/dist).`
    )
  }
}

export function verifyMcpHandshake(dir, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'gitgo-doctor-'))
    const isWin = process.platform === 'win32'
    const cmd = isWin ? process.execPath : 'bash'
    const args = isWin
      ? [path.join(dir, 'server', 'mcp-server.mjs'), `--data-dir=${tmpData}`]
      : [path.join(dir, 'bin', 'git-control-server'), `--data-dir=${tmpData}`]

    const child = spawn(cmd, args, {
      cwd: dir,
      stdio: ['pipe', 'pipe', 'pipe']
    })

    let stdout = ''
    let stderr = ''
    let settled = false

    const cleanup = () => {
      try {
        child.kill('SIGTERM')
      } catch {}
      try {
        fs.rmSync(tmpData, { recursive: true, force: true })
      } catch {}
    }

    const done = (err, info) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      cleanup()
      if (err) reject(err)
      else resolve(info)
    }

    const timer = setTimeout(() => {
      done(new Error(`MCP initialize handshake timed out after ${timeoutMs}ms.\nstderr: ${stderr.trim()}`))
    }, timeoutMs)

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
      const nl = stdout.indexOf('\n')
      if (nl === -1) return
      const line = stdout.slice(0, nl).trim()
      try {
        const msg = JSON.parse(line)
        const name = msg?.result?.serverInfo?.name
        const ver = msg?.result?.serverInfo?.version
        const proto = msg?.result?.protocolVersion
        if (msg?.id === 1 && name === 'antigravity-git-control' && proto) {
          done(null, { name, version: ver, protocolVersion: proto })
        } else {
          done(new Error(`Unexpected MCP initialize response: ${line}`))
        }
      } catch (e) {
        done(new Error(`Invalid JSON from MCP server: ${line} (${e.message})`))
      }
    })

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
    })

    child.on('error', (err) => {
      done(new Error(`Failed to spawn MCP server (${cmd}): ${err.message}`))
    })

    child.on('exit', (code, signal) => {
      if (!settled) {
        done(new Error(`MCP server exited prematurely (code=${code}, signal=${signal}).\nstderr:\n${stderr.trim()}`))
      }
    })

    const req = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'gitgo-doctor', version: '1.0.0' }
      }
    }
    child.stdin.write(JSON.stringify(req) + '\n')
  })
}

function runAgyChecks(targetDir) {
  const agyCmd = process.platform === 'win32' ? 'agy.cmd' : 'agy'
  try {
    execFileSync(agyCmd, ['plugin', 'validate', targetDir], { stdio: 'inherit' })
    execFileSync(agyCmd, ['plugin', 'enable', 'git-control'], { stdio: 'inherit' })
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      console.log('[sync-plugin] agy CLI not found on PATH — skipping agy plugin validate/enable')
      return
    }
    throw err
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const targetDir = opts.target ? path.resolve(opts.target) : opts.checkOnly ? ROOT : defaultPluginDir()

  if (!opts.checkOnly) {
    syncRepoToPluginDir(targetDir)
  }

  verifyRequiredFiles(targetDir)
  const info = await verifyMcpHandshake(targetDir)
  console.log(`[doctor] MCP handshake OK: ${info.name} v${info.version} (protocol ${info.protocolVersion})`)

  if (!opts.checkOnly) {
    runAgyChecks(targetDir)
    console.log(`[sync-plugin] done: ${targetDir}`)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`[sync-plugin] ERROR: ${err.message}`)
    process.exit(1)
  })
}
