<p align="center"><img src="../Azure/web/public/favicon.svg" width="96" height="96" alt="Anonymail logo: an envelope wearing a mask"></p>

# Anonymail: Cloudflare edition

### Disposable email aliases on your own domain, forwarded to any inbox. No Microsoft 365 needed.

> **Status: scaffold, not ready for use.** The Worker (API, mail forwarding, expiry) and its
> database are written and unit-tested, but there's no web page yet and it hasn't been tested
> against real mail. See [Not built yet](docs/architecture.md#not-built-yet).

This edition gives people the same disposable aliases as the [Azure edition](../Azure/README.md),
but delivers mail with **Cloudflare Email Routing**. A Cloudflare Worker receives every message
for the alias domain, looks the alias up, and forwards it to the user's real inbox or rejects it.

- **Any inbox.** Gmail, Outlook.com, Fastmail, Exchange: anything that can receive a
  verification email.
- **Live straight away.** An alias works the moment it's created. Removal and expiry take effect
  immediately too.
- **See who's sending.** Each alias records how many messages it received, when, and from which
  domain, so you can spot a leak.
- **Likely $0 a month** on Cloudflare's free allowances for a small organisation (Workers, D1,
  Email Routing, and Access up to 50 users). That's an estimate, not a measurement.

**What you give up compared with the Azure edition:** automatic sorting into Outlook folders
(each alias gets a **tag** header your own mail rules can use instead), native Exchange delivery
and Exchange Online Protection, and delivery that keeps working when Anonymail is down. See the
[full comparison](docs/architecture.md#compared-with-the-azure-edition).

## What you need

- A Cloudflare account.
- A **dedicated apex domain for aliases** (for example `contoso-mail.com`) using Cloudflare DNS,
  with no other mail service on it. A subdomain won't work, because Email Routing's catch-all rule
  is only available on apex domains.
- A hostname for the Anonymail app (for example `anonymail.contoso.com`) on a zone in the same
  account.
- Node.js 20 or later, and PowerShell 7 for the setup script.

Limits to know about: Cloudflare allows **200 verified destination addresses per account**, so
this edition suits up to about 200 people, and it does no spam filtering of its own.

## Setting it up (manual for now)

1. **Enable Email Routing** on the alias domain in the Cloudflare dashboard (the domain > Email >
   Email Routing). This adds the MX, SPF and DKIM records.
2. **Create the database and configuration:**

   ```powershell
   cd Cloudflare/worker
   npm install
   Copy-Item wrangler.sample.jsonc wrangler.jsonc   # then fill in the <…> values
   npx wrangler d1 create anonymail                 # put the database_id into wrangler.jsonc
   npm run db:migrate
   ```

3. **Create an account API token** with *Email Routing Addresses: Edit*, and store it as a secret:

   ```powershell
   npx wrangler secret put CF_API_TOKEN
   ```

4. **Protect the app hostname with Cloudflare Access.** In Zero Trust, add a self-hosted
   application for the hostname, with a policy for the people allowed to use Anonymail. Copy the
   application's **audience (AUD) tag** and your team domain into `wrangler.jsonc`.
5. **Deploy:** `npm run deploy`
6. **Send the alias domain's mail to the Worker:**

   ```powershell
   $env:CLOUDFLARE_API_TOKEN = '<token with Zone Read and Email Routing Rules Edit>'
   ../scripts/Set-CatchAllWorker.ps1 -ZoneName contoso-mail.com
   ```

7. **Before real use, test with real mail**, including what a sender sees if the Worker fails,
   and delivery to each mail provider your users have. See
   [Deliverability](docs/architecture.md#deliverability).

## Local development

```powershell
cd Cloudflare/worker
npm install
npm test                                  # unit tests, including the SQL against a local SQLite copy of the schema
npm run typecheck
Copy-Item .dev.vars.sample .dev.vars      # DEV_USER_EMAIL skips Access on localhost
Copy-Item wrangler.sample.jsonc wrangler.jsonc
npm run db:migrate:local
npm run dev                               # http://localhost:8787/api/health
```

## Layout

| Path | Contents |
|---|---|
| `worker/src/index.ts` | Worker entry point: `fetch` (API), `email` (routing), `scheduled` (housekeeping) |
| `worker/src/routing.ts` | The `email` handler and the forward-or-reject decision |
| `worker/src/aliases.ts` | Creating, listing, editing and removing aliases, with quotas |
| `worker/src/destinations.ts` | Users' destination inboxes and Cloudflare's verification |
| `worker/src/auth.ts` | Cloudflare Access token verification |
| `worker/src/alias.ts` | Naming and expiry rules, shared in behaviour with the Azure edition |
| `worker/migrations/` | D1 schema |
| `scripts/Set-CatchAllWorker.ps1` | Points the alias domain's catch-all rule at the Worker |
| `docs/architecture.md` | The design |

## Licence

[MIT](../LICENSE).
