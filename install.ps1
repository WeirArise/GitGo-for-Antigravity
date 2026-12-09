#Requires -Version 5.1
$ErrorActionPreference = 'Stop'

$RepoSlug   = if ($env:GITGO_REPO_SLUG) { $env:GITGO_REPO_SLUG } else { 'WeirArise/GitGo-for-Antigravity' }
$PluginsDir = if ($env:GITGO_PLUGINS_DIR) { $env:GITGO_PLUGINS_DIR } else { Join-Path $HOME '.gemini\config\plugins' }
$PluginDir  = Join-Path $PluginsDir 'git-control'

Write-Host "==> Installing GitGo for Antigravity into: $PluginDir"

foreach ($tool in @('git', 'node')) {
  if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) {
    throw "$tool is required on PATH before installing GitGo for Antigravity."
  }
}

$nodeMajor = [int]((node -p "process.versions.node.split('.')[0]").Trim())
if ($nodeMajor -lt 18) {
  throw "Node.js >= 18 is required (found v$nodeMajor)."
}

New-Item -ItemType Directory -Force -Path $PluginsDir | Out-Null

# Preserve existing .data folder when upgrading
$backupData = $null
$dataPath = Join-Path $PluginDir '.data'
if (Test-Path $dataPath) {
  $backupData = Join-Path ([System.IO.Path]::GetTempPath()) ("gitgo-data-backup-" + [System.Guid]::NewGuid().ToString('N'))
  Copy-Item -Recurse -Force $dataPath $backupData
}

$installedFromRelease = $false
try {
  $releaseApi = "https://api.github.com/repos/$RepoSlug/releases/latest"
  $release = Invoke-RestMethod -Uri $releaseApi -Headers @{ 'User-Agent' = 'GitGo-Installer' } -TimeoutSec 15
  $asset = $release.assets | Where-Object { $_.name -match 'win32-x64\.zip$' } | Select-Object -First 1
  if ($asset) {
    Write-Host "==> Downloading release package: $($asset.name)..."
    $tmpZip = Join-Path ([System.IO.Path]::GetTempPath()) $asset.name
    Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $tmpZip -UseBasicParsing
    if (Test-Path $PluginDir) {
      Remove-Item -Recurse -Force $PluginDir
    }
    Expand-Archive -Path $tmpZip -DestinationPath $PluginsDir -Force
    Remove-Item -Force $tmpZip -ErrorAction SilentlyContinue
    $installedFromRelease = $true
  }
} catch {
  Write-Host "==> Release zip unavailable ($($_.Exception.Message)); falling back to git clone..."
}

if (-not $installedFromRelease) {
  $repoUrl = "https://github.com/$RepoSlug.git"
  if (Test-Path (Join-Path $PluginDir '.git')) {
    Write-Host "==> Updating existing git installation..."
    git -C $PluginDir pull --ff-only
  } else {
    if (Test-Path $PluginDir) { Remove-Item -Recurse -Force $PluginDir }
    git clone --depth 1 $repoUrl $PluginDir
  }
  Push-Location $PluginDir
  try {
    npm install --omit=dev --no-audit --no-fund
    if (Get-Command cargo -ErrorAction SilentlyContinue) {
      npm run build:native
    }
  } finally {
    Pop-Location
  }
  # Ensure Windows native mcp_config.json without bash dependency
  @{
    mcpServers = @{
      'git-control' = @{
        command = 'node'
        args    = @('${PLUGIN_ROOT}/server/mcp-server.mjs', '--data-dir=${PLUGIN_DATA}')
      }
    }
  } | ConvertTo-Json -Depth 4 | Set-Content -Encoding UTF8 (Join-Path $PluginDir 'mcp_config.json')
}

if ($backupData -and (Test-Path $backupData)) {
  Copy-Item -Recurse -Force $backupData (Join-Path $PluginDir '.data')
  Remove-Item -Recurse -Force $backupData -ErrorAction SilentlyContinue
}

# Verify MCP runtime dependencies & real initialize handshake
$sdkEntry = Join-Path $PluginDir 'node_modules\@modelcontextprotocol\sdk\dist\esm\server\mcp.js'
if (-not (Test-Path $sdkEntry)) {
  throw "MCP runtime dependency missing after install: $sdkEntry"
}
$syncScript = Join-Path $PluginDir 'tools\sync-plugin.mjs'
if (Test-Path $syncScript) {
  Write-Host "==> Verifying MCP server handshake..."
  node $syncScript --check-only "--target=$PluginDir"
}
if (Get-Command agy -ErrorAction SilentlyContinue) {
  try {
    agy plugin validate $PluginDir | Out-Null
    agy plugin enable git-control | Out-Null
  } catch {
    Write-Host "==> Note: agy plugin validate/enable skipped ($($_.Exception.Message))"
  }
}

Write-Host ""
Write-Host "GitGo for Antigravity installed successfully!" -ForegroundColor Green
Write-Host "Open Antigravity:"
Write-Host "  1. Side pane '+' menu -> Git 管理"
Write-Host "  2. Left sidebar -> Git 管理 (full-page view)"
Write-Host "  3. Or ask in chat: 打开 Git 管理"
