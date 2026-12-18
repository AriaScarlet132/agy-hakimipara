$ErrorActionPreference = 'Continue'
$dataDir = if ($env:QQ_CAT_DATA_DIR) {
  $env:QQ_CAT_DATA_DIR
} else {
  Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) 'agy-hakimipara-data'
}
$logFile = Join-Path $dataDir 'state\docker-boot.log'
$dockerExe = Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe'

New-Item -ItemType Directory -Force -Path (Split-Path $logFile) | Out-Null

function Write-BootLog([string]$msg) {
  $ts = Get-Date -Format 'yyyy/MM/dd HH:mm:ss'
  Add-Content -Path $logFile -Value "$ts [docker-boot] $msg" -Encoding UTF8
}

function Test-DockerReady {
  & docker info *> $null
  return ($LASTEXITCODE -eq 0)
}

Write-BootLog '开始检查 Docker 引擎与 maibot-bear-win-qq 容器…'

if (-not (Test-DockerReady)) {
  $proc = Get-Process -Name 'Docker Desktop' -ErrorAction SilentlyContinue
  if (-not $proc) {
    if (Test-Path -LiteralPath $dockerExe) {
      Write-BootLog "启动 Docker Desktop: $dockerExe"
      Start-Process -FilePath $dockerExe -WindowStyle Hidden | Out-Null
    } else {
      Write-BootLog "未找到 Docker Desktop: $dockerExe"
      exit 1
    }
  } else {
    Write-BootLog 'Docker Desktop 进程已存在，等待引擎就绪…'
  }

  $ready = $false
  for ($i = 0; $i -lt 45; $i++) {
    Start-Sleep -Seconds 3
    if (Test-DockerReady) {
      $ready = $true
      break
    }
  }
  if (-not $ready) {
    Write-BootLog '等待 Docker 引擎就绪超时（135s）'
    exit 1
  }
}

Write-BootLog 'Docker 引擎已就绪'

$container = 'maibot-bear-win-qq'
$status = (& docker inspect -f '{{.State.Status}}' $container 2>$null | Out-String).Trim()
if ($status -eq 'running') {
  Write-BootLog "$container 容器已在运行"
  exit 0
}
if ($status) {
  Write-BootLog "$container 当前状态为 $status，正在启动…"
  $out = (& docker start $container 2>&1 | Out-String).Trim()
  if ($LASTEXITCODE -eq 0) {
    Write-BootLog "$container 启动成功: $out"
    exit 0
  } else {
    Write-BootLog "$container 启动失败: $out"
    exit 1
  }
}

Write-BootLog "未找到名为 $container 的容器，请检查 docker ps -a"
exit 1
