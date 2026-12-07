import { describe, expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { AuthorizationService, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { sessionCapabilities } from '../src/auth/app-grants.js';

/** A message carries only what its sender attached to it. A fork of an agent
 * brings the files that agent was given as context (`_contextFiles`, copied
 * into its world every turn), never as its first message's attachments:
 * pramana#230, a fork of a fork, showed bori_mahabharata.pdf (sent in #102)
 * and google…html (sent in #111) as attached to its own first message. */
const T = 1_790_000_000_000;
const file = (letter: string, name: string) => ({ id: letter.repeat(64), name, mediaType: 'text/plain', bytes: 5 });
const PDF = file('a', 'bori_mahabharata.pdf');
const HTML = file('b', 'google85980ae763efb80a.html');
const MINE = file('c', 'mine.txt');
const reply = (id: string, ts: number) => ({ id, role: 'agent', text: `${id} said`, ts: T + ts });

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
  for (const each of [PDF, HTML, MINE]) (await store.grantAttachment(each.id, project.id));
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
  const fork = (source: string, prompt: string, files?: unknown[], extra: Record<string, unknown> = {}) => api.createTask(token, {
    projectId: project.id, title: 'Fork', workflow: 'software-dev', draft: true,
    params: { prompt, ...(files ? { files } : {}), 'agent:do': { resumeFrom: { taskId: source, role: 'do' } }, ...extra },
  } as any);
  return { store, api, token, project, ran, fork };
}
const names = (list: any) => (list ?? []).map((each: any) => each.name).sort();

describe('a fork of an agent and the files that agent was given', () => {
  it("a fork of a fork attaches nothing to its first message; its agent's files come along as context", async () => {
    const f = (await fixture());
    // #111: its prompt carried the PDF (sent first in #102), and the owner attached the HTML to a later message.
    const first = (await f.ran('#111', { files: [PDF] }, [
      { id: 'm0', role: 'user', text: 'Start.', ts: T, files: [PDF] }, reply('a1', 1_000),
      { id: 'u2', role: 'user', text: 'Attached the HTML.', ts: T + 2_000, files: [HTML] }, reply('a3', 3_000),
    ]));
    const second = (await f.fork(first.id, 'A lot of things have become disorganized.'));
    expect(names(second.params.files)).toEqual([]);
    expect(names(second.params._contextFiles)).toEqual([PDF.name, HTML.name]);

    // #230 forks #137 (which ran with what it was given), and still attaches nothing.
    const ranSecond = (await f.ran('#137', second.params, [
      { id: 'm0', role: 'user', text: 'A lot of things have become disorganized.', ts: T + 10_000 }, reply('a1', 11_000)]));
    const third = (await f.fork(ranSecond.id, 'This is a new fork I am opening for you to continue.'));
    expect(names(third.params.files)).toEqual([]);
    expect(names(third.params._contextFiles)).toEqual([PDF.name, HTML.name]);
    (await f.store.close());
  });

  it('keeps as attachments what the person attached, or kept in the form, and nothing twice', async () => {
    const f = (await fixture());
    const source = (await f.ran('Source', { files: [PDF] }, [{ id: 'm0', role: 'user', text: 'Start.', ts: T, files: [PDF] }, reply('a1', 1_000)]));
    const fork = (await f.fork(source.id, 'Look again at these.', [PDF, MINE]));
    expect(names(fork.params.files)).toEqual([PDF.name, MINE.name]);
    expect(names(fork.params._contextFiles)).toEqual([]);
    (await f.store.close());
  });

  it("a draft's saves never move context into its attachments, and follow the agent it forks", async () => {
    const f = (await fixture());
    const source = (await f.ran('Source', { files: [PDF] }, [{ id: 'm0', role: 'user', text: 'Start.', ts: T, files: [PDF] }, reply('a1', 1_000)]));
    const other = (await f.ran('Other', {}, [{ id: 'm0', role: 'user', text: 'Hi.', ts: T, files: [HTML] }, reply('a1', 1_000)]));
    const draft = (await f.fork(source.id, 'Go on.'));
    // The form's full save, as auto-save sends it (no platform metadata).
    const saved = (await f.api.updateArmedParams(f.token, draft.id,
      { prompt: 'Go on, please.', 'agent:do': { resumeFrom: { taskId: source.id, role: 'do' } } }, { replace: true }));
    expect(names(saved.params.files)).toEqual([]);
    expect(names(saved.params._contextFiles)).toEqual([PDF.name]);
    const moved = (await f.api.updateArmedParams(f.token, draft.id,
      { prompt: 'Go on, please.', 'agent:do': { resumeFrom: { taskId: other.id, role: 'do' } } }, { replace: true }));
    expect(names(moved.params._contextFiles)).toEqual([HTML.name]);
    const unforked = (await f.api.updateArmedParams(f.token, draft.id, { prompt: 'Fresh.' }, { replace: true }));
    expect(unforked.params._contextFiles).toBeUndefined();
    (await f.store.close());
  });

  it("is not limited by a message's attachment limit, and cannot be set by a caller", async () => {
    const f = (await fixture());
    const many = Array.from({ length: 12 }, (_, i) => ({ id: i.toString(16).padStart(64, 'e'), name: `f${i}.txt`, mediaType: 'text/plain', bytes: 5 }));
    for (const each of many) (await f.store.grantAttachment(each.id, f.project.id));
    const said = many.map((each, i) => ({ id: `u${i}`, role: 'user', text: `File ${i}.`, ts: T + i * 10, files: [each] }));
    const source = (await f.ran('Source', {}, [...said, reply('a', 1_000)]));
    // Twelve files sent over many messages: the fork used to fail "at most 8 files".
    const fork = (await f.fork(source.id, 'Continue.'));
    expect(fork.params._contextFiles).toHaveLength(12);
    expect(fork.params.files).toBeUndefined();
    // Platform metadata is the platform's: a caller's `_contextFiles` is dropped.
    const fresh = (await f.api.createTask(f.token, { projectId: f.project.id, title: 'x', workflow: 'software-dev', draft: true,
      params: { prompt: 'x', _contextFiles: [MINE] } } as any));
    expect(fresh.params._contextFiles).toBeUndefined();
    (await f.store.close());
  });
});
