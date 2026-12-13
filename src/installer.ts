import { createReadStream, existsSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { gunzipSync } from 'node:zlib';
import { HttpError, json } from './http.js';
import {
  buildInfoRefsSmartResponse,
  buildPluginBundleZip,
  buildPluginGitRepo,
  buildStandalonePluginZip,
  buildUploadPackResponse,
  type PluginGitRepo
} from './plugin-bundle.js';
import { projectVersion } from './protocol.js';
import type { RateLimiter } from './rate-limit.js';

const releaseRepo = '91270/Remote.Command';

function assertSafeOrigin(origin: string): string {
  const url = new URL(origin);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/' ||
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    !/^[A-Za-z0-9:./_-]+$/.test(url.origin)
  ) {
    throw new Error('Installer origin must be a bare HTTP(S) origin without unsafe characters.');
  }
  return url.origin;
}

function findBundledAgentTgz(): string | null {
  const filename = `remote-command-${projectVersion}.tgz`;
  const candidates = [
    new URL(`../assets/${filename}`, import.meta.url).pathname,
    new URL(`../releases/${filename}`, import.meta.url).pathname
  ].map(path => process.platform === 'win32' && /^\/[A-Za-z]:/.test(path) ? path.slice(1) : path);
  for (const path of candidates) {
    if (existsSync(path)) return path;
  }
  return null;
}

function renderShellInstaller(origin: string, installService = false): string {
  const version = projectVersion;
  const defaultInstallService = installService ? '1' : '0';
  return `#!/usr/bin/env bash
set -euo pipefail

ORIGIN="${origin}"
VERSION="${version}"
BASE_DIR="\${HOME}/.remote-command"
CLIENT_DIR="\${BASE_DIR}/client-\${VERSION}"
BIN_DIR="\${BASE_DIR}/bin"
LAUNCHER_PATH="\${BIN_DIR}/remote-command"
NODE_DIR="\${BASE_DIR}/node"
NODE_VERSION="v24.11.1"
STAGE_ROOT=""

cleanup_stage() {
  if [ -n "$STAGE_ROOT" ] && [ -e "$STAGE_ROOT" ]; then
    rm -rf "$STAGE_ROOT"
  fi
}
trap cleanup_stage EXIT

check_node() {
  local bin="$1"
  [ -x "$bin" ] || command -v "$bin" >/dev/null 2>&1 || return 1
  local major
  major="$("$bin" -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0)"
  [ "$major" -ge 24 ] && [ "$major" -lt 27 ]
}

NODE_BIN=""
if check_node node; then
  NODE_BIN="$(command -v node)"
elif [ -x "\${NODE_DIR}/bin/node" ] && check_node "\${NODE_DIR}/bin/node"; then
  NODE_BIN="\${NODE_DIR}/bin/node"
else
  os="$(uname -s)"
  arch="$(uname -m)"
  case "$os" in
    Linux) node_os="linux" ;;
    Darwin) node_os="darwin" ;;
    *) echo "Unsupported OS: $os" >&2; exit 1 ;;
  esac
  case "$arch" in
    x86_64|amd64) node_arch="x64" ;;
    arm64|aarch64) node_arch="arm64" ;;
    *) echo "Unsupported architecture: $arch" >&2; exit 1 ;;
  esac
  pkg="node-\${NODE_VERSION}-\${node_os}-\${node_arch}.tar.gz"
  url="https://nodejs.org/dist/\${NODE_VERSION}/\${pkg}"
  echo "Downloading portable Node.js \${NODE_VERSION}..."
  mkdir -p "\${BASE_DIR}"
  NODE_STAGE="\${BASE_DIR}/.node-staging-$$"
  STAGE_ROOT="$NODE_STAGE"
  rm -rf "$NODE_STAGE"
  mkdir -p "$NODE_STAGE"
  curl -fsSL "$url" -o "$NODE_STAGE/node.tar.gz"
  tar -xzf "$NODE_STAGE/node.tar.gz" -C "$NODE_STAGE" --strip-components=1
  rm -f "$NODE_STAGE/node.tar.gz"
  if ! check_node "$NODE_STAGE/bin/node"; then
    echo "Downloaded portable Node.js failed verification." >&2
    exit 1
  fi
  rm -rf "\${NODE_DIR}"
  mv "$NODE_STAGE" "\${NODE_DIR}"
  STAGE_ROOT=""
  NODE_BIN="\${NODE_DIR}/bin/node"
fi

export PATH="$(dirname "$NODE_BIN"):\${PATH}"

is_client_ready() {
  [ -f "\${CLIENT_DIR}/.install-complete" ] &&
    [ -f "\${CLIENT_DIR}/dist/remote-cli.js" ] &&
    [ -d "\${CLIENT_DIR}/node_modules" ] &&
    "$NODE_BIN" "\${CLIENT_DIR}/dist/remote-cli.js" --version >/dev/null 2>&1
}

if ! is_client_ready; then
  echo "Installing Remote.Command Agent v\${VERSION}..."
  mkdir -p "\${BASE_DIR}"
  CLIENT_STAGE="\${BASE_DIR}/.staging-\${VERSION}-$$"
  STAGE_ROOT="$CLIENT_STAGE"
  rm -rf "$CLIENT_STAGE"
  mkdir -p "$CLIENT_STAGE"
  tmp_tgz="$CLIENT_STAGE.tgz"
  curl -fsSL "\${ORIGIN}/install/agent.tgz" -o "$tmp_tgz"
  tar -xzf "$tmp_tgz" -C "$CLIENT_STAGE" --strip-components=1
  rm -f "$tmp_tgz"
  (cd "$CLIENT_STAGE" && npm ci --omit=dev --ignore-scripts)
  if ! "$NODE_BIN" "$CLIENT_STAGE/dist/remote-cli.js" --version >/dev/null 2>&1; then
    echo "Installed Agent v\${VERSION} failed startup check." >&2
    exit 1
  fi
  printf '%s\n' "\${VERSION}" > "$CLIENT_STAGE/.install-complete"
  rm -rf "\${CLIENT_DIR}"
  mv "$CLIENT_STAGE" "\${CLIENT_DIR}"
  STAGE_ROOT=""
fi

mkdir -p "\${BIN_DIR}"
ln -sfn "\${CLIENT_DIR}" "\${BASE_DIR}/current"
cat > "\${LAUNCHER_PATH}" <<EOF
#!/usr/bin/env bash
set -euo pipefail
TARGET_CLI="\\\${HOME}/.remote-command/current/dist/remote-cli.js"
if [ ! -f "\\$TARGET_CLI" ]; then
  TARGET_CLI="\${CLIENT_DIR}/dist/remote-cli.js"
fi
export PATH="$(dirname "\$NODE_BIN"):\\\${PATH}"
exec "\$NODE_BIN" "\\$TARGET_CLI" "\\$@"
EOF
chmod 755 "\${LAUNCHER_PATH}"
echo "Fixed launcher ready: \${LAUNCHER_PATH} (check status with: \${LAUNCHER_PATH} status)"

INSTALL_SERVICE="${defaultInstallService}"
if [ "\${RCM_INSTALL_SERVICE:-0}" = "1" ]; then
  INSTALL_SERVICE="1"
fi
HAS_INSTALL_SERVICE_FLAG="0"
for arg in "$@"; do
  if [ "$arg" = "--install-service" ]; then
    HAS_INSTALL_SERVICE_FLAG="1"
    break
  fi
done

if [ "$INSTALL_SERVICE" = "1" ] && [ "$HAS_INSTALL_SERVICE_FLAG" != "1" ]; then
  exec "\${LAUNCHER_PATH}" remote --gateway "\${ORIGIN}" --yes --install-service "$@"
fi
exec "\${LAUNCHER_PATH}" remote --gateway "\${ORIGIN}" --yes "$@"
`;
}

function renderPowerShellInstaller(origin: string, installService = false, createShortcut = false): string {
  const version = projectVersion;
  const defaultInstallService = installService ? '$true' : '$false';
  const defaultCreateShortcut = createShortcut ? '$true' : '$false';
  return `$ErrorActionPreference = 'Stop'

$Origin = '${origin}'
$Version = '${version}'
$BaseDir = Join-Path $env:USERPROFILE '.remote-command'
$ClientDir = Join-Path $BaseDir ("client-" + $Version)
$BinDir = Join-Path $BaseDir 'bin'
$LauncherCmd = Join-Path $BinDir 'remote-command.cmd'
$NodeDir = Join-Path $BaseDir 'node'
$NodeVersion = 'v24.11.1'

function Ensure-DesktopShortcut($NodeBin, $CliPath, $Origin, $BaseDir) {
  try {
    New-Item -ItemType Directory -Force -Path $BaseDir | Out-Null
    $launcherCmd = Join-Path $BaseDir 'launch-agent.cmd'
    $cmdLines = @(
      '@echo off',
      'setlocal EnableExtensions',
      'title Remote.Command Agent',
      ('"' + $NodeBin + '" "' + $CliPath + '" remote --gateway "' + $Origin + '" --yes %*'),
      'if errorlevel 1 (',
      '  echo.',
      '  echo Remote.Command Agent exited with an error.',
      '  pause',
      ')'
    )
    [System.IO.File]::WriteAllText($launcherCmd, ($cmdLines -join "\`r\`n") + "\`r\`n", [System.Text.Encoding]::ASCII)
    $desktop = [Environment]::GetFolderPath('Desktop')
    if ($desktop -and (Test-Path $desktop)) {
      $shortcutPath = Join-Path $desktop 'Remote.Command Agent.lnk'
      $shell = New-Object -ComObject WScript.Shell
      $shortcut = $shell.CreateShortcut($shortcutPath)
      $shortcut.TargetPath = $launcherCmd
      $shortcut.WorkingDirectory = $BaseDir
      $shortcut.Description = 'Launch Remote.Command Agent'
      $shortcut.Save()
      Write-Host "Desktop shortcut ready: $shortcutPath"
    }
  } catch {
    Write-Host "Skipped desktop shortcut setup: $($_.Exception.Message)"
  }
}

function Ensure-FixedLauncher($NodeBin, $CliPath, $BinDir, $LauncherCmd) {
  New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
  $lines = @(
    '@echo off',
    ('"' + $NodeBin + '" "' + $CliPath + '" %*')
  )
  [System.IO.File]::WriteAllText($LauncherCmd, ($lines -join "\`r\`n") + "\`r\`n", [System.Text.Encoding]::ASCII)
}

function Test-NodeVersion($Bin) {
  if (-not (Get-Command $Bin -ErrorAction SilentlyContinue)) { return $false }
  try {
    $major = [int](& $Bin -p "process.versions.node.split('.')[0]")
    return ($major -ge 24 -and $major -lt 27)
  } catch { return $false }
}

function Test-ClientReady($NodeExe, $TargetDir) {
  $marker = Join-Path $TargetDir '.install-complete'
  $cli = Join-Path $TargetDir 'dist\\remote-cli.js'
  $mods = Join-Path $TargetDir 'node_modules'
  if (-not ((Test-Path $marker) -and (Test-Path $cli) -and (Test-Path $mods))) { return $false }
  try {
    & $NodeExe $cli --version | Out-Null
    return ($LASTEXITCODE -eq 0)
  } catch {
    return $false
  }
}

$NodeBin = $null
$BundledNode = Join-Path $NodeDir 'node.exe'
if (Test-NodeVersion 'node') {
  $NodeBin = (Get-Command 'node').Source
} elseif ((Test-Path $BundledNode) -and (Test-NodeVersion $BundledNode)) {
  $NodeBin = $BundledNode
} else {
  $arch = if ([System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture -eq 'Arm64') { 'arm64' } else { 'x64' }
  $pkg = "node-$NodeVersion-win-$arch"
  $url = "https://nodejs.org/dist/$NodeVersion/$pkg.zip"
  Write-Host "Downloading portable Node.js $NodeVersion..."
  New-Item -ItemType Directory -Force -Path $BaseDir | Out-Null
  $zipPath = Join-Path $env:TEMP "$pkg-$PID.zip"
  $extractPath = Join-Path $env:TEMP "$pkg-extract-$PID"
  if (Test-Path $extractPath) { Remove-Item -Recurse -Force $extractPath }
  try {
    Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $zipPath
    Expand-Archive -Path $zipPath -DestinationPath $extractPath -Force
    $candidateNode = Join-Path (Join-Path $extractPath $pkg) 'node.exe'
    if (-not (Test-NodeVersion $candidateNode)) { throw "Downloaded Node.js failed verification." }
    if (Test-Path $NodeDir) { Remove-Item -Recurse -Force $NodeDir }
    Move-Item -Path (Join-Path $extractPath $pkg) -Destination $NodeDir
  } finally {
    if (Test-Path $zipPath) { Remove-Item -Force $zipPath -ErrorAction SilentlyContinue }
    if (Test-Path $extractPath) { Remove-Item -Recurse -Force $extractPath -ErrorAction SilentlyContinue }
  }
  $NodeBin = $BundledNode
}

$env:PATH = (Split-Path $NodeBin -Parent) + ";" + $env:PATH
$CliPath = Join-Path $ClientDir 'dist\\remote-cli.js'

if (-not (Test-ClientReady $NodeBin $ClientDir)) {
  Write-Host "Installing Remote.Command Agent v$Version..."
  New-Item -ItemType Directory -Force -Path $BaseDir | Out-Null
  $stageDir = Join-Path $BaseDir (".staging-$Version-" + $PID)
  $tgzPath = Join-Path $BaseDir (".agent-$Version-" + $PID + ".tgz")
  if (Test-Path $stageDir) { Remove-Item -Recurse -Force $stageDir }
  New-Item -ItemType Directory -Force -Path $stageDir | Out-Null
  try {
    Invoke-WebRequest -UseBasicParsing -Uri "$Origin/install/agent.tgz" -OutFile $tgzPath
    $TarBin = Join-Path $env:SystemRoot 'System32\\tar.exe'
    if (-not (Test-Path $TarBin)) { $TarBin = 'tar.exe' }
    & $TarBin -xzf $tgzPath -C $stageDir --strip-components=1
    if ($LASTEXITCODE -ne 0) { throw "Failed to extract Agent package." }
    Push-Location $stageDir
    try {
      & npm ci --omit=dev --ignore-scripts
      if ($LASTEXITCODE -ne 0) { throw "npm ci failed." }
    } finally {
      Pop-Location
    }
    $stageCli = Join-Path $stageDir 'dist\\remote-cli.js'
    if (-not (Test-Path $stageCli)) { throw "Extracted package missing dist/remote-cli.js." }
    & $NodeBin $stageCli --version | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Installed Agent failed startup check." }
    [System.IO.File]::WriteAllText((Join-Path $stageDir '.install-complete'), $Version, [System.Text.Encoding]::UTF8)
    if (Test-Path $ClientDir) { Remove-Item -Recurse -Force $ClientDir }
    Move-Item -Path $stageDir -Destination $ClientDir
  } finally {
    if (Test-Path $tgzPath) { Remove-Item -Force $tgzPath -ErrorAction SilentlyContinue }
    if (Test-Path $stageDir) { Remove-Item -Recurse -Force $stageDir -ErrorAction SilentlyContinue }
  }
}

Ensure-FixedLauncher $NodeBin $CliPath $BinDir $LauncherCmd
Write-Host "Fixed launcher ready: $LauncherCmd (check status with: \`"$LauncherCmd\`" status)"

$CreateShortcut = ${defaultCreateShortcut}
if ($env:RCM_DESKTOP_SHORTCUT -eq '1') { $CreateShortcut = $true }
if ($CreateShortcut) { Ensure-DesktopShortcut $NodeBin $CliPath $Origin $BaseDir }

$InstallService = ${defaultInstallService}
if ($env:RCM_INSTALL_SERVICE -eq '1') { $InstallService = $true }
if ($InstallService -and ($args -notcontains '--install-service')) {
  & $LauncherCmd remote --gateway $Origin --yes --install-service @args
} else {
  & $LauncherCmd remote --gateway $Origin --yes @args
}
`;
}

function renderWindowsCmdLauncher(origin: string, installService = false, createShortcut = true): string {
  const params = new URLSearchParams();
  if (installService) params.set('service', '1');
  if (createShortcut) params.set('shortcut', '1');
  const qs = params.toString();
  const scriptUrl = `${origin}/install.ps1${qs ? `?${qs}` : ''}`;
  const lines = [
    '@echo off',
    'setlocal EnableExtensions',
    'title Remote.Command Agent Installer',
    'chcp 65001 >nul 2>&1',
    `set "RCM_SCRIPT_URL=${scriptUrl}"`,
    'echo Connecting to Remote.Command Gateway: %RCM_SCRIPT_URL%',
    'echo.',
    'powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$ProgressPreference=\'SilentlyContinue\'; Invoke-Expression (Invoke-WebRequest -UseBasicParsing -Uri $env:RCM_SCRIPT_URL).Content"',
    'set "RCM_EXIT=%ERRORLEVEL%"',
    'echo.',
    'if not "%RCM_EXIT%"=="0" (',
    '  echo Remote.Command Agent setup failed with exit code %RCM_EXIT%.',
    '  echo Press any key to close this window...',
    '  pause >nul',
    '  exit /b %RCM_EXIT%',
    ')',
    'echo Remote.Command Agent finished.',
    'echo Press any key to close this window...',
    'pause >nul',
    'exit /b 0',
    ''
  ];
  return lines.join('\r\n');
}

function assertSafeTgzUrl(rawUrl: string): string {
  if (/[\u0000-\u001f\u007f]/.test(rawUrl)) {
    throw new Error('INSTALL_TGZ_URL cannot contain control characters.');
  }
  const url = new URL(rawUrl);
  if (url.username || url.password || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
    throw new Error('INSTALL_TGZ_URL must be an HTTP(S) URL without embedded credentials.');
  }
  return url.toString();
}

async function readRequestBuffer(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > limit) throw new HttpError(413, 'Request too large.');
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks);
  if (String(req.headers['content-encoding'] ?? '').toLowerCase() === 'gzip') {
    const uncompressed = gunzipSync(raw, { maxOutputLength: limit });
    if (uncompressed.length > limit) throw new HttpError(413, 'Request too large.');
    return uncompressed;
  }
  return raw;
}

export class Installer {
  private readonly safeOrigin: string;
  private readonly tgzUrl?: string;
  private readonly rateLimiter?: RateLimiter;
  private readonly bundledPath?: string;
  private pluginZipCache?: Buffer;
  private standalonePluginZipCache?: Buffer;
  private pluginGitCache?: PluginGitRepo;

  constructor(origin: string, options: { tgzUrl?: string; rateLimiter?: RateLimiter; bundledPath?: string } = {}) {
    this.safeOrigin = assertSafeOrigin(origin);
    this.tgzUrl = options.tgzUrl ? assertSafeTgzUrl(options.tgzUrl) : undefined;
    this.rateLimiter = options.rateLimiter;
    this.bundledPath = options.bundledPath;
  }

  private getPluginGitRepo(): PluginGitRepo {
    return this.pluginGitCache ?? (this.pluginGitCache = buildPluginGitRepo(this.safeOrigin, projectVersion));
  }

  private consumeDownloadRateLimit(req: IncomingMessage, res: ServerResponse): boolean {
    if (!this.rateLimiter) return true;
    const ip = this.rateLimiter.clientIp(req);
    const st = this.rateLimiter.consume('install_tgz', ip);
    if (!st.allowed) {
      json(res, 429, { error: `Too many installer downloads. Try again in ${st.retryAfterSec} seconds.` }, { 'Retry-After': String(st.retryAfterSec) });
      return false;
    }
    return true;
  }

  async route(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (req.method === 'POST' && url.pathname === '/plugin.git/git-upload-pack') {
      if (!this.consumeDownloadRateLimit(req, res)) return true;
      const body = await readRequestBuffer(req, 65536);
      const reply = buildUploadPackResponse(this.getPluginGitRepo(), body);
      res.writeHead(200, {
        'Content-Type': 'application/x-git-upload-pack-result',
        'Content-Length': String(reply.length),
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff'
      }).end(reply);
      return true;
    }
    if (req.method !== 'GET') return false;
    if (url.pathname === '/plugin.git/info/refs') {
      if (!this.consumeDownloadRateLimit(req, res)) return true;
      const repo = this.getPluginGitRepo();
      if (url.searchParams.get('service') === 'git-upload-pack') {
        const body = buildInfoRefsSmartResponse(repo, projectVersion);
        res.writeHead(200, {
          'Content-Type': 'application/x-git-upload-pack-advertisement',
          'Content-Length': String(body.length),
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff'
        }).end(body);
        return true;
      }
      const dumbRefs = `${repo.commitSha}\trefs/heads/main\n`;
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff'
      }).end(dumbRefs);
      return true;
    }
    if (url.pathname === '/plugin.git/HEAD') {
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff'
      }).end('ref: refs/heads/main\n');
      return true;
    }
    const gitObjMatch = /^\/plugin\.git\/objects\/([0-9a-f]{2})\/([0-9a-f]{38})$/.exec(url.pathname);
    if (gitObjMatch) {
      const loose = this.getPluginGitRepo().looseObjects.get(`${gitObjMatch[1]}${gitObjMatch[2]}`);
      if (!loose) {
        res.writeHead(404).end();
        return true;
      }
      res.writeHead(200, {
        'Content-Type': 'application/x-git-loose-object',
        'Content-Length': String(loose.length),
        'Cache-Control': 'public, max-age=3600',
        'X-Content-Type-Options': 'nosniff'
      }).end(loose);
      return true;
    }
    const installService = url.searchParams.get('service') === '1' || url.searchParams.get('install_service') === '1';
    if (url.pathname === '/install.sh') {
      const script = renderShellInstaller(this.safeOrigin, installService);
      res.writeHead(200, {
        'Content-Type': 'text/x-shellscript; charset=utf-8',
        'Cache-Control': 'no-store'
      }).end(script);
      return true;
    }
    if (url.pathname === '/install.ps1') {
      const createShortcut = url.searchParams.get('shortcut') === '1' || url.searchParams.get('desktop_shortcut') === '1';
      const script = renderPowerShellInstaller(this.safeOrigin, installService, createShortcut);
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store'
      }).end(script);
      return true;
    }
    if (url.pathname === '/install/remote-windows.cmd') {
      const shortcutParam = url.searchParams.get('shortcut') ?? url.searchParams.get('desktop_shortcut');
      const createShortcut = shortcutParam === '0' ? false : true;
      const script = renderWindowsCmdLauncher(this.safeOrigin, installService, createShortcut);
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': 'attachment; filename="remote-windows.cmd"',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      }).end(script);
      return true;
    }
    if (url.pathname === '/install/version') {
      const bundled = this.bundledPath && existsSync(this.bundledPath) ? this.bundledPath : findBundledAgentTgz();
      const body = JSON.stringify({
        version: projectVersion,
        tgzUrl: `${this.safeOrigin}/install/agent.tgz`,
        bundled: Boolean(!this.tgzUrl && bundled)
      });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      }).end(body);
      return true;
    }
    if (url.pathname === '/install/plugin.zip') {
      if (!this.consumeDownloadRateLimit(req, res)) return true;
      const zip = this.pluginZipCache ?? (this.pluginZipCache = buildPluginBundleZip(this.safeOrigin, projectVersion));
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Length': String(zip.length),
        'Content-Disposition': `attachment; filename="remote-command-plugin-${projectVersion}.zip"`,
        'X-Remote-Command-Version': projectVersion,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      }).end(zip);
      return true;
    }
    if (url.pathname === '/install/plugin-package.zip') {
      if (!this.consumeDownloadRateLimit(req, res)) return true;
      const zip = this.standalonePluginZipCache ?? (this.standalonePluginZipCache = buildStandalonePluginZip(this.safeOrigin, projectVersion));
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Length': String(zip.length),
        'Content-Disposition': `attachment; filename="remote-command-package-${projectVersion}.zip"`,
        'X-Remote-Command-Version': projectVersion,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      }).end(zip);
      return true;
    }
    if (url.pathname === '/install/agent.tgz') {
      if (this.tgzUrl) {
        res.writeHead(302, {
          Location: this.tgzUrl,
          'X-Remote-Command-Version': projectVersion,
          'Cache-Control': 'no-store'
        }).end();
        return true;
      }
      const bundled = this.bundledPath && existsSync(this.bundledPath) ? this.bundledPath : findBundledAgentTgz();
      if (bundled) {
        if (this.rateLimiter) {
          const ip = this.rateLimiter.clientIp(req);
          const st = this.rateLimiter.consume('install_tgz', ip);
          if (!st.allowed) {
            json(res, 429, { error: `Too many installer downloads. Try again in ${st.retryAfterSec} seconds.` }, { 'Retry-After': String(st.retryAfterSec) });
            return true;
          }
        }
        const size = statSync(bundled).size;
        res.writeHead(200, {
          'Content-Type': 'application/gzip',
          'Content-Length': String(size),
          'Content-Disposition': `attachment; filename="remote-command-${projectVersion}.tgz"`,
          'X-Remote-Command-Version': projectVersion,
          'Cache-Control': 'public, max-age=3600'
        });
        createReadStream(bundled).pipe(res);
        return true;
      }
      const fallback = `https://github.com/${releaseRepo}/releases/download/v${projectVersion}/remote-command-${projectVersion}.tgz`;
      res.writeHead(302, {
        Location: fallback,
        'X-Remote-Command-Version': projectVersion,
        'Cache-Control': 'no-store'
      }).end();
      return true;
    }
    return false;
  }
}
