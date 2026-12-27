import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  parseUsagePanel,
  parseCodexRateLimits,
  labelToEpoch,
  probeClaudeUsage,
  refreshClaudeAccessToken,
  ensureClaudeAccessTokenFresh,
  probeCodexUsage,
  ensureCodexLoginFresh,
  refreshCodexLogin,
  usageProvesAvailable,
  isUsagePollable,
  isUsageStale,
  USAGE_TTL_MS,
  withLastReading,
  withStreamReadings,
  probeClaudeAccess,
  parseClaudeAccess,
} from '../src/agent/usage.js';
import { isTransportError, ProviderFailure, ProviderOutage } from '../src/agent/limits.js';

/**
 * Hermetic verification of the proactive-quota parser + probe (#6). The panel text
 * is a captured `claude -p '/usage'` fixture (middle-dot `·` separator, real dates),
 * so this burns ZERO quota and needs no CLI. The probe path is driven by an injected
 * runner over a temp credential file.
 */

// Real `claude -p '/usage'` output (subscription, full-login credential).
const FULL_PANEL = [
  'You are currently using your subscription to power your Claude Code usage',
  '',
  'Current session: 3% used · resets Jul 5, 2:19am (Europe/London)',
  'Current week (all models): 1% used · resets Jul 9, 12:59pm (Europe/London)',
  'Current week (Fable): 0% used · resets Jul 9, 12:59pm (Europe/London)',
  '',
  "What's contributing to your limits usage?",
  'Last 24h · 688 requests · 8 sessions',
  '  90% of your usage was at >150k context',
].join('\n');

// The header renders but the usage query returns no numbers — what a full login
// prints when its access token cannot be used (setup-token homes are never probed).
const HEADER_ONLY = 'You are currently using your subscription to power your Claude Code usage';

// A logged-out home: `/usage` falls through to the print-mode stats footer.
const STATS_FOOTER = [
  'Total cost:            $0.0000',
  'Total duration (API):  0s',
  'Usage:                 0 input, 0 output, 0 cache read, 0 cache write',
].join('\n');

const NOW = Date.UTC(2026, 6, 4, 18, 0, 0); // Jul 4 2026, 18:00 UTC

const CODEX_LIMITS = {
  rateLimits: {
    limitId: 'codex',
    primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: Math.floor((NOW + 2 * 60 * 60_000) / 1000) },
    secondary: { usedPercent: 34, windowDurationMins: 10_080, resetsAt: Math.floor((NOW + 5 * 86_400_000) / 1000) },
  },
  rateLimitsByLimitId: {
    codex: {
      limitId: 'codex',
      primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: Math.floor((NOW + 2 * 60 * 60_000) / 1000) },
      secondary: { usedPercent: 34, windowDurationMins: 10_080, resetsAt: Math.floor((NOW + 5 * 86_400_000) / 1000) },
    },
    codex_spark: {
      limitId: 'codex_spark',
      limitName: 'GPT Spark',
      primary: { usedPercent: 7, windowDurationMins: 10_080, resetsAt: Math.floor((NOW + 6 * 86_400_000) / 1000) },
      secondary: null,
    },
  },
};

describe('parseUsagePanel', () => {
  it('parses session %, weekly %, per-model %, resets + timezone', () => {
    const r = parseUsagePanel(FULL_PANEL, NOW);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.session).toMatchObject({ pct: 3, resetLabel: 'Jul 5, 2:19am', tz: 'Europe/London' });
    expect(r.week).toMatchObject({ pct: 1, resetLabel: 'Jul 9, 12:59pm', tz: 'Europe/London' });
    // The (all models) row is the `week` field, NOT a per-model row.
    expect(r.models).toEqual([
      expect.objectContaining({ name: 'Fable', pct: 0, resetLabel: 'Jul 9, 12:59pm', tz: 'Europe/London' }),
    ]);
    // Reset instants are in the future and same-day-ish for the session.
    expect(r.session!.resetAt!).toBeGreaterThan(NOW);
    expect(r.session!.resetAt!).toBeLessThan(NOW + 2 * 86_400_000);
  });

  it('parses the panel Claude Code 2.1.318 printed with no session row', () => {
    const panel = [
      'You are currently using your subscription to power your Claude Code usage',
      '',
      'Current week (all models): 99% used · resets Nov 9, 2:59am (UTC)',
      'Current week (Fable): 0% used · resets Nov 9, 3am (UTC)',
    ].join('\n');
    const r = parseUsagePanel(panel, Date.UTC(2026, 10, 5));
    expect(r).toMatchObject({ ok: true, week: { pct: 99, resetLabel: 'Nov 9, 2:59am', tz: 'UTC', resetAt: Date.UTC(2026, 10, 9, 2, 59) },
      models: [{ name: 'Fable', pct: 0, resetLabel: 'Nov 9, 3am', tz: 'UTC' }] });
    expect(r.ok && r.session).toBeUndefined();
  });

  it('reads a header without numbers as a failed check, not a setup-token login', () => {
    const r = parseUsagePanel(HEADER_ONLY, NOW);
    expect(r).toEqual({ ok: false, at: NOW, reason: 'probe-failed: no usage numbers' });
  });

  it('flags a logged-out home (stats footer) as unavailable/not-subscription', () => {
    const r = parseUsagePanel(STATS_FOOTER, NOW);
    expect(r).toEqual({ ok: false, at: NOW, reason: 'not-subscription' });
  });

  it('clamps out-of-range percentages', () => {
    const r = parseUsagePanel('Current session: 250% used · resets Jul 5, 2:19am (Europe/London)', NOW);
    expect(r.ok && r.session?.pct).toBe(100);
  });
});

describe('parseCodexRateLimits', () => {
  it('maps Codex rolling + weekly windows and per-model buckets to dashboard usage', () => {
    const r = parseCodexRateLimits(CODEX_LIMITS, NOW);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.session).toMatchObject({ pct: 12, resetLabel: '', resetAt: NOW + 2 * 60 * 60_000 });
    expect(r.week).toMatchObject({ pct: 34, resetLabel: '', resetAt: NOW + 5 * 86_400_000 });
    expect(r.models).toEqual([
      expect.objectContaining({ name: 'GPT Spark', pct: 7, resetAt: NOW + 6 * 86_400_000 }),
    ]);
  });

  it('labels a sole multi-day window as weekly and accepts the legacy single-bucket view', () => {
    const r = parseCodexRateLimits({
      rateLimits: {
        limitId: 'codex',
        primary: { usedPercent: 3, windowDurationMins: 10_080, resetsAt: Math.floor((NOW + 86_400_000) / 1000) },
      },
    }, NOW);
    expect(r.ok && r.session).toBeUndefined();
    expect(r.ok && r.week).toMatchObject({ pct: 3, resetAt: NOW + 86_400_000 });
  });

  it('reports an unavailable snapshot when the server returns no quota windows', () => {
    expect(parseCodexRateLimits({ rateLimits: {} }, NOW)).toEqual({ ok: false, at: NOW, reason: 'no-rate-limits' });
  });
});

describe('labelToEpoch', () => {
  it('resolves a clock label in its timezone to a future instant', () => {
    const at = labelToEpoch('Jul 5, 2:19am', 'Europe/London', NOW);
    expect(at).toBeGreaterThan(NOW);
    const d = new Date(at!);
    // Europe/London is UTC+1 in July → 2:19am local = 01:19 UTC.
    expect(d.getUTCHours()).toBe(1);
    expect(d.getUTCMinutes()).toBe(19);
  });

  it('rolls a past-looking month into next year (Dec→Jan boundary)', () => {
    const dec = Date.UTC(2026, 11, 31, 12, 0, 0); // Dec 31 2026
    const at = labelToEpoch('Jan 2, 10am', 'Europe/London', dec);
    expect(at).toBeGreaterThan(dec);
    expect(new Date(at!).getUTCFullYear()).toBe(2027);
  });

  it('returns undefined for an unparseable label', () => {
    expect(labelToEpoch('soon-ish', 'Europe/London', NOW)).toBeUndefined();
  });
});

describe('isUsageStale', () => {
  const fresh = () => {
    const r = parseUsagePanel(FULL_PANEL, NOW);
    if (!r.ok) throw new Error('fixture must parse');
    return r;
  };

  it('a never-probed login is stale', () => {
    expect(isUsageStale(undefined, NOW)).toBe(true);
  });

  it('a fresh snapshot with future resets is not stale', () => {
    expect(isUsageStale(fresh(), NOW + 60_000)).toBe(false);
  });

  it('outliving the TTL makes it stale even with future resets', () => {
    expect(isUsageStale(fresh(), NOW + USAGE_TTL_MS + 1)).toBe(true);
  });

  it('a window that already reset makes it stale within the TTL', () => {
    // Session resets Jul 5 2:19am London (01:19 UTC); probe at NOW (Jul 4 18:00 UTC),
    // look again just past the reset — well inside the TTL relative to nothing, but
    // the % now describes a window that no longer exists.
    const snap = { ...fresh(), at: NOW };
    const justPastReset = snap.session!.resetAt! + 1;
    // Re-stamp `at` so only the reset (not the TTL) can trip staleness.
    snap.at = justPastReset - 60_000;
    expect(isUsageStale(snap, justPastReset)).toBe(true);
  });

  it('a fresh failed probe is not stale (no hammering); an old one is', () => {
    const fail = { ok: false as const, at: NOW, reason: 'probe-failed: boom' };
    expect(isUsageStale(fail, NOW + 60_000)).toBe(false);
    expect(isUsageStale(fail, NOW + USAGE_TTL_MS + 1)).toBe(true);
  });
});

describe('usageProvesAvailable', () => {
  it('requires a successful authenticated probe with capacity in every main window', () => {
    expect(usageProvesAvailable({
      ok: true, at: NOW,
      session: { pct: 12, resetLabel: '' },
      week: { pct: 34, resetLabel: '' },
    })).toBe(true);
    expect(usageProvesAvailable({
      ok: true, at: NOW,
      session: { pct: 100, resetLabel: '' },
      week: { pct: 34, resetLabel: '' },
    })).toBe(false);
    expect(usageProvesAvailable({ ok: false, at: NOW, reason: 'probe-failed' })).toBe(false);
  });
});

describe('probeClaudeUsage', () => {
  const mkHome = (withCred: boolean) => {
    const home = path.join(os.tmpdir(), `karmax-usage-test-${crypto.randomBytes(5).toString('hex')}`);
    fs.mkdirSync(home, { recursive: true });
    if (withCred) fs.writeFileSync(path.join(home, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'x' } }));
    return home;
  };

  it('probes a full-login home via the injected runner and parses the panel', async () => {
    const home = mkHome(true);
    try {
      const r = await probeClaudeUsage({ configHome: home, now: NOW, run: async () => FULL_PANEL });
      expect(r.ok).toBe(true);
      expect(r.ok && r.session?.pct).toBe(3);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('does not give a read-only usage probe authority to rotate the refresh token', async () => {
    const home = mkHome(false);
    const credential = JSON.stringify({ claudeAiOauth: {
      accessToken: 'current-access',
      refreshToken: 'canonical-refresh',
      expiresAt: NOW + 60_000,
      scopes: ['user:profile'],
    } });
    fs.writeFileSync(path.join(home, '.credentials.json'), credential, { mode: 0o600 });
    try {
      const r = await probeClaudeUsage({ configHome: home, now: NOW, run: async (probeHome) => {
        expect(probeHome).not.toBe(home);
        const probeCredential = JSON.parse(fs.readFileSync(path.join(probeHome, '.credentials.json'), 'utf8'));
        expect(probeCredential.claudeAiOauth.accessToken).toBe('current-access');
        expect(probeCredential.claudeAiOauth.refreshToken).toBeUndefined();
        // A provider-side logout or failed refresh remains confined to the probe.
        fs.writeFileSync(path.join(probeHome, '.credentials.json'), JSON.stringify({
          claudeAiOauth: { accessToken: '', refreshToken: '', expiresAt: 0 },
        }));
        return FULL_PANEL;
      } });
      expect(r.ok).toBe(true);
      expect(fs.readFileSync(path.join(home, '.credentials.json'), 'utf8')).toBe(credential);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  // An idle login's access token lapses within hours; the probe has no refresh
  // authority, so it used to read nothing and the login showed "setup-token"
  // until a task happened to refresh it (2026-10-31).
  it('refreshes an expired access token through the canonical login before reading usage', async () => {
    const home = mkHome(false);
    fs.writeFileSync(path.join(home, '.credentials.json'), JSON.stringify({ claudeAiOauth: {
      accessToken: 'expired-access', refreshToken: 'canonical-refresh', expiresAt: NOW - 60_000,
    } }));
    const refreshed: string[] = [];
    try {
      const r = await probeClaudeUsage({ configHome: home, now: NOW,
        refresh: async (canonicalHome) => {
          refreshed.push(canonicalHome);
          fs.writeFileSync(path.join(canonicalHome, '.credentials.json'), JSON.stringify({ claudeAiOauth: {
            accessToken: 'fresh-access', refreshToken: 'rotated-refresh', expiresAt: Date.now() + 3_600_000,
          } }));
          return '';
        },
        run: async (probeHome) => {
          const probeCredential = JSON.parse(fs.readFileSync(path.join(probeHome, '.credentials.json'), 'utf8'));
          return probeCredential.claudeAiOauth.accessToken === 'fresh-access' && !probeCredential.claudeAiOauth.refreshToken
            ? FULL_PANEL : HEADER_ONLY;
        } });
      expect(refreshed).toEqual([home]);
      expect(r.ok).toBe(true);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('leaves a still-valid access token alone', async () => {
    const home = mkHome(false);
    fs.writeFileSync(path.join(home, '.credentials.json'), JSON.stringify({ claudeAiOauth: {
      accessToken: 'current-access', refreshToken: 'canonical-refresh', expiresAt: NOW + 3_600_000,
    } }));
    let refreshes = 0;
    try {
      const r = await probeClaudeUsage({ configHome: home, now: NOW, refresh: async () => { refreshes++; return ''; }, run: async () => FULL_PANEL });
      expect(r.ok).toBe(true);
      expect(refreshes).toBe(0);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('reports a login whose refresh finds it signed out as logged-out', async () => {
    const home = mkHome(false);
    fs.writeFileSync(path.join(home, '.credentials.json'), JSON.stringify({ claudeAiOauth: {
      accessToken: 'expired-access', refreshToken: 'revoked-refresh', expiresAt: NOW - 60_000,
    } }));
    let ran = false;
    try {
      const r = await probeClaudeUsage({ configHome: home, now: NOW,
        refresh: async (canonicalHome) => {
          fs.writeFileSync(path.join(canonicalHome, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: '', refreshToken: '', expiresAt: 0 } }));
          return '';
        },
        run: async () => { ran = true; return FULL_PANEL; } });
      expect(r).toEqual({ ok: false, at: NOW, reason: 'logged-out' });
      expect(ran).toBe(false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('reports setup-token (no .credentials.json) without running the CLI', async () => {
    const home = mkHome(false);
    let ran = false;
    try {
      const r = await probeClaudeUsage({ configHome: home, now: NOW, run: async () => { ran = true; return FULL_PANEL; } });
      expect(r).toEqual({ ok: false, at: NOW, reason: 'setup-token' });
      expect(ran).toBe(false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('surfaces a probe failure as unavailable/probe-failed', async () => {
    const home = mkHome(true);
    try {
      const r = await probeClaudeUsage({ configHome: home, now: NOW, run: async () => { throw new Error('boom'); } });
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toContain('probe-failed');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('serializes canonical Claude refreshes and returns the newly persisted access token', async () => {
    const home = mkHome(false);
    fs.writeFileSync(path.join(home, '.credentials.json'), JSON.stringify({ claudeAiOauth: {
      accessToken: 'expired-access', refreshToken: 'single-use-refresh', expiresAt: NOW - 1,
    } }));
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const run = async (canonicalHome: string) => {
      calls++;
      expect(canonicalHome).toBe(home);
      await gate;
      fs.writeFileSync(path.join(canonicalHome, '.credentials.json'), JSON.stringify({ claudeAiOauth: {
        accessToken: 'fresh-access', refreshToken: 'rotated-refresh', expiresAt: Date.now() + 60_000,
      } }));
      return FULL_PANEL;
    };
    try {
      const first = refreshClaudeAccessToken({ configHome: home, run });
      const second = refreshClaudeAccessToken({ configHome: home, run });
      await Promise.resolve();
      expect(calls).toBe(1);
      release();
      await expect(Promise.all([first, second])).resolves.toEqual(['fresh-access', 'fresh-access']);
      expect(calls).toBe(1);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('refreshes an expiring Claude token before a remote projection is seeded', async () => {
    const home = mkHome(false);
    fs.writeFileSync(path.join(home, '.credentials.json'), JSON.stringify({ claudeAiOauth: {
      accessToken: 'almost-expired', refreshToken: 'canonical-refresh', expiresAt: NOW + 30_000,
    } }));
    let calls = 0;
    try {
      await expect(ensureClaudeAccessTokenFresh({
        configHome: home,
        now: NOW,
        minValidityMs: 60_000,
        run: async () => {
          calls++;
          fs.writeFileSync(path.join(home, '.credentials.json'), JSON.stringify({ claudeAiOauth: {
            accessToken: 'fresh-access', refreshToken: 'rotated-refresh', expiresAt: Date.now() + 3_600_000,
          } }));
          return FULL_PANEL;
        },
      })).resolves.toBe(true);
      expect(calls).toBe(1);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  // Claude Code refreshes only inside the last five minutes of an access token
  // (`BM(expiresAt)` in the bundled CLI is `now + 300000 >= expiresAt`). With
  // six minutes left it correctly declines, and the still-valid token must be
  // launched rather than failing the turn (tasks 367/382, 2026-09-26 04:52).
  it('launches with a still-valid token the Claude CLI declines to refresh yet', async () => {
    const home = mkHome(false);
    const expiresAt = Date.now() + 6 * 60_000;
    fs.writeFileSync(path.join(home, '.credentials.json'), JSON.stringify({ claudeAiOauth: {
      accessToken: 'six-minutes-left', refreshToken: 'canonical-refresh', expiresAt,
    } }));
    let calls = 0;
    try {
      await expect(ensureClaudeAccessTokenFresh({
        configHome: home,
        minValidityMs: 10 * 60_000,
        run: async () => { calls++; return FULL_PANEL; }, // CLI: "not_needed"
      })).resolves.toBe(true);
      expect(calls).toBe(1);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  // When the refresh token itself is dead (it expired ~29 days after sign-in,
  // or was revoked), Claude Code blanks the stored tokens. That is a login
  // needing a person, so it must be a typed credential failure: the account is
  // quarantined and the task waits for a credential instead of escalating
  // with "refresh completed without a fresh access token".
  it('reports a signed-out Claude login as a hard credential failure', async () => {
    const home = mkHome(false);
    fs.writeFileSync(path.join(home, '.credentials.json'), JSON.stringify({ claudeAiOauth: {
      accessToken: 'expired-access', refreshToken: 'dead-refresh', expiresAt: Date.now() - 1,
      refreshTokenExpiresAt: Date.now() - 60_000,
    } }));
    try {
      const failure = await ensureClaudeAccessTokenFresh({
        configHome: home,
        run: async () => {
          fs.writeFileSync(path.join(home, '.credentials.json'), JSON.stringify({ claudeAiOauth: {
            accessToken: '', refreshToken: '', expiresAt: 0, refreshTokenExpiresAt: Date.now() - 60_000,
          } }));
          return 'Please run /login';
        },
      }).then(() => undefined, (error: unknown) => error);
      expect(failure).toBeInstanceOf(ProviderFailure);
      expect((failure as ProviderFailure).metadata).toMatchObject({
        kind: 'credential', permanence: 'hard', provider: 'claude',
      });
      expect((failure as Error).message).toMatch(/signed out.*sign in again/i);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('does not refresh a Claude token with sufficient launch lifetime', async () => {
    const home = mkHome(false);
    fs.writeFileSync(path.join(home, '.credentials.json'), JSON.stringify({ claudeAiOauth: {
      accessToken: 'fresh-access', refreshToken: 'canonical-refresh', expiresAt: NOW + 3_600_000,
    } }));
    try {
      await expect(ensureClaudeAccessTokenFresh({
        configHome: home,
        now: NOW,
        minValidityMs: 60_000,
        run: async () => { throw new Error('must not run'); },
      })).resolves.toBe(false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

// The host's own check of a login a sandbox said was refused (#1803): one
// one-word Haiku turn on the host, read from Claude Code's stream-json.
describe('parseClaudeAccess / probeClaudeAccess', () => {
  const PLAN_ENDED = "Claude Code can't use your Claude subscription, usually because your plan has ended or a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly)";
  const frame = (o: object) => JSON.stringify(o);
  const init = frame({ type: 'system', subtype: 'init', session_id: 's' });
  // Recorded shape of #1687's refused turn: a synthetic assistant frame with
  // the structured code, then a result that claims success.
  const REFUSED = [init,
    frame({ type: 'assistant', error: 'oauth_org_not_allowed', message: { model: '<synthetic>', content: [{ type: 'text', text: PLAN_ENDED }] } }),
    frame({ type: 'result', subtype: 'success', is_error: false, result: PLAN_ENDED }),
  ].join('\n');
  const ANSWERED = [init,
    frame({ type: 'assistant', message: { model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'OK' }] } }),
    frame({ type: 'result', subtype: 'success', is_error: false, result: 'OK' }),
  ].join('\n');

  it('reads the structured refusal with its notice', () => {
    expect(parseClaudeAccess(REFUSED)).toEqual({ refused: { code: 'oauth_org_not_allowed', message: PLAN_ENDED } });
  });

  it('reads the notice alone as a refusal', () => {
    const stream = [init, frame({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: PLAN_ENDED }] } })].join('\n');
    expect(parseClaudeAccess(stream)).toEqual({ refused: { code: 'oauth_org_not_allowed', message: PLAN_ENDED } });
  });

  it('reads billing_error and authentication_failed as refusals', () => {
    for (const code of ['billing_error', 'authentication_failed']) {
      const stream = frame({ type: 'assistant', error: code, message: { content: [{ type: 'text', text: 'x' }] } });
      expect(parseClaudeAccess(stream)).toEqual({ refused: { code, message: 'x' } });
    }
  });

  it('reads an answered turn as a working login', () => {
    expect(parseClaudeAccess(ANSWERED)).toEqual({ ok: true });
  });

  it('says nothing about a rate limit, an empty stream or a success with no answer', () => {
    expect(parseClaudeAccess(frame({ type: 'assistant', error: 'rate_limit', message: { content: [{ type: 'text', text: 'slow down' }] } }))).toBeUndefined();
    expect(parseClaudeAccess('')).toBeUndefined();
    expect(parseClaudeAccess([init, frame({ type: 'result', subtype: 'success', is_error: false, result: '' })].join('\n'))).toBeUndefined();
  });

  const mkHome = () => {
    const home = path.join(os.tmpdir(), `karmax-access-test-${crypto.randomBytes(5).toString('hex')}`);
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, '.credentials.json'), JSON.stringify({ claudeAiOauth: {
      accessToken: 'current-access', refreshToken: 'canonical-refresh', expiresAt: NOW + 3_600_000,
    } }));
    return home;
  };

  it('checks the login in an isolated copy without refresh authority', async () => {
    const home = mkHome();
    let probed = '';
    try {
      const r = await probeClaudeAccess({ configHome: home, now: NOW, run: async (probeHome) => {
        probed = probeHome;
        expect(probeHome).not.toBe(home);
        const c = JSON.parse(fs.readFileSync(path.join(probeHome, '.credentials.json'), 'utf8'));
        expect(c.claudeAiOauth.accessToken).toBe('current-access');
        expect(c.claudeAiOauth.refreshToken).toBeUndefined();
        return REFUSED;
      } });
      expect(r).toEqual({ refused: { code: 'oauth_org_not_allowed', message: PLAN_ENDED } });
      expect(fs.existsSync(probed)).toBe(false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('says nothing when the check itself fails or the home has no login', async () => {
    const home = mkHome();
    try {
      expect(await probeClaudeAccess({ configHome: home, now: NOW, run: async () => { throw new Error('spawn failed'); } })).toBeUndefined();
      fs.rmSync(path.join(home, '.credentials.json'));
      let ran = false;
      expect(await probeClaudeAccess({ configHome: home, now: NOW, run: async () => { ran = true; return ANSWERED; } })).toBeUndefined();
      expect(ran).toBe(false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('probeCodexUsage', () => {
  const mkHome = (withCred: boolean) => {
    const home = path.join(os.tmpdir(), `karmax-codex-usage-test-${crypto.randomBytes(5).toString('hex')}`);
    fs.mkdirSync(home, { recursive: true });
    if (withCred) fs.writeFileSync(path.join(home, 'auth.json'), '{}');
    return home;
  };

  it('reads rate limits through the injected app-server request without a model turn', async () => {
    const home = mkHome(true);
    try {
      const r = await probeCodexUsage({ configHome: home, now: NOW, run: async () => CODEX_LIMITS });
      expect(r.ok).toBe(true);
      expect(r.ok && r.session?.pct).toBe(12);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('serializes refresh-token rotation for concurrent remote turns', async () => {
    const home = mkHome(true);
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const run = async () => { calls++; await gate; return CODEX_LIMITS; };
    try {
      const first = refreshCodexLogin({ configHome: home, run });
      const second = refreshCodexLogin({ configHome: home, run });
      await Promise.resolve();
      expect(calls).toBe(1);
      release();
      await expect(Promise.all([first, second])).resolves.toHaveLength(2);
      expect(calls).toBe(1);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('does not let a forced recovery disappear into an in-flight passive probe', async () => {
    const home = mkHome(true);
    let passiveCalls = 0;
    let forcedCalls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    try {
      const passive = refreshCodexLogin({ configHome: home, run: async () => {
        passiveCalls++;
        await gate;
        return CODEX_LIMITS;
      } });
      const forced = refreshCodexLogin({ configHome: home, force: true, run: async () => {
        forcedCalls++;
        return CODEX_LIMITS;
      } });
      await Promise.resolve();
      expect(passiveCalls).toBe(1);
      expect(forcedCalls).toBe(0);
      release();
      await expect(Promise.all([passive, forced])).resolves.toHaveLength(2);
      expect(forcedCalls).toBe(1);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  // Codex authenticates model requests with the access token (about ten days)
  // and refreshes only near its expiry; it never reads the one-hour ID token's
  // expiry. Task legibench3#10 (2026-10-01) failed a pre-turn refresh during an
  // OpenAI sign-in outage although its access token had 225 hours left.
  const codexJwt = (expiresAt: number) =>
    `e30.${Buffer.from(JSON.stringify({ exp: Math.floor(expiresAt / 1000) })).toString('base64url')}.signature`;
  const writeCodexAuth = (home: string, accessExpiresAt: number, idExpiresAt = NOW - 60 * 60_000) =>
    fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { id_token: codexJwt(idExpiresAt), access_token: codexJwt(accessExpiresAt), refresh_token: 'host-only' },
    }));
  const rotateCodexAuth = (home: string) => {
    writeCodexAuth(home, NOW + 10 * 24 * 60 * 60_000, NOW + 60 * 60_000);
    return CODEX_LIMITS;
  };

  it('launches without rotating a login whose ID token expired but whose access token covers the turn', async () => {
    const home = mkHome(false);
    writeCodexAuth(home, NOW + 225 * 60 * 60_000);
    try {
      await expect(ensureCodexLoginFresh({ configHome: home, now: NOW, run: async () => {
        throw new Error('a valid access token must not rotate');
      } })).resolves.toBe(false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('refreshes a Codex access token nearing expiry before projecting a remote login', async () => {
    const home = mkHome(false);
    writeCodexAuth(home, NOW + 60 * 60_000);
    let calls = 0;
    try {
      await expect(ensureCodexLoginFresh({ configHome: home, now: NOW, run: async () => {
        calls++;
        return rotateCodexAuth(home);
      } })).resolves.toBe(true);
      expect(calls).toBe(1);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('shares one access-token refresh across concurrent remote preflights', async () => {
    const home = mkHome(false);
    writeCodexAuth(home, NOW - 1);
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const run = async () => {
      calls++;
      await gate;
      return rotateCodexAuth(home);
    };
    try {
      const first = ensureCodexLoginFresh({ configHome: home, now: NOW, run });
      const second = ensureCodexLoginFresh({ configHome: home, now: NOW, run });
      await Promise.resolve();
      expect(calls).toBe(1);
      release();
      await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
      expect(calls).toBe(1);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('keeps a still-usable access token when the early refresh fails', async () => {
    const home = mkHome(false);
    writeCodexAuth(home, NOW + 2 * 60 * 60_000);
    try {
      await expect(ensureCodexLoginFresh({ configHome: home, now: NOW, run: async () => {
        throw new Error('auth.openai.com unavailable');
      } })).resolves.toBe(false);
      await expect(ensureCodexLoginFresh({ configHome: home, now: NOW, run: async () => CODEX_LIMITS }))
        .resolves.toBe(false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('retries as a provider outage when a needed refresh does not renew the access token', async () => {
    const home = mkHome(false);
    writeCodexAuth(home, NOW + 60_000);
    try {
      const failure = await ensureCodexLoginFresh({ configHome: home, now: NOW, run: async () => CODEX_LIMITS })
        .catch((error) => error);
      expect(failure).toBeInstanceOf(ProviderOutage);
      expect(isTransportError(failure)).toBe(true);
      expect(failure.message).toMatch(/OpenAI/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('marks a Codex login signed out when the host refresh is refused', async () => {
    const home = mkHome(false);
    writeCodexAuth(home, NOW - 1);
    const stub = path.join(home, 'codex-signed-out-stub.cjs');
    const oldCmd = process.env.KARMAX_CODEX_USAGE_CMD;
    // codex app-server swallows refresh errors; a permanent one leaves no account.
    fs.writeFileSync(stub, `#!/usr/bin/env node
const readline = require('readline');
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') send({ id: msg.id, result: {} });
  else if (msg.method === 'account/read') send({ id: msg.id, result: { account: null, requiresOpenaiAuth: true } });
  else if (msg.method === 'account/rateLimits/read' && process.env.STUB_RATE_LIMITS_UNAUTHORIZED)
    send({ id: msg.id, error: { code: -32001, message: '401 Unauthorized' } });
  else if (msg.method === 'account/rateLimits/read') send({ id: msg.id, result: ${JSON.stringify(CODEX_LIMITS)} });
});
`);
    fs.chmodSync(stub, 0o755);
    process.env.KARMAX_CODEX_USAGE_CMD = stub;
    try {
      const failure = await ensureCodexLoginFresh({ configHome: home, now: NOW, timeoutMs: 2_000 }).catch((error) => error);
      expect(failure).toBeInstanceOf(ProviderFailure);
      expect(failure.metadata).toMatchObject({ kind: 'credential', permanence: 'hard', provider: 'codex' });
      expect(failure.message).toMatch(/sign in again/i);
      // The host probe that confirms a sandbox's sign-in failure sees the same.
      process.env.STUB_RATE_LIMITS_UNAUTHORIZED = '1';
      await expect(probeCodexUsage({ configHome: home, now: NOW, timeoutMs: 2_000 }))
        .resolves.toMatchObject({ ok: false, reason: 'logged-out' });
    } finally {
      if (oldCmd === undefined) delete process.env.KARMAX_CODEX_USAGE_CMD;
      else process.env.KARMAX_CODEX_USAGE_CMD = oldCmd;
      delete process.env.STUB_RATE_LIMITS_UNAUTHORIZED;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('reads usage without rotating a still-valid Codex credential', async () => {
    const home = mkHome(true);
    const stub = path.join(home, 'codex-usage-stub.cjs');
    const oldCmd = process.env.KARMAX_CODEX_USAGE_CMD;
    const oldExpected = process.env.STUB_EXPECTED_CODEX_HOME;
    fs.writeFileSync(stub, `#!/usr/bin/env node
const readline = require('readline');
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
let initialized = false;
let refreshCalls = 0;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    initialized = true;
    send({ id: msg.id, result: {} });
  } else if (msg.method === 'account/read') {
    if (msg.params && msg.params.refreshToken === true) refreshCalls++;
    send({ id: msg.id, result: { account: { type: 'chatgpt' } } });
  } else if (msg.method === 'account/rateLimits/read') {
    if (!initialized || refreshCalls !== 0 || process.env.CODEX_HOME !== process.env.STUB_EXPECTED_CODEX_HOME) {
      send({ id: msg.id, error: { code: -1, message: 'bad probe environment' } });
    } else {
      send({ id: msg.id, result: ${JSON.stringify(CODEX_LIMITS)} });
    }
  }
});
`);
    fs.chmodSync(stub, 0o755);
    process.env.KARMAX_CODEX_USAGE_CMD = stub;
    process.env.STUB_EXPECTED_CODEX_HOME = home;
    try {
      const r = await probeCodexUsage({ configHome: home, now: NOW, timeoutMs: 2_000 });
      expect(r.ok && r.week?.pct).toBe(34);
    } finally {
      if (oldCmd === undefined) delete process.env.KARMAX_CODEX_USAGE_CMD;
      else process.env.KARMAX_CODEX_USAGE_CMD = oldCmd;
      if (oldExpected === undefined) delete process.env.STUB_EXPECTED_CODEX_HOME;
      else process.env.STUB_EXPECTED_CODEX_HOME = oldExpected;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('refreshes once only after a usage read proves the access token stale', async () => {
    const home = mkHome(true);
    const stub = path.join(home, 'codex-usage-refresh-stub.cjs');
    const oldCmd = process.env.KARMAX_CODEX_USAGE_CMD;
    fs.writeFileSync(stub, `#!/usr/bin/env node
const readline = require('readline');
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
let refreshed = false;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') send({ id: msg.id, result: {} });
  else if (msg.method === 'account/rateLimits/read') {
    if (!refreshed) send({ id: msg.id, error: { code: -32001, message: 'token expired' } });
    else send({ id: msg.id, result: ${JSON.stringify(CODEX_LIMITS)} });
  } else if (msg.method === 'account/read') {
    refreshed = msg.params && msg.params.refreshToken === true;
    send({ id: msg.id, result: { account: { type: 'chatgpt' } } });
  }
});
`);
    fs.chmodSync(stub, 0o755);
    process.env.KARMAX_CODEX_USAGE_CMD = stub;
    try {
      const r = await probeCodexUsage({ configHome: home, now: NOW, timeoutMs: 2_000 });
      expect(r.ok && r.week?.pct).toBe(34);
    } finally {
      if (oldCmd === undefined) delete process.env.KARMAX_CODEX_USAGE_CMD;
      else process.env.KARMAX_CODEX_USAGE_CMD = oldCmd;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('does not rotate OAuth when a passive usage probe fails for infrastructure', async () => {
    const home = mkHome(true);
    const stub = path.join(home, 'codex-usage-infra-stub.cjs');
    const marker = path.join(home, 'unexpected-refresh');
    const oldCmd = process.env.KARMAX_CODEX_USAGE_CMD;
    const oldMarker = process.env.STUB_REFRESH_MARKER;
    fs.writeFileSync(stub, `#!/usr/bin/env node
const fs = require('fs');
const readline = require('readline');
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') send({ id: msg.id, result: {} });
  else if (msg.method === 'account/rateLimits/read')
    send({ id: msg.id, error: { code: -32000, message: 'internal server error' } });
  else if (msg.method === 'account/read') {
    fs.writeFileSync(process.env.STUB_REFRESH_MARKER, 'rotated');
    send({ id: msg.id, result: {} });
  }
});
`);
    fs.chmodSync(stub, 0o755);
    process.env.KARMAX_CODEX_USAGE_CMD = stub;
    process.env.STUB_REFRESH_MARKER = marker;
    try {
      const r = await probeCodexUsage({ configHome: home, now: NOW, timeoutMs: 2_000 });
      expect(r.ok).toBe(false);
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      if (oldCmd === undefined) delete process.env.KARMAX_CODEX_USAGE_CMD;
      else process.env.KARMAX_CODEX_USAGE_CMD = oldCmd;
      if (oldMarker === undefined) delete process.env.STUB_REFRESH_MARKER;
      else process.env.STUB_REFRESH_MARKER = oldMarker;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('requires a native auth.json and does not launch app-server without one', async () => {
    const home = mkHome(false);
    let ran = false;
    try {
      const r = await probeCodexUsage({ configHome: home, now: NOW, run: async () => { ran = true; return CODEX_LIMITS; } });
      expect(r).toEqual({ ok: false, at: NOW, reason: 'setup-token' });
      expect(ran).toBe(false);
      expect(isUsagePollable({ provider: 'codex', kind: 'login', configHome: home })).toBe(false);
      fs.writeFileSync(path.join(home, 'auth.json'), '{}');
      expect(isUsagePollable({ provider: 'codex', kind: 'login', configHome: home })).toBe(true);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('withLastReading', () => {
  const good = { ok: true as const, at: NOW - 3_600_000, week: { pct: 40, resetLabel: 'Jul 9', resetAt: NOW + 86_400_000 } };
  it('keeps the last numbers when a check fails, saying when and why', () => {
    const failed = { ok: false as const, at: NOW, reason: 'probe-failed: usage probe timed out' };
    const kept = withLastReading(good, failed);
    expect(kept).toEqual({ ...good, failedAt: NOW, failure: 'probe-failed: usage probe timed out' });
    // A failed check backs off like a fresh one: no re-probe every minute.
    expect(isUsageStale(kept, NOW + 60_000)).toBe(false);
    expect(isUsageStale(kept, NOW + USAGE_TTL_MS + 1)).toBe(true);
  });
  it('takes a new reading, and a definite answer (signed out) over old numbers', () => {
    const fresh = { ok: true as const, at: NOW, session: { pct: 5, resetLabel: 'x' } };
    expect(withLastReading({ ...good, failedAt: NOW - 1, failure: 'probe-failed: x' }, fresh)).toEqual(fresh);
    const loggedOut = { ok: false as const, at: NOW, reason: 'logged-out' };
    expect(withLastReading(good, loggedOut)).toEqual(loggedOut);
    const failed = { ok: false as const, at: NOW, reason: 'probe-failed: boom' };
    expect(withLastReading(undefined, failed)).toEqual(failed);
  });
});

// Settings showed a login's check (73% of its 5-hour window) while every turn
// since had read 99% and the quota scheduler held work on it: the login looked free.
describe('withStreamReadings', () => {
  const reset = Date.UTC(2026, 10, 5, 4);
  const checked = { ok: true as const, at: 1_000, session: { pct: 73, resetLabel: 'Nov 5, 4am', tz: 'UTC', resetAt: reset },
    week: { pct: 0, resetLabel: 'Nov 10, 2am', tz: 'UTC', resetAt: reset + 5 * 86_400_000 } };

  it('shows what turns read after the check', () => {
    expect(withStreamReadings(checked, { session: { utilization: 0.99, resetsAt: reset, at: 2_000 } })).toEqual({
      ...checked, session: { pct: 99, resetLabel: 'Nov 5, 4am', tz: 'UTC', resetAt: reset, readAt: 2_000 } });
  });

  it('keeps the check where it is newer, or where no turn read the window', () => {
    expect(withStreamReadings(checked, { session: { utilization: 0.5, resetsAt: reset, at: 500 } })).toEqual(checked);
    expect(withStreamReadings(checked, undefined)).toEqual(checked);
    const signedOut = { ok: false as const, at: 1_000, reason: 'logged-out' };
    expect(withStreamReadings(signedOut, { session: { utilization: 0.5, at: 2_000 } })).toEqual(signedOut);
  });

  it('drops the check\'s reset text for a window that has reset since', () => {
    const next = reset + 5 * 3_600_000;
    expect(withStreamReadings(checked, { session: { utilization: 0.1, resetsAt: next, at: 2_000 } }).session)
      .toEqual({ pct: 10, resetLabel: '', resetAt: next, readAt: 2_000 });
  });
});
