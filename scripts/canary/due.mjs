#!/usr/bin/env node
// Should this staging deploy run the canary? (Deploy, .github/workflows/deploy.yml.)
// A run costs a few dollars and ~20 minutes of staging, so not every merge
// gets one: Promote takes only a commit that passed it (scripts/promote.mjs),
// and production moves at most every PROMOTE_INTERVAL_MINUTES anyway.
//
// Rules (wiki ops/canary):
// - `always` / `never` (a dispatch's input) decide outright;
// - no canary result on master's recent history: due;
// - the newest result passed: due once it is CANARY_INTERVAL_MINUTES old (120);
// - it failed or could not judge: due once it is CANARY_RETRY_MINUTES old (30),
//   so a fix is checked soon without a run per merge while master is broken;
// - one still pending for under an hour is a run in progress: not due.
//
// Output (GITHUB_OUTPUT when set): due=true|false and a one-line reason.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CANARY = 'canary/staging';

/** @param commits master's history, newest first: { sha, canary?: { state, createdAt } } */
export function canaryDue({ commits, now, mode = 'due', intervalMinutes = 120, retryMinutes = 30 }) {
  if (mode === 'always') return { due: true, reason: 'asked for' };
  if (mode === 'never') return { due: false, reason: 'asked not to' };
  const latest = commits.find((commit) => commit.canary && !(commit.canary.state === 'pending' && now - Date.parse(commit.canary.createdAt) >= 60 * 60_000));
  if (!latest) return { due: true, reason: 'no canary has run on recent master' };
  const age = (now - Date.parse(latest.canary.createdAt)) / 60_000;
  const at = `${latest.sha.slice(0, 12)}, ${Math.round(age)} min ago`;
  if (latest.canary.state === 'pending') return { due: false, reason: `a canary is running (${at})` };
  if (latest.canary.state === 'success')
    return age >= intervalMinutes ? { due: true, reason: `the last canary passed ${at}` }
      : { due: false, reason: `the last canary passed ${at}; the next is due after ${intervalMinutes} min` };
  return age >= retryMinutes ? { due: true, reason: `the last canary ${latest.canary.state === 'error' ? 'could not judge' : 'failed'} (${at})` }
    : { due: false, reason: `the last canary ${latest.canary.state === 'error' ? 'could not judge' : 'failed'} ${at}; it runs again after ${retryMinutes} min` };
}

async function github(route, env) {
  const response = await fetch(`${env.GITHUB_API_URL ?? 'https://api.github.com'}${route}`, {
    headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${env.GH_TOKEN}`,
      'x-github-api-version': '2022-11-28', 'user-agent': 'tavya-canary' },
  });
  if (!response.ok) throw new Error(`GitHub ${route} answered ${response.status}`);
  return response.json();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const env = process.env;
  const number = (value, fallback) => (String(value ?? '').trim() !== '' && Number.isFinite(Number(value)) ? Number(value) : fallback);
  let decision;
  try {
    const listed = await github(`/repos/${env.GITHUB_REPOSITORY}/commits?sha=${encodeURIComponent(env.CANARY_BRANCH || 'master')}&per_page=40`, env);
    const commits = [];
    for (const commit of listed) {
      const combined = await github(`/repos/${env.GITHUB_REPOSITORY}/commits/${commit.sha}/status?per_page=100`, env);
      const status = (combined.statuses ?? []).find((candidate) => candidate.context === CANARY);
      commits.push({ sha: commit.sha, ...(status ? { canary: { state: status.state, createdAt: status.created_at ?? status.updated_at } } : {}) });
      if (status && status.state !== 'pending') break;
    }
    decision = canaryDue({ commits, now: Date.now(), mode: env.CANARY_MODE || 'due',
      intervalMinutes: number(env.CANARY_INTERVAL_MINUTES, 120), retryMinutes: number(env.CANARY_RETRY_MINUTES, 30) });
  } catch (error) {
    // Unknown is due: a skipped canary blocks nothing but Promote, which then waits.
    decision = { due: true, reason: `could not read earlier results (${error.message})` };
  }
  console.log(`Canary ${decision.due ? 'due' : 'not due'}: ${decision.reason}`);
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `due=${decision.due}\nreason=${decision.reason}\n`);
}
