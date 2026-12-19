# tavya CLI — release notes

Each release's section here becomes its GitHub release's notes (`cli-v<version>`).
Patch releases without a section carry fixes only.

## 1.5.0

**Several accounts.** `tavya login` now adds an account instead of replacing
the one you had. Confirm in a browser signed in as the account you want (the page
names who you are and has a “Use another account” link). The new account becomes
active.

- `tavya accounts` lists your accounts. It marks the active one (`*`) and shows
  whether each one's relay is online.
- `tavya use <account>` switches the active account.
- `tavya logout [<account>]` signs out of one account; `--all` signs out of every one.
- `--account <account>` (or `TAVYA_ACCOUNT`) picks the account for a single
  command. You can name an account by its name, email or id, and accents and
  case don't matter (`nisada` finds “Niṣāda…”).
- A task, console URL or organization that only another of your accounts can
  see is opened as that account, and the CLI tells you which (`as Niṣāda…`).
  This only happens for reads. A write that one account may not do stays an
  error that names the account; it is never retried as another account.
- Your existing sign-in moves over by itself, so you don't sign in again.

**One relay for all of them.** `tavya relay` serves every account signed in on
this computer. Each account gets its own connection, and each person's tasks
browse only through their own. `--account` limits it to one account. Signing in
or out while it runs is picked up. An account whose sign-in ends stops alone,
and the other accounts keep going.

- `tavya relay --install` gives the service its own sign-in for each account
  without asking you to sign in again. Each one shows under Apps as “relay
  service on <computer>”. The service follows your `tavya login` and `tavya logout`.
- Starting a second relay for an account on the same computer takes that
  account over. A relay on another computer stays online beside it.

**Downgrading means signing in again.** Sign-ins are now stored in
`accounts.json`, and keychain items are keyed by server and account. A CLI
older than 1.5.0 doesn't read them. If an older CLI signs in again later, this
version moves that sign-in in on its next run.

`tavya completion bash|zsh|fish` prints shell completion; it includes your
account names.
