import { describe, expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { AuthorizationService, organizationScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { subTaskParams } from '../src/platform/agent-params.js';
import { AGENT_TASK_WHOLE_DATA_MAX_BYTES, TASK_DATA_TOOL_TEXT } from '../src/domain/task-data.js';

/**
 * A task chooses its data (wiki features/resource-storage § A task chooses its
 * data): `params.data` maps each data resource to "all", "none" or the paths to
 * fetch. A person's task gets everything unless it says otherwise; a task an
 * agent creates gets resources over AGENT_TASK_WHOLE_DATA_MAX_BYTES on demand
 * unless it says otherwise, and the creating agent is told what it got, per
 * resource: a default is never silent. The restores themselves are tested with
 * real restic in tests/resource-data-choice.test.ts.
 */
async function fixture() {
  const store = await Store.create(':memory:');
  const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
  const project = await store.createProject('Corpus', {}, organization.id);
  const authorization = await AuthorizationService.create(store);
  await authorization.bootstrapOrganizationOwner('system:test', 'owner', organization.id);
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope(organization.id), profileId: 'administrator' });
  const tokens = new TokenAuthority(store);
  const client = { workflow: {
    getHandle: () => ({ executeUpdate: async () => undefined, query: async () => { throw new Error('no live query'); },
      describe: async () => ({ runId: 'run', status: { name: 'RUNNING' } }), signal: async () => {} }),
    start: async () => ({}),
  } } as any;
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization });
  const resource = async (name: string, bytes: number, options: { onDemand?: boolean; shape?: 'file' } = {}) => {
    const attachment = await store.createResourceAttachment({ organizationId: organization.id, projectId: project.id, name,
      driver: 'volume@1', target: { kind: 'path', path: `resources/${name}` }, access: 'write', isolation: 'fork',
      source: options.shape ? { shape: options.shape } : {}, credentialHandles: [], publish: 'review', onDemand: options.onDemand ?? false });
    await store.saveAndPromoteResourceRevision({ attachmentId: attachment.id, engine: 'restic', sealedRef: '{}', rootDigest: name,
      bytes, files: 10 }, undefined);
    return attachment;
  };
  const raw = await resource('raw_data', 204e9);
  const notes = await resource('notes', 20e6);
  const archive = await resource('archive', 50e6, { onDemand: true });
  const person = (await tokens.mintPrincipal('user:owner', await authorization.capabilities('user:owner', project.id, organization.id),
    project.id, undefined, organization.id)).token;
  const parent = await store.createTask({ projectId: project.id, title: 'Parent', workflow: 'software-dev',
    workflowVersion: '1.4.0', createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'work' } });
  const held = await authorization.capabilities('user:owner', project.id, organization.id);
  const agent = (await tokens.mint({ taskId: parent.id, profileId: 'do', role: 'do', principal: `task-agent:${parent.id}:do`,
    projectId: project.id, organizationId: organization.id, ceiling: held, grantorCaps: held })).token;
  return { store, project, api, person, agent, parent, raw, notes, archive };
}

describe('a task chooses its data', () => {
  it('a person\'s task gets everything unless it chooses; its choice is kept, keyed by resource id', async () => {
    const f = await fixture();
    try {
      const plain = await f.api.createTask(f.person, { projectId: f.project.id, draft: true, params: { prompt: 'p' } });
      expect(plain.params).not.toHaveProperty('data');
      expect((plain as { dataChoices?: string[] }).dataChoices).toBeUndefined();
      const chosen = await f.api.createTask(f.person, { projectId: f.project.id, draft: true,
        params: { prompt: 'p', data: { raw_data: ['ocr/vol2/', 'mt'], [f.notes.id]: 'none' } } });
      expect(chosen.params.data).toEqual({ [f.raw.id]: ['mt', 'ocr/vol2'], [f.notes.id]: 'none' });
      expect((chosen as { dataChoices?: string[] }).dataChoices).toEqual(['raw_data: mt, ocr/vol2 (204 GB)', 'notes: none (20 MB)', 'archive: none (50 MB)']);
      // Created through the API, the result leads with it.
      expect(Object.keys(chosen)[0]).toBe('dataChoices');
    } finally { await f.store.close(); }
  });

  it('refuses what it cannot mean: an unknown resource, a path out of it, a bad value', async () => {
    const f = await fixture();
    try {
      const create = (data: unknown) => f.api.createTask(f.person, { projectId: f.project.id, draft: true, params: { prompt: 'p', data } });
      await expect(create({ nope: 'all' })).rejects.toThrow(/nope/);
      await expect(create({ raw_data: ['../etc'] })).rejects.toThrow(/\.\./);
      await expect(create({ raw_data: 'some' })).rejects.toThrow(/raw_data/);
      await expect(create(['raw_data'])).rejects.toThrow();
    } finally { await f.store.close(); }
  });

  it(`a task an agent creates gets resources over ${AGENT_TASK_WHOLE_DATA_MAX_BYTES / 1e9} GB on demand, and the agent is told`, async () => {
    const f = await fixture();
    try {
      const task = await f.api.createTask(f.agent, { projectId: f.project.id, draft: true, params: { prompt: 'edit one plan' } });
      expect(task.params.data).toEqual({ [f.raw.id]: 'none', [f.notes.id]: 'all', [f.archive.id]: 'none' });
      const told = (task as { dataChoices?: string[] }).dataChoices;
      expect(told).toEqual([
        'raw_data: none (204 GB, default for agent-created tasks)',
        'notes: all (20 MB, default for agent-created tasks)',
        'archive: none (50 MB, default for agent-created tasks)',
      ]);
      // What it chose stays its choice, and is not called a default.
      const chosen = await f.api.createTask(f.agent, { projectId: f.project.id, draft: true,
        params: { prompt: 'read everything', data: { raw_data: 'all' } } });
      expect(chosen.params.data).toMatchObject({ [f.raw.id]: 'all', [f.notes.id]: 'all' });
      expect((chosen as { dataChoices?: string[] }).dataChoices![0]).toBe('raw_data: all (204 GB)');
    } finally { await f.store.close(); }
  });

  it('a sub-task chooses its own data, with the same default, and create_sub_task says what it got', async () => {
    const f = await fixture();
    try {
      const none = await subTaskParams(f.store, { projectId: f.project.id, parentTaskId: f.parent.id, params: undefined });
      expect(none.params?.data).toEqual({ [f.raw.id]: 'none', [f.notes.id]: 'all', [f.archive.id]: 'none' });
      expect(none.dataChoices[0]).toBe('raw_data: none (204 GB, default for agent-created tasks)');
      const folders = await subTaskParams(f.store, { projectId: f.project.id, parentTaskId: f.parent.id,
        params: { data: { raw_data: ['plans/doc.md'] }, computer: { cpu: 2 } } });
      expect(folders.params).toMatchObject({ computer: { cpu: 2 }, data: { [f.raw.id]: ['plans/doc.md'] } });
      expect(folders.dataChoices[0]).toMatch(/^raw_data: plans\/doc\.md \(204 GB/);
      await expect(subTaskParams(f.store, { projectId: f.project.id, parentTaskId: f.parent.id, params: { data: { nope: 'all' } } }))
        .rejects.toThrow(/nope/);
      // A draft saved by the agent keeps it and reports it.
      const draft = await f.api.createSubTaskDraft(f.agent, f.parent.id, { title: 'Later', prompt: 'x' });
      expect(draft.params.data).toEqual({ [f.raw.id]: 'none', [f.notes.id]: 'all', [f.archive.id]: 'none' });
      expect(draft.dataChoices?.[0]).toBe('raw_data: none (204 GB, default for agent-created tasks)');
      // One a person saves gets everything unless they choose.
      const theirs = await f.api.createSubTaskDraft(f.person, f.parent.id, { title: 'Theirs', prompt: 'x' });
      expect(theirs.params).not.toHaveProperty('data');
    } finally { await f.store.close(); }
  });

  it('while a task runs, its data is not edited: its agent fetches and drops instead', async () => {
    const f = await fixture();
    try {
      const task = await f.api.createTask(f.person, { projectId: f.project.id, params: { prompt: 'p', data: { raw_data: 'none' } } });
      await expect(f.api.updateParams(f.person, task.id, { ...task.params, data: { raw_data: 'all' } }))
        .rejects.toThrow(/tavya-data get/);
    } finally { await f.store.close(); }
  });

  it('agents are told the choice exists, and the default, from one constant', () => {
    expect(TASK_DATA_TOOL_TEXT).toContain('over 1 GB as "none"');
  });
});
