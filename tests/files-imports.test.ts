import { importSuite } from './helpers/files-imports-suite.js';

// Imports into Files from Google Drive and Dropbox, on SQLite (the suite:
// tests/helpers/files-imports-suite.ts; on PostgreSQL 16:
// tests/files-imports-postgres.test.ts).
importSuite('SQLite', ':memory:');
