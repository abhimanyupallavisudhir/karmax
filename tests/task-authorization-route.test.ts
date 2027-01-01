import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bootHarness, Harness } from './helpers/harness.js';

// PATCH /api/tasks/:id/authorization through the real gateway (tavya-error
// 7863c25594cf3582): an agent sent permissionGrants, got 200, and the grants
// were never applied; GET showed permissionGrants: []. Now they are applied,
// and a field the route does not know is a 400 that names the ones it does.

describe('PATCH /api/tasks/:id/authorization', () => {
  let h: Harness;
  let base: string;
  let token: string;
  const auth = () => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });
  const WRITE = ['repository:write:srajma/xatra', 'repository:write:srajma/indike-home'];

  beforeAll(async () => {
    h = await bootHarness('mock');
    base = (await h.startGateway()).url;
    token = ((await (await fetch(`${base}/api/session`)).json()) as { token: string }).token;
  }, 60_000);
  afterAll(async () => { await h?.stop(); });

  async function draft(name: string) {
    const project = (await h.store.createProject(name, {}));
    const created = await fetch(`${base}/api/projects/${project.id}/tasks`, { method: 'POST', headers: auth(),
      body: JSON.stringify({ workflow: 'just-do', prompt: 'push', draft: true }) });
    expect(created.status).toBe(200);
    return (await created.json()) as { id: string; params: Record<string, unknown> };
  }
  const patch = (id: string, body: unknown) => fetch(`${base}/api/tasks/${id}/authorization`,
    { method: 'PATCH', headers: auth(), body: JSON.stringify(body) });
  const grants = async (id: string) => (await (await fetch(`${base}/api/tasks/${id}/authorization`, { headers: auth() })).json()) as {
    permissionGrants: string[]; credentialGrants: string[]; authorization?: { level: string } };

  it('applies permissionGrants, as GET then shows, changing nothing else', async () => {
    const task = await draft('grants');
    const before = await grants(task.id);
    expect(before.permissionGrants).toEqual([]);
    const res = await patch(task.id, { permissionGrants: WRITE });
    expect(res.status).toBe(200);
    const after = await grants(task.id);
    expect(after.permissionGrants.sort()).toEqual([...WRITE].sort());
    expect(after.authorization).toEqual(before.authorization);
    expect(after.credentialGrants).toEqual(before.credentialGrants);
  });

  it('refuses a field it does not know, naming the ones it does', async () => {
    const task = await draft('unknown');
    const res = await patch(task.id, { permissionGrant: WRITE });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/unknown field "permissionGrant".*permissionGrants/);
    expect((await grants(task.id)).permissionGrants).toEqual([]);
  });

  it('refuses a malformed grant', async () => {
    const task = await draft('malformed');
    const res = await patch(task.id, { permissionGrants: ['repository:write:*'] });
    expect(res.status).toBe(400);
  });
});
