#Requires -Version 7.0
<#
.SYNOPSIS  Points each alias domain's Email Routing catch-all rule at the Anonymail Worker. Idempotent.
.DESCRIPTION
    Every address on the alias domain then reaches the Worker, which forwards live aliases and
    rejects everything else. Until this runs, every alias bounces. Rules you already have for
    particular addresses keep working: Cloudflare only uses the catch-all for addresses without
    a rule of their own.
.EXAMPLE   ./4-Set-CatchAll.ps1 -WhatIf
#>
[CmdletBinding(SupportsShouldProcess)]
param([string]$ConfigPath)
. "$PSScriptRoot/_common.ps1"
$cfg = Get-DeployConfig $ConfigPath

$acct = Start-SetupSession $cfg -AccountPermissions 'Workers Scripts Read' -ZonePermissions 'Zone Read', 'Zone Settings Read', 'Email Routing Rules Write'
try {
    $worker = Invoke-Cloudflare GET "/accounts/$($acct.id)/workers/scripts/$WorkerName/settings" -AllowNotFound
    if (-not $worker) { throw "The '$WorkerName' Worker isn't deployed yet. Run 3-Deploy-Worker.ps1 first." }

    foreach ($d in $cfg.AliasDomains) {
        Write-Step "Catch-all on $d"
        $zone = Get-AliasZone $d $acct.id
        $routing = Invoke-Cloudflare GET "/zones/$($zone.id)/email/routing"
        if (-not $routing.enabled) { throw "Email Routing isn't enabled on $d. Run 1-Enable-EmailRouting.ps1 first." }

        $current = Invoke-Cloudflare GET "/zones/$($zone.id)/email/routing/rules/catch_all"
        $actions = @($current.actions)
        $alreadySet = $current.enabled -and $actions.Count -eq 1 -and $actions[0].type -eq 'worker' -and @($actions[0].value) -contains $WorkerName
        if ($alreadySet) { Write-Ok "Already sends mail to the '$WorkerName' Worker"; continue }
        Write-Host "  Currently: enabled=$($current.enabled), $(($actions | ForEach-Object { "$($_.type) $(@($_.value) -join ',')" }) -join '; ')"

        if ($PSCmdlet.ShouldProcess($d, "Send every address without its own rule to the '$WorkerName' Worker")) {
            $null = Invoke-Cloudflare PUT "/zones/$($zone.id)/email/routing/rules/catch_all" @{
                name     = 'Anonymail: all aliases'
                enabled  = $true
                matchers = @(@{ type = 'all' })
                actions  = @(@{ type = 'worker'; value = @($WorkerName) })
            }
            Write-Ok "Now sends mail to the '$WorkerName' Worker"
        }
    }
} finally { Stop-SetupSession }
Write-Host "`nNext: ./scripts/5-Test-Deployment.ps1, then send some real mail (docs/setup.md, step 7)." -ForegroundColor Green
