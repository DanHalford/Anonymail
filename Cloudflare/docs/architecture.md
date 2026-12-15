# Architecture: Cloudflare edition

> **Status: early.** The Worker (API, email routing, expiry), its database schema and the web page
> have been deployed and tested end to end on a real Cloudflare account. Parts of setup are still
> manual, and some behaviour still needs testing. See [Not built yet](#not-built-yet).

The Cloudflare edition gives people the same disposable aliases as the
[Azure edition](../../Azure/docs/architecture.md), but delivers mail with **Cloudflare Email
Routing** instead of Exchange Online. It needs no Microsoft 365 tenant and no Azure subscription.
Any mailbox can receive the mail: Gmail, Outlook.com, Fastmail, or an Exchange mailbox.

The cost is losing what Exchange gives you natively. Anonymail can't file mail into folders,
mail passes through a forwarding hop, and there's no organisation-wide spam filter in front of
it. Those trade-offs are covered in [Compared with the Azure edition](#compared-with-the-azure-edition).

## Overview

```
Browser ──Cloudflare Access (one-time PIN, Google, Okta, Entra…)──► Worker  fetch()  /api/*
                                                                     │
                                                                     ▼
                                                         D1: aliases, destinations, audit
                                                                     ▲
                                                                     │ lookup by recipient
Sender ─SMTP─► Cloudflare Email Routing ─catch-all rule─► Worker  email()
                                                           ├─ live alias  → message.forward(verified destination, X-Anonymail-* headers)
                                                           └─ otherwise   → message.setReject("Address does not exist")

Cron trigger (daily) ──► Worker  scheduled()  marks expired aliases Removed, prunes the audit log
```

One Worker does three jobs:

| Handler | Trigger | Job |
|---|---|---|
| `fetch` | HTTPS, behind Cloudflare Access | The JSON API under `/api/*`. Every other path is the web page, served as static assets. |
| `email` | Email Routing catch-all rule for the alias domain | Looks up the recipient and forwards or rejects the message |
| `scheduled` | Cron trigger, daily | Retires expired aliases and prunes old audit rows |

### Why the design looks like this

The Azure edition needs a queue, a worker lock, an Automation runbook and job budgets because
changing an Exchange mailbox is slow and costs money per job. Here an alias is just a database
row that the `email` handler reads when a message arrives. So:

- **An alias is live the moment its row is written.** There's no `Pending` state and no polling.
- **Expiry is exact.** The `email` handler refuses mail for an alias whose `expires_at` has
  passed, to the second. The daily cron only tidies up the row's status.
- **Removal is immediate**, and so is changing an alias's expiry or tag.

## Cloudflare constraints that shape the design

These come from Cloudflare's documentation. Check [Cloudflare's limits page](https://developers.cloudflare.com/email-routing/limits/)
for current values.

1. **The alias domain must be a dedicated apex domain**, such as `contoso-mail.com`, with its DNS
   on Cloudflare. Catch-all rules work only on the apex domain, and the edition depends on one
   catch-all rule sending every address to the Worker. On a subdomain you'd need one rule per
   alias, and a domain can have at most **200 rules**.
2. **Each user's real inbox must be a verified destination address.** `forward()` only delivers
   to addresses verified in the Cloudflare account. Cloudflare emails the address and the user
   clicks a link, once. An account can have at most **200 destination addresses**, so this edition
   suits about 200 people unless Cloudflare raises the limit.
3. **Cloudflare does no spam filtering.** It rejects mail that fails SPF and DKIM, and mail from
   IPs on a real-time blocklist. Everything else is forwarded, and the destination's own filter
   decides.
4. **`forward()` can only add headers whose names start with `X-`.** It can't change the subject,
   `From`, `To` or `Reply-To`.
5. **Messages are limited to 25 MiB.**

## Identity and eligibility

There is no Entra ID, so the edition uses **Cloudflare Access** (Zero Trust) for sign-in. The
free plan covers up to 50 users.

- An Access application protects the Worker's hostname. Its policy decides who can use
  Anonymail: an email domain, a list of addresses, or a group from an identity provider. Access
  can use one-time PINs by email, or connect to Google, GitHub, Okta, Entra ID and others.
- The Worker doesn't rely on Access alone. On every API request it verifies the
  `Cf-Access-Jwt-Assertion` header: the signature (against the team's JWKS), the issuer, and the
  application's audience (AUD) tag. It then reads the `sub` and `email` claims. A request without
  a valid token gets `401`.
- `ALLOWED_USER_EMAIL_DOMAINS` (optional) is a second check inside the Worker, in case the Access
  policy is later loosened by mistake.
- The user is identified by the Access `sub` claim, and their email address is stored alongside
  it for the audit log and as the default destination.
- **`workers_dev` is off.** The Worker is reachable only on the custom hostname that Access
  protects.

## Destinations

A destination is the real inbox a user's aliases forward to. For now each user has one.

1. `PUT /api/destination` with no body uses the email address the user signed in with. Access has
   already proved they own it. With a body (`{"email": "…"}`), another address is allowed only if
   its domain is in `ALLOWED_DESTINATION_DOMAINS`, so Anonymail can't be turned into a relay to
   arbitrary inboxes.
2. The Worker looks the address up in the account's Email Routing destination list, or creates it
   with `POST /accounts/{account_id}/email/routing/addresses`. Cloudflare then sends its
   verification email.
3. `GET /api/me` re-reads the verification status from Cloudflare while it's still unverified,
   so the page can show "check your inbox" until the link is clicked.
4. **Creating an alias requires a verified destination.** Mail can't be forwarded to an
   unverified address, so an alias without one would only bounce.

Destination addresses belong to the whole Cloudflare account. Deleting one in the dashboard
breaks forwarding for every alias that uses it, and the `email` handler then rejects their mail.

## Mail flow

The `email` handler:

1. Lower-cases the envelope recipient and drops any `+tag` subaddress, so
   `quiet-otter-07+news@…` reaches `quiet-otter-07@…`.
2. Reads the alias and its owner's destination from D1 in one query.
3. Decides, in `decideRoute` (`src/routing.ts`, unit-tested):
   - **Forward** when the alias is `Active`, not yet expired, and its destination is verified.
     The message is forwarded unchanged, plus `X-Anonymail-Alias: <address>` and, if the alias
     has one, `X-Anonymail-Tag: <tag>`.
   - **Reject** in every other case: an unknown, removed or expired address, or an unverified
     destination. The sender sees the same permanent "Address does not exist" error in each case,
     so a rejection doesn't reveal whether an address ever existed. Cloudflare sends it with the
     code 5.7.1. Its own bounce, for an address no rule covers, says the same with 5.1.1.

     Rejecting is deliberate, rather than accepting and silently dropping the mail. The refusal
     happens during the SMTP conversation, so it goes to the sending server and can't create
     backscatter to forged senders. A hard bounce makes most senders stop mailing a removed alias,
     and tells a legitimate sender their mail didn't arrive. Hiding whether an address exists gains
     little, because generated aliases can't practically be guessed.
4. Updates the alias's counters after replying, through `ctx.waitUntil`: `received_count`,
   `last_received_at` and `last_sender_domain` (from the `From` header) on forward, or
   `rejected_count` on rejection. The counters don't hold up delivery.

**If D1 can't be read, the handler throws.** Cloudflare's docs don't say whether an exception
gives the sender a temporary or a permanent failure. **Test this before going live**, because it
decides whether mail is delayed or lost during a D1 outage.

### Folders become tags

Exchange inbox rules are gone, so an alias gets an optional **tag** instead (for example
`Shopping`). The Worker adds it to each forwarded message as `X-Anonymail-Tag`. Users sort mail
with their own mail client's rules, using that header or the untouched `To:` header. Outlook
rules can match on message headers. Gmail filters can't, but they can filter on `to:`.

## Data model (D1)

`migrations/0001_initial.sql` defines three tables.

| Table | Key | Purpose |
|---|---|---|
| `aliases` | `address` | One row per alias, ever. `status` is `Active` or `Removed`. Rows are never deleted, so an address can never be reissued to someone else. Also holds the note, tag, expiry and delivery counters. |
| `destinations` | `user_id` | The user's destination email, its Cloudflare address ID and when it was verified |
| `audit` | `id` | Every create, edit, removal and expiry, and destination changes |

### Uniqueness and quotas in one statement

The Azure edition reserves an address, then checks quotas, then rolls back on failure. D1 runs
the statements for a database one at a time, so the Cloudflare edition does all of this in one
`INSERT … SELECT … WHERE` statement:

- the primary key on `address` refuses an address that already exists, including removed ones;
- the `WHERE` clause counts the user's active aliases, their creations today and the
  organisation's creations this month, and inserts nothing if any limit is reached.

If nothing was inserted, the API works out which limit was hit and reports it.

## API

Every route needs a valid Access token. Errors use the Azure edition's shape:
`{ "error": "code", "message": "text" }`.

| Method and route | Does |
|---|---|
| `GET /api/me` | The user, their destination and its verification status, the settings the page needs, and their quota use (`active`, `today`) |
| `PUT /api/destination` | Sets the user's destination (see [Destinations](#destinations)) |
| `GET /api/aliases` | The user's aliases, newest first, with delivery counters |
| `GET /api/aliases/suggestion?domain=` | A free random address. Nothing is reserved. |
| `POST /api/aliases` | Creates an alias: `domain`, `localPart`, `note`, `expiresAt`, `tag`. Returns `201`. It's live at once. |
| `PATCH /api/aliases/{address}` | Changes `note`, `expiresAt` and/or `tag`. Only fields that are sent change. |
| `DELETE /api/aliases/{address}` | Removes the alias at once. Mail to it is rejected from then on. |
| `GET /api/health` | `{ "status": "ok" }` |

The naming rules (word list, generated-name check, reserved names, validation) and the expiry
rules (`MAX_ALIAS_LIFETIME_DAYS`, counted from creation) are the same as the Azure edition's.
For now they're **copied** into `src/alias.ts`. See [Not built yet](#not-built-yet).

## Web page

`web/` is a small Vite and TypeScript page with no framework. It's adapted from the Azure
edition's page and looks the same.

- **Served by the Worker.** `npm run deploy` builds it into `web/dist`, which Wrangler uploads as
  static assets. With `run_worker_first: ["/api/*"]`, only API requests run Worker code. Other
  paths are files, and unknown paths fall back to `index.html`. The security headers (a strict
  Content Security Policy, among others) come from `web/public/_headers`.
- **No sign-in code.** Cloudflare Access protects the whole hostname, so the browser has signed
  in before the page loads, and the page calls `/api` on the same origin with the Access cookie.
  If the Access session runs out, the API returns `401` and the page offers to reload, which goes
  through Access again. Sign out uses Access's own `/cdn-cgi/access/logout`.
- **Destination first.** Until the user has a verified destination, the page shows that step
  instead of the new-alias form: use the sign-in address (or, if allowed, another), then "check
  your inbox". It re-checks verification when the user presses "I've clicked the link" or comes
  back to the tab.
- **Tags instead of folders**, on the form and in the editor.
- **No polling.** Aliases are live as soon as they're created, so there's nothing to wait for. The
  list refreshes when the tab becomes visible, to pick up new delivery counts.
- **Each alias shows its activity**: messages forwarded, when the last arrived and from which
  domain, and how many were refused after it stopped working.

For local development, `wrangler.jsonc` sets `dev.host` to `localhost`. Without it, `wrangler dev`
rewrites request URLs to the route's hostname, and `DEV_USER_EMAIL` (which only works on
`localhost`) would never apply.

## Settings

Plain settings are Worker variables in `wrangler.jsonc`. The API token is a secret.

| Setting | Default | Meaning |
|---|---|---|
| `ALIAS_DOMAINS` | (required) | Comma-separated apex domains with Email Routing and the catch-all rule |
| `ACCESS_TEAM_DOMAIN` | (required) | e.g. `contoso.cloudflareaccess.com` |
| `ACCESS_AUD` | (required) | The Access application's audience tag |
| `CF_ACCOUNT_ID` | (required) | Cloudflare account that owns the destination addresses |
| `CF_API_TOKEN` | (secret, required) | Account token with **Email Routing Addresses: Edit** |
| `ALLOWED_USER_EMAIL_DOMAINS` | any | Extra check on the signed-in user's email domain |
| `ALLOWED_DESTINATION_DOMAINS` | none | Domains allowed as a destination other than the user's own sign-in address |
| `CREATION_ENABLED` | `true` | Pause switch. Removal, edits, expiry and delivery keep working. |
| `ALLOW_CUSTOM_LOCAL_PART` | `false` | Allow names that aren't generated suggestions |
| `MAX_ACTIVE_ALIASES_PER_USER` | `100` | |
| `MAX_CREATIONS_PER_USER_PER_DAY` | `20` | UTC day |
| `MAX_CREATIONS_PER_MONTH` | `1000` | Whole organisation, UTC month |
| `MAX_ALIAS_LIFETIME_DAYS` | `0` (none) | Latest expiry, counted from creation |
| `AUDIT_RETENTION_DAYS` | `365` | |
| `RESERVED_LOCAL_PARTS` | `postmaster`, `abuse`, … | Names that can never be aliases |
| `DEV_USER_EMAIL` | unset | **Local development only.** Skips Access when the request is to `localhost`. |

## Cost

- Email Routing for inbound mail is free.
- The Workers Free plan allows 100,000 requests a day and 10 ms of CPU per request. The `email`
  handler does one indexed query and doesn't parse the message body, so it should stay well within
  that. Workers Paid ($5 a month) is the fallback if CPU limits are hit.
- D1's free allowance easily covers a few thousand aliases.
- Cloudflare Access is free for up to 50 users.

For a small organisation the expected cost is **$0 a month**, and the domain registration is the
only fixed cost. That's an estimate from Cloudflare's published free allowances, not a
measurement.

## Compared with the Azure edition

| | Azure edition | Cloudflare edition |
|---|---|---|
| Needs | Microsoft 365 tenant and Azure subscription | Cloudflare account and a dedicated apex domain on Cloudflare DNS |
| Destination inbox | The user's Exchange Online mailbox | Any verified inbox |
| Sign-in | Entra ID | Cloudflare Access (one-time PIN or any supported identity provider) |
| Alias goes live | Within minutes (worker job) | Immediately |
| Expiry | Daily scan | Exact, at delivery time |
| Folder sorting | Managed Outlook inbox rule per folder | A tag header the user's own rules can match |
| Delivery path | Native Exchange delivery | Forwarded: SRS-rewritten envelope, Cloudflare DKIM signature |
| Spam filtering | Exchange Online Protection | None at Cloudflare. The destination's filter applies. |
| If Anonymail is down | Existing aliases still work | Delivery depends on the Worker and D1 |
| Per-alias stats | No | Received and rejected counts, last sender domain |
| Scale | Exchange proxy address limits | About 200 users (destination address limit) |

### Deliverability

Forwarding is never as clean as native delivery:

- Cloudflare rewrites the envelope sender with SRS, so SPF passes for Cloudflare rather than for
  the original sender. Messages that pass DMARC only through SPF will fail DMARC at the
  destination. Cloudflare's docs warn that restrictive DMARC policies may stop forwarded mail
  being delivered.
- The sender's DKIM signature survives when the message isn't changed, and the Worker only adds
  headers. Most legitimate bulk mail is DKIM-signed, so it should still pass DMARC.
- Reports suggest Microsoft 365 is the strictest destination and Gmail the most forgiving.
  **Test with real mail to each destination provider you expect before launch.**

## Not built yet

- **Further testing.** Tested on a real account: Access sign-in, destination verification, the
  catch-all rule, forwarding to a Microsoft 365 mailbox, and rejection of unknown, removed and
  expired aliases. Still to test: what a sender sees if the Worker fails (for example a D1
  outage), and delivery to other mail providers. One Microsoft 365
  mailbox working is a good sign but not proof: senders with strict DMARC policies may still be
  refused (see [Deliverability](#deliverability)).
- **Sign-in without Cloudflare Access.** Signing in currently needs a Zero Trust Access
  application, which is free for up to 50 users. Access can already offer Google and Microsoft
  Entra ID as sign-in methods. The Worker could instead run the OpenID Connect sign-in itself,
  removing Zero Trust from setup; users would be identified by Google `sub` or Entra `tid` +
  `oid`, never by the email claim.
- **Setup automation.** `scripts/Set-CatchAllWorker.ps1` points the domain's catch-all rule at
  the Worker. Creating the D1 database, the Access application and the API token is still manual
  (see the README).
- **Shared code.** `src/alias.ts` copies the Azure edition's naming and expiry rules. Moving
  them into a package that both editions import would stop the two drifting apart. That needs
  the Azure Functions build to cope with a sibling package, so it's a separate change.
- **Reply from the alias.** Possible later with the `send_email` binding. It needs Workers Paid,
  a domain set up for sending, and a reverse-alias scheme, because `forward()` can't rewrite
  `Reply-To`.
- **Per-alias sender blocking**, using the counters and the `email` handler's reject path.
