# tavya CLI — release notes

Each release's section here becomes its GitHub release's notes (`cli-v<version>`).
Patch releases without a section carry fixes only.

## 1.22.0

**A page waiting for your OK says so.** When an agent's page in tavya's
browser is stopped on its way to a site agents may not use, the tab now shows
a short tavya page that names the site and why, instead of Chrome's "This page
has been blocked by Chrome". Once the site is open to agents, the tab goes on
to where it was heading by itself.

## 1.21.0

**`tavya task finish`.** The button that ends a task's Review is now called
Finish (it was Confirm), and so is the command: `tavya task finish [<task>]`
lands the task's work, or accepts its report, and ends the task. `tavya task
confirm` still works, so scripts that use it need no change; it is just no
longer listed in the help or offered by Tab.

## 1.20.0

**Bank sign-ins in tavya's browser.** When a bank asks for "the 2nd, 4th and
6th digits of your PIN" or a letter of your memorable word, an agent types
just those characters from your vault, one box or dropdown each, without
seeing them. Each box stays blank in screenshots and in what the agent reads
of the page.

## 1.19.1

**Agents tick boxes where you would.** Many sites hide a checkbox itself and
show its label instead (Gmail's filter options do). An agent's click in
tavya's browser now lands on that label, so the box is ticked and the panel
it is in stays open; before, the click fell outside the page and Gmail closed
its panel. A button covered by something else (a cookie banner, a dialog) is
no longer pressed through it: the agent is told what is in the way. And when
an agent sets a checkbox or picks from a site's own dropdown (a birthday's
Month, say), tavya checks the page took it instead of reporting it done.

## 1.19.0

**tavya's browser stays behind your windows.** New agent pages open in a tab
behind the one you are looking at, and tavya's window no longer jumps in front
of your own windows when an agent opens a page. Checkouts whose card fields
check themselves when you leave them (as many payment forms do) are ready
when the agent presses Pay, even while you work in another window.

**A click says what happened.** After an agent clicks, tavya tells it what
followed within two seconds: a new page, a new tab, a download, a request, or
a change on the page. When nothing followed, or something covered the button,
the click shows as "no effect" in your browser's log and the agent is told
not to press a Pay or Order button again blindly.

## 1.18.0

**Use a task's tab from anywhere.** Show tab (and every tab link an agent
sends you) now opens the page live in tavya, and you can use it there: click,
scroll, type, paste, enter a code. It works the same from your phone. On the
computer where tavya's browser runs, its window also comes to the front where
your desktop allows it (X11, Sway, Hyprland, KDE); elsewhere tavya names the
window to switch to: *tavya — your account*.

## 1.17.0

**No more warning bar in tavya’s browser.** Its window no longer opens with
Chrome’s grey “You are using an unsupported command-line flag” bar. Sites still
see the ordinary Chrome it is, so Google’s sign-in still works there, and the
window still has its “tavya — <account>” title.

## 1.16.0

**Show tab works from your phone.** When you open a task's tab from another
device, tavya's browser now restores its window if it was minimised and keeps
painting it when other windows cover it, so you see the page instead of
waiting. When it still can't send a picture, for example because the screen is
locked, it says so within five seconds.

## 1.15.0

**Agents can pay at checkouts whose expiry is a dropdown.** When an agent
fills your card into a checkout in tavya’s browser, a Month, Year or Country
dropdown now gets the right choice (Tello’s, for one, used to stop the
payment at the month). The card is still typed without the agent seeing it.

## 1.14.0

**Agents act freely in tavya’s browser.** Nothing an agent does in tavya’s
browser on your computer asks you any more: no question before a purchase, a
download or a click. What is signed in there is what you or the vault put there
for agents.

## 1.13.0

**Agents can upload large files in tavya’s browser.** A Store package, a video
or a disk image of up to 5 GB now reaches a page’s file field, “Select file”
button or drop zone (it used to stop at 10 MB). `tavya relay` downloads the
file in the background into a private folder of its own, checks every piece and
the whole file, picks up where it stopped after a dropped connection or sleep,
and keeps 2 GB of your disk free. The page then reads the file from your disk,
as if you had chosen it. Each file is deleted once the tab that got it closes,
after a day, or when the relay stops. Agents may send at most 15 GB a day to
your computer, so your connection stays yours.

## 1.12.0

**Agents can choose files for you in tavya’s browser.** A site’s “Select file”
or “Browse” button (the Chrome Web Store’s “Add new item”, whose real file
field is hidden), a drop zone, or a page that asks through its own file picker
now gets the file an agent gives it, from the agent’s own computer, without a
file dialog on your screen. Several files at once where the page takes several.
Your Autonomy settings decide uploads as before.

**Pop-ups no longer stop agents.** An “Are you sure?” box, an alert or a
“Leave site?” question used to freeze the page for agents; they now see it and
answer it, and an OK that deletes or pays asks you first, as clicking that
button would. Agents can also open menus that show on hover, drag cards and
sliders, fill date and time pickers, and bring back a file a page downloads
(where you let agents download there).

**tavya updates itself.** `tavya relay` fetches each new release as it comes
out, checks it against both npm and the GitHub release before keeping it, and
moves to it while no agent is using it; every `tavya` command then runs the new
one. No more `npm install` by hand. `TAVYA_NO_AUTO_UPDATE=1` turns it off.

## 1.11.0

**Show tab.** When a task waits on you while its page is open in tavya’s
browser on your computer, its question in tavya (the conversation, For you and
its Status card) has a **Show tab** button: it brings that window to the front
with the page showing. Agents can also link a page in what they write
(“finish signing up in [the Trello tab](…)”); the link is the same button.

## 1.10.0

**tavya’s browser, shared with the tavya app.** The desktop app (1.2.0) can now
open tavya’s browser too, on the very same profile under the CLI’s config
directory. Only one of them runs it for an account at a time:

- If the app already has it open, `tavya relay` says so (“tavya’s browser is
  open in the tavya app: your agents use that one.”) and opens nothing. Once
  the app lets it go, the relay opens it by itself.
- The other way round, the app says “open in tavya relay” and waits.

## 1.9.0

**tavya’s browser on your computer.** `tavya relay` now also opens a Chrome
window of its own for your agents, one per signed-in account, titled
`tavya — <account>`. Sign in to sites there once, as you would in any browser.
Agents then use it for what a cloud computer can’t do: sites that turn cloud
computers away, Chrome Web Store pages (no extension may touch them), and
anything else the tavya extension can’t reach.

- Your Autonomy settings decide every action it takes, exactly as in your own
  browser with the extension: the same sites, the same cards for purchases,
  security changes and sensitive sites, and the same Stop.
- It runs on a profile of its own under the CLI’s config directory, never your
  everyday Chrome profile. Chrome is driven over a pipe only the relay holds, so
  no debugging port is open on your computer, not even on localhost.
- Closing its window stops it. A sleep or a network change heals by itself:
  agents waiting on it carry on when it is back.
- It finds Chrome, then Chromium, then Edge (macOS, Windows, Linux).
  `TAVYA_BROWSER=/path/to/chrome` picks another. `--no-tavya-browser` keeps the
  relay to routing browsing only. It is not opened for `--service`, for a
  `TAVYA_TOKEN` relay, or on Linux without a display.
- It needs a sign-in you made yourself, with nothing held back (`tavya login`).

## 1.8.0

**`tavya pull` brings your commits along.** When you have commits GitHub doesn't
and GitHub has commits you don't, `pull` now puts yours on top of GitHub's
(`git rebase`), as long as the checkout is clean. If they conflict, nothing is
changed and `pull` prints the exact commands to resolve it by hand. With
uncommitted changes it leaves the checkout alone and says how to commit them.

**`tavya push` says what to do when GitHub is ahead:** “GitHub has commits you
don't have; run `tavya pull`, then `tavya push`.”, instead of git's hints. Its
warning about uncommitted changes now gives the command to commit them.

**Workspaces from before 1.5.0 act as the right account.** Such a workspace
recorded no account, so with a second account signed in it acted as whichever
was active, and `pull` failed with a bare “Not found”. Now the first command in
it uses the account that can see the project, says so, and records it in
`.tavya/workspace.json`.

**“Not found” always says what.** A project, task or path that can't be found
is named, with the account that asked and, if another of your accounts can see
it, the command to use that one (`tavya pull --account …`).

## 1.6.0

**Tab completes everything.** Commands and their subcommands (`tavya task l<Tab>`
offers `list` and `logs`), each command's own flags, and their values:

- your account names after `--account`, `use` and `logout`;
- your projects after `--project`, `clone` and `open` (`acme/site`), and their
  tasks after `#` (`acme/site#12`);
- recent tasks wherever a task goes (`task show`, `attach`, `fork`, …): by
  number in a workspace, with each task's title beside it in zsh and fish;
- secret names for `secrets rm`, data for `diff`, repositories for `--repository`;
- the choices of `--format`, `--region`, `--computer`, `--network`, `--type`, …;
- files and folders where a path goes, and nothing (not file names) after a
  free-text flag such as `--name` or `--title`.

It answers from this computer alone, in about 50 ms, and never waits on the
network. Projects, tasks and secret names come from a small cache that ordinary
commands fill as they run (`tavya projects`, `task list`, `secrets list`, opening
a task…); when it is missing or old, Tab starts one quick refresh in the
background for the next Tab. `--account` or `TAVYA_ACCOUNT` on the line decides
whose projects and tasks are offered.

**Turning it on.** `tavya completion --install` finds your shell and adds one
line to its rc file (`~/.bashrc`; `~/.bash_profile` on macOS; `~/.zshrc`), or
writes fish's completions file; run again, it changes nothing. `tavya completion
--check` says whether it is on and working, and `tavya completion` alone names
your shell and the line to add. `tavya login` mentions it once.

- zsh: works without `compinit` in your `~/.zshrc` (plain macOS zsh), and as a
  file `_tavya` in your `$fpath`.
- bash: works with macOS's bash 3.2. Use `eval "$(tavya completion bash)"`
  (bash 3.2 silently ignores `source <(…)`). If you added 1.5.0's script with
  `tavya completion bash >> ~/.bashrc`, `--install` puts the new line after it.

**Flags belong to their commands.** Each command now accepts only its own flags
(and the global ones): a flag another command takes is an error instead of being
ignored. `tavya task cat --offset` and `tavya task files|cat|grep --attempt <n>`
now work (before, `--offset` was refused and `--attempt` took no number).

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
