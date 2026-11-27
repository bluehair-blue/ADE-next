[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$projectFile = Join-Path $projectRoot 'native\desktop\AdeDesktop.csproj'
if (-not (Get-Command dotnet -ErrorAction SilentlyContinue)) {
    throw '.NET SDK 10 is required. Install the Windows .NET 10 SDK, then run npm run desktop:build again.'
}
$installedSdks = & dotnet --list-sdks
if (-not ($installedSdks | Where-Object { $_ -match '^10\.' })) {
    throw '.NET SDK 10 is required. Install the Windows .NET 10 SDK, then run npm run desktop:build again.'
}
& dotnet build $projectFile --configuration Release --nologo
if ($LASTEXITCODE -ne 0) { throw "ADE desktop build failed (exit $LASTEXITCODE)." }
$executable = Join-Path $projectRoot 'native\desktop\bin\Release\net10.0-windows\AdeDesktop.exe'
if (-not (Test-Path -LiteralPath $executable)) { throw 'Build completed without the expected ADE desktop executable.' }
Write-Host "ADE desktop ready: $executable"
