import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { onTestFinished } from 'vitest';
import { Store } from '../../src/store/db.js';

/**
 * A database file of the test's own, for tests that reopen one (migrations,
 * restarts): `open()` starts a store on it, as often as the test likes. When
 * the test finishes, passed or not, every store it opened is closed and only
 * then is the directory removed: a store left open holds the deleted database
 * and its WAL for the rest of the process (tests/helpers/held-files.ts).
 * A store's own `close()` may still be called first, as a restart does.
 */
export function tempDatabase(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const stores: Store[] = [];
  onTestFinished(async () => {
    try { for (const store of stores) await store.close(); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  const file = path.join(dir, 'karmax.db');
  return {
    dir,
    path: file,
    async open(options?: Parameters<typeof Store.create>[1]): Promise<Store> {
      const store = closeOnce(await Store.create(file, options));
      stores.push(store);
      return store;
    },
  };
}

/** Close a file-backed store the test opened some other way when the test
 * finishes, unless the test closed it first. */
export function closeWhenTestEnds(store: Store): Store {
  closeOnce(store);
  onTestFinished(() => store.close());
  return store;
}

const once = new WeakSet<Store>();
/** A store whose `close()` may be called again: later calls wait for the first. */
function closeOnce(store: Store): Store {
  if (once.has(store)) return store;
  once.add(store);
  const close = store.close.bind(store);
  let closed: Promise<void> | undefined;
  store.close = () => closed ??= close();
  return store;
}
