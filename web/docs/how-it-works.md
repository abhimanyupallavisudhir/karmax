# How it works

The few ideas behind tavya — organizations, projects, tasks, agents, computers, Memory and authorization — each in a paragraph. The [glossary](/docs/glossary) says every other word in a sentence.

## Organizations and projects

An **organization** is a team: its people, billing, agent accounts, passwords and payment cards. A **project** belongs to one organization and is one task list, with its repositories, data, secrets and Memory. Its **Files** tab shows the repositories, Memory and data as one folder tree, laid out as a task's world has them; a file or folder can be shared by public link when the organization allows it. Under the tree, **Artifacts** gathers the files tasks attached for review: what running tasks attach now, and the latest of what finished ones left. **Files** in the sidebar does the same for the whole organization, with a folder per project.

## Tasks

A **task** is one piece of work, done by an agent or a person. It moves through **Working → Review → Landing** (merging), then ends. A task can start sub-tasks and wait for them, wait for another task, or run on a schedule. **Queues** show the agents waiting for a free slot and the changes waiting to merge, in an order you can change.

## Agents

A task's main agent does the work. Its questions go to the **Responder**, which is you by default or an agent you choose. At **Review**, each review step is a person or an agent. Anyone can call in more agents with **@**. They all share one conversation and take turns. Claude Code, Codex and OpenCode are supported, using your subscriptions or API keys.

## Computers

Each task runs on its own cloud **computer** (its *world*, in the API) with the project's repositories, Memory, data and secrets, including the files Git ignores. Choose its size per task, or grow it while the task runs. An idle computer is saved and stopped, then restored where it left off. Open a world's web server in your browser with **Live preview**.

## Data

**Data** is a project's files that do not belong in Git: datasets, databases, model weights. It is versioned. A task works on its own copy, and its changes become the next version when the task lands.

## Memory

Each project and organization has a **Memory** of skills, facts and prompts that agents read before working and update as they learn, kept in Git. Type **[[** in a task to point an agent at a page.

An agent that works for days (a **long-running** task) also keeps its own **working memory**: its plan, open threads and decisions, one page of the project's Memory. Each fresh session starts from it, and you can read and edit it on the task's page.

## Access

Agents work with real accounts, within limits you set:

- **The vault**: logins, keys, saved browser sessions and passkeys, stored encrypted or read from a connected password manager.
- **Your 1Password or Bitwarden, live**: link one on **Profile → Vault & payments** (or, for the team, under **Settings → Vault & payments**) and add items from it. tavya reads an item from the password manager only when a task uses it, and keeps it only until that task ends, encrypted, so it can be hidden from the conversation. 1Password needs a *service account* token (1Password → Developer → Service accounts) that can read only the vaults tavya should see. Bitwarden needs a *Secrets Manager machine account* access token, with read access to only the projects tavya should see, and your Bitwarden organization ID (in the Secrets Manager address, `…/sm/<ID>`).
- **Payments**: cards with a budget per task; spending above it waits for approval.
- **Apps**: connected services (GitHub, Slack, Google…), each through its official MCP server where it has one, else Composio.

You choose which of these each task may use.

## Authorization

People and agents follow the same rules. Each has a role (Viewer, Developer, Project maintainer, Administrator, Super-administrator, or a custom one) in a project or organization. A task's agents never get more than the person who started it. When an agent needs more, it asks: every access request says who decides it, and why. Everything you can do in the console, an agent can do through the API and MCP.

## Plans and storage

Your plan sets how many agents run at once and how much storage you get. See [Pricing](/pricing).
