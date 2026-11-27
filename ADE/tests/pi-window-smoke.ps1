# Manual Windows desktop integration test. Only targets two uniquely named
# fixture windows. No real ADE worker, credentials or model requests are used.
param([string]$PreviewPath)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$label = "ADE Pi · 예시 프로젝트 [$PID]"
$dir = Join-Path ([IO.Path]::GetTempPath()) ('ADE-close-test-' + [guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($dir) | Out-Null
$pidFile = Join-Path $dir 'child.pid'
$fixture = Join-Path $dir 'worker.mjs'
$channel = ([uri](Join-Path $root 'src/pi-console-channel.mjs')).AbsoluteUri
$source = @'
import fs from 'node:fs';
import {watchTerminalClose} from 'CHANNEL';
const [label,pidFile]=process.argv.slice(2);
watchTerminalClose({reason:()=>'에이전트가 작업 중입니다.',quit:()=>process.exit(0)});
process.stdout.write('\x1b]0;'+label+'\x07Fixture '+process.pid+'\r\n');
fs.writeFileSync(pidFile,String(process.pid));
setTimeout(()=>process.exit(8),60000);
'@
[IO.File]::WriteAllText($fixture,$source.Replace('CHANNEL',$channel))
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PiSmokeWindow {
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern IntPtr FindWindow(string cls,string title);
 [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hwnd,uint msg,IntPtr wp,IntPtr lp);
 public struct Rect {public int Left,Top,Right,Bottom;}
 [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd,out Rect rect);
 [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd,IntPtr dc,uint flags);
 [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr hwnd,int id);
 [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hwnd,uint msg,IntPtr wp,IntPtr lp);
}
'@
function Wait-For($check) {
 for($i=0;$i -lt 100;$i++){ $result=& $check; if($result){return $result}; Start-Sleep -Milliseconds 90 }
 throw "Timed out: $check"
}
function Window($class,$title){$hw=[PiSmokeWindow]::FindWindow($class,$title);if ($hw -ne [IntPtr]::Zero){$hw}}
function Close-Fixture($hw){[void][PiSmokeWindow]::PostMessage($hw,0x10,[IntPtr]::Zero,[IntPtr]::Zero)}
try {
 $node=(Get-Command node.exe).Source
 $env:ADE_PI_WINDOW_NAME=$label
 & wt.exe -w new new-tab --inheritEnvironment --suppressApplicationTitle --title $label $node (Join-Path $root 'src/pi-console.mjs') start $node $fixture $label $pidFile
 Wait-For {Test-Path $pidFile} | Out-Null
 $workerId=[int](Get-Content $pidFile)
 $dialogTitle=$label+' '+[char]0x00b7+' Pi '+[char]0xc885+[char]0xb8cc
 $first=Wait-For {Window 'CASCADIA_HOSTING_WINDOW_CLASS' $label}
 Close-Fixture $first
 $box=Wait-For {Window '#32770' $dialogTitle}
 if (([PiSmokeWindow]::SendMessage($box,0x400,[IntPtr]::Zero,[IntPtr]::Zero).ToInt64() -band 0xffff) -ne 7) {throw 'No is not the default'}
 if($PreviewPath){
  Add-Type -AssemblyName System.Drawing
  $r=New-Object PiSmokeWindow+Rect
  [void][PiSmokeWindow]::GetWindowRect($box,[ref]$r)
  $bmp=New-Object Drawing.Bitmap(($r.Right-$r.Left),($r.Bottom-$r.Top))
  $g=[Drawing.Graphics]::FromImage($bmp); $dc=$g.GetHdc()
  try{if(![PiSmokeWindow]::PrintWindow($box,$dc,2)){throw 'Capture failed'}}finally{$g.ReleaseHdc($dc);$g.Dispose()}
  try{$bmp.Save($PreviewPath,[Drawing.Imaging.ImageFormat]::Png)}finally{$bmp.Dispose()}
 }
 [void][PiSmokeWindow]::PostMessage([PiSmokeWindow]::GetDlgItem($box,7),0xf5,[IntPtr]::Zero,[IntPtr]::Zero)
 $second=Wait-For {Window 'CASCADIA_HOSTING_WINDOW_CLASS' $label}
 if(!(Get-Process -Id $workerId -ErrorAction SilentlyContinue)){throw 'Child did not survive close'}
 Close-Fixture $second
 $box=Wait-For {Window '#32770' $dialogTitle}
 [void][PiSmokeWindow]::PostMessage([PiSmokeWindow]::GetDlgItem($box,6),0xf5,[IntPtr]::Zero,[IntPtr]::Zero)
 Wait-For {!(Get-Process -Id $workerId -ErrorAction SilentlyContinue)} | Out-Null
 # Exercise the production PowerShell > viewer > broker > Pi startup path as
 # well. Separate runtime, mutex and an unused server; no instructions sent.
 $idleLabel=$label+' idle';$testRuntime=Join-Path $dir 'runtime'
 $launcher=Join-Path $root 'scripts/Start-PiSurface.ps1'
 $ps=Join-Path $PSHOME 'powershell.exe'
 $bootstrap=Join-Path $dir 'start.ps1'
 $variables=@{launcher=$launcher;root=$root;testRuntime=$testRuntime;node=$node} | ConvertTo-Json -Compress
 $line='$v=ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("'+[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($variables))+'"))); & $v.launcher -Terminal -AppRoot $v.root -Runtime $v.testRuntime -Server http://127.0.0.1:1 -Node $v.node -SurfaceId idle-test'
 [IO.File]::WriteAllText($bootstrap,$line)
 & wt.exe -w new new-tab --suppressApplicationTitle --title $idleLabel $ps -NoProfile -File $bootstrap
 $recordPath=Join-Path $testRuntime 'pi-surfaces/idle-test.json'
 Wait-For {try{$lease=Get-Content -LiteralPath $recordPath -Raw -ErrorAction Stop|ConvertFrom-Json; $lease.consoleId -and $lease.hostPid -and $lease.status -eq 'awaiting_instruction'}catch{$false}} | Out-Null
 $idleWorker=(Get-Content -LiteralPath $recordPath -Raw|ConvertFrom-Json).hostPid
 Close-Fixture (Wait-For {Window 'CASCADIA_HOSTING_WINDOW_CLASS' $idleLabel})
 Wait-For {!(Get-Process -Id $idleWorker -ErrorAction SilentlyContinue)} | Out-Null
 "PASS: managed PowerShell launcher reached Pi's actual startup screen and idle close exited without a dialog."
 "PASS: native close warned twice; default No reopened the same child ($workerId); Yes ended it."
 } catch {
 if($recordPath -and (Test-Path -LiteralPath $recordPath)){Write-Output (Get-Content -LiteralPath $recordPath -Raw)}
 throw
} finally {
 if($workerId -and (Get-Process -Id $workerId -ErrorAction SilentlyContinue)){
  $testProcess=Get-CimInstance Win32_Process -Filter "ProcessId=$workerId"
  if($testProcess.CommandLine.Contains($fixture)){Stop-Process -Id $workerId}
 }
 $left=Window 'CASCADIA_HOSTING_WINDOW_CLASS' $label
 if($left){Close-Fixture $left}
 if($idleLabel){$left=Window 'CASCADIA_HOSTING_WINDOW_CLASS' $idleLabel;if($left){Close-Fixture $left}}
 if($testRuntime -and (Test-Path -LiteralPath $testRuntime)){
  $resolved=(Resolve-Path -LiteralPath $testRuntime).Path
  if($resolved -eq [IO.Path]::Combine([IO.Path]::GetFullPath($dir),'runtime') -and (Split-Path -Leaf $dir) -match '^ADE-close-test-[0-9a-f]{32}$'){Remove-Item -LiteralPath $resolved -Recurse -Force}
 }
 foreach($file in @($fixture,$pidFile,$bootstrap)){if($file -and (Test-Path -LiteralPath $file)){Remove-Item -LiteralPath $file}}
 if(!(Get-ChildItem -LiteralPath $dir)){Remove-Item -LiteralPath $dir}
}
