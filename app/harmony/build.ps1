# Build an unsigned HAP, optionally sign and launch on one KaihongOS development VM.
param(
    [string]$Target,
    [string]$DevEco = "$env:ProgramFiles\Huawei\DevEco Studio",
    [switch]$Sign,
    [ValidateSet('arm64', 'x86_64')]
    [string]$Abi = 'arm64',
    [string]$OutputHap = 'LogLume-debug.hap'
)
$ErrorActionPreference = 'Stop'
$env:DEVECO_SDK_HOME = "$DevEco\sdk"
$env:JAVA_HOME = "$DevEco\jbr"
$env:Path = "$DevEco\tools\node;$DevEco\tools\ohpm\bin;$DevEco\tools\hvigor\bin;$env:JAVA_HOME\bin;$env:Path"
$toolchain = "$env:DEVECO_SDK_HOME\default\openharmony\toolchains"
$hdc = "$toolchain\hdc.exe"
$lib = "$toolchain\lib"

function Invoke-Checked([string]$Tool, [string[]]$Arguments) {
    & $Tool @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Tool failed ($LASTEXITCODE)" }
}

function Resolve-ProjectPath([string]$Value) {
    if ([string]::IsNullOrWhiteSpace($Value)) { return $null }
    if ([IO.Path]::IsPathRooted($Value)) { return $Value }
    return [IO.Path]::GetFullPath((Join-Path $PSScriptRoot $Value))
}

function Read-SigningConfig {
    $configFile = Join-Path $PSScriptRoot '.sign\sign-config.json5'
    if (!(Test-Path -LiteralPath $configFile)) { return $null }
    $raw = Get-Content -LiteralPath $configFile -Raw
    $json = $raw -replace '(?m)^\s*//.*$','' -replace ',\s*([}\]])','$1'
    try {
        $parsed = $json | ConvertFrom-Json
    } catch {
        throw "Cannot parse Harmony signing config $configFile`: $($_.Exception.Message)"
    }
    $material = $parsed.signingConfigs | Select-Object -First 1 | Select-Object -ExpandProperty material
    if (!$material) { throw "Harmony signing config has no signingConfigs[0].material: $configFile" }
    foreach ($name in 'storeFile','storePassword','keyAlias','keyPassword','profile','certpath') {
        if ([string]::IsNullOrWhiteSpace([string]$material.$name)) {
            throw "Harmony signing config is missing material.$name"
        }
    }
    $store = Resolve-ProjectPath ([string]$material.storeFile)
    $profile = Resolve-ProjectPath ([string]$material.profile)
    $cert = Resolve-ProjectPath ([string]$material.certpath)
    foreach ($path in @($store,$profile,$cert)) {
        if (!(Test-Path -LiteralPath $path -PathType Leaf)) { throw "Harmony signing file not found: $path" }
    }
    [pscustomobject]@{
        StoreFile = $store
        StorePassword = [string]$material.storePassword
        KeyAlias = [string]$material.keyAlias
        KeyPassword = [string]$material.keyPassword
        SignAlg = if ($material.signAlg) { [string]$material.signAlg } else { 'SHA256withECDSA' }
        Profile = $profile
        Cert = $cert
    }
}

function Sign-Hap($Config, [string]$Unsigned, [string]$Output) {
    $common = @('-mode','localSign','-keyPwd',$Config.KeyPassword,'-signAlg',$Config.SignAlg,'-keystoreFile',$Config.StoreFile,'-keystorePwd',$Config.StorePassword)
    Invoke-Checked java.exe (@('-jar',"$lib\hap-sign-tool.jar",'sign-app','-keyAlias',$Config.KeyAlias,'-appCertFile',$Config.Cert,'-profileFile',$Config.Profile,'-inFile',$Unsigned,'-outFile',$Output,'-compatibleVersion','23') + $common)
}

Push-Location $PSScriptRoot
try {
    Invoke-Checked npm.cmd @('--prefix','../frontend','run','build:harmony')

    # Windows RedirectionGuard can reject traversal of the non-elevated NTFS
    # junctions hvigorw creates in ~/.hvigor/project_caches. Probe a temporary
    # junction and only then load the local copy fallback via NODE_OPTIONS.
    $probe = @'
const fs = require('fs');
const os = require('os');
const path = require('path');
const target = process.argv[2];
const link = path.join(os.tmpdir(), 'lumelog-junction-probe-' + process.pid);
let code = 0;
try {
  fs.symlinkSync(target, link, 'junction');
  code = fs.existsSync(path.join(link, 'bin', 'hvigor.js')) ? 0 : 1;
} catch {
  code = 1;
} finally {
  try { fs.rmSync(link, { force: true }); } catch {}
}
process.exit(code);
'@
    $probeFile = Join-Path $PSScriptRoot '.hvigor\probe.cjs'
    New-Item -ItemType Directory -Force (Split-Path $probeFile) | Out-Null
    Set-Content -Encoding ascii $probeFile $probe
    & node.exe $probeFile (Join-Path $DevEco 'tools\hvigor\hvigor')
    if ($LASTEXITCODE -ne 0) { $env:NODE_OPTIONS = '--require=./tools/no-junction.cjs' }

    Invoke-Checked hvigorw.bat @('--mode','module','-p','product=default','-p','module=entry@default','-p','buildMode=debug','assembleHap','--no-daemon')

    $out = "$PSScriptRoot\entry\build\default\outputs\default"
    $unsigned = "$out\entry-default-unsigned.hap"
    $config = Read-SigningConfig
    if ($Sign -and !$config) { throw 'Signing was requested but .sign/sign-config.json5 is missing' }

    $hap = $unsigned
    if ($config) {
        $hap = Join-Path $out $OutputHap
        Sign-Hap $config $unsigned $hap
    } elseif (!$Target) {
        return
    } else {
        $work = "$PSScriptRoot\entry\build\vm-sign"
        New-Item -ItemType Directory -Force $work | Out-Null
        if ($Target -match '^[0-9.]+:\d+$') { Invoke-Checked $hdc @('tconn',$Target) }
        $identity = Invoke-Checked $hdc @('-t',$Target,'shell','bm get -u')
        $udid = [regex]::Match(($identity -join ' '), '[0-9a-fA-F]{64}').Value
        if (!$udid) { throw 'Cannot read the selected VM UDID' }

    # The public OpenHarmony SDK test identity is for local debug images only.
    $profile = Get-Content "$lib\UnsgnedDebugProfileTemplate.json" -Raw | ConvertFrom-Json
    $profile.'bundle-info'.'bundle-name' = (Get-Content AppScope/app.json5 -Raw | ConvertFrom-Json).app.bundleName
    $profile.'debug-info'.'device-ids' = @($udid)
    $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    $profile.validity.'not-before' = $now - 86400
    $profile.validity.'not-after' = $now + 2592000
    $profile.uuid = [guid]::NewGuid().ToString()
    [IO.File]::WriteAllText("$work\debug.json", ($profile | ConvertTo-Json -Depth 10))
    # The profile embeds the CA-signed development certificate; the same alias
    # in OpenHarmony.p12 is a self-signed copy and would fail chain verification.
    $certs = @()
    foreach ($aliasName in 'Root CA','CA') {
        $certs += Invoke-Checked keytool.exe @('-exportcert','-rfc','-alias',"OpenHarmony Application $aliasName",'-keystore',"$lib\OpenHarmony.p12",'-storepass','123456')
    }
    $certs += $profile.'bundle-info'.'development-certificate'.Trim()
    $certs | Set-Content -Encoding ascii "$work\app.cer"
    $common = @('-mode','localSign','-keyPwd','123456','-signAlg','SHA256withECDSA','-keystoreFile',"$lib\OpenHarmony.p12",'-keystorePwd','123456')
    Invoke-Checked java.exe (@('-jar',"$lib\hap-sign-tool.jar",'sign-profile','-keyAlias','OpenHarmony Application Profile Debug','-profileCertFile',"$lib\OpenHarmonyProfileDebug.pem",'-inFile',"$work\debug.json",'-outFile',"$work\debug.p7b") + $common)
    $hap = Join-Path $out $OutputHap
    Invoke-Checked java.exe (@('-jar',"$lib\hap-sign-tool.jar",'sign-app','-keyAlias','OpenHarmony Application Release','-appCertFile',"$work\app.cer",'-profileFile',"$work\debug.p7b",'-inFile',"$out\entry-default-unsigned.hap",'-outFile',$hap,'-compatibleVersion','23') + $common)
    }

    if (!$Target) { return }
    $install = Invoke-Checked $hdc @('-t',$Target,'install','-r',$hap)
    $install
    if (($install -join ' ') -notmatch 'install bundle successfully') { throw 'HAP installation failed' }
    $bundleName = (Get-Content (Join-Path $PSScriptRoot 'AppScope\app.json5') -Raw | ConvertFrom-Json).app.bundleName
    Invoke-Checked $hdc @('-t',$Target,'shell',"aa start -a EntryAbility -b $bundleName")
} finally {
    Pop-Location
}
