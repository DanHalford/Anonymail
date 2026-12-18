#Requires -Version 7.0
<#
.SYNOPSIS  Turns on Cloudflare Email Routing for each alias domain. Idempotent.
.DESCRIPTION
    Cloudflare adds its MX, SPF and DKIM records to each alias domain. Mail to the aliases still
    bounces until step 4 points the catch-all rule at the Worker.

    A domain that already has other MX records can't be enabled: delete them first (the alias
    domain must not be used for any other mail service).
.EXAMPLE   ./1-Enable-EmailRouting.ps1 -WhatIf
#>
[CmdletBinding(SupportsShouldProcess)]
param([string]$ConfigPath)
. "$PSScriptRoot/_common.ps1"
$cfg = Get-DeployConfig $ConfigPath

$acct = Start-SetupSession $cfg -ZonePermissions 'Zone Read', 'Zone Settings Write', 'DNS Read'
try {
    foreach ($d in $cfg.AliasDomains) {
        Write-Step "Email Routing on $d"
        $zone = Get-AliasZone $d $acct.id
        $routing = Invoke-Cloudflare GET "/zones/$($zone.id)/email/routing"
        if ($routing.enabled -and $routing.status -eq 'ready') { Write-Ok 'Already enabled'; continue }

        $mx = @(Invoke-Cloudflare GET "/zones/$($zone.id)/dns_records?type=MX") | Where-Object { $_.content -notmatch '\.mx\.cloudflare\.net$' }
        if ($mx) {
            throw "$d has MX records for another mail service: $(($mx | ForEach-Object content) -join ', '). Delete them (dashboard > $d > DNS > Records) if this domain is only for aliases, then re-run."
        }
        if ($PSCmdlet.ShouldProcess($d, 'Enable Email Routing and add its MX, SPF and DKIM records')) {
            $routing = Invoke-Cloudflare POST "/zones/$($zone.id)/email/routing/dns" @{ name = $d }
            Start-Sleep -Seconds 3
            $routing = Invoke-Cloudflare GET "/zones/$($zone.id)/email/routing"
            if ($routing.enabled -and $routing.status -eq 'ready') { Write-Ok 'Enabled' }
            else {
                Write-Warn2 "Enabled, but its status is '$($routing.status)'. Open $d > Email > Email Routing in the dashboard; it shows which DNS records need fixing."
            }
        }
    }
} finally { Stop-SetupSession }
Write-Host "`nNext: ./scripts/2-Configure-Access.ps1" -ForegroundColor Green
