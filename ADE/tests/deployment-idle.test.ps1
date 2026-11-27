$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot '..\scripts\PiWidget.Deployment.ps1')
Assert-AdeIdle ([pscustomobject]@{workers=@([pscustomobject]@{status='completed'});tasks=@()})
# Tasks may arrive between the initial read and the backup completing, while
# every worker still appears idle. The second use of the same guard must reject.
foreach($status in @('queued','starting','running','intervening','cancelling')) {
 $rejected=$false
 try {Assert-AdeIdle ([pscustomobject]@{workers=@([pscustomobject]@{status='idle'});tasks=@([pscustomobject]@{status=$status})})} catch {$rejected=$true}
 if(!$rejected){throw ('Active task was accepted: '+$status)}
}
foreach($status in @('starting','running','waiting_tool','cancelling')) {
 $rejected=$false
 try {Assert-AdeIdle ([pscustomobject]@{workers=@([pscustomobject]@{status=$status});tasks=@()})} catch {$rejected=$true}
 if(!$rejected){throw ('Active worker was accepted: '+$status)}
}
Write-Output 'Idle deployment guards passed; no processes were changed.'
