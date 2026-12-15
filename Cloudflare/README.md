<p align="center"><img src="../Azure/web/public/favicon.svg" width="96" height="96" alt="Anonymail logo: an envelope wearing a mask"></p>

# Anonymail: Cloudflare edition

### Disposable email aliases on your own domain, forwarded to any inbox. No Microsoft 365 needed.

> **Status: early, tested on a real Cloudflare account.** The edition has been deployed and
> tested end to end: signing in through Access, verifying a destination, creating aliases,
> forwarding real mail to a Microsoft 365 mailbox, and rejecting unknown, removed and expired aliases. Setup is still manual, and some things
> still need testing before wider use. See [Not built yet](docs/architecture.md#not-built-yet).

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
   Copy-Item wrangler.sample.jsonc wrangler.jsonc   # then fill in every <…> value
   npx wrangler d1 create anonymail                 # put the database_id into wrangler.jsonc
   npm run db:migrate
   ```

3. **Create an API token for the Worker** and store it as a secret. It needs the **Account**
   permission *Email Routing Addresses: Edit* on the account that owns the alias domain. This is
   an API token, not the Global API Key, and it isn't the Zone permission *Email Routing Rules*.

   ```powershell
   npx wrangler secret put CF_API_TOKEN
   ```

4. **Protect the app hostname with Cloudflare Access.** In Zero Trust, add a self-hosted
   application for the hostname, with a policy for the people allowed to use Anonymail. Put your
   team domain (for example `yourteam.cloudflareaccess.com`) in `ACCESS_TEAM_DOMAIN`. You'll also
   need the application's **audience (AUD) tag** for `ACCESS_AUD`. The dashboard doesn't always
   show it, so the next step gets it from your sign-in instead.
5. **Deploy:** `npm run deploy`. This builds the web page (`../web`) and deploys it with the
   Worker. It works with a placeholder `ACCESS_AUD`: the page will load but say
   `unexpected "aud" claim value`. If so, open the browser console (F12) on the page and run the
   line below, which prints the AUD tag from your Access sign-in cookie. Put it in `ACCESS_AUD`
   and deploy again.

   ```js
   JSON.parse(atob(document.cookie.match(/CF_Authorization=([^;]+)/)[1].split('.')[1].replace(/-/g,'+').replace(/_/g,'/'))).aud
   ```

6. **Send the alias domain's mail to the Worker.** This sets the domain's catch-all rule to the
   Worker. Without it, Cloudflare bounces every alias itself. Aliases don't appear as routing rules:
   the catch-all sends all mail to the Worker, and the Worker looks the alias up.

   ```powershell
   $env:CLOUDFLARE_API_TOKEN = Read-Host 'Token with Zone Read and Email Routing Rules Edit' -MaskInput
   ../scripts/Set-CatchAllWorker.ps1 -ZoneName contoso-mail.com
   ```

   Any routing rules you already have for particular addresses keep working: Cloudflare only uses
   the catch-all for addresses with no rule of their own.
7. **Test with real mail**, including delivery to each mail provider your users have. See
   [Deliverability](docs/architecture.md#deliverability). `npx wrangler tail` shows the Worker's
   log while you test.

### Troubleshooting

| What you see | Cause |
|---|---|
| "Your sign-in has expired" on every reload, with `unexpected "aud" claim value` | `ACCESS_AUD` is wrong or still a placeholder (step 5) |
| The same, with `unexpected "iss" claim value` | `ACCESS_TEAM_DOMAIN` isn't your Zero Trust team domain |
| "Cloudflare could not set up that destination", and `10000 Authentication error` in `wrangler tail` | `CF_API_TOKEN` lacks *Email Routing Addresses: Edit*, is for another account, or is the Global API Key. Check `CF_ACCOUNT_ID` too (step 3) |
| Mail to an alias bounces with **5.1.1** "Address does not exist" | Cloudflare bounced it: the catch-all isn't sending to the Worker (step 6) |
| Mail bounces with **5.7.1** "Address does not exist" | The Worker rejected it: the alias is unknown, removed or expired. This is the intended behaviour |

## Local development

```powershell
cd Cloudflare/worker
npm install
npm test                                  # unit tests, including the SQL against a local SQLite copy of the schema
npm run typecheck
Copy-Item .dev.vars.sample .dev.vars      # DEV_USER_EMAIL skips Access on localhost
Copy-Item wrangler.sample.jsonc wrangler.jsonc   # wrangler needs a real-looking route; any hostname will do locally
npm run db:migrate:local
npm run dev                               # builds the page, then serves page and API on http://localhost:8787
```

There's no Cloudflare API token locally, so choosing a destination on the page fails with
"missing its Cloudflare API token". To try the rest of the page, add a verified destination for
the dev user by hand:

```powershell
npx wrangler d1 execute anonymail --local --command "INSERT INTO destinations VALUES ('dev:you@example.com', 'you@example.com', 'you@example.com', 'local', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')"
```

Use the `DEV_USER_EMAIL` from `.dev.vars` in place of `you@example.com`. Insert `NULL` as the
fifth value instead to see the "check your inbox" screen.

To work on the page with hot reload, run `npm run dev` here and `npm run dev` in `../web`, which
serves the page on http://localhost:5173 and passes `/api` through to the Worker.

## Layout

| Path | Contents |
|---|---|
| `web/` | The web page (Vite, TypeScript, no framework), served by the Worker as static assets |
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
