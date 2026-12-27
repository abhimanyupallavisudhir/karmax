# Security architecture

How tavya protects the logins, keys and cards agents use: blind-use filling, vault encryption and key handling, one permission engine for people and agents, spend budgets, isolated computers, and an honest account of what the operator of a hosted installation can and cannot read today.

Every claim below names the code that implements it. tavya is open source ([AGPL-3.0](https://github.com/abhimanyupallavisudhir/karmax/blob/master/LICENSE)), so you can check each one, or [run it yourself](/docs/self-hosting).

## At a glance

| Layer | What it does | Code |
|---|---|---|
| Blind use | Types a login or card into a page for the agent; the value is never in a tool result | [`fill.ts`](https://github.com/abhimanyupallavisudhir/karmax/blob/master/src/autonomy/fill.ts), [`card-fill.ts`](https://github.com/abhimanyupallavisudhir/karmax/blob/master/src/autonomy/card-fill.ts) |
| Vault | AES-256-GCM, a data key per owner, each entry bound to its owner and name | [`vault-crypto.ts`](https://github.com/abhimanyupallavisudhir/karmax/blob/master/src/autonomy/vault-crypto.ts), [`vault-keys.ts`](https://github.com/abhimanyupallavisudhir/karmax/blob/master/src/autonomy/vault-keys.ts) |
| Deployment keys | Sealed by AWS KMS on tavya.io, bound to the secret's name and the installation | [`sealed-secrets.ts`](https://github.com/abhimanyupallavisudhir/karmax/blob/master/src/config/sealed-secrets.ts) |
| Permissions | One `authorize()` for people and agents; an agent is re-checked against its starter on every call | [`authz/engine.ts`](https://github.com/abhimanyupallavisudhir/karmax/blob/master/src/platform/authz/engine.ts), [`tokens.ts`](https://github.com/abhimanyupallavisudhir/karmax/blob/master/src/platform/tokens.ts) |
| Money | Per-task budgets, approval above them, reservations under a database lock | [`payments.ts`](https://github.com/abhimanyupallavisudhir/karmax/blob/master/src/autonomy/payments.ts) |
| Compute | A cloud computer per task; untrusted previews and agent mail on another domain | [`deployment.ts`](https://github.com/abhimanyupallavisudhir/karmax/blob/master/src/config/deployment.ts) |

## Blind use: logins and cards typed in for the agent

Each vault item has two policies: **Blind use** (Automatic or Ask) and **Agent sees** (Never, Ask or Automatic). They are enforced on the server for every request ([`vault-items.ts`](https://github.com/abhimanyupallavisudhir/karmax/blob/master/src/autonomy/vault-items.ts)); **Never** is checked first, so no approval overrides it for an agent.

- **Logins** (`fill_credential`). tavya drives the agent's browser over the Chrome DevTools Protocol. In an isolated script context it checks the page, then writes the value into the field. The page must be `https` (or `http` on loopback), its host must be one of the item's domains or a subdomain of one, and fields inside frames are refused. An item with no domains cannot be filled. The origin is checked before the secret is read and again in the same call that writes it, so a redirect in between fills nothing. The tool answers `{filled: true, origin}`, never the value.
- **Cards** (`fill_payment_card`). A card is filled only for an approved or within-budget spend by the same task and agent, on the merchant domain that spend named, within 30 minutes and at most three tries. The checkout page's origin is checked before typing, and the number and CVC are masked once typed, so a screenshot or snapshot of the form does not show them.
- **Reveal.** Only **Agent sees** hands an agent the plain value (`get_credential`), and then it travels to the model provider. With **Ask**, each reveal waits for approval.
- **Scrubbing.** Secret values known to a task are replaced with `[redacted]` in what tavya stores and serves: agent replies, events, results, terminal output and conversation downloads ([`activity.ts`](https://github.com/abhimanyupallavisudhir/karmax/blob/master/src/agent/activity.ts)). Raw, JSON-escaped, URL-encoded and base64 forms are matched. Values under 8 characters are not.

Blind use keeps secrets out of tool results and transcripts, and a login is never typed on another site. It does not stop an agent that has gone wrong:

- **A filled login** sits in a page of a browser the agent controls. The agent can read the field through the browser's debugging port from its own commands, which the redaction does not see; run a script in the page that sends the value to another server (the tool's answer is redacted, the request is not); or press the site's own "Show password" and take a screenshot, whose pixels are not redacted.
- **Subdomains.** A login fills on its domains and their subdomains. Save it for the site's own sign-in host (`accounts.example.com`), never for a host whose subdomains are other people's pages (`github.io`, `herokuapp.com`): such a page would receive it.
- **API keys, SSH keys and .env files** under blind use arrive in the computer's environment when a turn starts. The agent's commands can read them and send them anywhere; there is no site lock.
- **2FA:** blind use gives the agent current one-time codes, never the 2FA secret.

Choose who may run agents with which items accordingly.

## The vault: encryption and keys

- **Entries.** Each secret is encrypted with AES-256-GCM under its owner's data key. The owner is an organization, a person, or the installation. The additional authenticated data is the owner and the entry's name, so a ciphertext moved to another entry or owner does not decrypt.
- **Data keys.** Each owner has its own random 256-bit data keys. Each is wrapped with AES-256-GCM under the key-encryption key, also bound to its owner. Data keys can be rotated one owner at a time. Deleting an organization or closing an account destroys its keyring, so copies of its ciphertext stop opening.
- **The key-encryption key** is the installation's vault key. Backups leave it out unless asked, and a restore checks it before replacing anything.
- **Sealed deployment secrets.** On tavya.io, the vault key, the session-signing secret and the computer-reference key have been sealed by AWS KMS since 2026-12-10. The encryption context binds each sealed value to its secret's name and to the installation's host. The app asks KMS to open them once, at start, and the IAM policy admits only the production server's address. A disk image, snapshot or backup of that server cannot open them alone.
- **Password managers.** A 1Password or Bitwarden item linked as a reference is read live when a task uses it. The value used is kept, encrypted under its owner's key, until the task is done or cancelled, and then deleted ([`settled-requests.ts`](https://github.com/abhimanyupallavisudhir/karmax/blob/master/src/platform/settled-requests.ts)). A task that failed keeps it until it is done or cancelled, because recovery may resume it.

## One permission engine, bound live

- **One function.** Every "may X do Y?" in the API, the console and the agents' tools goes through `authorize(principal, action, scope)`, which answers with its reasons and with who could grant what is missing. People, task agents, Authorizers and the system are principals of the same engine. Agents get no rules of their own.
- **Attenuated and live.** A task's agent acts for the person who started the task, never with more. Its token is checked against that person's current capabilities on every call, so removing someone's access narrows their running agents at once, mid-turn. Capabilities someone else approved for the task are kept for that turn. They lapse if the approver loses the authority.
- **Personal items.** Your personal logins, cards and app accounts are owner-only: only you, or your own Authorizer, approve their use. An organization's administrators cannot reveal them ([`rules/personal.ts`](https://github.com/abhimanyupallavisudhir/karmax/blob/master/src/platform/authz/rules/personal.ts)).
- **Ask, don't fail.** An agent that lacks something asks for it. The request goes to the task's Authorizer and is recorded with who decided.

## Money: budgets, approvals, atomic reservations

- A task, and each agent in it, has a budget. A payment within it is reserved and goes ahead. Above it, the task waits for an approval. Parent tasks' budgets cap their sub-tasks.
- A payment larger than what is left of a card's limit is refused on a person's own card. On an organization's card it waits, saying which card's limit to raise and by how much, until someone who manages payments raises it to match the bank (**Raise limit and pay**). A card limited to some domains is refused on any other site.
- The decision and the reservation happen in one transaction under a lock on the cards, spend and approval-budget tables (`BEGIN IMMEDIATE` on SQLite, a table lock on PostgreSQL). Two agents cannot both spend the last of a budget.
- tavya does not issue cards. You save a virtual card from your bank, whose limit is the hard ceiling. [Give an agent a card with a budget](/docs/agent-payments).

## Computers and untrusted content

- **A computer per task.** A hosted installation runs every task on a cloud computer: an E2B or Daytona sandbox, or a VM on Fly.io, Hetzner, AWS or Google Cloud. It refuses the local kinds (worktrees, containers on the host). A task's agents share their task's computer; tasks never share one. You can bring your own cloud account, so the computers run under your control.
- **Network.** Outbound access is unrestricted by default. An organization can restrict E2B and Daytona computers to an allowlist of domains and addresses.
- **Previews and agent mail on another domain.** Live previews of what agents build (`p-<id>.tavyausercontent.com`) and agents' mailboxes use a separate registrable domain, so a tenant's page shares no cookies or storage with the console. A hosted installation refuses to start unless its preview origin is `https` and differs from the console's. The console's session cookie is host-only, `HttpOnly` and `SameSite=Lax`. Older preview links under `*.preview.tavya.io` still resolve; that cookie is not sent to them.
- **Open source.** The code above is the code tavya.io runs, under the AGPL-3.0.

## What is recorded

Each use of a vault item, each reveal, each card fill and each break-glass read is written to tavya's audit log with its task, and kept for 365 days. You see your tasks' requests, spends and who decided them on the tasks themselves, and how often each item was used in **Vault & payments**. The audit log itself is readable only by the installation's operator today.

## The trust boundary

What protects your secrets on tavya.io today, and what does not:

| Who or what | Can read your vault secrets? |
|---|---|
| A stolen database dump or backup | No: entries are encrypted, and backups leave out the vault key |
| A copy of the server's disk or a snapshot | No: since 2026-12-10 the vault key on it is sealed by AWS KMS, which only that server can call |
| Another organization, or a person without `credential:reveal` | No: refused by the permission engine |
| Your organization's Super-administrators | Yes, the organization's items (an item set to **Never** included), never members' personal items |
| An agent without **Agent sees** | Not through tavya's tools; see the caution under Blind use |
| The model provider | Only values an agent was allowed to see |
| tavya's staff through the console or API | Not in organizations they are not members of. A break-glass read of one item writes an audit row first and never reaches personal items; joining your organization or taking a role in it is visible to its members |
| Whoever has root on the running production server | **Yes.** The running app holds the vault key in memory to use secrets while you are offline, so root on that host can decrypt them |

Agents use your secrets while you are away, so a machine other than yours must be able to decrypt them. No service that acts with your secrets while you are offline is blind to them, and tavya is not either. The next steps are proxies that add API keys outside the agent's computer, keys you hold in your own cloud account, and an attested broker whose code is published. Until they ship, this page says only what is true now. If that boundary is too wide for you, [host tavya yourself](/docs/self-hosting), where you hold the keys.

## Report a vulnerability

See the [Security policy](/legal/security) for responsible disclosure and how incidents are handled.

## Next

- [Give an agent a card with a budget](/docs/agent-payments)
- [How it works](/docs/how-it-works)
- [Host tavya yourself](/docs/self-hosting)
