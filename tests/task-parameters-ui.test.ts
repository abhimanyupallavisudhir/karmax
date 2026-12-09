import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const app = readFileSync(fileURLToPath(new URL('../web/app.js', import.meta.url)), 'utf8');
// From the field list the section renders (agents called in with @ included).
const start = app.indexOf('function paramFields(v)');
const end = app.indexOf('function paramCurrentValue(', start);
if (start < 0 || end < 0) throw new Error('Could not find the task parameter renderer');
const source = app.slice(start, end);

const state: Record<string, any> = { paramDefaults: {}, paramEditDrafts: {} };
const paramsSection = new Function(
  'taskRecord',
  'schemaFor',
  'paramCurrentValue',
  'displayParam',
  'renderField',
  'eff',
  'esc',
  'S',
  'TERMINAL_STAGES',
  'authorizationLiveKey',
  'paymentsLiveKey',
  'agentParticipantLabel',
  'fieldLabel',
  'renderConfirmerField',
  'renderResponderField',
  'triggerSummary',
  'triggersSection',
  'policyTip',
  'agentAuthorityHtml',
  'mainAuthorityParams',
  'conceptTip',
  'coordinatorSelectable',
  'conceptText',
  'wikiRefMatches',
  'wikiRefChipLabel',
  'projectRoute',
  'globalRoute',
  'organizationById',
  'projectById',
  'currentOrg',
  'api',
  'renderTaskPage',
  `${source}; return paramsSection;`,
)(
  () => ({ params: { prompt: 'Ship the retained configuration' } }),
  () => state.schema ?? [{ name: 'prompt', label: 'Prompt', type: 'text', bind: 'prompt', scopes: ['task'] }],
  (_field: unknown, _view: unknown, record: { params: { prompt: string } }) => record.params.prompt,
  (_field: unknown, value: unknown) => String(value),
  () => '<input>',
  (own: unknown, inherited: unknown) => own ?? inherited,
  (value: unknown) => String(value),
  state,
  ['done', 'cancelled', 'failed'],
  (taskId: string) => `authorization:${taskId}`,
  (taskId: string) => `payments:${taskId}`,
  (key: string) => key,
  (field: { label: string }) => `<label>${field.label}</label>`,
  () => '',
  () => '',
  () => '',
  () => '',
  () => '',
  () => '',
  () => ({ html: '', summary: '' }),
  () => '',
  () => false,
  () => '',
  (token: string) => [{ kind: 'label', raw: token }],
  () => '',
  () => '/project/settings',
  () => '/organization/settings',
  () => undefined,
  () => undefined,
  () => undefined,
  // The run's effective values load when the section is drawn (loadParamEffective).
  async () => ({ effective: { basis: 'start', fields: {} } }),
  () => {},
) as (view: Record<string, unknown>) => string;

describe('completed task parameters', () => {
  it.each(['done', 'cancelled', 'failed'])('keeps parameters visible and read-only at %s', (stage) => {
    const html = paramsSection({
      taskId: 'task-1',
      workflow: 'software-dev',
      stage,
      editableParams: ['prompt'],
    });

    // The tab is the heading; the section itself has none.
    expect(html).toContain('id="tp-params"');
    expect(html).toContain('Ship the retained configuration');
    expect(html).toContain('This task has finished. Parameters are read-only.');
    expect(html).not.toContain('id="params-save"');
  });
});

describe('editable in-flight task parameters', () => {
  it('starts with an explicit saved state and enables saving only for a retained edit', () => {
    const view = {
      taskId: 'task-1',
      workflow: 'software-dev',
      stage: 'do',
      editableParams: ['prompt'],
    };

    const saved = paramsSection(view);
    expect(saved).toContain('data-save-state="saved"');
    expect(saved).not.toContain('Unsaved changes');
    expect(saved).toMatch(/id="params-save" disabled/);

    state.paramEditDrafts = {
      'task-1': {
        saved: { prompt: 'Ship the retained configuration' },
        values: { prompt: 'Ship it after the current turn' },
        dirtyNames: ['prompt'],
      },
    };
    const dirty = paramsSection(view);
    expect(dirty).toContain('data-save-state="dirty"');
    expect(dirty).toContain('Unsaved changes');
    expect(dirty).not.toMatch(/id="params-save" disabled/);
    state.paramEditDrafts = {};
  });
});

describe('in-flight parameter dirty comparison', () => {
  it('marks changed fields and clears them again when values are reverted', () => {
    const fnSource = app.match(/function paramDirtyNames\([\s\S]*?\n}/)?.[0];
    expect(fnSource).toBeTruthy();
    const dirtyNames = new Function('sameJson', `${fnSource}; return paramDirtyNames;`)(
      (left: unknown, right: unknown) => JSON.stringify(left ?? null) === JSON.stringify(right ?? null),
    );
    const fields = [{ name: 'target' }, { name: 'agent:do' }];
    const saved = { target: 'main', 'agent:do': { provider: 'codex' } };

    expect(dirtyNames(saved, { ...saved, target: 'release' }, fields)).toEqual(['target']);
    expect(dirtyNames(saved, { ...saved }, fields)).toEqual([]);
  });
});

// "Allow several branches" does nothing in a run started without repositories
// (software-dev's multiPrEnabled needs one): its Parameters leave it out.
describe('several branches without repositories', () => {
  it('shows the switch only when the run started with repositories', () => {
    const view = { taskId: 'task-1', workflow: 'software-dev', stage: 'do', editableParams: [] };
    state.schema = [
      { name: 'prompt', label: 'Prompt', type: 'text', bind: 'prompt', scopes: ['task'] },
      { name: 'multiPr', label: 'Allow several branches per task', type: 'boolean', bind: 'project', scopes: ['task', 'project', 'global'] },
    ];
    // The section as drawn once the run's values say which repositories it started with.
    function withRepos(repos?: string[]) {
      state.paramEffective = { taskId: 'task-1', basis: 'start',
        fields: { multiPr: { value: true, source: 'default' }, repos: repos ? { value: repos, source: 'project' } : { source: 'default' } } };
      return paramsSection(view);
    }
    expect(withRepos(['git@github.com:acme/app.git'])).toContain('data-row="multiPr"');
    expect(withRepos()).not.toContain('data-row="multiPr"');
    // Before the run's values load, it is shown.
    state.paramEffective = null;
    expect(paramsSection(view)).toContain('data-row="multiPr"');
    delete state.schema;
    state.paramEffective = undefined;
  });
});
