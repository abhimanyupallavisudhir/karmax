import crypto from 'node:crypto';
import { forgetReads, type ResticResources, type Repository } from '../../src/world/restic-engine.js';

/** Everything Files reads of a snapshot (every folder's listing, every file's
 * bytes as a hash), read once natively and once through restic
 * (KARMAX_RESTIC_NATIVE=0), forgetting caches in between. */
export async function readsBothWays(restic: ResticResources, repository: Repository, snapshot: string) {
  const read = async () => {
    const out: Record<string, unknown> = { root: await restic.snapshotTree(repository, snapshot) };
    const walk = async (dir: string) => {
      const entries = (await restic.treeAt(repository, snapshot, dir)) ?? [];
      out[`dir ${dir}`] = entries;
      out[`ls ${dir}`] = await restic.entries(repository, snapshot, dir);
      for (const entry of entries) {
        const at = dir ? `${dir}/${entry.name}` : entry.name;
        if (entry.type === 'dir') { out[`tree ${at}`] = await restic.tree(repository, entry.tree!); await walk(at); }
        if (entry.type === 'file') {
          const opened = await restic.open(repository, snapshot, at);
          const hash = crypto.createHash('sha256');
          for await (const chunk of opened.stream) hash.update(chunk);
          await opened.done;
          out[`file ${at}`] = hash.digest('hex');
        }
      }
    };
    await walk('');
    return out;
  };
  const previous = process.env.KARMAX_RESTIC_NATIVE;
  try {
    forgetReads(); process.env.KARMAX_RESTIC_NATIVE = '0';
    const binary = await read();
    forgetReads(); process.env.KARMAX_RESTIC_NATIVE = '1';
    const native = await read();
    return { native, binary };
  } finally {
    forgetReads();
    if (previous === undefined) delete process.env.KARMAX_RESTIC_NATIVE; else process.env.KARMAX_RESTIC_NATIVE = previous;
  }
}
