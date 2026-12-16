# Pramāṇa: a 600-million-word corpus on a 200 GB disk

How [Pramāṇa](https://indike.org/pramana), an open library of Indian literature and primary sources with 602 million words in 95 languages, was built by tavya agents on cloud computers with 200 GB disks and versioned project data: work a 30 GB cloud session cannot hold.

Pramāṇa is by [@real_mahalingam](https://x.com/real_mahalingam). This page describes the computers and data it was built on.

![Pramāṇa’s home page: Indian literature and primary sources, 602M words in 95 languages]({{origin}}/media/landing/built-pramana.webp)

## What it is

As its [home page](https://indike.org/pramana) counted it in December 2026:

| | Count |
|---|---|
| Works catalogued | 274,428, of which 66,645 with their text |
| Passages | 19.6 million |
| Words | 602 million, in 95 languages |
| Translations and commentaries | 30,467 and 23,869 |
| Inscriptions, sites, monuments, coins and museum objects | over 350,000 records |

Texts come from many projects (GRETIL, SARIT, the Digital Corpus of Sanskrit, SuttaCentral, CBETA, 84000, Wikisource) and OCR'd scans, each credited with its edition and licence. Readers search in any script, browse a timeline, and chart words and texts by century in its [Lab](https://indike.org/pramana/lab). Agents read it through an open API and its own `llms.txt`.

## Why it does not fit a cloud session

Building it means keeping the corpus on disk: about 200 GB in 1.6 million files, beside the code that turns it into the library.

- Claude Code's cloud sessions run with about 4 vCPUs, 16 GB of memory and **30 GB of disk** ([Anthropic's documentation](https://code.claude.com/docs/en/cloud-environments)).
- Codex cloud's documentation gives no disk size. It keeps a task's container for up to 12 hours ([OpenAI's documentation](https://learn.chatgpt.com/docs/environments/cloud-environment)).
- Both start from a Git repository and a setup script. A corpus this size is not something Git holds, and downloading it again for every task would take longer than most tasks.

## How tavya ran it

- **Computers with big disks.** Pramāṇa's tasks ran on virtual machines on Hetzner and Fly.io, with disks of 200 GB and more. A VM keeps its disk while parked, so a task that waits for review does not pay for compute and finds its files where it left them. When a disk filled, tavya grew it in place to fit what the task measurably needed, and the agent carried on. [Cloud computers](/docs/computers)
- **Data outside Git, with versions.** The corpus is **project data**: a folder tree beside the repository, restored into each task's computer and saved, when the task lands, as the next version. Versions are deduplicated, so a version that changes a few files stores only those. [Files Git ignores](/docs/ignored-files)
- **Only what a task needs.** Ten sub-tasks once each restored the whole source folder into a 22 GB disk and filled it. Data can now be marked **on demand**: a task starts without it and fetches just the folders it works on.
- **Work in parallel.** Big jobs were split into sub-tasks, each with its own agent and computer. Each sub-task's data changes are merged back into its parent's copy. If a merge fails partway, it is undone.

## What tavya learned from it

Pramāṇa found tavya's limits first, and each became a fix every project now has:

- Disks that grow on their own when a task runs out of space, instead of failing the turn.
- Restores that resume where they stopped, rather than starting over.
- On-demand data, so tasks that need one folder of a 200 GB corpus fetch one folder.
- Merges of sub-tasks' data that are undone if they fail partway, so a full disk cannot leave half-written files behind.

## Next

- [Cloud computers](/docs/computers)
- [Files Git ignores](/docs/ignored-files)
- [OversightArena: an ML research paper, end to end](/use-cases/oversight-arena)
