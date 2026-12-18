#Requires -Version 7.0
<#
.SYNOPSIS  Puts Cloudflare Access in front of the app hostname. Idempotent.
.DESCRIPTION
    * Adds the One-time PIN sign-in method if the account doesn't have it (people type their
      email address and get a code). Other methods you've set up, such as Google or Microsoft
      Entra ID, keep working.
    * Creates or updates the reusable policy "Anonymail users" from AccessAllowedEmails and
      AccessAllowedEmailDomains in the config. Re-run after editing them to let more people in.
    * Creates the self-hosted Access application for AppHostname, or adopts one you made in the
      dashboard. An adopted application keeps its own policies; "Anonymail users" is added.
    * Records the team domain and the application's AUD tag for step 3.

    Zero Trust itself must be set up first (dashboard > Zero Trust: choose a team name and the
    Free plan). 0-Test-Prerequisites.ps1 checks this.
.EXAMPLE   ./2-Configure-Access.ps1
.EXAMPLE   ./2-Configure-Access.ps1 -SkipOneTimePin    # you've set up another sign-in method
#>
[CmdletBinding(SupportsShouldProcess)]
param([string]$ConfigPath, [switch]$SkipOneTimePin)
. "$PSScriptRoot/_common.ps1"
$cfg = Get-DeployConfig $ConfigPath
$state = Get-DeployState

$include = @(@($cfg.AccessAllowedEmails | ForEach-Object { @{ email = @{ email = $_ } } }) +
    @($cfg.AccessAllowedEmailDomains | ForEach-Object { @{ email_domain = @{ domain = $_ } } }))
if ($include.Count -eq 0) { throw 'Set AccessAllowedEmails or AccessAllowedEmailDomains in the config: otherwise nobody could sign in.' }

$acct = Start-SetupSession $cfg -AccountPermissions 'Access: Apps and Policies Write', 'Access: Organizations, Identity Providers, and Groups Write'
try {
    $base = "/accounts/$($acct.id)/access"

    Write-Step 'Zero Trust organisation'
    try { $org = Invoke-Cloudflare GET "$base/organizations" } catch { $org = $null }
    if (-not $org -or -not $org.auth_domain) {
        throw 'Zero Trust isn''t set up on this account. In the dashboard, open Zero Trust, choose a team name and the Free plan, then re-run.'
    }
    Write-Ok "Team domain: $($org.auth_domain)"

    Write-Step 'Sign-in methods'
    $idps = @(Invoke-Cloudflare GET "$base/identity_providers")
    if ($idps | Where-Object type -eq 'onetimepin') { Write-Ok 'One-time PIN is set up' }
    elseif ($SkipOneTimePin) {
        if ($idps.Count -eq 0) { throw 'There are no sign-in methods. Leave out -SkipOneTimePin, or add one under Zero Trust > Settings > Authentication.' }
        Write-Ok "Using: $(($idps | ForEach-Object name) -join ', ')"
    } elseif ($PSCmdlet.ShouldProcess('Zero Trust', 'Add the One-time PIN sign-in method')) {
        $null = Invoke-Cloudflare POST "$base/identity_providers" @{ name = 'One-time PIN'; type = 'onetimepin'; config = @{} }
        Write-Ok 'Added One-time PIN'
    }

    Write-Step 'Policy "Anonymail users"'
    $policies = @(Invoke-Cloudflare GET "$base/policies" -All)
    $policy = $policies | Where-Object { $_.id -eq $state.accessPolicyId } | Select-Object -First 1
    if (-not $policy) { $policy = $policies | Where-Object { $_.name -eq 'Anonymail users' } | Select-Object -First 1 }
    $policyBody = @{ name = 'Anonymail users'; decision = 'allow'; include = $include; session_duration = $cfg.AccessSessionDuration }
    if ($policy) {
        if ($PSCmdlet.ShouldProcess('Anonymail users', 'Update the Access policy from the config')) {
            $policy = Invoke-Cloudflare PUT "$base/policies/$($policy.id)" $policyBody
            Write-Ok 'Updated'
        }
    } elseif ($PSCmdlet.ShouldProcess('Anonymail users', 'Create the Access policy')) {
        $policy = Invoke-Cloudflare POST "$base/policies" $policyBody
        Write-Ok 'Created'
    }
    Write-Ok "Allows: $((@($cfg.AccessAllowedEmails) + @($cfg.AccessAllowedEmailDomains | ForEach-Object { "*@$_" })) -join ', ')"

    Write-Step "Access application for $($cfg.AppHostname)"
    $apps = @(Invoke-Cloudflare GET "$base/apps" -All)
    $app = $apps | Where-Object { $_.id -eq $state.accessAppId } | Select-Object -First 1
    if (-not $app) { $app = $apps | Where-Object { $_.type -eq 'self_hosted' -and "$($_.domain)".TrimEnd('/').ToLowerInvariant() -eq $cfg.AppHostname } | Select-Object -First 1 }
    if (-not $policy) { Write-Warn2 'No policy (-WhatIf): skipping the application.' }
    elseif (-not $app) {
        if ($PSCmdlet.ShouldProcess($cfg.AppHostname, 'Create the Access application')) {
            $app = Invoke-Cloudflare POST "$base/apps" @{
                name = 'Anonymail'; type = 'self_hosted'; domain = $cfg.AppHostname
                session_duration = $cfg.AccessSessionDuration
                policies = @(@{ id = $policy.id; precedence = 1 })
            }
            Write-Ok "Created application '$($app.name)'"
        }
    } else {
        $attached = @($app.policies | Where-Object { $_ })
        if ($attached | Where-Object { $_.id -eq $policy.id }) { Write-Ok "Found application '$($app.name)'; the policy is attached" }
        elseif ($PSCmdlet.ShouldProcess($app.name, 'Attach the "Anonymail users" policy')) {
            # PUT replaces the application, so send it back as it is with the policy added.
            $body = @{}
            foreach ($p in $app.PSObject.Properties) { if ($p.Name -notin 'id', 'uid', 'aud', 'created_at', 'updated_at', 'policies') { $body[$p.Name] = $p.Value } }
            $prec = 1
            $body.policies = @(@($attached | Sort-Object precedence | ForEach-Object { @{ id = $_.id; precedence = $prec++ } }) + @{ id = $policy.id; precedence = $prec })
            $app = Invoke-Cloudflare PUT "$base/apps/$($app.id)" $body
            Write-Ok "Found application '$($app.name)' and attached the policy (its other policies are unchanged)"
        }
    }

    if ($app -and $policy) {
        $state.accountId = $acct.id
        $state.accessTeamDomain = $org.auth_domain
        $state.accessAppId = $app.id
        $state.accessAud = $app.aud
        $state.accessPolicyId = $policy.id
        Save-DeployState $state
        Write-Ok "AUD tag: $($app.aud)"
    }
} finally { Stop-SetupSession }
Write-Host "`nNext: ./scripts/3-Deploy-Worker.ps1" -ForegroundColor Green
