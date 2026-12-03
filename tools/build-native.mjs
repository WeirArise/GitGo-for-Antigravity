#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const CRATE_DIR = path.join(ROOT, 'rust', 'gitgo-native')
const OUT_DIR = path.join(ROOT, 'bin', 'native')
const requireCargo = process.argv.includes('--require')

const ext = process.platform === 'win32' ? '.exe' : ''
const outName = `gitgo-native-${process.platform}-${process.arch}${ext}`
const outPath = path.join(OUT_DIR, outName)

function findCargo() {
  const extra = [
    path.join(process.env.HOME || '', '.cargo', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin'
  ].filter(Boolean)
  const env = { ...process.env, PATH: [...extra, process.env.PATH || ''].join(path.delimiter) }
  try {
    execFileSync('cargo', ['--version'], { env, stdio: 'ignore' })
    return env
  } catch {
    return null
  }
}

const env = findCargo()
if (!env) {
  const msg = '[gitgo-native] cargo not found — skipping native build (plugin will use pure Node.js fallback).'
  if (requireCargo) {
    console.error(msg)
    process.exit(1)
  }
  console.log(msg)
  process.exit(0)
}

console.log(`[gitgo-native] building release binary for ${process.platform}-${process.arch}...`)
execFileSync('cargo', ['build', '--release'], { cwd: CRATE_DIR, env, stdio: 'inherit' })

const builtBin = path.join(CRATE_DIR, 'target', 'release', `gitgo-native${ext}`)
fs.mkdirSync(OUT_DIR, { recursive: true })
fs.copyFileSync(builtBin, outPath)
if (process.platform !== 'win32') fs.chmodSync(outPath, 0o755)
const kb = Math.round(fs.statSync(outPath).size / 1024)
console.log(`[gitgo-native] ready: ${path.relative(ROOT, outPath)} (${kb} KB)`)
