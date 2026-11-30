import { expect, it, vi } from 'vitest';
import { type HostedGit, registerHostedGit } from '../../../src/world/hosted-git.js';

// Leaves every kind of process-wide state behind on purpose.
it('changes the environment and a global without restoring them', () => {
  process.env.KARMAX_FIXTURE_ASSIGNED = 'left behind';
  vi.stubEnv('KARMAX_FIXTURE_STUBBED', 'left behind');
  vi.stubGlobal('karmaxFixtureGlobal', 'left behind');
  expect(process.env.KARMAX_FIXTURE_STUBBED).toBe('left behind');
  // The process's hosted Git server, as createExecutionServices registers it.
  registerHostedGit({} as HostedGit);
});
