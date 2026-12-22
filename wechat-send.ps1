# wechat-send.ps1 — 微信中台（WeChat Hub）入队器（agent 用）
# 只做一件事：往 outbox.jsonl 追加一行 state="queued" 的 JSON，然后立刻返回。
# 不联网、不读账号文件、不重试、不阻塞。
# PowerShell 5.1 / UTF-8 BOM
#
# 例：
#   .\wechat-send.ps1 -Level P1 -Project '微信中台' -Title '标题' -Body '正文'
#   .\wechat-send.ps1 -Level P0 -Project 'X' -Title 'T' -BodyFile C:\tmp\body.txt -GateId gate_1
#   .\wechat-send.ps1 -Level P1 -Project 'X' -Title 'T' -Body 'b' -DryRun
#   .\wechat-send.ps1 -Origin gateway -Level P1 -Project '微信' -Title '回复' -Body 'b' -Ref 'inbound:<消息 id>' -Type reply
#
# -Origin：'' | hub | watchdog | gateway。ps1 只入队、不校验 origin（P2 契约 §6）；
#   白名单裁决唯一在 wechat-hub.mjs 的出站闸门（processMessage），缺省/非法值会被拒收成 rejected/ungated。

[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Level,
  [Parameter(Mandatory = $true)][string]$Project,
  [Parameter(Mandatory = $true)][string]$Title,
  [string]$Body = $null,
  [string]$BodyFile = $null,
  [string]$GateId = '',
  [string]$DedupeKey = '',
  [string]$Ref = '',
  [string]$Type = '',
  [string]$Origin = '',
  [string]$Config = '',
  [string]$OutboxPath = '',
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

function Fail-Param([string]$msg) {
  [Console]::Error.WriteLine("wechat-send: $msg")
  exit 2
}

# ---------------- 参数校验 ----------------
$Level = $Level.Trim().ToUpper()
if (@('P0', 'P1', 'P2') -notcontains $Level) { Fail-Param "-Level 只能是 P0|P1|P2（收到 '$Level'）" }
if ([string]::IsNullOrWhiteSpace($Project)) { Fail-Param '-Project 不能为空' }
if ([string]::IsNullOrWhiteSpace($Title)) { Fail-Param '-Title 不能为空' }

$hasBody = ($null -ne $Body) -and ($Body.Length -gt 0)
$hasFile = -not [string]::IsNullOrWhiteSpace($BodyFile)
if ($hasBody -and $hasFile) { Fail-Param '-Body 与 -BodyFile 只能二选一' }
if (-not $hasBody -and -not $hasFile) { Fail-Param '必须提供 -Body 或 -BodyFile 其中之一' }

if ($hasFile) {
  if (-not (Test-Path -LiteralPath $BodyFile)) { Fail-Param "BodyFile 不存在：$BodyFile" }
  $text = [System.IO.File]::ReadAllText($BodyFile, [System.Text.Encoding]::UTF8)
  $text = $text.TrimStart([char]0xFEFF)
} else {
  $text = $Body
}
if ($null -eq $text -or $text.Trim().Length -eq 0) { Fail-Param '正文为空' }

# ---------------- 解析 outbox 路径 ----------------
# CX15：-OutboxPath 显式给出才用它；否则必须从配置里读到 outboxPath。
# 任何一步失败都报错退出 2，绝不静默回退到生产 outbox。
$configGiven = $PSBoundParameters.ContainsKey('Config')
if ([string]::IsNullOrWhiteSpace($Config)) {
  $Config = Join-Path $PSScriptRoot 'hub.json'
}
if ([string]::IsNullOrWhiteSpace($OutboxPath)) {
  if (-not (Test-Path -LiteralPath $Config)) {
    Fail-Param "配置文件不存在，且未显式给出 -OutboxPath：$Config"
  }
  try {
    $cfgObj = ([System.IO.File]::ReadAllText($Config, [System.Text.Encoding]::UTF8)) | ConvertFrom-Json
  } catch {
    Fail-Param "配置文件解析失败，且未显式给出 -OutboxPath：$Config"
  }
  if (-not $cfgObj.outboxPath) {
    Fail-Param "配置里没有 outboxPath，且未显式给出 -OutboxPath：$Config"
  }
  $OutboxPath = [string]$cfgObj.outboxPath
  if ($configGiven) { Write-Verbose "using config $Config" }
}
$OutboxPath = $OutboxPath -replace '\\', '/'

# ---------------- 生成 id / dedupeKey / clientId ----------------
$now = Get-Date
$rand = [System.Security.Cryptography.RandomNumberGenerator]::Create()
$bytes = New-Object byte[] 2
$rand.GetBytes($bytes)
$suffix = -join ($bytes | ForEach-Object { $_.ToString('x2') })
$id = 'msg_' + $now.ToString('yyyyMMdd_HHmmss') + '_' + $suffix
$clientId = 'hub-' + $id.Substring(4)
$createdAt = $now.ToString('yyyy-MM-ddTHH:mm:sszzz')

if ([string]::IsNullOrWhiteSpace($DedupeKey)) {
  if (-not [string]::IsNullOrWhiteSpace($GateId)) {
    $DedupeKey = $Project + ':' + $Level + ':' + $GateId
  } else {
    $sha1 = [System.Security.Cryptography.SHA1]::Create()
    $hash = $sha1.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($Title))
    $hex = ($hash | ForEach-Object { $_.ToString('x2') }) -join ''
    $DedupeKey = $Project + ':' + $Level + ':' + $hex.Substring(0, 12)
  }
}

# ---------------- 手写 JSON（避免 ConvertTo-Json 的转义/深度坑） ----------------
function Esc-Json([string]$s) {
  if ($null -eq $s) { return '' }
  $sb = New-Object System.Text.StringBuilder
  foreach ($ch in $s.ToCharArray()) {
    $code = [int]$ch
    if ($ch -eq '"') { [void]$sb.Append('\"') }
    elseif ($ch -eq '\') { [void]$sb.Append('\\') }
    elseif ($code -eq 10) { [void]$sb.Append('\n') }
    elseif ($code -eq 13) { [void]$sb.Append('\r') }
    elseif ($code -eq 9) { [void]$sb.Append('\t') }
    elseif ($code -eq 8) { [void]$sb.Append('\b') }
    elseif ($code -eq 12) { [void]$sb.Append('\f') }
    elseif ($code -lt 32) { [void]$sb.Append(('\u{0:x4}' -f $code)) }
    else { [void]$sb.Append($ch) }
  }
  return $sb.ToString()
}

function Q([string]$s) { return '"' + (Esc-Json $s) + '"' }

$json = '{' +
  '"id":' + (Q $id) + ',' +
  '"level":' + (Q $Level) + ',' +
  '"project":' + (Q $Project) + ',' +
  '"ref":' + (Q $Ref) + ',' +
  '"type":' + (Q $Type) + ',' +
  '"gateId":' + (Q $GateId) + ',' +
  '"dedupeKey":' + (Q $DedupeKey) + ',' +
  '"title":' + (Q $Title) + ',' +
  '"body":' + (Q $text) + ',' +
  '"createdAt":' + (Q $createdAt) + ',' +
  '"origin":' + (Q $Origin) + ',' +
  '"state":"queued",' +
  '"clientId":' + (Q $clientId) +
  '}'

if ($json.IndexOf([char]0xFEFF) -ge 0) { $json = $json.Replace([string][char]0xFEFF, '') }

if ($DryRun) {
  [Console]::Out.WriteLine($json)
  exit 0
}

# ---------------- 追加写（一次 Write 写完一整行；FileShare.ReadWrite 与 Node 并发安全） ----------------
$line = $json + "`n"
try {
  $dir = [System.IO.Path]::GetDirectoryName($OutboxPath)
  if (-not [string]::IsNullOrWhiteSpace($dir) -and -not (Test-Path -LiteralPath $dir)) {
    [void][System.IO.Directory]::CreateDirectory($dir)
  }
  $fs = [System.IO.FileStream]::new(
    $OutboxPath,
    [System.IO.FileMode]::Append,
    [System.IO.FileAccess]::Write,
    [System.IO.FileShare]::ReadWrite)
  try {
    $bytesToWrite = [System.Text.Encoding]::UTF8.GetBytes($line)
    $fs.Write($bytesToWrite, 0, $bytesToWrite.Length)
    $fs.Flush()
  } finally {
    $fs.Close()
  }
} catch {
  [Console]::Error.WriteLine("wechat-send: 追加 outbox 失败（不重试）：" + $_.Exception.Message)
  exit 1
}

[Console]::Out.WriteLine("enqueued id=$id file=$OutboxPath")
exit 0