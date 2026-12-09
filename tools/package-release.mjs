#!/usr/bin/env node
/**
 * Cross-platform release packager for GitGo for Antigravity.
 * Produces a turnkey, ready-to-extract plugin archive (.tar.gz for macOS/Linux, .zip for Windows)
 * containing:
 *   - Built panel/graph.html + locales
 *   - Modular server/, worker/, hooks/, skills/, bin/
 *   - Production-only node_modules (zero devDependencies)
 *   - Prebuilt zero-dependency Rust native accelerator for the target OS/arch
 *   - Native Windows mcp_config.json & hooks.json for win32 packages (zero bash required)
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

function parseArgs(argv) {
  const out = {}
  for (const arg of argv) {
    const m = arg.match(/^--([^=]+)=(.*)$/)
    if (m) out[m[1]] = m[2]
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
const platform = args.platform || process.platform
const arch = args.arch || process.arch
const pkgJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const version = (args.version || `v${pkgJson.version}`).replace(/^refs\/tags\//, '')
const outDir = path.resolve(args['out-dir'] || path.join(ROOT, 'dist'))
const ext = platform === 'win32' ? '.exe' : ''
const nativeBin = args['native-bin']
  ? path.resolve(args['native-bin'])
  : path.join(ROOT, 'bin', 'native', `gitgo-native-${platform}-${arch}${ext}`)
const prodModulesDir = args['prod-modules'] ? path.resolve(args['prod-modules']) : null

if (!['darwin', 'linux', 'win32'].includes(platform)) {
  console.error(`Unsupported platform: ${platform}`)
  process.exit(1)
}
if (!['arm64', 'x64'].includes(arch)) {
  console.error(`Unsupported arch: ${arch}`)
  process.exit(1)
}

const graphHtml = path.join(ROOT, 'panel', 'graph.html')
if (!fs.existsSync(graphHtml)) {
  console.error('panel/graph.html missing — run "npm run build" first.')
  process.exit(1)
}

const stageParent = fs.mkdtempSync(path.join(os.tmpdir(), 'gitgo-pkg-'))
const stageDir = path.join(stageParent, 'git-control')

function copyRel(relPath) {
  const src = path.join(ROOT, relPath)
  const dst = path.join(stageDir, relPath)
  if (!fs.existsSync(src)) {
    throw new Error(`Required release file missing: ${relPath}`)
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true })
  fs.cpSync(src, dst, { recursive: true })
}

try {
  fs.mkdirSync(stageDir, { recursive: true })

  // 1. Core manifest, docs, runtime code, UI bundle, locales, skills, icons (excluding 9.5 MB demo videos)
  for (const rel of [
    'plugin.json',
    'package.json',
    'package-lock.json',
    'LICENSE',
    'README.md',
    'mcp_config.json',
    'hooks.json',
    'assets/logo.png',
    'assets/mascot.png',
    'bin/git-control-server',
    'hooks/sync-workspace.sh',
    'hooks/sync-workspace.mjs',
    'panel/graph.html',
    'panel/locales',
    'server',
    'worker',
    'skills'
  ]) {
    copyRel(rel)
  }

  // 2. Include platform-specific prebuilt Rust accelerator if provided/present
  const nativeFileName = `gitgo-native-${platform}-${arch}${ext}`
  const hasNative = fs.existsSync(nativeBin)
  if (hasNative) {
    const dstNative = path.join(stageDir, 'bin', 'native', nativeFileName)
    fs.mkdirSync(path.dirname(dstNative), { recursive: true })
    fs.copyFileSync(nativeBin, dstNative)
    if (platform !== 'win32' && process.platform !== 'win32') {
      fs.chmodSync(dstNative, 0o755)
    }
  } else {
    console.warn(`[package-release] warning: native binary not found at ${nativeBin} — packaging pure Node.js mode`)
  }

  // 3. Platform-native entrypoints: Windows packages invoke node + native .exe directly (zero bash required)
  if (platform === 'win32') {
    fs.writeFileSync(
      path.join(stageDir, 'mcp_config.json'),
      JSON.stringify(
        {
          mcpServers: {
            'git-control': {
              command: 'node',
              args: ['${PLUGIN_ROOT}/server/mcp-server.mjs', '--data-dir=${PLUGIN_DATA}']
            }
          }
        },
        null,
        2
      ) + '\n'
    )
    const hookCmd = hasNative
      ? `./bin/native/${nativeFileName} sync-workspace`
      : 'node ./hooks/sync-workspace.mjs'
    fs.writeFileSync(
      path.join(stageDir, 'hooks.json'),
      JSON.stringify(
        {
          'git-control-workspace-sync': {
            SessionStart: [{ type: 'command', command: hookCmd, timeout: 5 }],
            PreInvocation: [{ type: 'command', command: hookCmd, timeout: 5 }]
          }
        },
        null,
        2
      ) + '\n'
    )
  } else if (process.platform !== 'win32') {
    fs.chmodSync(path.join(stageDir, 'bin', 'git-control-server'), 0o755)
    fs.chmodSync(path.join(stageDir, 'hooks', 'sync-workspace.sh'), 0o755)
  }

  // 4. Bundle production-only node_modules (zero devDependencies, turnkey offline install)
  if (prodModulesDir && fs.existsSync(prodModulesDir)) {
    fs.cpSync(prodModulesDir, path.join(stageDir, 'node_modules'), { recursive: true })
  } else {
    const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm'
    execFileSync(npmBin, ['ci', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts'], {
      cwd: stageDir,
      stdio: 'inherit',
      shell: process.platform === 'win32'
    })
  }
  const sdkEntry = path.join(stageDir, 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'esm', 'server', 'mcp.js')
  if (!fs.existsSync(sdkEntry)) {
    throw new Error(`Bundled MCP SDK entrypoint missing in stage dir: ${sdkEntry}`)
  }

  // 5. Create final archive (.zip for win32, .tar.gz for darwin/linux)
  fs.mkdirSync(outDir, { recursive: true })
  const baseName = `gitgo-for-antigravity-${version}-${platform}-${arch}`
  let archivePath
  if (platform === 'win32') {
    archivePath = path.join(outDir, `${baseName}.zip`)
    if (fs.existsSync(archivePath)) fs.rmSync(archivePath)
    if (process.platform === 'win32') {
      execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `Compress-Archive -Path '${stageDir}' -DestinationPath '${archivePath}' -CompressionLevel Optimal -Force`
        ],
        { stdio: 'inherit' }
      )
    } else {
      execFileSync('zip', ['-rq', archivePath, 'git-control'], { cwd: stageParent, stdio: 'inherit' })
    }
  } else {
    archivePath = path.join(outDir, `${baseName}.tar.gz`)
    if (fs.existsSync(archivePath)) fs.rmSync(archivePath)
    execFileSync('tar', ['-czf', archivePath, '-C', stageParent, 'git-control'], { stdio: 'inherit' })
  }

  const sizeKb = Math.round(fs.statSync(archivePath).size / 1024)
  console.log(`[package-release] ready: ${path.relative(ROOT, archivePath)} (${sizeKb} KB, native=${hasNative})`)
} finally {
  fs.rmSync(stageParent, { recursive: true, force: true })
}
