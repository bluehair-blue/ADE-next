# 위젯을 끄고 로그인 자동 시작(예약 작업)을 지운다. settings/, data/, ADE와 그 런타임 폴더는 남긴다.
# 저장소 루트에서 실행한다: powershell -NoProfile -ExecutionPolicy Bypass -File Uninstall.ps1
$ErrorActionPreference = 'Stop'
& (Join-Path $PSScriptRoot 'Stop-Widget.ps1')
. (Join-Path $PSScriptRoot 'Widget-Task.ps1')
$task = Get-OwnedWidgetTask
if ($task) {
    Unregister-ScheduledTask -TaskName $widgetTaskName -TaskPath $widgetTaskPath -Confirm:$false
    Write-Host "예약 작업 '$widgetTaskName'을 지웠습니다."
} else { Write-Host '이 폴더의 예약 작업이 없습니다.' }
Write-Host '위젯을 껐습니다. 설정(settings), 데이터(data), ADE는 그대로 있습니다. ADE 서버와 Pi 콘솔은 위젯과 따로 돌아 켜져 있을 수 있습니다.'
