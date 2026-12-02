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
