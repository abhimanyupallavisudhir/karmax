// A Responder a task inherited from the task whose agent created it is shown on
// Parameters with where it came from: "from #N", its tip naming that task, and
// a click opening it. A Responder of its own, or one from Task defaults, is not.
// Run: node web/responder-inherited.test.cjs
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

function extractFn(name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`${name} not found`);
  let depth = 0;
  const open = src.indexOf('{', start);
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`unterminated ${name}`);
}
function extractConst(name) {
  const start = src.indexOf(`const ${name} =`);
  if (start < 0) throw new Error(`${name} not found`);
  return src.slice(start, src.indexOf(';\n', start) + 1);
}
global.esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
global.S = { paramEditDrafts: {}, paramEffective: { taskId: 't1', fields: {} } };
global.taskUrl = (id, rec) => `/acme/p1/tasks/${rec?.num ?? id}`;
global.paramEffective = (v, name) => S.paramEffective.fields[name];
global.paramSourcePlace = () => ({ href: '/settings#project-defaults', words: 'the project’s Task defaults' });
global.displayParam = (f, value) => JSON.stringify(value);
eval(`global.PARAM_SOURCE_LABEL = ${extractConst('PARAM_SOURCE_LABEL').replace(/^const PARAM_SOURCE_LABEL =/, '')}`);
for (const fn of ['numberedTaskTitle', 'paramSourceHtml']) eval(`global.${fn} = ${extractFn(fn)}`);

let pass = 0;
let fail = 0;
const ok = (condition, message) => condition ? pass++ : (fail++, console.error('FAIL:', message));
const responder = { name: 'responder', type: 'responder', label: 'Responder' };
const creator = { createdBy: { kind: 'task-agent', taskId: 'src', role: 'do' }, task: { id: 'src', projectId: 'p1', num: 1607, title: 'Mirror cache' } };
const view = { taskId: 't1', creator };
const inherited = { params: { responder: { kind: 'agent', provider: 'claude' }, _responderFrom: 'src' } };

S.paramEffective.fields.responder = { value: inherited.params.responder, source: 'task' };
const chip = paramSourceHtml(responder, view, inherited, true);
ok(/>from #1607</.test(chip), `names the task it came from: ${chip}`);
ok(chip.includes('title="Copied from #1607 Mirror cache, whose agent created this one"'), `its tip says why: ${chip}`);
ok(chip.includes('data-href="/acme/p1/tasks/1607"') && chip.includes('data-link-label="Open"'), 'a click opens that task');
ok(paramSourceHtml(responder, view, inherited, false).includes('from #1607'), 'shown on a fixed Responder too');

// Its creator out of reach (another project the reader cannot read): said without naming it.
const unnamed = paramSourceHtml(responder, { taskId: 't1' }, inherited, true);
ok(/>inherited</.test(unnamed) && unnamed.includes('Copied from the task, whose agent created this one'), `unnamed: ${unnamed}`);

// Edited here: the task's own now, no chip.
S.paramEditDrafts.t1 = { dirtyNames: ['responder'] };
ok(paramSourceHtml(responder, view, inherited, true) === '', 'an edit in progress is the task’s own');
S.paramEditDrafts = {};

// A Responder of its own, or from Task defaults: as before.
ok(paramSourceHtml(responder, view, { params: { responder: { kind: 'human', audience: ['@creator'] } } }, true) === '', 'its own: no chip');
S.paramEffective.fields.responder = { value: { kind: 'human', audience: ['@team:ops'] }, source: 'project' };
ok(/>from project</.test(paramSourceHtml(responder, view, { params: {} }, true)), 'from Task defaults: as before');
ok(!/from #/.test(paramSourceHtml({ name: 'confirm', type: 'confirmer', label: 'Review route' }, view, inherited, true)), 'only the Responder');

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
