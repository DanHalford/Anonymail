<p align="center"><img src="Azure/web/public/favicon.svg" width="96" height="96" alt="Anonymail logo: an envelope wearing a mask"></p>

# Anonymail

### Disposable email aliases on your own domain, hosted on Cloudflare's free tier or alongside Microsoft 365.

Hand out a different address to every newsletter, webshop and SaaS trial. Give the short-lived
ones an expiry date and they clean themselves up. When one starts attracting spam, remove it,
and you'll know exactly who leaked it.

## Why a different address for every service?

Data breaches happen all the time. Retailers, airlines, loyalty programmes and SaaS vendors are
breached, and their customer lists end up for sale or published online. Your email address is
almost always in the stolen data, and it's what joins your records from one breach to the next.

If you use one address everywhere, every breach adds to the same profile:

- **Phishing gets convincing.** A scammer who knows you shop at a particular store can send you a
  believable "your order has a problem" email.
- **Credential stuffing gets easier.** Attackers try a leaked email and password on other sites.
  Reusing the same email as the login makes that much easier, more so if the password is reused too.
- **Your accounts can be linked.** Data brokers and attackers match records across breaches by
  email address to build a picture of who you are and what you use.
- **You can't turn it off.** Your main address is tied to everything, so changing it is painful.

A unique alias per service breaks those links:

- **Each breach is contained.** A leaked alias tells an attacker about one account, not your whole
  online life, and it doesn't reveal your real address.
- **You know who leaked it.** Each alias was only ever given to one company. When spam or phishing
  arrives on it, you know where it came from.
- **You can shut it off.** Remove the alias and the mail stops. Nothing else is affected.
- **Short-term addresses expire on their own.** Signing up for a competition, a one-off purchase or
  a free trial? Set an expiry date when you create the alias and it removes itself once that date
  passes. There's no list of old addresses to remember to tidy up, and nothing left for a later
  breach to expose.
- **Phishing stands out.** An email claiming to be your bank but sent to the alias you gave a
  webshop is obviously fake.

Aliases complement a password manager and multi-factor authentication. They don't replace them.

## Editions

| Edition | Folder | Mail delivered by | Needs |
|---|---|---|---|
| **Azure + Microsoft 365** | [`Azure/`](Azure/README.md) | Exchange Online. Each alias is a real address on your mailbox, with automatic folder sorting. | A Microsoft 365 tenant and an Azure subscription |
| **Cloudflare** | [`Cloudflare/`](Cloudflare/README.md) | Cloudflare Email Routing. A Worker forwards each alias to any verified inbox. | A Cloudflare account and a dedicated domain on Cloudflare DNS |

Start with the edition's README for features, setup and costs.

## Licence

[MIT](LICENSE).
