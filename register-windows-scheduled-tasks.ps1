# 在机器 A 上注册清单 1-6 对应的 Windows 计划任务（需管理员 PowerShell 时更稳妥）。
# 用法：在仓库根目录执行：
#   powershell -ExecutionPolicy Bypass -File .\register-windows-scheduled-tasks.ps1
# 或通过 deploy-worker.ps1 设置环境变量 REGISTER_MAXIN_SCHEDULED_TASKS=1 后一并执行。
#
# 日常发版：只跑 deploy-worker.ps1（git + npm ci）即可，不必重复执行本脚本——计划任务
# 每次触发都会运行当前工作目录下的脚本，无需为「应用新代码」而重启任务。

param(
  [string]$Root = (Split-Path -Parent $MyInvocation.MyCommand.Path)
)

$ErrorActionPreference = "Stop"

$nodeExe = "C:\Program Files\nodejs\node.exe"
if (-not (Test-Path $nodeExe)) {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { $nodeExe = $cmd.Source } else { throw "Node.js not found." }
}

if (-not (Test-Path $Root)) { throw "Root not found: $Root" }

# 服务器通常无人登录桌面。计划任务若绑定交互式 Administrator，
# 触发器会被调度器跳过；统一用 SYSTEM 服务账号在后台运行。
$taskPrincipal = New-ScheduledTaskPrincipal `
  -UserId "SYSTEM" `
  -LogonType ServiceAccount `
  -RunLevel Highest

function Register-MaxinNodeRepeatMinutes {
  param(
    [string]$Name,
    [string]$ScriptRelative,
    [int]$Minutes,
    [string]$ExtraArgs = "",
    [switch]$DirectNode,
    [switch]$DirectScript,
    # 各任务启动相位错开，避免同一秒并发拉起多个 node.exe 时偶发
    # ERROR_USER_MAPPED_FILE (0x800710E0) 启动失败并卡死任务实例。
    [int]$OffsetSeconds = 0
  )
  $taskName = "Maxinfluencer-$Name"
  # Windows（Node 20+）：含 import 的 .js 在未声明 type:module 时会被当 CJS。
  # 本仓库 worker 机已验证可用：node --experimental-default-type=module <script.js>
  # （动态 import 的 node-import.mjs 仍会把子 .js 当 CJS，故不用 loader。）
  #
  # 用 cmd.exe 包装 node：直接以 node.exe 为任务动作在部分 Windows 机器上会偶发
  # ERROR_USER_MAPPED_FILE (0x800710E0) 启动失败并卡死任务实例（实测 0x800710E0）；
  # cmd 包装后任务可稳定启动，且 cmd /c 会透传 node 的退出码。
  $extra = ""
  if ($ExtraArgs) { $extra = " " + $ExtraArgs }
  if ($DirectScript) {
    $scriptPath = Join-Path $Root $ScriptRelative
    $action = New-ScheduledTaskAction -Execute $scriptPath -Argument $ExtraArgs -WorkingDirectory $Root
  } elseif ($DirectNode) {
    $arg = "--experimental-default-type=module " + $ScriptRelative + $extra
    $action = New-ScheduledTaskAction -Execute $nodeExe -Argument $arg -WorkingDirectory $Root
  } else {
    $arg = '/c ""' + $nodeExe + '" --experimental-default-type=module ' + $ScriptRelative + $extra + '"'
    $action = New-ScheduledTaskAction -Execute "cmd.exe" -Argument $arg -WorkingDirectory $Root
  }
  $start = (Get-Date).AddMinutes(1).AddSeconds($OffsetSeconds)
  $trigger = New-ScheduledTaskTrigger -Once -At $start -RepetitionInterval (New-TimeSpan -Minutes $Minutes) -RepetitionDuration ([TimeSpan]::FromDays(3650))
  if ($Name -eq "RunReportHeartbeat") {
    # Daily reports start at 10:00 local time. Keep the periodic retry trigger.
    $trigger = @($trigger, (New-ScheduledTaskTrigger -Daily -At "10:00"))
  }
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew
  if ($ExtraArgs -in @("--watch", "--watch-shared")) { $settings.ExecutionTimeLimit = "PT0S" }
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $taskPrincipal -Force | Out-Null
  Write-Host "[register-tasks] Registered: $taskName (every $Minutes min) -> $ScriptRelative"
}

Write-Host "[register-tasks] Root=$Root Node=$nodeExe"

Register-MaxinNodeRepeatMinutes -Name "PollInfluencerReplies" -ScriptRelative "scripts\poll-influencer-replies.js" -ExtraArgs "--exclude-shared" -Minutes 1 -OffsetSeconds 5
Register-MaxinNodeRepeatMinutes -Name "WatchSharedInfluencerInbox" -ScriptRelative "scripts\poll-influencer-replies.js" -ExtraArgs "--watch-shared" -Minutes 1 -OffsetSeconds 10
Register-MaxinNodeRepeatMinutes -Name "ProcessInfluencerEmailEvents" -ScriptRelative "scripts\process-influencer-email-events.js" -ExtraArgs "--watch" -Minutes 1 -OffsetSeconds 15
# 旧版“全量消费”计划任务不再使用，避免与以下两个分流任务重复消费
$legacyAgentTask = "Maxinfluencer-ProcessInfluencerAgentEvents"
Unregister-ScheduledTask -TaskName $legacyAgentTask -Confirm:$false -ErrorAction SilentlyContinue
Register-MaxinNodeRepeatMinutes -Name "ProcessInfluencerAgentEventsUrgent" -ScriptRelative "scripts\process-agent-events-mode.cmd" -Minutes 1 -OffsetSeconds 21 -ExtraArgs "urgent" -DirectScript
Register-MaxinNodeRepeatMinutes -Name "ProcessInfluencerAgentEventsOutreach" -ScriptRelative "scripts\process-agent-events-mode.cmd" -Minutes 1 -OffsetSeconds 29 -ExtraArgs "outreach" -DirectScript
Register-MaxinNodeRepeatMinutes -Name "ProcessCampaignAgentEvents" -ScriptRelative "scripts\process-campaign-agent-events.js" -Minutes 1 -OffsetSeconds 35
Register-MaxinNodeRepeatMinutes -Name "RunExecutionHeartbeat" -ScriptRelative "scripts\run-execution-heartbeat.js" -Minutes 5 -OffsetSeconds 45
Register-MaxinNodeRepeatMinutes -Name "RunReportHeartbeat" -ScriptRelative "scripts\run-report-heartbeat.js" -Minutes 10 -OffsetSeconds 55

Write-Host "[register-tasks] Done (7 tasks)."
