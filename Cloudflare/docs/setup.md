# Setting up the Cloudflare edition

This guide takes you from nothing to working aliases. Setup scripts do the work; you do a few
things in the Cloudflare dashboard that can't be scripted, fill in one config file, and run the
scripts in order. It takes about half an hour the first time. Each step says how to check it
worked.

The examples use:

| Example | What it is | Yours |
|---|---|---|
| `contoso-mail.com` | The **alias domain**: every alias is an address on it | |
| `anonymail.contoso-mail.com` | The **app hostname**: where people open Anonymail | |
| `you@contoso.com` | Your own address, to sign in with | |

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

## What the scripts do

| Script | What it does |
|---|---|
| `0-Test-Prerequisites.ps1` | Checks tools, sign-in, the token, your domains and Zero Trust. Changes nothing |
| `1-Enable-EmailRouting.ps1` | Turns on Email Routing for each alias domain (adds MX, SPF and DKIM records) |
| `2-Configure-Access.ps1` | One-time PIN sign-in, the "Anonymail users" policy and the Access application |
| `3-Deploy-Worker.ps1` | Database, `wrangler.jsonc`, migrations, deploy, and the Worker's API token |
| `4-Set-CatchAll.ps1` | Sends the alias domains' mail to the Worker |
| `5-Test-Deployment.ps1` | Checks it all, end to end. Changes nothing |
| `Remove-Anonymail.ps1` | Removes everything |

They're all safe to re-run. `1`, `2`, `4` and `Remove-Anonymail` accept `-WhatIf` to show what
they'd do.

## 1. Before you start

You need:

- **A Cloudflare account.** The free plan is enough. You need to be its **Super Administrator**
  (the person who created it is).
- **The alias domain, using Cloudflare DNS**, added to that account as its own site (zone). It must
  be an apex domain like `contoso-mail.com`, not a subdomain, because only apex domains have a
  catch-all rule. It must not be used for any other mail service: Email Routing replaces its MX
  records. A new, cheap domain kept just for aliases is ideal.
- **Node.js 20 or later** (`node --version`), **Git** and **PowerShell 7** (`pwsh`).

Get the code and install the tools:

```powershell
git clone https://github.com/DanHalford/Anonymail.git
cd Anonymail/Cloudflare/worker
npm install
cd ..
```

Run everything below from this `Cloudflare` folder, in PowerShell 7.

## 2. Set up Zero Trust (first time only)

Access, the sign-in page, is part of Cloudflare Zero Trust. It's free for up to 50 users, but it
has to be switched on in the dashboard once.

1. In the [Cloudflare dashboard](https://dash.cloudflare.com), open **Zero Trust** from the
   left-hand menu.
2. Choose a **team name** and the **Free** plan. It may ask for a payment card even on the free
   plan.

That's all: step 2 of the scripts does the rest of Access. If you've already used Zero Trust,
skip this.

## 3. Sign in

The scripts sign in to Cloudflare two ways.

**Wrangler**, Cloudflare's command-line tool, deploys the Worker:

```powershell
cd worker
npx wrangler login
cd ..
```

A browser opens: sign in to Cloudflare and allow access.

**A bootstrap token** lets the scripts do everything else through Cloudflare's API:

1. In the dashboard, open **My Profile** (top right) > **API Tokens** > **Create Token**.
2. Find the **Create Additional Tokens** template and choose **Use template**.
3. Choose **Continue to summary** > **Create Token**, and copy the token. Cloudflare shows it
   only once.

This token can't do anything except create other tokens. Each script uses it to create a
temporary token with only the permissions that script needs, and deletes it when it finishes.
Step 3 also uses it to create the Worker's own token. Treat it like a password: it can create
tokens with any of your permissions. **Delete it when setup is finished**; you can make another
whenever you need to run the scripts again.

The scripts ask for the token the first time and remember it until you close PowerShell. To
give it up front instead:

```powershell
$env:ANONYMAIL_BOOTSTRAP_TOKEN = Read-Host 'Bootstrap token' -MaskInput
```

## 4. Fill in the configuration

```powershell
Copy-Item scripts/deploy.config.sample.psd1 scripts/deploy.config.psd1
```

`deploy.config.psd1` is ignored by Git, so it's never committed. Open it and set at least:

| Setting | Example |
|---|---|
| `AliasDomains` | `@('contoso-mail.com')` |
| `AppHostname` | `'anonymail.contoso-mail.com'` |
| `AccessAllowedEmails` | `@('you@contoso.com')`: who may sign in |
| `AccessAllowedEmailDomains` | `@('contoso.com')` to let a whole organisation in, or `@()` |

The other settings can stay as they are. Two you may want now:

- **`AllowedUserEmailDomains`**: only people signing in with an address on these domains may use
  Anonymail, whatever the Access policy says. Empty means anyone the policy lets in.
- **`AllowedDestinationDomains`**: by default people can only forward to the address they
  signed in with. List domains here to also allow other addresses on them.

If your Wrangler sign-in can see more than one Cloudflare account, add
`AccountId = '<account ID>'` too; step 5 tells you if you need to.

Every setting is described in [Settings](architecture.md#settings).

## 5. Check everything's ready

```powershell
./scripts/0-Test-Prerequisites.ps1
```

It asks for the bootstrap token, then checks the tools, both sign-ins, each alias domain, the
app hostname and Zero Trust. It changes nothing. Fix anything marked **[FAIL]** and run it
again until it says **Ready**.

## 6. Run the setup scripts

```powershell
./scripts/1-Enable-EmailRouting.ps1
./scripts/2-Configure-Access.ps1
./scripts/3-Deploy-Worker.ps1
```

- **Step 1** turns on Email Routing for each alias domain. If a domain has MX records for
  another mail service, it stops and says so: delete them in the dashboard (the domain > **DNS**
  > **Records**) if the domain really is just for aliases, then re-run.
- **Step 2** adds the **One-time PIN** sign-in method (people type their email address and get a
  code), creates the **Anonymail users** policy from your config, and creates the Access
  application for the app hostname. If you already made the application in the dashboard, it
  uses yours and adds the policy to it. Add `-SkipOneTimePin` if you've set up another sign-in
  method, such as Google or Microsoft Entra ID, and don't want One-time PIN.
- **Step 3** creates the database, writes `worker/wrangler.jsonc`, creates the tables, builds and
  deploys the Worker, and creates the Worker's API token (**Email Routing Addresses: Edit**, on
  this account only) as its `CF_API_TOKEN` secret. The first deploy also creates the DNS record
  for the app hostname.

**Check:** open `https://anonymail.contoso-mail.com`. You should get the Access sign-in page. Sign
in (with One-time PIN: enter your address, then the code from your inbox). The page should show
your address at the top right and a card asking where your mail should go. A new hostname's
certificate can take a few minutes: if the browser says the connection isn't private, wait and
reload.

Enter your inbox address and choose it as your destination. Open the email from Cloudflare,
click the verification link, then choose **I've clicked the link** on the page. The card should
show the address as verified, and the form for new aliases appears.

You can now create an alias. It won't receive mail until the next step.

## 7. Send the alias domain's mail to the Worker

```powershell
./scripts/4-Set-CatchAll.ps1
```

This sets each alias domain's **catch-all rule** to send every address that has no rule of its
own to the Worker. Your aliases won't appear in the dashboard's routing rules: the Worker looks
them up itself. Any rules you already have for particular addresses keep working.

## 8. Test it

```powershell
./scripts/5-Test-Deployment.ps1
```

This checks Email Routing, the catch-all, Access, the database, the Worker and its token, and that
the app turns away people who haven't signed in. Then test with real mail. Start the Worker's
live log in a second terminal and leave it running:

```powershell
cd worker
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

To expire an alias without waiting (from the `worker` folder):

```powershell
npx wrangler d1 execute anonymail --remote --command "UPDATE aliases SET expires_at = '2026-01-01T00:00:00Z' WHERE address = 'your-alias@contoso-mail.com'"
```

Also send a test to each mail provider your users have (Microsoft 365, Gmail and so on) and check
it doesn't land in junk. Forwarded mail can be treated more strictly; see
[Deliverability](architecture.md#deliverability).

When it all works, **delete the bootstrap token**: dashboard > **My Profile** > **API Tokens**.
Keep the one called **Anonymail Worker**: the Worker uses it.

## 9. Let other people in

Add people to `AccessAllowedEmails` or `AccessAllowedEmailDomains` in the config, then:

```powershell
./scripts/2-Configure-Access.ps1
```

Each person signs in, chooses their destination, and clicks Cloudflare's verification email
before they can create aliases.

Remember the limits: Zero Trust's free plan covers **50 users**, and Email Routing allows **200
destination addresses** per account. `5-Test-Deployment.ps1` shows how many are in use.

## Changing settings

`scripts/deploy.config.psd1` is the place for settings: `3-Deploy-Worker.ps1` writes
`worker/wrangler.jsonc` from it on every run, so edits made straight to `wrangler.jsonc` are
replaced (the old file is kept as `wrangler.jsonc.bak`). Edit the config, then:

```powershell
./scripts/3-Deploy-Worker.ps1
```

For example, set `CreationEnabled = $false` under `Limits` to pause new aliases. Delivery,
removal and expiry keep working.

To replace the Worker's API token, for example if it may have leaked:

```powershell
./scripts/3-Deploy-Worker.ps1 -RotateWorkerToken
```

## Updating to a new version

```powershell
git pull
./scripts/3-Deploy-Worker.ps1
```

This applies any new database changes and deploys the new code. It deploys the working copy as
it is, so commit first if you want what's deployed to match a commit. Your config, secrets and
database are kept. You'll need a bootstrap token again (step 3) if you deleted the last one.

## Removing Anonymail

```powershell
./scripts/Remove-Anonymail.ps1 -WhatIf          # shows what it would do
./scripts/Remove-Anonymail.ps1                  # asks before each step
./scripts/Remove-Anonymail.ps1 -KeepDatabase    # keeps the aliases and audit log
```

It stops the catch-all sending mail to the Worker, then deletes the Worker, the database, the
Access application and policy, and the Worker's token. **Every alias stops working at once**:
mail to them bounces. Add `-DisableEmailRouting` to turn Email Routing off on the alias domains
too. Verified destination addresses stay under **Email** > **Email Routing** > **Destination
addresses**; delete them there if you like.

## Moving an existing deployment to the scripts

If you set Anonymail up by hand before the scripts existed, fill in `deploy.config.psd1` to
match your `wrangler.jsonc` and run the scripts in order. They find your database and Access
application and use them. Two things change:

- `wrangler.jsonc` is rewritten from the config (yours is kept as `wrangler.jsonc.bak`).
- `3-Deploy-Worker.ps1` creates a new **Anonymail Worker** token and replaces the
  `CF_API_TOKEN` secret. It then names the token you made by hand, so you can delete it. Delete
  only that one: keep **Anonymail Worker**, and keep the bootstrap token until you've finished
  running the scripts.

## Troubleshooting

`npx wrangler tail` (in the `worker` folder) shows the Worker's log, including the reason for
most errors.

| What you see | Cause and fix |
|---|---|
| "That bootstrap token doesn't work" | It was deleted in the dashboard, has expired, or was mistyped. Make a new one when asked. Step 3 |
| "The bootstrap token can't create tokens" | It wasn't made from the **Create Additional Tokens** template, or it's been deleted. Step 3 |
| A script says a token "failed (HTTP 403)" for a particular call | You aren't a Super Administrator of the account, so the temporary token can't have that permission |
| "Cloudflare permission '…' not found" | Cloudflare renamed a permission. Please report it; meanwhile, do that step by hand ([appendix](#appendix-setting-it-up-in-the-dashboard)) |
| "Wrangler's sign-in can see several accounts" | Add `AccountId` to the config. Step 4 |
| "Wrangler is not signed in" | Run `npx wrangler login` in the `worker` folder. Step 3 |
| "Zero Trust isn't set up on this account" | Step 2 |
| "'contoso-mail.com' isn't a zone in this Cloudflare account" | Add the domain as a site, and make sure it's an apex domain. Step 1 |
| "Your sign-in has expired" on every reload, with `unexpected "aud" claim value` | `wrangler.jsonc` doesn't have the Access application's AUD tag. Re-run steps 2 and 3 |
| The same, with `unexpected "iss" claim value`, or an error fetching keys | The team domain is wrong. Re-run steps 2 and 3 |
| The same, with `"exp" claim timestamp check failed` | Your sign-in really expired. **Sign in again** works |
| "Cloudflare could not set up that destination", and `10000 Authentication error` in the log | The Worker's token is missing or wrong. `./scripts/3-Deploy-Worker.ps1 -RotateWorkerToken` |
| "Mail can only be forwarded to your own address or to an allowed domain" | Add the domain to `AllowedDestinationDomains` and re-run step 3 of the scripts |
| The verification email never arrives | Check junk. To resend it, open the alias domain > **Email** > **Email Routing** > **Destination addresses**, and resend verification for the address |
| Mail to an alias bounces with **5.1.1** "Address does not exist" | Cloudflare bounced it, not the Worker: the catch-all isn't sending to the Worker. `./scripts/4-Set-CatchAll.ps1` |
| Mail bounces with **5.7.1** "Address does not exist" | The Worker rejected it: the address isn't a live alias. Check the spelling, and that the alias is Active |
| Nothing appears in `wrangler tail` when you send mail | The mail isn't reaching the Worker. `./scripts/4-Set-CatchAll.ps1`, then `5-Test-Deployment.ps1` |
| Mail arrives but goes to junk | See [Deliverability](architecture.md#deliverability) |

## Appendix: setting it up in the dashboard

If you'd rather not use the scripts, or one of them fails, each piece can be done by hand.
Run the `npx wrangler` and `npm run` commands in the `worker` folder.

**Email Routing.** Open the alias domain > **Email** > **Email Routing** > **Get started**. Accept
the **MX**, **SPF** and **DKIM** records, and let it remove any other MX records. Skip creating a
first rule or destination address.

**Database.** `npx wrangler d1 create anonymail`, and copy the `database_id` it prints. If
Wrangler offers to add the database to your configuration, answer **No**.

**Access.** In **Zero Trust**:

1. **Settings** > **Authentication** > **Login methods**: add **One-time PIN** if it isn't there.
2. **Access** > **Applications** > **Add an application** > **Self-hosted**. Name it `Anonymail`,
   session duration 24 hours, and add a public hostname for the app hostname with an empty path.
3. Add a policy: name `Anonymail users`, action **Allow**, include **Emails** (your address) or
   **Emails ending in** (`@contoso.com`). Save.
4. Open the application again and copy its **Application Audience (AUD) Tag**, a 64-character hex
   string, from its **Overview** or **Basic information** page. Your **team domain** is
   `<team name>.cloudflareaccess.com`.

If you can't find the AUD tag, deploy with the placeholder, sign in, then press **F12** on the
Anonymail page, choose **Console**, and paste this (type `allow pasting` first if the browser
refuses):

```js
JSON.parse(atob(document.cookie.match(/CF_Authorization=([^;]+)/)[1].split('.')[1].replace(/-/g,'+').replace(/_/g,'/'))).aud
```

The AUD tag isn't secret, but the cookie is your sign-in session: don't share the whole cookie.

**Configuration.** `Copy-Item wrangler.sample.jsonc wrangler.jsonc` and replace every `<…>`: the
app hostname in `routes`, `database_id`, `ALIAS_DOMAINS`, `ACCESS_TEAM_DOMAIN` (host name only,
no `https://`), `ACCESS_AUD`, and `CF_ACCOUNT_ID` (from `npx wrangler whoami`). Then
`npm run db:migrate` and `npm run deploy`. (If you use the scripts later, they rewrite this
file from `deploy.config.psd1`.)

**The Worker's API token.** **My Profile** > **API Tokens** > **Create Token** > **Custom token**.
Name it `Anonymail Worker`, with one permission: **Account** | **Email Routing Addresses** |
**Edit**, for your account, and no IP filtering. Then `npx wrangler secret put CF_API_TOKEN` and
paste it. Use an API token, not the Global API Key.

**Catch-all.** Open the alias domain > **Email** > **Email Routing** > **Routing rules** >
**Catch-all address** > **Edit**. Action **Send to a Worker**, destination `anonymail`. Save, and
make sure it's **enabled**.
