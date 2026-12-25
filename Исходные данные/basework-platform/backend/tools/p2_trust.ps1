param([Parameter(Mandatory=$true)][ValidateSet('Inspect','Add','Remove')][string]$Action)
$ErrorActionPreference='Stop'
$projectRoot = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$tlsRoot = Join-Path $projectRoot 'runtime\p2\fresh\tls'
$certificate = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new((Join-Path $tlsRoot 'server.cer'))
$expected = '32374BAF03B5898016BB13435B7947B805520849'
if ($certificate.Thumbprint -ne $expected -or $certificate.Subject -ne 'CN=BaseWork P2 temporary localhost') { throw 'Сертификат не совпал' }
$statePath = Join-Path $tlsRoot 'trust-before.json'
$targetPath = 'Cert:\CurrentUser\Root\' + $expected
if ($Action -eq 'Add') {
    if (Test-Path -LiteralPath $statePath) { throw 'Исходное состояние уже записано; сверить его до повторного действия' }
    if (Test-Path -LiteralPath $targetPath) { throw 'Сертификат уже был доверенным; владение изменением не подтверждено' }
    @(Get-ChildItem Cert:\CurrentUser\Root | ForEach-Object Thumbprint) | ConvertTo-Json | Set-Content -LiteralPath $statePath -Encoding UTF8
    Import-Certificate -FilePath (Join-Path $tlsRoot 'server.cer') -CertStoreLocation Cert:\CurrentUser\Root | Out-Null
}
if ($Action -eq 'Remove') {
    if (-not (Test-Path -LiteralPath $statePath)) { throw 'Нет исходного снимка; удаление не разрешено этим скриптом' }
    $initial = @(Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json)
    if ($initial -contains $expected) { throw 'Сертификат присутствовал до работы; удаление запрещено' }
    if (Test-Path -LiteralPath $targetPath) { Remove-Item -LiteralPath $targetPath }
    $current = @(Get-ChildItem Cert:\CurrentUser\Root | ForEach-Object Thumbprint)
    $missing = @($initial | Where-Object { $current -notcontains $_ })
    if ($missing.Count -gt 0 -or (Test-Path -LiteralPath $targetPath)) { throw 'Возврат доверия не подтверждён' }
}
[pscustomobject]@{Action=$Action;Thumbprint=$expected;Present=(Test-Path -LiteralPath $targetPath);Expires=$certificate.NotAfter.ToUniversalTime().ToString('o')} | ConvertTo-Json
