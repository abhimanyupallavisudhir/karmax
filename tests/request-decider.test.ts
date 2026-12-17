import { describe, it, expect } from 'vitest';
import { decidersPhrase, requestDecider, routeWhy, DECIDER_RULES } from '../src/platform/request-decider.js';

/**
 * CC-2: every request card ends with one muted "Decided by: <who>" line, the
 * reader first as "you", with why in its ⓘ — from the routing that already
 * decides the request's buttons, never a second rule.
 */
const people: Record<string, string> = { ada: 'Ada Owner', grace: 'Grace Admin', linus: 'Linus Dev', ken: 'Ken Ops' };
const store = {
  userDisplayName: async (id: string) => people[id],
  getTask: async (id: string) => ({ id, num: id === 't1' ? 12 : undefined }),
  getAvatar: async (id: string) => (id === 'judge' ? { id, name: 'Judge', duties: ['decide'] } : { id, name: 'Sam' }),
} as any;

describe('request decider line', () => {
  it('names the reader first as "you", then people, then agents', async () => {
    expect(await decidersPhrase(store, ['user:ada', 'user:me'], { ids: ['user:me'] })).toBe('you or Ada Owner');
    expect(await decidersPhrase(store, ['avatar:judge', 'user:ada'], { ids: [] })).toBe('Ada Owner or the Approver');
    expect(await decidersPhrase(store, ['user:ada'], { ids: [], may: true })).toBe('you or Ada Owner');
    expect(await decidersPhrase(store, ['task-agent:t1:do'], { ids: [] })).toBe("Task #12's agent");
  });

  it('stays one short line however many may decide', async () => {
    const all = ['user:ada', 'user:grace', 'user:linus', 'user:ken'];
    expect(await decidersPhrase(store, all, { ids: [] })).toBe('Ada Owner, Grace Admin or 2 others');
    expect(await decidersPhrase(store, all.slice(0, 3), { ids: [] })).toBe('Ada Owner, Grace Admin or Linus Dev');
    expect(await decidersPhrase(store, [], { ids: [] })).toBeUndefined();
  });

  it('says why: the rule, then where the request was sent', async () => {
    expect(await routeWhy(store, { audience: ['@maintainers'] })).toBe('It was sent to the project’s maintainers.');
    expect(await routeWhy(store, { authorizerRoute: { asked: ['user:ada'] } as any })).toBe('It went to the task’s Authorizer first: Ada Owner.');
    expect(await routeWhy(store, { authorizerRoute: { fallback: true } as any })).toMatch(/everyone who can was asked/);
    expect(await routeWhy(store, { taskRecipients: ['task:t1'] })).toBe('A sub-task asks its parent first.');
    const decider = await requestDecider(store, { principals: ['user:ada'], reader: { ids: ['user:me'], may: true },
      rule: DECIDER_RULES.permission, route: 'It was sent to the project’s maintainers.' });
    expect(decider).toEqual({ who: 'you or Ada Owner', why: `${DECIDER_RULES.permission} It was sent to the project’s maintainers.` });
    expect(DECIDER_RULES.credentialPersonal('Ada Owner’s')).toBe('It is Ada Owner’s own item: only they, or the Authorizer they chose, decide.');
  });
});
