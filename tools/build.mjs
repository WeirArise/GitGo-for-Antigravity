import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'
import { bundle as bundleCss } from 'lightningcss'

const require = createRequire(import.meta.url)
const antIcons = require('@ant-design/icons-svg')

// Open-source Alibaba Ant Design Icons (@ant-design/icons-svg, MIT) — Two-Tone + crisp glyphs inlined at build time
const ANT_ICON_MAP = {
  wand: 'BulbTwoTone',
  menu: 'MenuOutlined',
  swap: 'SwapOutlined',
  rows: 'ColumnHeightOutlined',
  keyboard: 'CodeTwoTone',
  branch: 'BranchesOutlined',
  refresh: 'SyncOutlined',
  pull: 'DownCircleTwoTone',
  push: 'UpCircleTwoTone',
  fetch: 'CloudTwoTone',
  stash: 'ContainerTwoTone',
  plus: 'PlusOutlined',
  minus: 'MinusOutlined',
  undo: 'RollbackOutlined',
  check: 'CheckOutlined',
  x: 'CloseOutlined',
  down: 'DownOutlined',
  up: 'UpOutlined',
  pipeline: 'RocketTwoTone',
  left: 'LeftOutlined',
  right: 'RightOutlined',
  more: 'EllipsisOutlined',
  folder: 'FolderOpenTwoTone',
  commit: 'DiffTwoTone',
  history: 'ClockCircleTwoTone',
  worktree: 'BuildTwoTone',
  settings: 'SettingTwoTone',
  search: 'SearchOutlined',
  alert: 'ExclamationCircleTwoTone',
  tag: 'TagTwoTone',
  copy: 'CopyTwoTone',
  open: 'ExportOutlined',
  pr: 'PullRequestOutlined',
  merge: 'MergeOutlined',
  trash: 'DeleteTwoTone',
  file: 'FileTextTwoTone',
  lock: 'LockTwoTone',
  globe: 'GlobalOutlined',
  user: 'UserOutlined',
  compare: 'SwitcherTwoTone',
  grid: 'AppstoreTwoTone',
  layers: 'ProjectTwoTone',
  download: 'DownloadOutlined',
  current: 'CheckCircleTwoTone',
  link: 'LinkOutlined',
  server: 'HddTwoTone',
  eye: 'EyeTwoTone',
  eyeOff: 'EyeInvisibleTwoTone',
  cloud: 'CloudTwoTone',
  sparkle: 'ThunderboltTwoTone',
  edit: 'EditTwoTone'
}

function buildAntIcons() {
  const out = {}
  for (const [key, exportName] of Object.entries(ANT_ICON_MAP)) {
    const def = antIcons[exportName]
    if (!def || !def.icon) throw new Error(`Missing @ant-design/icons-svg icon: ${exportName} (for ${key})`)
    const tree = typeof def.icon === 'function' ? def.icon('__P__', '__S__') : def.icon
    const vb = tree.attrs?.viewBox || '0 0 1024 1024'
    const vbCode = vb === '64 64 896 896' ? 0 : vb === '0 0 1024 1024' ? 1 : vb
    const paths = (tree.children || [])
      .filter((ch) => ch.tag === 'path' && ch.attrs?.d)
      .map((ch) =>
        ch.attrs.fill === '__S__'
          ? `<path d="${ch.attrs.d}" fill-opacity="0.24"/>`
          : `<path d="${ch.attrs.d}"/>`
      )
      .join('')
    out[key] = [vbCode, paths]
  }
  return out
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const panel = path.join(root, 'panel')
const read = (f) => readFileSync(path.join(panel, f), 'utf8')

// 1. Bundle the MCP App bridge (with @modelcontextprotocol/ext-apps + zod) into a single inlineable script
const bridgeBuild = await esbuild.build({
  entryPoints: [path.join(panel, 'agy-bridge.mjs')],
  bundle: true,
  format: 'iife',
  target: ['es2022'],
  minify: true,
  treeShaking: true,
  legalComments: 'none',
  write: false
})
const bridgeJs = bridgeBuild.outputFiles[0].text.replace(/<\/script/gi, '<\\/script')

// 2. Bundle & minify modular CSS (panel/style.css -> panel/css/*.css) with Rust-powered LightningCSS
const cssOut = bundleCss({
  filename: path.join(panel, 'style.css'),
  minify: true,
  sourceMap: false,
  targets: {
    chrome: 115 << 16
  }
})
const css = Buffer.from(cssOut.code).toString('utf8').replace(/<\/style/gi, '<\\/style')

// 3. Pre-bundle inline Web Worker (panel/js/worker-entry.ts) as a compact IIFE string for CSP-safe Blob Worker creation
const workerBuild = await esbuild.build({
  entryPoints: [path.join(panel, 'js/worker-entry.ts')],
  bundle: true,
  format: 'iife',
  target: ['es2022'],
  minify: true,
  treeShaking: true,
  legalComments: 'none',
  write: false
})
const workerCode = workerBuild.outputFiles[0].text

// 4. Inline Alibaba Ant Design Two-Tone SVG icons (locales are injected dynamically per active language by mcp-server.mjs)
const icons = buildAntIcons()

const locPlaceholder = /\/\*@locales\*\/[^]*?\/\*@end\*\//
const iconPlaceholder = /\/\*@icons\*\/[^]*?\/\*@end\*\//
const app = read('app.js')
if (!locPlaceholder.test(app)) throw new Error('app.js no longer has the LOCALES placeholder')
if (!iconPlaceholder.test(app)) throw new Error('app.js no longer has the ICONS placeholder')
const appInlined = app
  .replace(locPlaceholder, () => '/*@locales*/ {} /*@end*/')
  .replace(iconPlaceholder, () => '/*@icons*/ ' + JSON.stringify(icons) + ' /*@end*/')

// Bundle & minify app.js (+ panel/js/*.ts modules) as an IIFE so esbuild mangles all internal identifiers
const appBuild = await esbuild.build({
  stdin: {
    contents: appInlined,
    resolveDir: panel,
    sourcefile: 'app.js',
    loader: 'js'
  },
  bundle: true,
  format: 'iife',
  target: ['es2022'],
  define: {
    __GITGO_WORKER_SRC__: JSON.stringify(workerCode)
  },
  minify: true,
  treeShaking: true,
  legalComments: 'none',
  write: false
})
const js = appBuild.outputFiles[0].text.replace(/<\/script/gi, '<\\/script')
const buildId = Date.now().toString(36)

// Safe HTML shell minifier (strips comments and inter-tag indentation whitespace before injecting style/scripts)
function minifyHtmlShell(src) {
  return src
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/>\s+</g, '><')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

// 4. Pack self-contained panel/graph.html
const linkTag = /<link rel="stylesheet" href="style\.css"\s*\/?>/
const scriptTag = /<script type="module" src="app\.js"><\/script>/
let html = minifyHtmlShell(read('tab.html'))
if (!linkTag.test(html) || !scriptTag.test(html)) {
  throw new Error('tab.html no longer has the expected style/script tags')
}
html = html
  .replace(linkTag, () => `<style>${css}</style>`)
  .replace(
    scriptTag,
    () => `<script>window.__GITGO_BUILD__=${JSON.stringify(buildId)};/*@initial_lang*/</script><script>${bridgeJs}</script><script>${js}</script>`
  )
html = html.replace(
  '<head>',
  `<head><!-- Generated by tools/build.mjs for Antigravity MCP App. -->`
)

const outPath = path.join(panel, 'graph.html')
writeFileSync(outPath, html)
const kb = (n) => (Buffer.byteLength(n, 'utf8') / 1024).toFixed(1)
console.log(
  `panel/graph.html: ${kb(html)} KB (css ${kb(css)} KB · bridge ${kb(bridgeJs)} KB · app ${kb(js)} KB · ${Object.keys(icons).length} icons)`
)
