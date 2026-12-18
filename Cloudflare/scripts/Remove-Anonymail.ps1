#Requires -Version 7.0
<#
.SYNOPSIS  Removes the Anonymail deployment from Cloudflare.
.DESCRIPTION
    In this order:
      1. Sets each alias domain's catch-all rule back to "drop" and disables it, so mail to the
         aliases bounces instead of reaching a deleted Worker. Unlike the Azure edition, no alias
         keeps working after removal.
      2. Deletes the Worker (and its custom domain for the app hostname).
      3. Deletes the D1 database with every alias and the audit log, unless -KeepDatabase.
      4. Deletes the Access application and the "Anonymail users" policy.
      5. Deletes the Worker's API token.
      6. With -DisableEmailRouting, turns Email Routing off and removes its DNS records.

    Destination addresses (people's verified inboxes) are left under Email Routing > Destination
    addresses; delete them there if you want. Asks before each step; -Confirm:$false doesn't.
.EXAMPLE   ./Remove-Anonymail.ps1 -WhatIf
.EXAMPLE   ./Remove-Anonymail.ps1 -KeepDatabase
#>
[CmdletBinding(SupportsShouldProcess, ConfirmImpact = 'High')]
param([string]$ConfigPath, [switch]$KeepDatabase, [switch]$DisableEmailRouting)
. "$PSScriptRoot/_common.ps1"
$cfg = Get-DeployConfig $ConfigPath
$state = Get-DeployState

$acct = Start-SetupSession $cfg -AccountPermissions 'Access: Apps and Policies Write', 'Workers Scripts Write', 'D1 Write' `
    -ZonePermissions 'Zone Read', 'Zone Settings Write', 'Email Routing Rules Write', 'Workers Routes Write'
try {
    Write-Step 'Catch-all rules'
    foreach ($d in $cfg.AliasDomains) {
        $zone = Get-AliasZone $d $acct.id
        if ($PSCmdlet.ShouldProcess($d, 'Stop sending mail to the Worker (catch-all: drop, disabled); aliases will bounce')) {
            $null = Invoke-Cloudflare PUT "/zones/$($zone.id)/email/routing/rules/catch_all" @{
                enabled = $false; matchers = @(@{ type = 'all' }); actions = @(@{ type = 'drop' })
            }
            Write-Ok "$d catch-all disabled"
        }
    }

    Write-Step "Worker '$WorkerName'"
    if ($PSCmdlet.ShouldProcess($WorkerName, 'Delete the Worker and its custom domain')) {
        try {
            foreach ($dom in @(Invoke-Cloudflare GET "/accounts/$($acct.id)/workers/domains?service=$WorkerName")) {
                $null = Invoke-Cloudflare DELETE "/accounts/$($acct.id)/workers/domains/$($dom.id)"
                Write-Ok "Removed custom domain $($dom.hostname)"
            }
        } catch { Write-Warn2 "Couldn't remove the custom domain; delete its DNS record by hand if it stays. $_" }
        $null = Invoke-Cloudflare DELETE "/accounts/$($acct.id)/workers/scripts/$($WorkerName)?force=true" -AllowNotFound
        Write-Ok 'Deleted'
    }

    if (-not $KeepDatabase -and $state.databaseId -and
        $PSCmdlet.ShouldProcess($DatabaseName, 'Delete the D1 database and ALL its aliases and audit log')) {
        Write-Step "D1 database '$DatabaseName'"
        $null = Invoke-Cloudflare DELETE "/accounts/$($acct.id)/d1/database/$($state.databaseId)" -AllowNotFound
        $state.Remove('databaseId')
        Write-Ok 'Deleted'
    }

    Write-Step 'Cloudflare Access'
    $base = "/accounts/$($acct.id)/access"
    if ($state.accessAppId -and $PSCmdlet.ShouldProcess($cfg.AppHostname, 'Delete the Access application')) {
        $null = Invoke-Cloudflare DELETE "$base/apps/$($state.accessAppId)" -AllowNotFound
        $state.Remove('accessAppId'); $state.Remove('accessAud')
        Write-Ok 'Application deleted'
    }
    if ($state.accessPolicyId -and $PSCmdlet.ShouldProcess('Anonymail users', 'Delete the Access policy')) {
        try {
            $null = Invoke-Cloudflare DELETE "$base/policies/$($state.accessPolicyId)" -AllowNotFound
            $state.Remove('accessPolicyId')
            Write-Ok 'Policy deleted'
        } catch { Write-Warn2 "Kept the policy: another application still uses it. $_" }
    }

    if ($state.workerTokenId -and $PSCmdlet.ShouldProcess('Anonymail Worker', 'Delete the Worker''s API token')) {
        Write-Step 'API token'
        Remove-CloudflareToken $state.workerTokenId
        $state.Remove('workerTokenId')
        Write-Ok 'Deleted'
    }

    if ($DisableEmailRouting) {
        Write-Step 'Email Routing'
        foreach ($d in $cfg.AliasDomains) {
            $zone = Get-AliasZone $d $acct.id
            if ($PSCmdlet.ShouldProcess($d, 'Turn off Email Routing and remove its MX, SPF and DKIM records')) {
                $null = Invoke-Cloudflare DELETE "/zones/$($zone.id)/email/routing/dns"
                Write-Ok "$d disabled"
            }
        }
    }
} finally {
    Save-DeployState $state
    Stop-SetupSession
}
Write-Host "`nRemoval complete. Delete the bootstrap token in the dashboard (My Profile > API Tokens) too." -ForegroundColor Green
