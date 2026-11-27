. (Join-Path $PSScriptRoot 'Widget-Task.ps1')
if (!(Test-Path -LiteralPath $widgetExePath -PathType Leaf)) { throw '위젯 실행 파일이 없습니다.' }
$existingTask = Get-OwnedWidgetTask
$action = New-ScheduledTaskAction -Execute $widgetExePath -WorkingDirectory $PSScriptRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $widgetUserSid
$principal = New-ScheduledTaskPrincipal -UserId $widgetUserSid -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
$task = Register-ScheduledTask -TaskName $widgetTaskName -TaskPath $widgetTaskPath `
    -Action $action -Trigger $trigger -Principal $principal -Settings $settings `
    -Description $widgetTaskDescription -Force
$verified = Get-OwnedWidgetTask
if (!$verified -or !$verified.Settings.Enabled -or $verified.Settings.ExecutionTimeLimit -ne 'PT0S') {
    throw '자동 시작 등록 확인에 실패했습니다. 기존 위젯과 바로가기를 유지합니다.'
}
$shortcutPath = Join-Path ([Environment]::GetFolderPath('Startup')) 'Codex Next.lnk'
$migrated = $false
if (Test-Path -LiteralPath $shortcutPath) {
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut($shortcutPath)
    if ($shortcut.TargetPath -eq $widgetExePath -and !$shortcut.Arguments) {
        Remove-Item -LiteralPath $shortcutPath
        $migrated = $true
    }
}
[ordered]@{ taskName=$widgetTaskName; taskPath=$widgetTaskPath; userSid=$widgetUserSid;
    executable=$widgetExePath; registeredAt=(Get-Date).ToString('o');
    launchMode='Windows Task Scheduler / InteractiveToken / Limited';
    logonAutoStart=$true; executionTimeLimit='PT0S'; migratedOwnedShortcut=$migrated } |
    ConvertTo-Json | Set-Content -LiteralPath (Join-Path $PSScriptRoot 'data\widget-startup.json') -Encoding UTF8
'로그인 자동 시작을 독립 예약 작업으로 설정했습니다.'
