#Requires -Version 7.0
<#
.SYNOPSIS  Creates the database, writes wrangler.jsonc, deploys the Worker and gives it its API token.
.DESCRIPTION
    * Creates the D1 database "anonymail" if it doesn't exist.
    * Writes ../worker/wrangler.jsonc from wrangler.sample.jsonc, deploy.config.psd1 and what
      step 2 recorded. The config file is the place to change settings: edit it and re-run this
      script. A wrangler.jsonc that differs is kept as wrangler.jsonc.bak first.
    * Applies database migrations, builds the web page and deploys the Worker. The first deploy
      also creates the DNS record for the app hostname.
    * Creates the Worker's API token ("Anonymail Worker": Email Routing Addresses Edit on this
      account, nothing else) and stores it as the Worker's CF_API_TOKEN secret. Re-runs keep the
      token unless it's gone; -RotateWorkerToken replaces it.

    Re-run it to ship a code update or a settings change. It deploys the working copy as it is.
.EXAMPLE   ./3-Deploy-Worker.ps1
.EXAMPLE   ./3-Deploy-Worker.ps1 -RotateWorkerToken
#>
param([string]$ConfigPath, [switch]$RotateWorkerToken)
. "$PSScriptRoot/_common.ps1"
$cfg = Get-DeployConfig $ConfigPath
$state = Get-DeployState
if (-not $state.accessAud) { throw 'Run 2-Configure-Access.ps1 first: it records the Access AUD tag this step needs.' }

$acct = Start-SetupSession $cfg -AccountPermissions 'D1 Write', 'Workers Scripts Read'
try {
    if ($state.accountId -and $state.accountId -ne $acct.id) { throw "Step 2 ran against account $($state.accountId), but Wrangler is signed in to $($acct.id)." }

    Write-Step "D1 database '$DatabaseName'"
    $db = @(Invoke-Cloudflare GET "/accounts/$($acct.id)/d1/database?name=$DatabaseName") | Where-Object name -eq $DatabaseName | Select-Object -First 1
    if ($db) { Write-Ok "Found $($db.uuid)" }
    else {
        $db = Invoke-Cloudflare POST "/accounts/$($acct.id)/d1/database" @{ name = $DatabaseName }
        Write-Ok "Created $($db.uuid)"
    }
    $state.databaseId = $db.uuid
    Save-DeployState $state

    Write-Step 'wrangler.jsonc'
    $l = $cfg.Limits
    $vars = [ordered]@{
        ALIAS_DOMAINS                  = $cfg.AliasDomains -join ','
        ACCESS_TEAM_DOMAIN             = $state.accessTeamDomain
        ACCESS_AUD                     = $state.accessAud
        CF_ACCOUNT_ID                  = $acct.id
        ALLOWED_USER_EMAIL_DOMAINS     = $cfg.AllowedUserEmailDomains -join ','
        ALLOWED_DESTINATION_DOMAINS    = $cfg.AllowedDestinationDomains -join ','
        CREATION_ENABLED               = ([bool]$l.CreationEnabled).ToString().ToLowerInvariant()
        ALLOW_CUSTOM_LOCAL_PART        = ([bool]$l.AllowCustomLocalPart).ToString().ToLowerInvariant()
        MAX_ACTIVE_ALIASES_PER_USER    = "$($l.MaxActiveAliasesPerUser)"
        MAX_CREATIONS_PER_USER_PER_DAY = "$($l.MaxCreationsPerUserPerDay)"
        MAX_CREATIONS_PER_MONTH        = "$($l.MaxCreationsPerMonth)"
        MAX_ALIAS_LIFETIME_DAYS        = "$($l.MaxAliasLifetimeDays)"
        AUDIT_RETENTION_DAYS           = "$($l.AuditRetentionDays)"
    }
    $text = Get-Content (Join-Path $WorkerDir 'wrangler.sample.jsonc') -Raw
    $text = $text.Replace('"<anonymail.example.com>"', (ConvertTo-Json $cfg.AppHostname))
    $text = $text.Replace('"<id from: wrangler d1 create anonymail>"', (ConvertTo-Json $db.uuid))
    foreach ($k in $vars.Keys) {
        $pattern = '("' + $k + '"\s*:\s*)"[^"]*"'
        if ($text -notmatch $pattern) { throw "wrangler.sample.jsonc has no setting $k." }
        $value = ConvertTo-Json "$($vars[$k])"
        $text = [regex]::Replace($text, $pattern, { param($m) $m.Groups[1].Value + $value })
    }
    if ($text -match '"<[^"]*>"') { throw "wrangler.sample.jsonc still has a placeholder after filling in: $($Matches[0])" }
    $target = Join-Path $WorkerDir 'wrangler.jsonc'
    if ((Test-Path $target) -and (Get-Content $target -Raw) -ne $text) {
        Copy-Item $target "$target.bak" -Force
        Write-Warn2 'Your previous wrangler.jsonc differs; it is saved as wrangler.jsonc.bak. Put lasting changes in deploy.config.psd1.'
    }
    Set-Content -Path $target -Value $text -Encoding utf8 -NoNewline
    Write-Ok "Written for $($cfg.AppHostname)"

    Write-Step 'Database migrations'
    Invoke-Wrangler -Arguments 'd1', 'migrations', 'apply', $DatabaseName, '--remote' -NonInteractive -AccountId $acct.id

    Write-Step 'Build and deploy'
    Push-Location $WorkerDir
    try { npm run build:web; if ($LASTEXITCODE) { throw 'Building the web page failed.' } } finally { Pop-Location }
    Invoke-Wrangler -Arguments 'deploy' -AccountId $acct.id
    Write-Ok "Deployed to https://$($cfg.AppHostname)"

    Write-Step "The Worker's API token (CF_API_TOKEN)"
    $secrets = @(Invoke-Cloudflare GET "/accounts/$($acct.id)/workers/scripts/$WorkerName/secrets") | ForEach-Object name
    $existing = if ($state.workerTokenId) { Invoke-Cloudflare GET "/user/tokens/$($state.workerTokenId)" -Token (Get-BootstrapToken) -AllowNotFound }
    if ($existing -and $existing.status -eq 'active' -and $secrets -contains 'CF_API_TOKEN' -and -not $RotateWorkerToken) {
        Write-Ok "In place (token '$($existing.name)')"
    } else {
        $new = New-CloudflareToken -Name 'Anonymail Worker' -AccountId $acct.id -AccountPermissions 'Email Routing Addresses Write'
        Invoke-Wrangler -Arguments 'secret', 'bulk' -InputText (@{ CF_API_TOKEN = $new.value } | ConvertTo-Json -Compress) -AccountId $acct.id
        $new.value = $null
        if ($state.workerTokenId -and $state.workerTokenId -ne $new.id) { Remove-CloudflareToken $state.workerTokenId; Write-Ok 'Deleted the previous Worker token' }
        $state.workerTokenId = $new.id
        Save-DeployState $state
        Write-Ok "Created token 'Anonymail Worker' and stored it as the CF_API_TOKEN secret"
        if (-not $existing -and $secrets -contains 'CF_API_TOKEN') {
            # Name the tokens, so the right one gets deleted: deleting the bootstrap token by mistake
            # stops the scripts working.
            $bootstrapId = $script:BootstrapTokenId
            $all = @(Invoke-Cloudflare GET '/user/tokens' -Token (Get-BootstrapToken) -All)
            $bootstrapName = ($all | Where-Object id -eq $bootstrapId | Select-Object -First 1).name
            $old = @($all | Where-Object {
                    $_.id -notin $bootstrapId, $new.id -and $_.name -notlike 'Anonymail setup (temporary*' -and
                    @($_.policies.permission_groups.name) -match '^Email Routing Addresses'
                })
            Write-Warn2 'This replaced the CF_API_TOKEN you set by hand. In the dashboard (My Profile > API Tokens):'
            if ($old) {
                foreach ($t in $old) { Write-Host "         delete '$($t.name)' (created $("$($t.issued_on)".Split('T')[0])) if nothing else uses it" -ForegroundColor Yellow }
            } else {
                Write-Host '         delete the token you made for the Worker by hand, if nothing else uses it' -ForegroundColor Yellow
            }
            Write-Host "         keep 'Anonymail Worker': the Worker uses it now" -ForegroundColor Yellow
            Write-Host "         keep '$bootstrapName' until setup is finished: it's the bootstrap token the scripts use" -ForegroundColor Yellow
        }
    }
} finally { Stop-SetupSession }

Write-Host @"

Deployed. Open https://$($cfg.AppHostname), sign in, choose where your mail goes, and click the
link in Cloudflare's verification email. Then run: ./scripts/4-Set-CatchAll.ps1
"@ -ForegroundColor Green
