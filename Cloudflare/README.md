<p align="center"><img src="../Azure/web/public/favicon.svg" width="96" height="96" alt="Anonymail logo: an envelope wearing a mask"></p>

# Anonymail: Cloudflare edition

### Disposable email aliases on your own domain, forwarded to any inbox. No Microsoft 365 needed.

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

## Setting it up

**Follow the [step-by-step setup guide](docs/setup.md).** It covers every click and command, how
to check each step worked, and a troubleshooting table. In outline:

1. Turn on **Email Routing** for the alias domain.
2. Create the **D1 database**.
3. Put **Cloudflare Access** in front of the app hostname, and note its team domain and AUD tag.
4. Fill in `wrangler.jsonc`, create the tables and **deploy**.
5. Give the Worker an **API token** (Account > *Email Routing Addresses: Edit*) as the
   `CF_API_TOKEN` secret.
6. Sign in, choose your destination inbox and click Cloudflare's verification link.
7. Point the domain's **catch-all rule** at the Worker. Until then, every alias bounces.
8. Test with real mail.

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
| `docs/setup.md` | Step-by-step setup guide, with troubleshooting |
| `docs/architecture.md` | The design |

## Licence

[MIT](../LICENSE).
