`policy.js` and `sites.json` of the tavya extension **1.0.0** exactly as the Chrome Web Store serves it
(karmax commit 4f4fcdf2, wiki ops/chrome-web-store). Tests that stand in for a person's browser use them to
decide as that browser does: it reads no per-task rules (`policy.tasks`) and takes a site's `ask` for blocked.
Keep them until no published extension is older than 1.3.2.
