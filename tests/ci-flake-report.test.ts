import { describe, expect, it } from 'vitest';
import { classifyFailure, failedTestFiles, INFRASTRUCTURE } from '../scripts/ci-flake-report.js';

// Lines from real CI logs (2026-11-17 → 2026-12-01), each as its job printed it.
describe('ci-flake-report', () => {
  const t = '2026-12-01T02:17:41.2833472Z ';

  it('names the infrastructure failures that cost tasks reruns', () => {
    expect(classifyFailure('Install password-store interoperability tools',
      `${t}curl: (22) The requested URL returned error: 618\n${t}##[error]Process completed with exit code 22.`)).toBe('github-download');
    expect(classifyFailure('Install password-store interoperability tools',
      `${t}curl: (28) Failed to connect to github.com port 443 after 134115 ms: Could not connect to server`)).toBe('github-download');
    expect(classifyFailure('Install the turnkey stack and boot the hosted control plane',
      `${t}#28 44.59 restic: downloading https://github.com/restic/restic/releases/download/v0.19.1/restic_0.19.1_linux_amd64.bz2: HTTP 618`)).toBe('github-download');
    expect(classifyFailure('Install password-store interoperability tools',
      `${t}E: Failed to fetch https://security.ubuntu.com/ubuntu/pool/universe/p/password-store/pass_1.7.4-8_all.deb  Could not wait for server fd`)).toBe('apt-mirror');
    expect(classifyFailure('Run npm test -- --shard=6/10', [
      `${t}\x1b[31m FAIL \x1b[39m tests/agent-queue-upgrade.test.ts > a queue run recorded before the drain keeps its rule`,
      `${t}TransportError: Namespace default was not found or otherwise could not be described: Status { code: Unavailable, message: "tcp connect error", source: Some(tonic::transport::Error(Transport, ConnectError(ConnectError("tcp connect error", 127.0.0.1:33417, Os { code: 111, kind: ConnectionRefused, message: "Connection refused" })))) }`,
    ].join('\n'))).toBe('temporal-server-gone');
    for (const cause of ['github-download', 'apt-mirror', 'temporal-server-gone'] as const) expect(INFRASTRUCTURE.has(cause)).toBe(true);
  });

  // CI #4119 (2026-12-10): the Temporal CLI's cache missed, fetch.sh rode out
  // three 504s, and the shard then failed a test. Retries that recovered are not the cause.
  it('counts a download that recovered on retry as nothing, and one that gave up as infrastructure', () => {
    const url = 'https://github.com/temporalio/cli/releases/download/v1.7.2/temporal_cli_1.7.2_linux_amd64.tar.gz';
    const retried = [1, 2, 3].flatMap((n) => [`${t}curl: (22) The requested URL returned error: 504`, `${t}fetch.sh: ${url}: download failed (attempt ${n}/8)`]);
    expect(classifyFailure('Run npm test -- --shard=4/15',
      [...retried, `${t} FAIL  tests/repository-docs.test.ts > repository guidance > links every tracked benchmark result`].join('\n'))).toBe('test-failure');
    expect(classifyFailure('Run ./.github/actions/temporal-cli', [...retried, `${t}fetch.sh: ${url}: gave up after 8 attempts`].join('\n'))).toBe('github-download');
    // The PostgreSQL image's wal-g download, inside a BuildKit build (CI #3437 gave up after curl's own four tries).
    const walg = 'https://github.com/wal-g/wal-g/releases/download/v3.0.9/wal-g-pg-22.04-amd64';
    const built = [`${t}#30 19.69 curl: (22) The requested URL returned error: 504`, `${t}#30 19.70 wal-g: ${walg}: download failed (attempt 1/8)`];
    expect(classifyFailure('Install the turnkey stack and boot the hosted control plane', [...built, `${t}#30 ERROR: process "/bin/sh -c set -eu" did not complete successfully`].join('\n'))).toBe('unknown');
    expect(classifyFailure('Install the turnkey stack and boot the hosted control plane', [...built, `${t}#30 3:02.1 wal-g: ${walg}: gave up after 8 attempts`].join('\n'))).toBe('github-download');
    const restic = 'restic: downloading https://github.com/restic/restic/releases/download/v0.19.1/restic_0.19.1_linux_amd64.bz2: HTTP 618';
    expect(classifyFailure('Run npm test -- --shard=2/15', `${t}${restic}; retrying\n${t} FAIL  tests/forms.test.ts > a form > saves`)).toBe('test-failure');
    expect(classifyFailure('Install the turnkey stack and boot the hosted control plane', `${t}${restic}; retrying\n${t}${restic}`)).toBe('github-download');
  });

  it('names the release image push and the runner\'s own port holder (task #1142)', () => {
    expect(classifyFailure('Publish the release image', `${t}20554faa1197: Pushed\n${t}error from registry: unavailable\n${t}unavailable`)).toBe('image-registry');
    expect(classifyFailure('Publish the release image',
      `${t}failed to copy: failed to do request: Put "https://ghcr.io/v2/***/karmax-app/blobs/upload/4.caa28d45?[REDACTED]": write tcp 10.0.140.185:54426->20.29.134.18:443: write: connection reset by peer`)).toBe('image-registry');
    expect(classifyFailure('Install the turnkey stack and boot the hosted control plane', [
      `${t}caddy-1  | Error: loading initial config: loading new config: http app module: start: listening on :443: listen tcp :443: bind: address already in use`,
      `${t}karmax: Caddy is not serving karmax.localhost; its logs are above`, `${t}karmax: Caddy failed to start`,
    ].join('\n'))).toBe('port-held');
    for (const cause of ['image-registry', 'port-held'] as const) expect(INFRASTRUCTURE.has(cause)).toBe(true);
  });

  it('keeps code and test failures apart from infrastructure', () => {
    const failing = `${t} FAIL  tests/forms.test.ts > a form > saves\n${t}AssertionError: expected 1 to be 2`;
    expect(classifyFailure('Run npm test -- --shard=3/10', failing)).toBe('test-failure');
    expect(failedTestFiles(failing)).toEqual(['tests/forms.test.ts']);
    // The checks job's log also holds the audit's GHSA ids; the failed step decides.
    expect(classifyFailure('Run npm run typecheck', `${t}GHSA-r4xp-prcw-77qf\n${t}src/a.ts(1,1): error TS2322`)).toBe('typecheck');
    expect(classifyFailure('Run npm run audit-check', `${t}GHSA-r4xp-prcw-77qf (high)`)).toBe('audit-advisory');
    expect(classifyFailure('Run npm test -- --shard=7/9', `${t}##[error]The action 'Run npm test -- --shard=7/9' has timed out after 25 minutes.`)).toBe('shard-timeout');
    expect(classifyFailure('Run npm test -- --shard=5/10', `${t}⎯⎯ Unhandled Errors ⎯⎯\n${t}Error: Cannot call write after a stream was destroyed`)).toBe('unhandled-error');
    for (const cause of ['test-failure', 'typecheck', 'audit-advisory', 'shard-timeout', 'unhandled-error'] as const) expect(INFRASTRUCTURE.has(cause)).toBe(false);
  });
});
