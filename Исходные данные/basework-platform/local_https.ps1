# Постоянный сертификат только для локального профиля BaseWork.
[CmdletBinding()]
param([switch]$Initialize)
$ErrorActionPreference = 'Stop'
$dir = Join-Path $env:LOCALAPPDATA 'BaseWork/https'
$openssl = Join-Path $env:ProgramFiles 'Git/usr/bin/openssl.exe'
$names = @('shell.basework-p4.localhost','faq.basework-p4.localhost','rooms.basework-p4.localhost')
$pem = Join-Path $dir 'server.pem'
$key = Join-Path $dir 'server-key.pem'
$der = Join-Path $dir 'server.cer'
$pin = Join-Path $dir 'thumbprint.txt'

function Protect-ProfilePath([string]$Path, [bool]$Directory) {
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $system = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
    $acl = if ($Directory) { [Security.AccessControl.DirectorySecurity]::new() } else { [Security.AccessControl.FileSecurity]::new() }
    $acl.SetAccessRuleProtection($true,$false)
    foreach ($account in @($sid,$system)) {
        if ($Directory) {
            $rule = [Security.AccessControl.FileSystemAccessRule]::new($account,'FullControl','ContainerInherit, ObjectInherit','None','Allow')
        } else {
            $rule = [Security.AccessControl.FileSystemAccessRule]::new($account,'FullControl','Allow')
        }
        $acl.AddAccessRule($rule)
    }
    $item = Get-Item -LiteralPath $Path
    [IO.FileSystemAclExtensions]::SetAccessControl($item,$acl)
}

function Invoke-OpenSSL([string[]]$Arguments) {
    $result = & $openssl @Arguments
    if ($LASTEXITCODE) { throw "OpenSSL завершился с кодом $LASTEXITCODE" }
    $result
}
if (!(Test-Path -LiteralPath $dir)) {
    if (!$Initialize) { throw 'Постоянный профиль ещё не настроен' }
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
    Protect-ProfilePath $dir $true
    $san = ($names | ForEach-Object { 'DNS:' + $_ }) -join ','
    Invoke-OpenSSL -Arguments @('req','-x509','-newkey','rsa:3072','-quiet','-noenc','-sha256','-days','1826',
        '-subj','/CN=BaseWork local HTTPS','-addext','basicConstraints=critical,CA:FALSE',
        '-addext','keyUsage=critical,digitalSignature,keyEncipherment','-addext','extendedKeyUsage=serverAuth',
        '-addext',("subjectAltName=$san,IP:127.0.0.1"),'-keyout',$key,'-out',$pem)
    Invoke-OpenSSL -Arguments @('x509','-in',$pem,'-outform','DER','-out',$der)
    $public = [Security.Cryptography.X509Certificates.X509Certificate2]::new($der)
    [IO.File]::WriteAllText($pin,$public.Thumbprint,[Text.Encoding]::ASCII)
}

foreach ($file in @($pem,$key,$der,$pin)) {
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw 'Неполный профиль. Автоматическая замена запрещена' }
}
if ($Initialize) {
    Protect-ProfilePath $dir $true
    Protect-ProfilePath $key $false
}
$public = [Security.Cryptography.X509Certificates.X509Certificate2]::new($der)
$hash = (Get-FileHash -LiteralPath $der -Algorithm SHA1).Hash
if ($hash -ne [IO.File]::ReadAllText($pin) -or $public.Thumbprint -ne $hash -or
    $public.Subject -ne 'CN=BaseWork local HTTPS' -or $public.NotAfter -le [datetime]::Now) { throw 'Изменился или истёк сертификат профиля' }
$pemId = Invoke-OpenSSL -Arguments @('x509','-in',$pem,'-noout','-fingerprint','-sha1')
if (($pemId.Split('=')[-1] -replace ':','') -ne $hash) { throw 'PEM и DER различаются' }
$certPub = Invoke-OpenSSL -Arguments @('x509','-in',$pem,'-noout','-pubkey')
$keyPub = Invoke-OpenSSL -Arguments @('pkey','-in',$key,'-pubout')
if (($certPub -join '') -ne ($keyPub -join '')) { throw 'Ключ не соответствует сертификату' }
$sanText = (Invoke-OpenSSL -Arguments @('x509','-in',$pem,'-noout','-ext','subjectAltName'))[-1].Trim()
$expected = (@($names | ForEach-Object { 'DNS:' + $_ }) + 'IP Address:127.0.0.1') -join ', '
if ($sanText -ne $expected -or $public.Extensions['2.5.29.19'].CertificateAuthority -or
    @($public.Extensions['2.5.29.37'].EnhancedKeyUsages).Count -ne 1 -or
    $public.Extensions['2.5.29.37'].EnhancedKeyUsages[0].Value -ne '1.3.6.1.5.5.7.3.1') { throw 'Неверная область сертификата' }
$storePath = 'Cert:\CurrentUser\Root\' + $hash
if (!(Test-Path $storePath)) {
    if (!$Initialize) { throw 'В профиле Windows отсутствует доверие к закреплённому сертификату' }
    & certutil.exe -user -addstore Root $der | Out-Null
    if ($LASTEXITCODE) { throw 'Windows не подтвердила добавление в CurrentUser\Root' }
}
[ordered]@{directory=$dir;thumbprint=$hash;expires=$public.NotAfter.ToString('o');hosts=$names} | ConvertTo-Json
