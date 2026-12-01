$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'Widget-Task.ps1')
Stop-LegacyWidget
$task = Get-OwnedWidgetTask
if ($task -and $task.State -eq 'Running') {
    Stop-ScheduledTask -TaskName $widgetTaskName -TaskPath $widgetTaskPath
}
$runtime=Join-Path $PSScriptRoot 'data\runtime.json'
if (Test-Path -LiteralPath $runtime) {
    $info=Get-Content -Raw -LiteralPath $runtime | ConvertFrom-Json
    $process=Get-Process -Id $info.pid -ErrorAction SilentlyContinue
    if ($process -and $process.Path -eq (Join-Path $PSScriptRoot 'app\AdeNext.exe')) { Stop-Process -Id $info.pid }
}
