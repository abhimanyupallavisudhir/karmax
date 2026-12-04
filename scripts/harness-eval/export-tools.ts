// Exports what the karmax_control MCP fixture serves, from production code:
// tavya's tool list (PLATFORM_TOOL_SCHEMAS, as a remote turn offers it) and
// Freehand's system-prompt addendum (freehandInstructions) naming the absolute
// command, as tavya gives it. usage: npx tsx export-tools.ts <dir>
import fs from 'node:fs';
import path from 'node:path';
import { PLATFORM_TOOL_SCHEMAS } from '../../src/agent/tools.ts';
import { freehandInstructions } from '../../src/agent/freehand.ts';
import { CONTROL_SERVER_NAME } from '../../src/agent/control-bridge.ts';
import { TODO_GUIDE } from '../../src/agent/prompt.ts';

const dir = process.argv[2]!;
fs.writeFileSync(path.join(dir, 'tools.json'), JSON.stringify(PLATFORM_TOOL_SCHEMAS, null, 1));
fs.writeFileSync(path.join(dir, 'freehand-addendum.md'),
  freehandInstructions('', [CONTROL_SERVER_NAME], `${dir}/freehand/bin/python -m freehand`).trim() + '\n');
// The tool part of tavya's system prompt (TOOLS_PREAMBLE, not exported, read
// from its source) and TODO_GUIDE: what every harness is told about these tools.
const source = fs.readFileSync(new URL('../../src/agent/prompt.ts', import.meta.url), 'utf8');
const body = /const TOOLS_PREAMBLE = `([\s\S]*?)`;\n/.exec(source)![1]!;
const preamble = new Function('BRAND', `return \`${body}\`;`)('tavya') as string;
fs.writeFileSync(path.join(dir, 'tavya-preamble.md'), `${preamble.trim()}\n${TODO_GUIDE.trimEnd()}\n`);
console.log(`${PLATFORM_TOOL_SCHEMAS.length} tools`);
