#!/usr/bin/env node
// Prints the project wiki's `glossary` page from web/site.js's glossary, the words
// the console's ⓘ tips, /docs/glossary and `tavya glossary` say. After changing the
// glossary: node scripts/glossary-wiki.mjs > <wiki checkout>/glossary/SKILL.md
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../web/site.js');
const context = vm.createContext({});
vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
const site = context.KarmaxSite;

process.stdout.write(`---
name: Glossary — tavya's words in plain language (what the console's ⓘ tips say)
description: "Read before explaining a tavya idea to a person (an authorized agent, the Responder, a repeatable task, data, the Inbox…), writing UI or docs text that names one, or adding a new idea: cite these words, and add one here (web/site.js) instead of inventing another name."
labels: [glossary, ui, docs, agents]
importance: 200
---
Status: generated from \`web/site.js\` (\`glossary\`) by \`node scripts/glossary-wiki.mjs\`; edit there, not here. The same words are the console's ⓘ tips (\`conceptTip\` in web/app.js), [/docs/glossary](https://tavya.io/docs/glossary), \`tavya glossary [word]\` and the API catalog's \`glossary\` note. Why it exists and what is still inconsistent: [[reviews/concept-consolidation]]. Design-level terms (lease, view-model, config home…): [[SPEC/15-glossary]].

Rule: one idea, one name, one sentence. A new user-visible idea gets an entry before it ships, and its ⓘ says \`conceptTip('<id>')\` (tests/glossary.test.ts fails otherwise). "Also" lists the other names people meet for it (API, CLI, search, code), so a reader can map them.

${site.glossaryList()}
`);
