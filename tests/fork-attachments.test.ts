import { describe, expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { AuthorizationService, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { sessionCapabilities } from '../src/auth/app-grants.js';

/** A fork of an agent carries the files that agent was given as its own
 * `params.files`, shown on its first message, through forks of forks
 * (pramana#230 shows bori_mahabharata.pdf from #102 and google…html from #111:
 * intended, 2026-12-07). A message's limits (8 files, the size cap) bind only
 * what the person attaches in that send, never what a fork inherits. */
const T = 1_790_000_000_000;
const file = (letter: string, name: string) => ({ id: letter.repeat(64), name, mediaType: 'text/plain', bytes: 5 });
const PDF = file('a', 'bori_mahabharata.pdf');
const HTML = file('b', 'google85980ae763efb80a.html');
const MINE = file('c', 'mine.txt');
const reply = (id: string, ts: number) => ({ id, role: 'agent', text: `${id} said`, ts: T + ts });
const many = (count: number, letter: string) => Array.from({ length: count }, (_, i) =>
  ({ id: i.toString(16).padStart(64, letter), name: `${letter}${i}.txt`, mediaType: 'text/plain', bytes: 5 }));

async function fixture() {
  const store = (await Store.create(':memory:'));
  (await store.claimPersonalOrganization('owner'));
  const project = (await store.createProject('Work'));
  const authorization = (await AuthorizationService.create(store));
  (await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: projectScope(project.id), profileId: 'maintainer' }));
  const tokens = new TokenAuthority(store);
  const token = (await tokens.mintPrincipal('user:owner', (await sessionCapabilities(authorization, 'owner', undefined,
    { projectId: project.id, organizationId: 'org_personal' })), project.id, undefined, 'org_personal')).token;
  const client = { workflow: { getHandle: () => ({ query: async () => undefined }), start: async () => ({}) } } as any;
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization });
  const grant = async (files: Array<{ id: string }>) => { for (const each of files) (await store.grantAttachment(each.id, project.id)); };
  (await grant([PDF, HTML, MINE]));
  /** A task that ran: its stored params and conversation, and a session to fork. */
  const ran = async (title: string, params: Record<string, unknown>, said: any[]) => {
    const record = (await store.createTask({ projectId: project.id, title, workflow: 'software-dev', workflowVersion: '1.27.0',
      createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'Start.', ...params } }));
    (await store.saveView(record.id, { taskId: record.id, title, workflow: 'software-dev', stage: 'done', status: 'done',
      messages: said, state: {}, actions: [] } as any));
    (await store.kvSet(`session:${record.id}:do`, 'native-session'));
    return (await store.getTask(record.id))!;
  };
  /** A fork of `source`'s agent as the task form makes one: a prompt, and what the person attached. */
  const fork = (source: string, prompt: string, files?: unknown[]) => api.createTask(token, {
    projectId: project.id, title: 'Fork', workflow: 'software-dev', draft: true,
    params: { prompt, ...(files ? { files } : {}), 'agent:do': { resumeFrom: { taskId: source, role: 'do' } } },
  } as any);
  return { store, api, token, project, grant, ran, fork };
}
const names = (list: any) => (list ?? []).map((each: any) => each.name).sort();

describe('a fork of an agent and the files that agent was given', () => {
  it("shows them on its first message, through a fork of a fork", async () => {
    const f = (await fixture());
    // #111: its prompt carried the PDF (sent first in #102), and the owner attached the HTML to a later message.
    const first = (await f.ran('#111', { files: [PDF] }, [
      { id: 'm0', role: 'user', text: 'Start.', ts: T, files: [PDF] }, reply('a1', 1_000),
      { id: 'u2', role: 'user', text: 'Attached the HTML.', ts: T + 2_000, files: [HTML] }, reply('a3', 3_000),
    ]));
    const second = (await f.fork(first.id, 'A lot of things have become disorganized.'));
    expect(names(second.params.files)).toEqual([PDF.name, HTML.name]);
    expect(second.params._contextFiles).toBeUndefined();

    // #230 forks #137, which ran with them on its first message, and carries them again.
    const ranSecond = (await f.ran('#137', second.params, [
      { id: 'm0', role: 'user', text: 'A lot of things have become disorganized.', ts: T + 10_000, files: second.params.files },
      reply('a1', 11_000)]));
    const third = (await f.fork(ranSecond.id, 'This is a new fork I am opening for you to continue.'));
    expect(names(third.params.files)).toEqual([PDF.name, HTML.name]);
    (await f.store.close());
  });

  it('adds what the person attached, once', async () => {
    const f = (await fixture());
    const source = (await f.ran('Source', { files: [PDF] }, [{ id: 'm0', role: 'user', text: 'Start.', ts: T, files: [PDF] }, reply('a1', 1_000)]));
    const fork = (await f.fork(source.id, 'Look again at these.', [PDF, MINE]));
    expect(names(fork.params.files)).toEqual([PDF.name, MINE.name]);
    (await f.store.close());
  });

  it('is never refused for inheriting more than 8 files; the limit binds only what the person attaches', async () => {
    const f = (await fixture());
    const twelve = many(12, 'e');
    (await f.grant(twelve));
    const said = twelve.map((each, i) => ({ id: `u${i}`, role: 'user', text: `File ${i}.`, ts: T + i * 10, files: [each] }));
    const source = (await f.ran('Source', {}, [...said, reply('a', 1_000)]));
    // Twelve files sent over many messages: the fork used to fail "at most 8 files".
    const draft = (await f.fork(source.id, 'Continue.'));
    expect(draft.params.files).toHaveLength(12);
    // The form saves the draft with every file it shows, and one more of the person's.
    const saved = (await f.api.updateArmedParams(f.token, draft.id, { prompt: 'Continue, please.', files: [...twelve, MINE],
      'agent:do': { resumeFrom: { taskId: source.id, role: 'do' } } }, { replace: true }));
    expect(names(saved.params.files)).toEqual(names([...twelve, MINE]));

    // Nine of the person's own in one send are still too many, on a fork too.
    const nine = many(9, 'd');
    (await f.grant(nine));
    await expect(f.fork(source.id, 'Mine.', nine)).rejects.toThrow('a prompt can attach at most 8 files');
    await expect(f.api.updateArmedParams(f.token, draft.id, { prompt: 'Mine.', files: [...twelve, ...nine],
      'agent:do': { resumeFrom: { taskId: source.id, role: 'do' } } }, { replace: true })).rejects.toThrow('at most 8 files');
    (await f.store.close());
  });
});
