# Setting up the Cloudflare edition

This guide takes you from nothing to working aliases, one step at a time. It takes about an hour
the first time. Each step says where to click, what to copy, and how to check it worked.

The examples use:

| Example | What it is | Yours |
|---|---|---|
| `contoso-mail.com` | The **alias domain**: every alias is an address on it | |
| `anonymail.contoso-mail.com` | The **app hostname**: where people open Anonymail | |
| `contoso.cloudflareaccess.com` | Your Cloudflare Zero Trust **team domain** | |

Write yours in the last column as you go. The app hostname can be on the alias domain itself
(as here) or on another domain in the same Cloudflare account.

Cloudflare's dashboard is rearranged from time to time. If a menu isn't where this guide says,
search for its name with the search box at the top of the dashboard.

## How the pieces fit

```
Sender ──mail──▶ Cloudflare Email Routing ──catch-all rule──▶ Worker ──forward──▶ user's inbox
                                                                │
User ──browser──▶ Cloudflare Access (sign-in) ──▶ Worker (web page + API) ──▶ D1 database
```

- **Email Routing** receives all mail for the alias domain. Its **catch-all rule** hands every
  message to the Worker. There's no routing rule per alias.
- **The Worker** is Anonymail itself. It serves the web page and API, looks up each alias in the
  **D1** database, and forwards or rejects the message.
- **Cloudflare Access** puts a sign-in page in front of the app hostname, so the Worker knows who
  each user is.
- **Destination addresses** are the users' real inboxes. Email Routing only forwards to addresses
  that have clicked a verification link, and the Worker uses an **API token** to set these up.

## 1. Before you start

You need:

- **A Cloudflare account.** The free plan is enough.
- **The alias domain, using Cloudflare DNS**, added to that account as its own site (zone). It must
  be an apex domain like `contoso-mail.com`, not a subdomain, because only apex domains have a
  catch-all rule. It must not be used for any other mail service: Email Routing replaces its MX
  records. A new, cheap domain kept just for aliases is ideal.
- **Node.js 20 or later** (`node --version`) and **Git**.
- **PowerShell 7** (`pwsh`) for the setup script. Optional: step 10 shows the dashboard way too.

Get the code and install the tools:

```powershell
git clone https://github.com/DanHalford/Anonymail.git
cd Anonymail/Cloudflare/worker
npm install
```

All the `npx wrangler` and `npm run` commands below are run in this `Cloudflare/worker` folder.

## 2. Sign Wrangler in to your account

Wrangler is Cloudflare's command-line tool, installed by `npm install`.

```powershell
npx wrangler login
```

A browser opens: sign in to Cloudflare and allow access. Then:

```powershell
npx wrangler whoami
```

This prints your account name and **Account ID** (32 hex characters). Copy the Account ID; you'll
need it in step 6. If you belong to several accounts, use the one that holds the alias domain.

## 3. Turn on Email Routing for the alias domain

1. In the [Cloudflare dashboard](https://dash.cloudflare.com), open the alias domain.
2. Go to **Email** > **Email Routing** and choose **Get started** (or **Enable Email Routing**).
3. Cloudflare asks to add its **MX** and **SPF** records, and to remove any other MX records.
   Accept. It also adds a **DKIM** record.
4. It may ask you to create a first routing rule or destination address. You can skip this.

**Check:** the Email Routing page says routing is **enabled** and the DNS records are
**configured**. Leave the catch-all rule alone for now; step 10 sets it.

## 4. Create the database

```powershell
npx wrangler d1 create anonymail
```

It prints a block containing `"database_id": "…"`. Copy that ID. If Wrangler offers to add the
database to your configuration for you, answer **No**: you'll put it in by hand in step 6.

## 5. Put Cloudflare Access in front of the app hostname

Access decides who may sign in to Anonymail. It's part of Cloudflare Zero Trust, which is free for
up to 50 users.

### 5a. Set up Zero Trust (first time only)

1. In the dashboard, open **Zero Trust** from the left-hand menu.
2. The first time, it asks you to choose a **team name** and a plan. Pick the **Free** plan. It
   may ask for a payment card even on the free plan.
3. Your **team domain** is `<team name>.cloudflareaccess.com`. You can see it later under
   **Settings** (look for *Team name* or *Custom pages*). Copy it for step 6.

### 5b. Choose how people sign in

Go to **Settings** > **Authentication** > **Login methods**. **One-time PIN** is there by default:
people type their email address and get a code. That's enough to start. You can add Google,
Microsoft Entra ID and others here later, without changing Anonymail.

### 5c. Create the Access application

1. Go to **Access** > **Applications** > **Add an application** > **Self-hosted**.
2. **Application name:** `Anonymail`.
3. **Session duration:** 24 hours is a good default.
4. **Application domain:** add a public hostname with **Subdomain** `anonymail` and **Domain**
   `contoso-mail.com` (that is, your app hostname). Leave the path empty.
5. **Policies:** add a policy:
   - **Name:** `Anonymail users`. **Action:** **Allow**.
   - **Include:** **Emails** with your own address to start with, or **Emails ending in**
     `@contoso.com` for a whole organisation.
6. **Login methods:** leave **One-time PIN** ticked (and any others you added).
7. Leave the cookie settings at their defaults, then save.

**The AUD tag:** open the application again and look for **Application Audience (AUD) Tag**,
a 64-character hex string. It's usually on the application's **Overview** or **Basic
information** page. If you find it, copy it for step 6. If you can't, carry on: step 8 gets it
another way.

## 6. Fill in the configuration

```powershell
Copy-Item wrangler.sample.jsonc wrangler.jsonc
```

`wrangler.jsonc` holds your settings. It's ignored by Git, so it's never committed. Open it and
replace every value in `<…>`:

| Setting | Value | From |
|---|---|---|
| `routes` > `pattern` | `anonymail.contoso-mail.com` | Your app hostname |
| `database_id` | the ID | Step 4 |
| `ALIAS_DOMAINS` | `contoso-mail.com` | Your alias domain |
| `ACCESS_TEAM_DOMAIN` | `contoso.cloudflareaccess.com` | Step 5a. Host name only, no `https://` |
| `ACCESS_AUD` | the AUD tag, or leave the placeholder | Step 5c, or step 8 |
| `CF_ACCOUNT_ID` | the Account ID | Step 2 |

The other settings can stay as they are. Two you may want now:

- **`ALLOWED_USER_EMAIL_DOMAINS`**: for example `contoso.com`. Only people signing in with an
  address on these domains may use Anonymail. Empty means anyone your Access policy lets in.
- **`ALLOWED_DESTINATION_DOMAINS`**: by default people can only forward to the address they
  signed in with. List domains here to also allow other addresses on them.

Every setting is described in [Settings](architecture.md#settings).

## 7. Create the tables and deploy

```powershell
npm run db:migrate
npm run deploy
```

`db:migrate` asks you to confirm, then creates the tables in D1. `deploy` builds the web page and
uploads it with the Worker. The first deploy also creates the DNS record for the app hostname.

**Check:** open `https://anonymail.contoso-mail.com`. You should get the Access sign-in page. Sign
in (with One-time PIN: enter your address, then the code from your inbox).

- **The Anonymail page loads with your address at the top right:** the AUD tag was right. Skip
  to step 9.
- **The page says "Your sign-in has expired" and `unexpected "aud" claim value`:** expected if
  `ACCESS_AUD` is still the placeholder. Go to step 8.
- **Anything else:** see [Troubleshooting](#troubleshooting).

## 8. Get the AUD tag from your sign-in (only if step 5c didn't show it)

You're signed in to Access now, so your browser holds a cookie that contains the AUD tag.

1. On the Anonymail page, press **F12** to open the developer tools and choose **Console**.
2. Paste this line and press **Enter**. (If the browser refuses the paste, type `allow pasting`,
   press Enter, and paste again.)

   ```js
   JSON.parse(atob(document.cookie.match(/CF_Authorization=([^;]+)/)[1].split('.')[1].replace(/-/g,'+').replace(/_/g,'/'))).aud
   ```

3. It prints a 64-character hex string, possibly inside `[ ]`. Copy just the string into
   `ACCESS_AUD` in `wrangler.jsonc`.
4. Deploy again:

   ```powershell
   npm run deploy
   ```

If the console says `Cannot read properties of null`, the cookie is hidden from the page. In the
developer tools, go to **Application** > **Cookies** > your app hostname, copy the value of
`CF_Authorization`, and decode it in PowerShell instead:

```powershell
$p = (Read-Host 'Paste CF_Authorization').Split('.')[1].Replace('-','+').Replace('_','/'); $p += '=' * ((4 - $p.Length % 4) % 4); ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($p)) | ConvertFrom-Json).aud
```

The AUD tag isn't secret, but the cookie is your sign-in session: don't share the whole cookie.

**Check:** reload the page. It shows your address at the top right and a card asking where your
mail should go.

## 9. Give the Worker an API token for destination addresses

When someone chooses where their mail goes, the Worker asks Cloudflare to add that inbox as a
destination address, and Cloudflare sends it a verification email. The Worker needs an API token
for this.

1. In the dashboard, open **My Profile** (top right) > **API Tokens** > **Create Token**.
2. Scroll to **Custom token** and choose **Get started**.
3. **Token name:** `Anonymail Worker`.
4. **Permissions:** one row: **Account** | **Email Routing Addresses** | **Edit**.
   Make sure the first box says **Account**, not **Zone**.
5. **Account Resources:** **Include** | your account.
6. Leave **Client IP Address Filtering** empty (the Worker doesn't have a fixed address) and
   choose **Continue to summary** > **Create Token**.
7. Copy the token. Cloudflare shows it only once.

Store it in the Worker as a secret (it's encrypted and never appears in `wrangler.jsonc`):

```powershell
npx wrangler secret put CF_API_TOKEN
```

Paste the token when asked. A secret takes effect straight away; no redeploy is needed.

Use an **API token**, not the **Global API Key** from the same page: the Worker can't use the
Global API Key, and it gives far more access than needed.

**Check:** on the Anonymail page, enter your inbox address and choose it as your destination.
The page says to check your inbox. Open the email from Cloudflare, click the verification link,
then choose **I've clicked the link** on the page. The card should show the address as verified,
and the form for new aliases appears.

You can now create an alias. It won't receive mail until the next step.

## 10. Send the alias domain's mail to the Worker

Until now, Email Routing doesn't know about the Worker, so it bounces mail to every alias. This
step sets the domain's **catch-all rule** to send every address with no rule of its own to the
Worker.

**In the dashboard (simplest):**

1. Open the alias domain > **Email** > **Email Routing** > **Routing rules**.
2. Find **Catch-all address** at the bottom and choose **Edit**.
3. **Action:** **Send to a Worker**. **Destination:** `anonymail`. Save.
4. Make sure the catch-all's switch is **enabled**.

**Or with the script**, which does the same and checks Email Routing is enabled first. It needs a
separate API token: create a custom token as in step 9, but with these permissions, limited to
the alias domain under **Zone Resources** (**Include** | **Specific zone** | `contoso-mail.com`):

- **Zone** | **Zone** | **Read**
- **Zone** | **Email Routing Rules** | **Edit**

Then, from the repository's `Cloudflare` folder:

```powershell
$env:CLOUDFLARE_API_TOKEN = Read-Host 'Zone token' -MaskInput
./scripts/Set-CatchAllWorker.ps1 -ZoneName contoso-mail.com -WhatIf   # shows what it would do
./scripts/Set-CatchAllWorker.ps1 -ZoneName contoso-mail.com
```

You only need this token once; you can delete it afterwards.

Your aliases won't appear in the routing rules list. That's expected: the Worker looks them up
itself. Any rules you already have for particular addresses keep working, because Cloudflare
only uses the catch-all for addresses without a rule.

## 11. Test it

Start the Worker's live log in a terminal and leave it running:

```powershell
npx wrangler tail
```

Then, from a different mail account (not the destination inbox):

| Test | Expected result |
|---|---|
| Send to an alias you created | Arrives in your destination inbox, with an `X-Anonymail-Alias` header. The alias's *received* count goes up |
| Send to `your-alias+test@contoso-mail.com` | Arrives too: anything after `+` is ignored |
| Send to an address that isn't an alias | Bounces with **5.7.1 Address does not exist** |
| Remove an alias, then send to it | Bounces with 5.7.1 |
| Expire an alias, then send to it | Bounces with 5.7.1, and the page shows it as expired |

To expire an alias without waiting:

```powershell
npx wrangler d1 execute anonymail --remote --command "UPDATE aliases SET expires_at = '2026-01-01T00:00:00Z' WHERE address = 'your-alias@contoso-mail.com'"
```

Also send a test to each mail provider your users have (Microsoft 365, Gmail and so on) and check
it doesn't land in junk. Forwarded mail can be treated more strictly; see
[Deliverability](architecture.md#deliverability).

## 12. Let other people in

Add people to the Access policy from step 5c (**Access** > **Applications** > Anonymail >
**Policies**). Each person signs in, chooses their destination, and clicks Cloudflare's
verification email before they can create aliases.

Remember the limits: Zero Trust's free plan covers **50 users**, and Email Routing allows **200
destination addresses** per account.

## Updating to a new version

```powershell
git pull
cd Cloudflare/worker
npm install
npm run db:migrate   # applies any new database changes; says so if there are none
npm run deploy
```

Your `wrangler.jsonc`, secrets and database are kept.

## Troubleshooting

`npx wrangler tail` shows the Worker's log, including the reason for most errors.

| What you see | Cause and fix |
|---|---|
| "Your sign-in has expired" on every reload, with `unexpected "aud" claim value` | `ACCESS_AUD` is wrong or still the placeholder. Step 8 |
| The same, with `unexpected "iss" claim value`, or an error fetching keys | `ACCESS_TEAM_DOMAIN` isn't your team domain. Step 5a |
| The same, with `"exp" claim timestamp check failed` | Your sign-in really expired. **Sign in again** works |
| `wrangler deploy` fails with *Cannot infer host from first route* | A `<…>` placeholder is still in `routes`. Step 6 |
| "Cloudflare could not set up that destination", and `10000 Authentication error` in the log | The token lacks **Account** > *Email Routing Addresses: Edit*, is for a different account, or is the Global API Key. Also check `CF_ACCOUNT_ID`. Step 9 |
| Choosing a destination says the Worker is "missing its Cloudflare API token" | `CF_API_TOKEN` isn't set. Step 9 |
| "Mail can only be forwarded to your own address or to an allowed domain" | Add the domain to `ALLOWED_DESTINATION_DOMAINS` and deploy. Step 6 |
| The verification email never arrives | Check junk. To resend it, open the alias domain > **Email** > **Email Routing** > **Destination addresses**, and resend verification for the address |
| Mail to an alias bounces with **5.1.1** "Address does not exist" | Cloudflare bounced it, not the Worker: the catch-all isn't sending to the Worker. Step 10 |
| Mail bounces with **5.7.1** "Address does not exist" | The Worker rejected it: the address isn't a live alias. Check the spelling, and that the alias is Active |
| Nothing appears in `wrangler tail` when you send mail | The mail isn't reaching the Worker. Step 10 |
| Mail arrives but goes to junk | See [Deliverability](architecture.md#deliverability) |
