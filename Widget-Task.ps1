$ErrorActionPreference = 'Stop'
$widgetTaskName = 'ADE Next Widget'
$widgetTaskPath = '\'
$widgetExePath = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot 'app\AdeNext.exe'))
$widgetUserSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$widgetTaskDescription = 'AdeNext independent desktop widget; owner=AdeNext-v1'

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

# v0.1.0까지는 이름이 Codex Next였다. 그 이름의 예약 작업과 실행 파일을 두면 로그인할 때 위젯이 둘 뜬다(뮤텍스 이름도 달라 서로 막지 못한다).
$legacyWidgetExe = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot 'app\CodexNext.exe'))

# 이 계정이 등록한 옛 이름의 작업 가운데 이 폴더의 것이거나 실행 파일이 사라진 것. 다른 폴더에서 쓰고 있는 설치의 작업은 건드리지 않는다.
function Get-LegacyWidgetTask {
    Get-ScheduledTask -TaskPath $widgetTaskPath -ErrorAction Stop | Where-Object {
        if ($_.TaskName -ne 'Codex Next Widget' -or $_.Description -ne 'CodexNext independent desktop widget; owner=CodexNext-v1') { return $false }
        $sid = if ($_.Principal.UserId -match '^S-1-') { $_.Principal.UserId }
            else { ([Security.Principal.NTAccount]$_.Principal.UserId).Translate([Security.Principal.SecurityIdentifier]).Value }
        $actions = @($_.Actions)
        $sid -eq $widgetUserSid -and $actions.Count -eq 1 -and
            ($actions[0].Execute -eq $legacyWidgetExe -or !(Test-Path -LiteralPath $actions[0].Execute))
    }
}

# 옛 위젯이 app의 DLL을 잡고 있으면 새 실행 파일을 쓸 수 없다. 폴더 이름을 바꾼 PC에서는 옛 경로에서 뜬 프로세스가 남아 있을 수 있다.
function Stop-LegacyWidget {
    $paths = @($legacyWidgetExe)
    foreach ($task in @(Get-LegacyWidgetTask)) {
        $paths += $task.Actions[0].Execute
        if ($task.State -eq 'Running') { Stop-ScheduledTask -TaskName $task.TaskName -TaskPath $widgetTaskPath }
    }
    foreach ($process in @(Get-Process -Name CodexNext -ErrorAction SilentlyContinue | Where-Object { $paths -contains $_.Path })) {
        Stop-Process -Id $process.Id -ErrorAction SilentlyContinue
        if (!$process.WaitForExit(10000)) { throw "예전 위젯(PID $($process.Id))이 끝나지 않았습니다. 직접 끈 뒤 다시 실행하세요." }
    }
}

function Remove-LegacyWidget {
    Stop-LegacyWidget
    foreach ($task in @(Get-LegacyWidgetTask)) {
        Unregister-ScheduledTask -TaskName $task.TaskName -TaskPath $widgetTaskPath -Confirm:$false
    }
    Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'app') -Filter 'CodexNext.*' -File -ErrorAction SilentlyContinue |
        Remove-Item
}
