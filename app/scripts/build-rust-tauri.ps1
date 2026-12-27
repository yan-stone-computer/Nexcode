param(
  [ValidateSet("debug", "release")]
  [string]$Profile = "release"
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$vcvars = "D:\CodeEditor\VisualStudio\product\VC\Auxiliary\Build\vcvars64.bat"
$rustup = Join-Path $env:USERPROFILE ".cargo\bin\rustup.exe"
if (-not (Test-Path $vcvars)) { throw "MSVC vcvars64.bat not found: $vcvars" }
if (-not (Test-Path $rustup)) { throw "rustup.exe not found: $rustup" }

$lines = & cmd.exe /d /s /c "`"$vcvars`" >nul && set"
foreach ($line in $lines) {
  if ($line -match "^([^=]+)=(.*)$") {
    Set-Item -Path "Env:$($matches[1])" -Value $matches[2]
  }
}
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"

$cargoArgs = @(
  "run", "stable-x86_64-pc-windows-msvc", "cargo", "build",
  "--manifest-path", (Join-Path $root "rust\app\Cargo.toml")
)
if ($Profile -eq "release") { $cargoArgs += "--release" }
& $rustup @cargoArgs
if ($LASTEXITCODE -ne 0) { throw "NexcoreWork service build failed" }

$source = Join-Path $root "rust\app\target\$Profile\nexcorework.exe"
$binaries = Join-Path $root "rust\tauri-shell\binaries"
New-Item -ItemType Directory -Path $binaries -Force | Out-Null
$destination = Join-Path $binaries "nexcorework-x86_64-pc-windows-msvc.exe"
Copy-Item -LiteralPath $source -Destination $destination -Force

$cargoArgs = @(
  "run", "stable-x86_64-pc-windows-msvc", "cargo", "build",
  "--manifest-path", (Join-Path $root "rust\tauri-shell\Cargo.toml")
)
if ($Profile -eq "release") { $cargoArgs += "--release" }
& $rustup @cargoArgs
if ($LASTEXITCODE -ne 0) { throw "NexcoreWork Tauri shell build failed" }

Write-Output (Join-Path $root "rust\tauri-shell\target\$Profile\nexcorework-shell.exe")
