#Requires -Version 7.0
<#
.SYNOPSIS
    Points an alias domain's Email Routing catch-all rule at the Anonymail Worker.

.DESCRIPTION
    Every address on the alias domain then reaches the Worker's email handler, which forwards
    live aliases and rejects everything else. Run it once per alias domain, after deploying the
    Worker. It's safe to re-run.

    Email Routing must already be enabled on the zone (Cloudflare dashboard > the domain >
    Email > Email Routing), which also adds its MX, SPF and DKIM records. Catch-all rules only
    work on an apex domain, so the alias domain must be a zone of its own.

    Needs an API token in $env:CLOUDFLARE_API_TOKEN with, for the alias zone:
      Zone > Zone > Read
      Zone > Email Routing Rules > Edit

.EXAMPLE
    $env:CLOUDFLARE_API_TOKEN = '<token>'
    ./Set-CatchAllWorker.ps1 -ZoneName contoso-mail.com

.EXAMPLE
    ./Set-CatchAllWorker.ps1 -ZoneName contoso-mail.com -WhatIf
#>
[CmdletBinding(SupportsShouldProcess)]
param(
    [Parameter(Mandatory)] [string] $ZoneName,
    [string] $WorkerName = 'anonymail'
)

$ErrorActionPreference = 'Stop'

$token = $env:CLOUDFLARE_API_TOKEN
if (-not $token) { throw 'Set $env:CLOUDFLARE_API_TOKEN to an API token with Zone Read and Email Routing Rules Edit on the alias zone.' }
$headers = @{ Authorization = "Bearer $token" }
$api = 'https://api.cloudflare.com/client/v4'

function Invoke-Cloudflare {
    param([string] $Method, [string] $Path, $Body)
    $params = @{ Method = $Method; Uri = "$api$Path"; Headers = $headers; ContentType = 'application/json' }
    if ($null -ne $Body) { $params.Body = $Body | ConvertTo-Json -Depth 10 }
    $res = Invoke-RestMethod @params -SkipHttpErrorCheck
    if (-not $res.success) {
        $detail = ($res.errors | ForEach-Object { "$($_.code) $($_.message)" }) -join '; '
        throw "Cloudflare API $Method $Path failed: $detail"
    }
    $res.result
}

$zone = @(Invoke-Cloudflare GET "/zones?name=$([uri]::EscapeDataString($ZoneName.ToLowerInvariant()))")
if ($zone.Count -ne 1) { throw "Zone '$ZoneName' not found, or the token can't see it. The alias domain must be its own zone (an apex domain)." }
$zoneId = $zone[0].id
Write-Host "Zone $ZoneName ($zoneId)"

$routing = Invoke-Cloudflare GET "/zones/$zoneId/email/routing"
if (-not $routing.enabled) {
    throw "Email Routing isn't enabled on $ZoneName. Enable it in the dashboard (the domain > Email > Email Routing), then re-run."
}
Write-Host "Email Routing is enabled (status: $($routing.status))."

$current = Invoke-Cloudflare GET "/zones/$zoneId/email/routing/rules/catch_all"
$currentAction = ($current.actions | ForEach-Object { "$($_.type) $($_.value -join ',')" }) -join '; '
Write-Host "Current catch-all: enabled=$($current.enabled), action=$currentAction"

$alreadySet = $current.enabled -and $current.actions.Count -eq 1 -and $current.actions[0].type -eq 'worker' -and $current.actions[0].value -contains $WorkerName
if ($alreadySet) {
    Write-Host "The catch-all already sends mail to the '$WorkerName' Worker. Nothing to do." -ForegroundColor Green
    return
}

$rule = @{
    name     = 'Anonymail: all aliases'
    enabled  = $true
    matchers = @(@{ type = 'all' })
    actions  = @(@{ type = 'worker'; value = @($WorkerName) })
}
if ($PSCmdlet.ShouldProcess($ZoneName, "Send every address to the '$WorkerName' Worker")) {
    $null = Invoke-Cloudflare PUT "/zones/$zoneId/email/routing/rules/catch_all" $rule
    Write-Host "Catch-all now sends mail for $ZoneName to the '$WorkerName' Worker." -ForegroundColor Green
}
