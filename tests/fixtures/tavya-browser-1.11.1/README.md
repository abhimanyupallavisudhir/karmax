`policy.js` and `sites.json` of **tavya's browser on a computer as CLI 1.11.1 runs it** (npm `@tavya/cli@1.11.1`, built
from karmax commit b9390b07; the desktop app before 1.4.0 runs the same). Tests that stand in for that browser use them
to decide as it does: from before simple permissions (#1796), it judges payments, banking, government, accounts and
password sites by its own categories and opens one only when tavya's policy names it (tavya-error df96fe87b088163d).
Keep them until no CLI older than 1.12.0 and no desktop app older than 1.4.0 connects.
