# Shared helpers for the Anonymail Cloudflare setup scripts. Dot-source; do not run directly.
#
# Authentication
#   * Wrangler uses its own sign-in (`npx wrangler login`), for the deploy and database migrations.
#   * Everything else calls the Cloudflare API. You give the scripts ONE token, made from the
#     dashboard's "Create Additional Tokens" template (User > API Tokens > Edit), in
#     $env:ANONYMAIL_BOOTSTRAP_TOKEN (the scripts ask for it if it's not set). That token can do
#     nothing itself except create tokens: each script uses it to create a short-lived token with
#     only the permissions that script needs, and deletes it when the script ends. Step 3 also
#     creates the Worker's own long-lived token (Email Routing Addresses only).
Set-StrictMode -Version 1
$ErrorActionPreference = 'Stop'

$script:CfRoot = Split-Path -Parent $PSScriptRoot
$script:WorkerDir = Join-Path $script:CfRoot 'worker'
$script:StatePath = Join-Path $PSScriptRoot '.deploy-state.json'
$script:CfApi = 'https://api.cloudflare.com/client/v4'
$script:WorkerName = 'anonymail'      # also the D1 database name; both are fixed in ../worker
$script:DatabaseName = 'anonymail'
$script:SetupToken = $null           # the current script's temporary token (Start-SetupSession)
$script:SetupTokenId = $null
$script:SetupTokenCreated = $null

function Write-Step([string]$Text) { Write-Host "`n==> $Text" -ForegroundColor Cyan }
function Write-Ok([string]$Text) { Write-Host "  [ok] $Text" -ForegroundColor Green }
function Write-Warn2([string]$Text) { Write-Host "  [!]  $Text" -ForegroundColor Yellow }

function Get-DeployConfig([string]$Path) {
    if (-not $Path) { $Path = Join-Path $PSScriptRoot 'deploy.config.psd1' }
    if (-not (Test-Path $Path)) { throw "Config not found: $Path. Copy deploy.config.sample.psd1 to deploy.config.psd1 and edit it." }
    $cfg = Import-PowerShellDataFile $Path
    $cfg.AliasDomains = @($cfg.AliasDomains | Where-Object { $_ } | ForEach-Object { $_.Trim().ToLowerInvariant() })
    if ($cfg.AliasDomains.Count -eq 0) { throw 'AliasDomains is empty in the config.' }
    if (-not $cfg.AppHostname -or $cfg.AppHostname -match '[/:]') { throw "AppHostname must be a host name only, like anonymail.contoso-mail.com." }
    $cfg.AppHostname = $cfg.AppHostname.Trim().ToLowerInvariant()
    foreach ($k in 'AccessAllowedEmails', 'AccessAllowedEmailDomains', 'AllowedUserEmailDomains', 'AllowedDestinationDomains') {
        $cfg[$k] = @($cfg[$k] | Where-Object { $_ } | ForEach-Object { $_.Trim().ToLowerInvariant().TrimStart('@') })
    }
    $cfg
}

function Get-DeployState {
    if (Test-Path $script:StatePath) { Get-Content $script:StatePath -Raw | ConvertFrom-Json -AsHashtable } else { @{} }
}

function Save-DeployState([hashtable]$State) {
    $State | ConvertTo-Json -Depth 5 | Set-Content -Path $script:StatePath -Encoding utf8
}

# ---------------------------------------------------------------------------------------------
# Wrangler
# ---------------------------------------------------------------------------------------------

# Runs `npx wrangler` in ../worker. -Json parses stdout; -InputText is piped to stdin (for secrets,
# so they never appear on a command line). -NonInteractive answers wrangler's confirmations.
function Invoke-Wrangler {
    param([string[]]$Arguments, [switch]$Json, [string]$InputText, [switch]$NonInteractive, [string]$AccountId)
    $saved = @{ CLOUDFLARE_ACCOUNT_ID = $env:CLOUDFLARE_ACCOUNT_ID; CI = $env:CI }
    if ($AccountId) { $env:CLOUDFLARE_ACCOUNT_ID = $AccountId }
    if ($NonInteractive) { $env:CI = 'true' }
    Push-Location $script:WorkerDir
    try {
        if ($Json) {
            $out = & npx --no-install wrangler @Arguments 2>$null
            if ($LASTEXITCODE -ne 0) { throw "wrangler $($Arguments -join ' ') failed (exit $LASTEXITCODE)." }
            ($out -join "`n") | ConvertFrom-Json -AsHashtable
        } elseif ($PSBoundParameters.ContainsKey('InputText')) {
            $InputText | & npx --no-install wrangler @Arguments
            if ($LASTEXITCODE -ne 0) { throw "wrangler $($Arguments[0..1] -join ' ') failed (exit $LASTEXITCODE)." }
        } else {
            & npx --no-install wrangler @Arguments
            if ($LASTEXITCODE -ne 0) { throw "wrangler $($Arguments -join ' ') failed (exit $LASTEXITCODE)." }
        }
    } finally {
        Pop-Location
        foreach ($k in $saved.Keys) {
            if ($null -eq $saved[$k]) { Remove-Item "env:$k" -ErrorAction SilentlyContinue } else { Set-Item "env:$k" -Value $saved[$k] }
        }
    }
}

function Install-WorkerPackages {
    if (Test-Path (Join-Path $script:WorkerDir 'node_modules/wrangler')) { return }
    Write-Step 'Installing the Worker''s packages (npm ci)'
    Push-Location $script:WorkerDir
    try { npm ci --no-audit --no-fund; if ($LASTEXITCODE) { throw 'npm ci failed' } } finally { Pop-Location }
}

# The Cloudflare account, from Wrangler's sign-in. Several accounts: AccountId in the config picks one.
function Get-CloudflareAccount($Cfg) {
    if ($env:CLOUDFLARE_API_TOKEN) {
        Write-Warn2 '$env:CLOUDFLARE_API_TOKEN is set, so Wrangler uses it instead of its own sign-in. Remove it (Remove-Item env:CLOUDFLARE_API_TOKEN) unless you meant that.'
    }
    try { $me = Invoke-Wrangler -Arguments 'whoami', '--json' -Json }
    catch { throw 'Wrangler is not signed in. Run: npx wrangler login   (in the Cloudflare/worker folder)' }
    $accounts = @($me.accounts)
    if ($Cfg.AccountId) {
        $acct = $accounts | Where-Object { $_.id -eq $Cfg.AccountId } | Select-Object -First 1
        if (-not $acct) { throw "Wrangler's sign-in can't see account $($Cfg.AccountId). It can see: $(($accounts | ForEach-Object { "$($_.name) ($($_.id))" }) -join ', ')" }
    } elseif ($accounts.Count -eq 1) {
        $acct = $accounts[0]
    } else {
        throw "Wrangler's sign-in can see several accounts. Add AccountId = '<id>' to deploy.config.psd1, choosing from: $(($accounts | ForEach-Object { "$($_.name) ($($_.id))" }) -join ', ')"
    }
    @{ id = $acct.id; name = $acct.name; email = $me.email }
}

# ---------------------------------------------------------------------------------------------
# Cloudflare API
# ---------------------------------------------------------------------------------------------

# The bootstrap token, checked once per script with Cloudflare. A token that no longer works (deleted
# in the dashboard, expired or mistyped) is forgotten and asked for again.
$script:BootstrapTokenId = $null
function Get-BootstrapToken {
    if ($script:BootstrapTokenId) { return $env:ANONYMAIL_BOOTSTRAP_TOKEN }
    for ($attempt = 1; ; $attempt++) {
        if (-not $env:ANONYMAIL_BOOTSTRAP_TOKEN) {
            Write-Host @'

  The scripts need an API token made from Cloudflare's "Create Additional Tokens" template:
    dashboard > My Profile > API Tokens > Create Token > "Create Additional Tokens" > Use template
    > Continue to summary > Create Token. Copy the token and paste it below.
  It stays in this PowerShell window only ($env:ANONYMAIL_BOOTSTRAP_TOKEN). Delete the token in
  the dashboard when setup is finished; you can make another any time.

'@
            $env:ANONYMAIL_BOOTSTRAP_TOKEN = (Read-Host 'Token' -MaskInput).Trim()
            if (-not $env:ANONYMAIL_BOOTSTRAP_TOKEN) { throw 'No token given.' }
        }
        $verify = Invoke-RestMethod -Method GET -Uri "$script:CfApi/user/tokens/verify" -SkipHttpErrorCheck `
            -Headers @{ Authorization = "Bearer $env:ANONYMAIL_BOOTSTRAP_TOKEN" }
        if ($verify -isnot [string] -and $verify.success -and $verify.result.status -eq 'active') {
            $script:BootstrapTokenId = $verify.result.id
            return $env:ANONYMAIL_BOOTSTRAP_TOKEN
        }
        Remove-Item env:ANONYMAIL_BOOTSTRAP_TOKEN -ErrorAction SilentlyContinue
        if ($attempt -ge 3) { throw 'The bootstrap token doesn''t work. Make a new one from the "Create Additional Tokens" template and run the script again.' }
        Write-Warn2 'That bootstrap token doesn''t work: it was deleted, has expired, or was mistyped. Make a new one.'
    }
}

# Calls the Cloudflare API and returns `result`. -All follows pagination. Retries briefly on 401/403
# while a newly created token reaches every Cloudflare service.
function Invoke-Cloudflare {
    param([string]$Method, [string]$Path, $Body, [string]$Token, [switch]$All, [switch]$AllowNotFound)
    if (-not $Token) { $Token = $script:SetupToken }
    if (-not $Token) { throw 'Internal error: no Cloudflare API token. Call Start-SetupSession first.' }
    $results = [System.Collections.Generic.List[object]]::new()
    $page = 1
    while ($true) {
        $uri = "$script:CfApi$Path"
        if ($All) { $uri += ($(if ($uri.Contains('?')) { '&' } else { '?' }) + "page=$page&per_page=50") }
        $request = @{ Method = $Method; Uri = $uri; Headers = @{ Authorization = "Bearer $Token" }; SkipHttpErrorCheck = $true; StatusCodeVariable = 'status' }
        if ($null -ne $Body) {
            $request.Body = [Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $Body -Depth 10))
            $request.ContentType = 'application/json'
        }
        for ($try = 1; ; $try++) {
            $res = Invoke-RestMethod @request
            $young = $script:SetupTokenCreated -and ([DateTime]::UtcNow - $script:SetupTokenCreated).TotalSeconds -lt 90
            if ($status -in 401, 403 -and $young -and $try -lt 8) { Start-Sleep -Seconds 5; continue }
            break
        }
        if ($AllowNotFound -and $status -eq 404) { return $null }
        if ($res -is [string] -or -not $res.success) {
            $detail = if ($res -is [string]) { $res } else { ($res.errors | ForEach-Object { "$($_.code) $($_.message)" }) -join '; ' }
            throw "Cloudflare API $Method $Path failed (HTTP $status): $detail"
        }
        if (-not $All) { return $res.result }
        foreach ($r in @($res.result)) { $results.Add($r) }
        $info = $res.result_info
        if (-not $info -or -not $info.total_pages -or $page -ge $info.total_pages) { break }
        $page++
    }
    $results.ToArray()   # callers wrap the call in @() for a list that's always an array
}

# Permission groups by name, at account or zone scope. Cloudflare shows "Write" as "Edit" in
# places, so either is accepted.
$script:PermissionGroups = $null
function Get-PermissionGroupId([string]$Name, [ValidateSet('account', 'zone', 'user')][string]$Scope) {
    if (-not $script:PermissionGroups) {
        $script:PermissionGroups = Invoke-Cloudflare GET '/user/tokens/permission_groups' -Token (Get-BootstrapToken)
    }
    $scopeKey = @{ account = 'com.cloudflare.api.account'; zone = 'com.cloudflare.api.account.zone'; user = 'com.cloudflare.api.user' }[$Scope]
    $names = @($Name, ($Name -replace ' Write$', ' Edit'), ($Name -replace ' Edit$', ' Write')) | Select-Object -Unique
    $group = $script:PermissionGroups | Where-Object { $_.name -in $names -and $_.scopes -contains $scopeKey } | Select-Object -First 1
    if (-not $group) { throw "Cloudflare permission '$Name' ($Scope) not found. Cloudflare may have renamed it; please report this." }
    $group.id
}

# Creates a token with the given permissions on the account (and every zone in it).
# Returns @{ id; value }. Its secret is only ever held in memory.
function New-CloudflareToken {
    param([string]$Name, [string]$AccountId, [string[]]$AccountPermissions, [string[]]$ZonePermissions, [Nullable[DateTime]]$ExpiresOn)
    $account = "com.cloudflare.api.account.$AccountId"
    $policies = @()
    if ($AccountPermissions) {
        $policies += @{ effect = 'allow'; resources = @{ $account = '*' }
            permission_groups = @($AccountPermissions | ForEach-Object { @{ id = (Get-PermissionGroupId $_ account) } }) }
    }
    if ($ZonePermissions) {
        $policies += @{ effect = 'allow'; resources = @{ $account = @{ 'com.cloudflare.api.account.zone.*' = '*' } }
            permission_groups = @($ZonePermissions | ForEach-Object { @{ id = (Get-PermissionGroupId $_ zone) } }) }
    }
    $body = @{ name = $Name; policies = $policies }
    if ($ExpiresOn) { $body.expires_on = ([DateTime]$ExpiresOn).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ') }
    try { $t = Invoke-Cloudflare POST '/user/tokens' $body -Token (Get-BootstrapToken) }
    catch {
        if ("$_" -match 'HTTP 40[13]') { throw "The bootstrap token can't create tokens. Make it from the ""Create Additional Tokens"" template (it needs User > API Tokens > Edit). $_" }
        throw
    }
    @{ id = $t.id; value = $t.value }
}

function Remove-CloudflareToken([string]$Id) {
    $null = Invoke-Cloudflare DELETE "/user/tokens/$Id" -Token (Get-BootstrapToken) -AllowNotFound
}

# Starts a script's session: finds the account, then creates a one-hour token with the given
# permissions. Call Stop-SetupSession in a finally block to delete it.
function Start-SetupSession {
    param($Cfg, [string[]]$AccountPermissions, [string[]]$ZonePermissions)
    Install-WorkerPackages
    $acct = Get-CloudflareAccount $Cfg
    $null = Get-BootstrapToken
    $t = New-CloudflareToken -Name "Anonymail setup (temporary, $(Get-Date -Format 'yyyy-MM-dd HH:mm'))" -AccountId $acct.id `
        -AccountPermissions $AccountPermissions -ZonePermissions $ZonePermissions -ExpiresOn ([DateTime]::UtcNow.AddHours(1))
    $script:SetupToken = $t.value
    $script:SetupTokenId = $t.id
    $script:SetupTokenCreated = [DateTime]::UtcNow
    $acct
}

function Stop-SetupSession {
    if ($script:SetupTokenId) {
        try { Remove-CloudflareToken $script:SetupTokenId } catch { Write-Warn2 "Couldn't delete the temporary setup token (it expires within the hour anyway): $_" }
    }
    $script:SetupToken = $null; $script:SetupTokenId = $null; $script:SetupTokenCreated = $null
}

# The zone (site) a host name belongs to: the longest matching zone in the account.
function Get-ZoneForHost([string]$HostName, [string]$AccountId) {
    $labels = $HostName.Split('.')
    for ($i = 0; $i -lt $labels.Count - 1; $i++) {
        $candidate = $labels[$i..($labels.Count - 1)] -join '.'
        $zone = @(Invoke-Cloudflare GET "/zones?name=$([uri]::EscapeDataString($candidate))&account.id=$AccountId") | Select-Object -First 1
        if ($zone) { return $zone }
    }
    $null
}

function Get-AliasZone([string]$Domain, [string]$AccountId) {
    $zone = @(Invoke-Cloudflare GET "/zones?name=$([uri]::EscapeDataString($Domain))&account.id=$AccountId") | Select-Object -First 1
    if (-not $zone) {
        throw "'$Domain' isn't a zone in this Cloudflare account. Add it as a site (dashboard > Add a domain) and switch its name servers to Cloudflare. It must be an apex domain: Email Routing's catch-all rule doesn't work on subdomains."
    }
    $zone
}

# Permissions each step's temporary token gets.
$script:ReadPermissions = @{
    Account = @('Access: Apps and Policies Read', 'Access: Organizations, Identity Providers, and Groups Read', 'Workers Scripts Read', 'D1 Read', 'Email Routing Addresses Read')
    Zone    = @('Zone Read', 'Zone Settings Read', 'Email Routing Rules Read', 'DNS Read')
}
