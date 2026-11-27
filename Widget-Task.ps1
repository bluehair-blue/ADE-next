$ErrorActionPreference = 'Stop'
$widgetTaskName = 'Codex Next Widget'
$widgetTaskPath = '\'
$widgetExePath = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot 'app\CodexNext.exe'))
$widgetUserSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$widgetTaskDescription = 'CodexNext independent desktop widget; owner=CodexNext-v1'

function Get-OwnedWidgetTask {
    $task = Get-ScheduledTask -TaskPath $widgetTaskPath -ErrorAction Stop |
        Where-Object TaskName -EQ $widgetTaskName
    if (!$task) { return $null }
    $taskUserSid = if ($task.Principal.UserId -match '^S-1-') {
        ([Security.Principal.SecurityIdentifier]$task.Principal.UserId).Value
    } else {
        ([Security.Principal.NTAccount]$task.Principal.UserId).Translate([Security.Principal.SecurityIdentifier]).Value
    }
    $actions = @($task.Actions)
    if ($actions.Count -ne 1 -or $actions[0].Execute -ne $widgetExePath -or
        $actions[0].Arguments -or $actions[0].WorkingDirectory -ne $PSScriptRoot -or $taskUserSid -ne $widgetUserSid -or
        $task.Description -ne $widgetTaskDescription) {
        throw '같은 이름의 다른 예약 작업이 있습니다. 기존 작업은 변경하지 않았습니다.'
    }
    return $task
}
