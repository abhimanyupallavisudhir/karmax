import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM script without types
import { CANARY, choosePromotion, PRODUCTION, STAGING } from '../scripts/promote.mjs';

const NOW = Date.parse('2026-11-10T12:00:00Z');
const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const image = (n: number) => `ghcr.io/owner/karmax-app@sha256:${String(n).repeat(64).slice(0, 64)}`;
const sha = (n: number) => String(n).repeat(40).slice(0, 40);
type Status = { state: string; createdAt: string; description: string };
const commit = (n: number, statuses: Record<string, Status> = {}) => ({ sha: sha(n), statuses });
// Passed staging's deploy and smoke check, and (unless `canary` says otherwise) the canary.
const staged = (n: number, minutes: number, state = 'success', canary: string | null = 'success') => ({
  [STAGING]: { state, createdAt: minutesAgo(minutes), description: state === 'success' ? image(n) : 'smoke failed' },
  ...(state === 'success' && canary ? { [CANARY]: { state: canary, createdAt: minutesAgo(minutes - 1),
    description: canary === 'success' ? '14 scenarios passed' : 'land-single failed at "lands"' } } : {}),
});
const live = (minutes: number) => ({ [PRODUCTION]: { state: 'success', createdAt: minutesAgo(minutes), description: image(1) } });

describe('promotion', () => {
  it('promotes the newest commit that passed staging an hour ago, with the image staging ran', () => {
    const commits = [commit(5, staged(5, 10)), commit(4, staged(4, 70)), commit(3, staged(3, 90)), commit(2),
      commit(1, { ...staged(1, 600), ...live(300) })];
    expect(choosePromotion({ commits, now: NOW })).toMatchObject({ sha: sha(4), image: image(4) });
  });

  it('waits out the soak, the interval and a pause', () => {
    const fresh = [commit(2, staged(2, 20)), commit(1, live(300))];
    expect(choosePromotion({ commits: fresh, now: NOW }).reason).toContain('passed staging less than 60 minutes ago');
    const recent = [commit(2, staged(2, 200)), commit(1, live(30))];
    expect(choosePromotion({ commits: recent, now: NOW })).toMatchObject({ sha: '' });
    expect(choosePromotion({ commits: recent, now: NOW }).reason).toContain('next promotion after 2026-11-10T15:30:00.000Z');
    const ready = [commit(2, staged(2, 200)), commit(1, live(300))];
    expect(choosePromotion({ commits: ready, now: NOW, paused: true }).reason).toContain('paused');
    expect(choosePromotion({ commits: ready, now: NOW, soakMinutes: 300 })).toMatchObject({ sha: '' });
    expect(choosePromotion({ commits: ready, now: NOW, intervalMinutes: 400 })).toMatchObject({ sha: '' });
  });

  it('never promotes what failed staging, what never reached it, or what production already has', () => {
    expect(choosePromotion({ commits: [commit(3, staged(3, 200, 'failure')), commit(2), commit(1, live(300))], now: NOW }))
      .toMatchObject({ sha: '', reason: expect.stringContaining('nothing newer than production') });
    // Older than production: production never moves backwards.
    expect(choosePromotion({ commits: [commit(2, live(300)), commit(1, staged(1, 900))], now: NOW })).toMatchObject({ sha: '' });
    // A success without a release image (a deploy that built on the host) is not promotable.
    const unnamed = { [STAGING]: { state: 'success', createdAt: minutesAgo(200), description: 'deployed' } };
    expect(choosePromotion({ commits: [commit(2, unnamed), commit(1, live(300))], now: NOW })).toMatchObject({ sha: '' });
  });

  it('never retries a commit production already tried, but takes the next one', () => {
    // 3 deployed but failed its production smoke check: a scheduled run must not
    // redeploy it every half hour, nor fall back to 2, older than what production runs.
    const failed = { [PRODUCTION]: { state: 'failure', createdAt: minutesAgo(30), description: 'Deployed; the smoke check failed' } };
    const tried = [commit(3, { ...staged(3, 120), ...failed }), commit(2, staged(2, 200)), commit(1, live(600))];
    expect(choosePromotion({ commits: tried, now: NOW }))
      .toMatchObject({ sha: '', reason: expect.stringContaining(`nothing newer than ${sha(3)}`) });
    expect(choosePromotion({ commits: tried, now: NOW, immediate: true })).toMatchObject({ sha: '' });
    // Named, it is retried: a person or agent decided to.
    expect(choosePromotion({ commits: tried, now: NOW, requested: sha(3) })).toMatchObject({ sha: sha(3), image: image(3) });
    // A newer commit that passed staging is promoted as usual.
    expect(choosePromotion({ commits: [commit(4, staged(4, 70)), ...tried], now: NOW })).toMatchObject({ sha: sha(4), image: image(4) });
    expect(choosePromotion({ commits: [commit(4, staged(4, 20)), ...tried], now: NOW }).reason)
      .toContain('passed staging less than 60 minutes ago');
  });

  it('promotes now on request, waiving soak, interval and pause but never staging', () => {
    const commits = [commit(3, staged(3, 5)), commit(2), commit(1, live(10))];
    expect(choosePromotion({ commits, now: NOW, immediate: true, paused: true })).toMatchObject({ sha: sha(3), image: image(3) });
    expect(choosePromotion({ commits, now: NOW, requested: sha(3), paused: true })).toMatchObject({ sha: sha(3) });
    expect(choosePromotion({ commits, now: NOW, requested: sha(2) }).reason).toContain('has not passed staging');
    expect(choosePromotion({ commits, now: NOW, requested: sha(9) }).reason).toContain('not among');
    expect(choosePromotion({ commits: [commit(2, live(10)), commit(1, staged(1, 900))], now: NOW, requested: sha(1) }).reason)
      .toContain('not newer than production');
  });

  it('starts from the recent history when production has no record yet', () => {
    expect(choosePromotion({ commits: [commit(2, staged(2, 200)), commit(1)], now: NOW })).toMatchObject({ sha: sha(2) });
  });

  it('promotes only what passed the canary on staging', () => {
    // 3 is newer and soaked but its canary failed; 2 never had one: neither goes.
    const commits = [commit(3, staged(3, 90, 'success', 'failure')), commit(2, staged(2, 120, 'success', null)), commit(1, live(300))];
    expect(choosePromotion({ commits, now: NOW })).toMatchObject({ sha: '',
      reason: expect.stringContaining(`has passed the canary on staging (newest: ${sha(3)}, canary failure: land-single failed`) });
    // An older commit that passed it is promoted instead.
    const older = [commit(4, staged(4, 70, 'success', null)), ...commits.slice(0, 2), commit(9, staged(9, 200)), commit(1, live(300))];
    expect(choosePromotion({ commits: older, now: NOW })).toMatchObject({ sha: sha(9), image: image(9) });
    // Promote now waives the soak, never the canary.
    expect(choosePromotion({ commits, now: NOW, immediate: true })).toMatchObject({ sha: '' });
    // A canary still running is not a pass.
    expect(choosePromotion({ commits: [commit(2, staged(2, 120, 'success', 'pending')), commit(1, live(300))], now: NOW }))
      .toMatchObject({ sha: '' });
  });

  it('promotes a named commit without the canary only with skip_canary, and says so', () => {
    const commits = [commit(3, staged(3, 5, 'success', 'failure')), commit(1, live(10))];
    expect(choosePromotion({ commits, now: NOW, requested: sha(3) })).toMatchObject({ sha: '',
      reason: expect.stringContaining('has not passed the canary on staging (canary failure') });
    expect(choosePromotion({ commits, now: NOW, requested: sha(3), skipCanary: true }))
      .toMatchObject({ sha: sha(3), image: image(3), canaried: false, reason: expect.stringContaining('without a passing canary') });
    // Never staging itself, nor an unnamed commit.
    const unstaged = [commit(3, staged(3, 5, 'failure')), commit(1, live(10))];
    expect(choosePromotion({ commits: unstaged, now: NOW, requested: sha(3), skipCanary: true }).reason).toContain('has not passed staging');
    expect(choosePromotion({ commits, now: NOW, immediate: true, skipCanary: true }))
      .toMatchObject({ sha: '', reason: expect.stringContaining('named commit only') });
    // A named commit that passed it needs no override.
    expect(choosePromotion({ commits: [commit(3, staged(3, 5)), commit(1, live(10))], now: NOW, requested: sha(3), skipCanary: true }))
      .toMatchObject({ sha: sha(3), canaried: true });
  });
});
