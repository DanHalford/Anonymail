#Requires -Version 7.0
<#
.SYNOPSIS  Checks the deployment end to end. Changes nothing.
.DESCRIPTION
    Automated checks: Email Routing and the catch-all on each alias domain, the Access application
    and its AUD tag, the database, the Worker and its API token, and that the app refuses people
    who haven't signed in. Then lists the checks that need a person and real mail.
#>
param([string]$ConfigPath)
. "$PSScriptRoot/_common.ps1"
$cfg = Get-DeployConfig $ConfigPath
$state = Get-DeployState
$failures = 0
function Check([string]$Name, [bool]$Pass, [string]$Detail = '') {
    if ($Pass) { Write-Ok "$Name $Detail" } else { Write-Host "  [FAIL] $Name $Detail" -ForegroundColor Red; $script:failures++ }
}

$acct = Start-SetupSession $cfg -AccountPermissions $ReadPermissions.Account -ZonePermissions $ReadPermissions.Zone
try {
    Write-Step 'Email Routing'
    foreach ($d in $cfg.AliasDomains) {
        $zone = Get-AliasZone $d $acct.id
        $routing = Invoke-Cloudflare GET "/zones/$($zone.id)/email/routing"
        Check "$d Email Routing enabled" ($routing.enabled -and $routing.status -eq 'ready') "(status: $($routing.status))"
        $c = Invoke-Cloudflare GET "/zones/$($zone.id)/email/routing/rules/catch_all"
        $toWorker = $c.enabled -and @($c.actions | Where-Object { $_.type -eq 'worker' -and @($_.value) -contains $WorkerName }).Count -gt 0
        Check "$d catch-all sends to the Worker" $toWorker
    }

    Write-Step 'Cloudflare Access'
    $base = "/accounts/$($acct.id)/access"
    $app = if ($state.accessAppId) { Invoke-Cloudflare GET "$base/apps/$($state.accessAppId)" -AllowNotFound }
    Check 'Access application exists' ([bool]$app) "($($cfg.AppHostname))"
    if ($app) {
        Check 'Application covers the app hostname' ("$($app.domain)".TrimEnd('/').ToLowerInvariant() -eq $cfg.AppHostname)
        Check 'Policy "Anonymail users" attached' (@($app.policies | Where-Object { $_.id -eq $state.accessPolicyId }).Count -gt 0)
        $wrangler = Get-Content (Join-Path $WorkerDir 'wrangler.jsonc') -Raw -ErrorAction SilentlyContinue
        $deployedAud = if ($wrangler -match '"ACCESS_AUD"\s*:\s*"([^"]*)"') { $Matches[1] }
        Check 'wrangler.jsonc has the application''s AUD tag' ($deployedAud -eq $app.aud)
    }
    $org = Invoke-Cloudflare GET "$base/organizations"
    Check 'Team domain matches' ($org.auth_domain -eq $state.accessTeamDomain) "($($org.auth_domain))"

    Write-Step 'Worker and database'
    $db = if ($state.databaseId) { Invoke-Cloudflare GET "/accounts/$($acct.id)/d1/database/$($state.databaseId)" -AllowNotFound }
    Check 'D1 database exists' ([bool]$db)
    if ($db) { Check 'Database has its tables' ($db.num_tables -ge 3) "($($db.num_tables) tables)" }
    $secrets = Invoke-Cloudflare GET "/accounts/$($acct.id)/workers/scripts/$WorkerName/secrets" -AllowNotFound
    Check 'Worker deployed' ($null -ne $secrets)
    Check 'CF_API_TOKEN secret set' (@($secrets | Where-Object name -eq 'CF_API_TOKEN').Count -gt 0)
    $token = if ($state.workerTokenId) { Invoke-Cloudflare GET "/user/tokens/$($state.workerTokenId)" -Token (Get-BootstrapToken) -AllowNotFound }
    Check 'Worker API token active' ($token -and $token.status -eq 'active')

    $addresses = @(Invoke-Cloudflare GET "/accounts/$($acct.id)/email/routing/addresses" -All)
    $verified = @($addresses | Where-Object verified).Count
    Check 'Destination addresses under the limit' ($addresses.Count -lt 200) "($($addresses.Count) of 200; $verified verified)"
    if ($addresses.Count -ge 180) { Write-Warn2 'Close to Cloudflare''s 200 destination addresses per account.' }
} finally { Stop-SetupSession }

Write-Step 'The app refuses people who aren''t signed in'
foreach ($path in '/', '/api/me') {
    $url = "https://$($cfg.AppHostname)$path"
    # With -MaximumRedirection 0, PowerShell reports the redirect itself as a (non-terminating)
    # error but still returns the response, so don't let that error stop the check.
    $r = $null
    try { $r = Invoke-WebRequest $url -MaximumRedirection 0 -SkipHttpErrorCheck -ErrorAction SilentlyContinue -ErrorVariable webError }
    catch { $webError = @($_) }   # no response at all: DNS, TLS or connection failure
    if (-not $r) { Check "$path reachable" $false "$($webError | Select-Object -First 1)"; continue }
    $location = "$($r.Headers.Location)"
    $blocked = $r.StatusCode -in 302, 401, 403 -and ($r.StatusCode -ne 302 -or $location -match 'cloudflareaccess\.com')
    $target = [uri]::new($location, [UriKind]::RelativeOrAbsolute)
    $detail = if ($target.IsAbsoluteUri) { "(HTTP $($r.StatusCode) to $($target.Host))" } else { "(HTTP $($r.StatusCode))" }
    Check "$path goes to the Access sign-in" $blocked $detail
}

Write-Step 'Checks that need you and real mail (docs/setup.md, step 7)'
@(
    "1. Open https://$($cfg.AppHostname), sign in, and check your address shows at the top right."
    '2. Choose your destination inbox and click the link in Cloudflare''s verification email.'
    '3. Create an alias and send it mail from another account: it arrives with an X-Anonymail-Alias header.'
    '4. Mail to an address that isn''t an alias bounces with 5.7.1. (5.1.1 means the catch-all isn''t set.)'
    '5. Remove the alias and send again: it bounces.'
    '6. Run `npx wrangler tail` in Cloudflare/worker while testing to see each message''s outcome.'
) | ForEach-Object { Write-Host "  $_" }

if ($failures) { Write-Host "`n$failures automated check(s) failed." -ForegroundColor Red; exit 1 }
Write-Host "`nAll automated checks passed. Delete the bootstrap token in the dashboard (My Profile > API Tokens) if you're done." -ForegroundColor Green
