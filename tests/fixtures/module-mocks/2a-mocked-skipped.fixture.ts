import { expect, it, vi } from 'vitest';

// A live test without its environment: every test skipped, so no afterAll hook
// runs, and the module it mocks is never loaded here (ready-image-live, #1252).
vi.mock('./transport.js', async (original) => ({ ...await original<typeof import('./transport.js')>(), transport: () => 'mocked' }));

it.skip('needs an environment this run does not have', () => expect(true).toBe(false));
