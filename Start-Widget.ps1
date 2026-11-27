. (Join-Path $PSScriptRoot 'Widget-Task.ps1')
if (!(Get-OwnedWidgetTask)) { & (Join-Path $PSScriptRoot 'Enable-Startup.ps1') | Out-Null }
$task = Get-OwnedWidgetTask
if (!$task.Settings.Enabled) { throw '위젯 예약 작업이 비활성화되어 있습니다.' }
Start-ScheduledTask -TaskName $widgetTaskName -TaskPath $widgetTaskPath
