function Assert-AdeIdle($state) {
 if(@($state.workers | Where-Object {$_.status -in @('starting','running','waiting_tool','cancelling')}).Count -or @($state.tasks | Where-Object {$_.status -in @('queued','starting','running','intervening','cancelling')}).Count){throw 'ADE has active work. Finish it before applying; nothing was stopped.'}
}
