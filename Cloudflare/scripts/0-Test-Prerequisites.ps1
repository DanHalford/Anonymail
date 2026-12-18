#Requires -Version 7.0
<#
.SYNOPSIS  Checks tools, sign-in, the bootstrap token, domains and Zero Trust before setup.
.DESCRIPTION
    Changes nothing in Cloudflare. It installs the Worker's npm packages if they're missing, and
    creates and deletes a temporary read-only token to prove the bootstrap token works.
#>
param([string]$ConfigPath)
. "$PSScriptRoot/_common.ps1"
$cfg = Get-DeployConfig $ConfigPath
$problems = 0
function Fail([string]$Text) { Write-Host "  [FAIL] $Text" -ForegroundColor Red; $script:problems++ }

Write-Step 'Tools'
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { throw 'Node.js 20 or later is required: https://nodejs.org' }
$nodeVersion = [version]((node --version).TrimStart('v'))
if ($nodeVersion.Major -lt 20) { throw "Node.js 20 or later is required; this is $nodeVersion." }
Write-Ok "Node.js $nodeVersion"
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { throw 'npm is required (it comes with Node.js).' }
Write-Ok 'npm'
Write-Ok "PowerShell $($PSVersionTable.PSVersion)"

Write-Step 'Configuration'
if (@($cfg.AccessAllowedEmails).Count + @($cfg.AccessAllowedEmailDomains).Count -eq 0) {
    Fail 'AccessAllowedEmails and AccessAllowedEmailDomains are both empty, so nobody could sign in.'
} else { Write-Ok "Sign-in allowed for: $((@($cfg.AccessAllowedEmails) + @($cfg.AccessAllowedEmailDomains | ForEach-Object { "*@$_" })) -join ', ')" }
Write-Ok "Alias domains: $($cfg.AliasDomains -join ', ')"
Write-Ok "App hostname: $($cfg.AppHostname)"

Write-Step 'Wrangler sign-in and the bootstrap token'
$acct = Start-SetupSession $cfg -AccountPermissions $ReadPermissions.Account -ZonePermissions $ReadPermissions.Zone
try {
    Write-Ok "Wrangler is signed in to account $($acct.name) ($($acct.id))"
    Write-Ok 'The bootstrap token can create tokens'

    Write-Step 'Alias domains'
    foreach ($d in $cfg.AliasDomains) {
        try { $zone = Get-AliasZone $d $acct.id } catch { Fail "$_"; continue }
        if ($zone.status -ne 'active') {
            Fail "$d is in the account but its status is '$($zone.status)': point its name servers at Cloudflare and wait for it to become active."
            continue
        }
        $routing = Invoke-Cloudflare GET "/zones/$($zone.id)/email/routing"
        $state = if ($routing.enabled) { "Email Routing already enabled ($($routing.status))" } else { 'Email Routing not enabled yet: step 1 enables it' }
        Write-Ok "$d is an active zone. $state"
        $mx = @(Invoke-Cloudflare GET "/zones/$($zone.id)/dns_records?type=MX" -AllowNotFound) | Where-Object { $_.content -notmatch '\.mx\.cloudflare\.net$' }
        if ($mx) { Write-Warn2 "$d has other MX records ($(($mx | ForEach-Object content) -join ', ')). Step 1 can't replace them: delete them first if this domain is only for aliases." }
    }

    Write-Step 'App hostname'
    $appZone = Get-ZoneForHost $cfg.AppHostname $acct.id
    if (-not $appZone) { Fail "No zone in this account contains $($cfg.AppHostname). Use a hostname on one of your Cloudflare sites." }
    else { Write-Ok "$($cfg.AppHostname) is on zone $($appZone.name)" }

    Write-Step 'Cloudflare Zero Trust'
    try {
        $org = Invoke-Cloudflare GET "/accounts/$($acct.id)/access/organizations"
        if (-not $org.auth_domain) { throw 'no team domain' }
        Write-Ok "Team domain: $($org.auth_domain)"
    } catch {
        Fail "Zero Trust isn't set up on this account yet. In the dashboard, open Zero Trust, choose a team name and the Free plan (it may ask for a payment card), then re-run this check. ($_)"
    }
} finally { Stop-SetupSession }

if ($problems) { Write-Host "`n$problems problem(s) to fix before setup." -ForegroundColor Red; exit 1 }
Write-Host "`nReady. Next: ./scripts/1-Enable-EmailRouting.ps1" -ForegroundColor Green
