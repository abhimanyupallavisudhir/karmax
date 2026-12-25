import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { queryNumber } from '../src/gateway/query-params.js';
import { ValidationError } from '../src/platform/errors.js';
import { stubGateway } from './helpers/stub-gateway.js';

/**
 * A number in a request's query string (src/gateway/query-params.ts). Routes
 * read them with Number(…), so `GET /api/activity?since=2026-12-25T21:00:00Z`
 * (an agent's platform_request) bound NaN into SQL: a 500 on PostgreSQL
 * ("invalid input syntax for type bigint: \"NaN\"", tavya-error
 * 581dfbd8dc215930), an empty answer on SQLite. A malformed number is the
 * caller's mistake: a 400 that says what was expected.
 */
describe('queryNumber', () => {
  const read = (query: string, options?: Parameters<typeof queryNumber>[2]) => queryNumber(new URLSearchParams(query), 'n', options);
  it('reads a whole number, and absent or empty as undefined', () => {
    expect(read('n=42')).toBe(42);
    expect(read('n=-3')).toBe(-3);
    expect(read('n=%201%20')).toBe(1);
    expect(read('')).toBeUndefined();
    expect(read('n=')).toBeUndefined();
  });
  it('refuses what is not a whole number, or is out of range, as a 400 naming the parameter', () => {
    for (const bad of ['n=abc', 'n=NaN', 'n=Infinity', 'n=1.5', 'n=2026-12-25T21:00:00Z', 'n=1e400', 'n=9007199254740993'])
      expect(() => read(bad), bad).toThrow(ValidationError);
    expect(() => read('n=x')).toThrow(/n must be a whole number, not "x"/);
    expect(() => read('n=-1', { min: 0 })).toThrow(/n must be at least 0/);
    expect(() => read('n=501', { max: 500 })).toThrow(/n must be at most 500/);
    expect(read('n=1.5', { integer: false })).toBe(1.5);
    expect(() => read('n=NaN', { integer: false })).toThrow(/n must be a number/);
  });
});

describe('numeric query parameters at the HTTP boundary', () => {
  it('answer 400 for a malformed cursor or limit instead of failing the request', async () => {
    const h = await stubGateway();
    try {
      const project = await h.store.createProject('Activity Feed');
      const task = await h.store.createTask({ projectId: project.id, title: 'History', workflow: 'just-do', workflowVersion: '1', params: { prompt: 'fixture' } });
      await h.store.appendEvent({ taskId: task.id, type: 'fixture', ts: Date.now(), payload: {} });
      const token = (await h.tokens.mintPrincipal('user:test', ['*'], project.id)).token;
      const get = (route: string) => fetch(`${h.base}${route}`, { headers: { authorization: `Bearer ${token}` } });
      for (const route of ['/api/activity?since=2026-12-25T21:00:00Z', '/api/activity?since=1.5', '/api/audit?since=abc', '/api/audit?limit=many']) {
        const response = await get(route);
        expect(response.status, route).toBe(400);
        expect((await response.json() as { error: string }).error, route).toMatch(/must be a whole number/);
      }
      const ok = await get('/api/activity?since=0');
      expect(ok.status).toBe(200);
      expect(await ok.json()).toHaveLength(1);
      expect((await get('/api/activity?since=')).status).toBe(200);
    } finally { await h.close(); }
  });

  it('every gateway route reads a number from its query string through queryNumber', () => {
    // Number(url.searchParams.get(…)) is how NaN reached SQL; this keeps it from coming back.
    const dir = path.join(import.meta.dirname, '..', 'src', 'gateway');
    const offenders: string[] = [];
    for (const file of fs.readdirSync(dir).filter((name) => name.endsWith('.ts'))) {
      fs.readFileSync(path.join(dir, file), 'utf8').split('\n').forEach((line, index) => {
        if (/\b(?:Number|parseInt|parseFloat)\(\s*(?:url\.)?searchParams\.get\(/.test(line)) offenders.push(`${file}:${index + 1}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});
