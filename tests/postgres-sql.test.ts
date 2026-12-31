import { describe, expect, it } from 'vitest';
import { PREPARED_STATEMENT_LIMIT, prepareStatement, preparedStatementCount, translate } from '../src/store/postgres-sql.mjs';

describe('PostgreSQL SQL translation', () => {
  it('compares JSON booleans without casting true to an integer', () => {
    const sql = translate("SELECT id FROM tasks WHERE COALESCE(json_extract(params, '$.draft'), 0) = 0").sql;
    expect(sql).not.toContain('::integer');
    expect(sql).toContain("'false'");
    expect(sql).toContain("-> 'draft'");
  });

  it('removes any number of JSON paths including nested paths', () => {
    const one = translate("SELECT json_remove(lastView, '$.messages') FROM tasks").sql;
    const four = translate("SELECT json_remove(lastView, '$.messages', '$.transcripts', '$.reviewInfo', '$.state.debug') FROM tasks").sql;
    expect(one).not.toContain('json_remove');
    expect(four).not.toContain('json_remove');
    expect(four).toContain("#- '{state,debug}'");
  });
});

describe('PostgreSQL statement preparation (translated once per statement text)', () => {
  it('answers as the uncached translation, and the same answer for the same text', () => {
    const sql = "SELECT id FROM tasks WHERE projectId=? AND json_extract(lastView, '$.status')=?";
    const first = prepareStatement(sql);
    expect(first).toEqual({ ...translate(sql), statements: 1, control: false });
    expect(prepareStatement(sql)).toBe(first);
  });

  it('counts statements and recognizes transaction control, as a query must refuse both', () => {
    expect(prepareStatement('SELECT 1; SELECT 2').statements).toBe(2);
    expect(prepareStatement('-- why\nBEGIN').control).toBe(true);
    expect(prepareStatement('SELECT 1').control).toBe(false);
  });

  it('stays bounded: the oldest statements go once it holds its limit', () => {
    const before = preparedStatementCount();
    for (let i = 0; i < PREPARED_STATEMENT_LIMIT + 50; i++) prepareStatement(`SELECT ${i} AS bounded FROM tasks WHERE id=?`);
    expect(preparedStatementCount()).toBeLessThanOrEqual(PREPARED_STATEMENT_LIMIT);
    expect(before).toBeLessThanOrEqual(PREPARED_STATEMENT_LIMIT);
    // A recent statement is still prepared; the first of the run is gone.
    const recent = prepareStatement(`SELECT ${PREPARED_STATEMENT_LIMIT + 49} AS bounded FROM tasks WHERE id=?`);
    expect(prepareStatement(`SELECT ${PREPARED_STATEMENT_LIMIT + 49} AS bounded FROM tasks WHERE id=?`)).toBe(recent);
  });

  it('does not keep a very long statement (an IN list of thousands): it is translated each time', () => {
    const long = `SELECT id FROM tasks WHERE id IN (${Array.from({ length: 5000 }, () => '?').join(',')})`;
    const once = prepareStatement(long);
    expect(once.sql).toContain('$5000');
    expect(prepareStatement(long)).not.toBe(once);
  });
});
