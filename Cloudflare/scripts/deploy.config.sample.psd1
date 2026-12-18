# Copy to deploy.config.psd1 (git-ignored) and fill in. All setup scripts read this file, and
# 3-Deploy-Worker.ps1 writes ../worker/wrangler.jsonc from it.
@{
    # --- Domains ---
    # Apex domains for aliases. Each must be a zone (site) of its own in your Cloudflare account,
    # using Cloudflare DNS, with no other mail service on it: Email Routing replaces its MX records.
    AliasDomains              = @('contoso-mail.com')

    # Where people open Anonymail. Any hostname on a zone in the same Cloudflare account, including
    # a subdomain of the alias domain.
    AppHostname               = 'anonymail.contoso-mail.com'

    # --- Who may sign in (Cloudflare Access policy) ---
    # People may sign in if their address is listed here OR ends in one of the domains. At least
    # one entry is needed. Edit these and re-run 2-Configure-Access.ps1 to let more people in.
    AccessAllowedEmails       = @('you@contoso.com')
    AccessAllowedEmailDomains = @()                    # e.g. @('contoso.com') for a whole organisation
    AccessSessionDuration     = '24h'

    # --- Anonymail settings (see ../docs/architecture.md#settings) ---
    # Only people signing in with an address on these domains may use Anonymail. Empty = anyone
    # the Access policy lets in.
    AllowedUserEmailDomains   = @()
    # By default people can only forward to the address they signed in with. List domains here
    # to also allow other addresses on them.
    AllowedDestinationDomains = @()

    Limits = @{
        CreationEnabled           = $true              # $false pauses new aliases; delivery, removal and expiry continue
        AllowCustomLocalPart      = $false             # allow names that aren't generated suggestions
        MaxActiveAliasesPerUser   = 100
        MaxCreationsPerUserPerDay = 20
        MaxCreationsPerMonth      = 1000               # whole organisation
        MaxAliasLifetimeDays      = 0                  # 0 = people may choose "never expires"
        AuditRetentionDays        = 365
    }
}
