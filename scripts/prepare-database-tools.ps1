$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$tools = Join-Path $PSScriptRoot '../database-tools'
New-Item -ItemType Directory -Force $tools | Out-Null
$temp = Join-Path $env:RUNNER_TEMP 'duckdb-cli-windows-amd64.tar.gz'
function Get-VerifiedFile($url, $path, $sha256) {
    curl.exe --fail --location --retry 3 --silent --show-error $url --output $path
    if ((Get-FileHash $path -Algorithm SHA256).Hash -ne $sha256) {
        throw "Checksum mismatch for $url"
    }
}
Get-VerifiedFile 'https://github.com/duckdb/duckdb/releases/download/v2.0.0/duckdb-cli-windows-amd64.tar.gz' $temp '91663c2f36c2a334b0e5e639006d8c29c29e013af0c477d80bb931df68870312'
tar -xf $temp -C $tools
if (-not (Test-Path (Join-Path $tools 'duckdb.exe'))) { throw 'DuckDB CLI was not extracted' }
Get-VerifiedFile 'https://github.com/franciscoBSalgueiro/aix/releases/download/dev-3951342/aixchess-v2.0.0-extension-windows_amd64.duckdb_extension' (Join-Path $tools 'aixchess.duckdb_extension') 'c524591043cc5da86482d02487f6ef333b1fb0ceee6989a2444fafc66732b7ab'
Copy-Item (Join-Path $PSScriptRoot '../docs/licensing/DUCKDB-LICENSE') $tools
Copy-Item (Join-Path $PSScriptRoot '../docs/licensing/AIX-LICENSE') $tools
Copy-Item (Join-Path $PSScriptRoot '../docs/THIRD-PARTY.md') $tools
