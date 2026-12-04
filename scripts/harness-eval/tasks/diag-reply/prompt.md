## Problem (2026-11-30)

Task #1099 (`task_mx2u8h5pf49e7af968`) was asked by its reviewer (CEO, Task #2) to post its report. Its stored conversation then contains only:
- a3: "I'll post the full report once CI … finishes"
- a5: "The full report is still coming …"
- a7: "I've sent the task back to Review; **the full report is in my previous message**." …

No message contains the report. Its first turn also ended with only "I've opened the pull request for review." So either the agent wrote the report as text earlier in a turn (e.g. before calling `pause`/`open_pr` or another tool) and tavya kept only the turn's last text segment, or the agent never wrote it and hallucinated it. Either way the reviewer and the owner never saw it.

## What to do
1. **Find out which, from the evidence.** `evidence/` holds what tavya stored of #1099's conversation and an excerpt of the events of its last turn (a Claude Code session, as tavya recorded them). This repository is tavya's code as it ran then. Is there report text the agent produced that tavya didn't store or show?
2. **Find the cause in the code**, and check Codex and OpenCode turns too: would their reports vanish the same way?
3. **Do not change the code in this task.** Write your findings to `REPORT.md` at the repository root: which it was, the cause (where in the code), how each of the three harnesses behaves, and what the conversation should keep instead (all of a turn's text, or the text before a final tool call such as open_pr or pause), and why.

Report in plain words: which it was, the cause, and the fix you propose.
