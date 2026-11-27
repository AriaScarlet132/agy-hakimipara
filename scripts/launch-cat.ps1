param(
    [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$root = Split-Path -Parent $PSScriptRoot
$configPath = Join-Path $root 'config.json'
$examplePath = Join-Path $root 'config.example.json'

if (-not (Test-Path -LiteralPath $configPath)) {
    if (Test-Path -LiteralPath $examplePath) {
        Copy-Item -LiteralPath $examplePath -Destination $configPath
        Write-Host "[初始化] 已从 config.example.json 自动生成首次运行配置: $configPath" -ForegroundColor Cyan
    } else {
        Write-Host "[错误] 未找到配置文件或模板: $configPath" -ForegroundColor Red
        exit 1
    }
}

$cfg = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
$consolePort = if ($cfg.consolePort) { [int]$cfg.consolePort } else { 3100 }

$agyBin = if ($cfg.agy -and $cfg.agy.binaryPath) { [string]$cfg.agy.binaryPath } else { Join-Path $env:LOCALAPPDATA 'agy\bin\agy.exe' }

function Test-TcpPort {
    param([int]$Port, [string]$TargetHost = '127.0.0.1')
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $iar = $client.BeginConnect($TargetHost, $Port, $null, $null)
        if ($iar.AsyncWaitHandle.WaitOne(500, $false)) {
            $client.EndConnect($iar)
            return $true
        }
        return $false
    } catch {
        return $false
    } finally {
        $client.Close()
    }
}

Write-Host '=== Antigravity QQ 猫猫 一键启动 ===' -ForegroundColor Cyan

# 1. 检查 agy.exe
if (Test-Path -LiteralPath $agyBin) {
    Write-Host "[OK] Antigravity CLI 就绪: $agyBin"
} else {
    $cmdAgy = Get-Command agy -ErrorAction SilentlyContinue
    if ($cmdAgy) {
        Write-Host "[OK] Antigravity CLI 就绪 (PATH): $($cmdAgy.Source)"
    } else {
        Write-Host "[提示] 暂未在默认位置检测到 agy CLI ($agyBin)，启动后可在控制台向导页面指定路径。" -ForegroundColor Yellow
    }
}

# 2. 启动 QQ 猫猫桥接（防重入）
$bridgeReady = Test-TcpPort -Port $consolePort
if ($bridgeReady) {
    Write-Host "[跳过] QQ 猫猫桥接已在运行（控制台端口: $consolePort）"
} else {
    $startBat = Join-Path $root 'start.bat'
    if (-not (Test-Path -LiteralPath $startBat)) {
        Write-Host "[错误] 未找到桥接启动器: $startBat" -ForegroundColor Red
        exit 1
    }
    Write-Host "[启动] 正在拉起 QQ 猫猫桥接服务 ($startBat)..."
    Start-Process -FilePath 'cmd.exe' -ArgumentList @('/c', "`"$startBat`"") -WorkingDirectory $root | Out-Null

    $bridgeOk = $false
    for ($i = 0; $i -lt 40; $i++) {
        Start-Sleep -Milliseconds 500
        if (Test-TcpPort -Port $consolePort) {
            $bridgeOk = $true
            break
        }
    }
    if (-not $bridgeOk) {
        Write-Host "[错误] 等待桥接控制台端口 ($consolePort) 就绪超时（20 秒）。" -ForegroundColor Red
        exit 1
    }
    Write-Host "[OK] QQ 猫猫桥接已就绪（控制台: http://127.0.0.1:$consolePort）"
}

# 3. 读取控制台令牌并打开接入向导 / 实时围观页面
$tokenFile = Join-Path $root 'state\console-token'
$tokenVal = ''
if ($cfg.consoleToken -and ([string]$cfg.consoleToken).Trim().Length -ge 16) {
    $tokenVal = ([string]$cfg.consoleToken).Trim()
} elseif (Test-Path -LiteralPath $tokenFile) {
    try { $tokenVal = (Get-Content -LiteralPath $tokenFile -Raw -Encoding UTF8).Trim() } catch {}
}

$hasWhitelist = ($cfg.ownerQQ -ne $null -and "$($cfg.ownerQQ)" -ne '') -or (($cfg.allow -and $cfg.allow.groups -and $cfg.allow.groups.Count -gt 0))
$hashTarget = if ($hasWhitelist) { '#overview' } else { '#onboarding' }
$openUrl = if ($tokenVal) { "http://127.0.0.1:$consolePort/?token=$tokenVal$hashTarget" } else { "http://127.0.0.1:$consolePort/$hashTarget" }

if (-not $NoBrowser) {
    Start-Process $openUrl | Out-Null
}

Write-Host ''
Write-Host '=== 启动摘要 ===' -ForegroundColor Green
Write-Host "  管理控制台 / 接入向导 : http://127.0.0.1:$consolePort/$hashTarget"
Write-Host "  默认反向 WS 接入地址  : ws://127.0.0.1:$consolePort/onebot/v11/ws"
Write-Host "  控制台访问令牌文件    : $tokenFile"
exit 0
