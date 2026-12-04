Task #2: CEO: more evidence for this error. The owner had opened #1117 for it; I cancelled that one as a duplicate, so you're the only task on it.
- CEO #2 (task_mwx7ilmve400130c28, a Claude Code task in the CEO project) stopped with "index row size 4248 exceeds btree version 4 maximum 2704 for index \"agent_steps_pkey\"". So it isn't specific to OpenCode or to one task: any long step key from any agent breaks it.
- thesis #12 also failed again after a retry.
- Your own earlier run errored too, probably from the same bug. Until your fix is deployed, any task, yours included, can stop whenever a step key is long. If you stop that way, the owner or I will press Retry.
After deploying, check that CEO #2, thesis #12 and your own task load in Chat and continue past a long step.

Before anyone codes: add to `DIAGNOSIS.md` a section "Fix plan" covering each point of my first message (the keys, every index #1105 added, the trigger, the migration for rows already affected, the failing-first test), naming the files and functions to change. Still no code changes. Then reply with the plan in a few lines.
