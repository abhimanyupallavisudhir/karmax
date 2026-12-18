import { describe, it } from 'vitest';
import { importSuite } from './helpers/files-imports-suite.js';

// Imports into Files from Google Drive and Dropbox, on PostgreSQL 16 when
// KARMAX_TEST_POSTGRES_URL names one (each test in a schema of its own). The
// suite: tests/helpers/files-imports-suite.ts.
const url = process.env.KARMAX_TEST_POSTGRES_URL;
if (url) importSuite('PostgreSQL', url);
else describe.skip('imports on PostgreSQL 16 (KARMAX_TEST_POSTGRES_URL not set)', () => { it('runs the import suite', () => {}); });
