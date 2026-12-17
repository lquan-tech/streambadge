$ErrorActionPreference = 'Stop'
$cargo = (Get-Command cargo.exe -ErrorAction SilentlyContinue).Source
if (!$cargo) { $cargo = Join-Path $env:USERPROFILE '.cargo\bin\cargo.exe' }
if (!(Test-Path -LiteralPath $cargo)) { throw 'Install Rust x64 from https://rustup.rs/' }
$desktop = Join-Path $PSScriptRoot 'desktop'
$target = Join-Path $desktop 'target'
$release = Join-Path $target 'release'
& $cargo build --release --locked --manifest-path "$desktop\Cargo.toml" --target-dir "$target"
if ($LASTEXITCODE -ne 0) { throw 'Cargo build failed.' }
# WebView2 links its loader statically on MSVC and dynamically on MinGW.
$loader = Get-ChildItem "$release\build\webview2-com-sys*" -Recurse -Filter WebView2Loader.dll |
    Where-Object { $_.Directory.Name -eq 'x64' } |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
if ($loader) { Copy-Item -LiteralPath $loader.FullName -Destination $PSScriptRoot -Force }
Copy-Item -LiteralPath "$release\streambadge.exe" -Destination "$PSScriptRoot\StreamBadge.exe" -Force
Write-Host "Ready: $PSScriptRoot\StreamBadge.exe"
