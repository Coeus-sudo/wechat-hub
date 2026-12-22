# wechat-ask.ps1 — 微信中台（WeChat Hub）发信请求器（agent 用）
# 作用：把「想发到主人微信」的请求交给微信总机（gateway bot）裁定，而不是直接写 outbox。
# 本脚本不联网、不写 outbox、不重试；只生成 body 临时文件并调一次 orca orchestration send --json。
# PowerShell 5.1 / UTF-8 BOM / LF
#
# 从同目录 hub.json（或 -Config 指定）读取：
#   gatewayChatId                     必填，微信总机「发信请求」chat 的 GUID
#   inbound.dispatch.botName          必填，微信总机 bot 名
#   orcaBin                           可选，Orca CLI 路径（也可用环境变量 ORCA_BIN）
#
# 例：
#   .\wechat-ask.ps1 -Text '明天上午的会议改到 10 点' -Why '主人让我改时间'
#   .\wechat-ask.ps1 -Text '磁盘快满了' -Why '监控告警' -Urgency high

[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Text,
  [Parameter(Mandatory = $true)][string]$Why,
  [string]$Urgency = 'normal',
  [string]$Config = ''
)

$ErrorActionPreference = 'Stop'

# 输出编码：stdout 被重定向时（测试 / agent 捕获输出）按 UTF-8 写出。
# 不设时 PS 5.1 用当前控制台代码页（如 936）编码，中文 bot 名到父进程里就是乱码。
# 只在重定向时改，不改变用户交互式窗口的输出代码页。
if ([Console]::IsOutputRedirected) {
  # 设不了（无控制台 / 句柄无效）也不影响发信，故失败就跳过
  try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
}

function Fail-Param([string]$msg) {
  [Console]::Error.WriteLine("wechat-ask: $msg")
  exit 2
}

if ([string]::IsNullOrWhiteSpace($Config)) { $Config = Join-Path $PSScriptRoot 'hub.json' }
if (-not (Test-Path -LiteralPath $Config)) { Fail-Param "配置文件不存在：$Config" }
try {
  $cfg = ([System.IO.File]::ReadAllText($Config, [System.Text.Encoding]::UTF8)) | ConvertFrom-Json
} catch {
  Fail-Param "配置文件解析失败：$Config"
}
$GATEWAY_REQUEST_CHAT_ID = [string]$cfg.gatewayChatId
$BOT_NAME = ''
if ($cfg.inbound -and $cfg.inbound.dispatch -and $cfg.inbound.dispatch.botName) {
  $BOT_NAME = [string]$cfg.inbound.dispatch.botName
}
$ORCA = ''
if ($env:ORCA_BIN) { $ORCA = $env:ORCA_BIN } elseif ($cfg.orcaBin) { $ORCA = [string]$cfg.orcaBin }
if ([string]::IsNullOrWhiteSpace($ORCA)) { $ORCA = 'D:/Program Files/Orca/resources/bin/orca.exe' }
$TMP_DIR = ''
if ($env:WECHAT_ASK_TMP) { $TMP_DIR = $env:WECHAT_ASK_TMP } else { $TMP_DIR = Join-Path ([System.IO.Path]::GetTempPath()) 'wechat-ask' }
$BOT_ADDRESS = 'bot:' + $BOT_NAME

# 安全 S4（fail-closed）：chat id 非法或 bot 名缺失时直接拒绝执行（exit 2）
if ($GATEWAY_REQUEST_CHAT_ID -notmatch '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$') {
  Fail-Param 'hub.json.gatewayChatId 未配置或不是合法 GUID'
}
if ([string]::IsNullOrWhiteSpace($BOT_NAME)) { Fail-Param 'hub.json 的 inbound.dispatch.botName 未配置' }

if ([string]::IsNullOrWhiteSpace($Text)) { Fail-Param 'Text 不能为空' }
if ([string]::IsNullOrWhiteSpace($Why)) { Fail-Param 'Why 不能为空' }
$Urgency = $Urgency.ToLower()
if (@('normal', 'high') -notcontains $Urgency) { Fail-Param '-Urgency 只能是 normal|high' }

# Why 前 40 字（.NET String 的 UTF-16 码元计数；中文 BMP 记 1，emoji 代理对记 2）
$Why40 = $Why.Trim()
if ($Why40.Length -gt 40) {
  $cut = 40
  # 安全 SL4：不要把代理对劈成两半（半个 emoji 会变成孤立代理项）
  if ([char]::IsHighSurrogate($Why40[$cut - 1])) { $cut = $cut - 1 }
  $Why40 = $Why40.Substring(0, $cut)
}
# 安全 S2：subject 会进 argv，必须先净化（双引号 / 反斜杠 / CR / LF / TAB / 其它控制字符 → 空格）。
# PS 5.1 原生参数传递不转义变量里的双引号，未净化时 --subject 会被打碎甚至注入出额外的 --chat。
# 正文与 Why 原文仍完整写进 body 文件、不经过 argv，因此净化无损语义。
$Why40 = $Why40 -replace '["\\\x00-\x1F\x7F]+', ' '
# 兜底：任何孤立代理项也换成空格（不留在 argv 里）
$Why40 = [regex]::Replace($Why40, '[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]', ' ')
$subject = '发信请求 / ' + $Why40

$now = Get-Date
$stamp = $now.ToString('yyyyMMdd_HHmmss_ffff')
$timeText = $now.ToString('yyyy-MM-ddTHH:mm:sszzz')

$bodyText = @(
  '发信请求'
  ('时间：' + $timeText)
  ('紧急度：' + $Urgency)
  ('为什么发：' + $Why)
  ''
  $Text
  '————————'
  '安全说明：这是发往主人微信的内容。发送前请自检：不含凭据 / Token / 密码 / 私钥；不含他人可识别个人隐私；不含需主人本人确认后才可执行的决定。最终是否发送由微信总机裁定；被拒绝的请求会留痕。'
) -join "`n"

if (-not (Test-Path -LiteralPath $TMP_DIR)) {
  [void][System.IO.Directory]::CreateDirectory($TMP_DIR)
}
# 安全 SL1：先清掉 10 分钟前遗留的 body 文件（进程被硬杀 / 断电时 finally 走不到）
$staleBefore = (Get-Date).AddMinutes(-10)
Get-ChildItem -LiteralPath $TMP_DIR -Filter 'ask-body-*.txt' -File -ErrorAction SilentlyContinue |
  Where-Object { $_.LastWriteTime -lt $staleBefore } |
  Remove-Item -Force -ErrorAction SilentlyContinue
# 安全 SL1：文件名带 $PID + 8 位随机后缀（原实现只有时钟戳，同 tick 并发会互覆 / 互删）
$randSuffix = -join ((1..8) | ForEach-Object { '{0:x}' -f (Get-Random -Minimum 0 -Maximum 16) })
$bodyFile = Join-Path $TMP_DIR ('ask-body-' + $stamp + '-' + $PID + '-' + $randSuffix + '.txt')

try {
  # 写入编码：UTF-8 带 BOM（与 wechat-send.ps1 同口径）
  $enc = New-Object System.Text.UTF8Encoding($true)
  [System.IO.File]::WriteAllText($bodyFile, $bodyText, $enc)

  $code = 1
  try {
    & $ORCA orchestration send `
      --to $BOT_ADDRESS `
      --type question `
      --chat $GATEWAY_REQUEST_CHAT_ID `
      --subject $subject `
      --body-file $bodyFile `
      --json
    $code = $LASTEXITCODE
  } catch {
    [Console]::Error.WriteLine('wechat-ask: orca 调用异常：' + $_.Exception.Message)
    exit 1
  }
  if ($code -ne 0) {
    [Console]::Error.WriteLine("wechat-ask: orca 调用失败 exit=$code")
    exit 1
  }
  [Console]::Out.WriteLine("asked to=$BOT_ADDRESS exit=0")
  exit 0
} finally {
  # 无论 orca 成败都删掉正文临时文件（正文只经 --body-file 传递，不落常驻盘）
  Remove-Item -LiteralPath $bodyFile -Force -ErrorAction SilentlyContinue
}
