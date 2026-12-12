import { contentIdentityOf } from './identity.js';
import type { TreeNode } from './repository.js';

/** What a path is on one side of a diff. */
export interface NodeFacts { type: 'file' | 'dir' | 'symlink' | 'other'; size?: number; identity?: string; linkTarget?: string; modifiedAt?: number;
  /** A folder's tree id: the same id elsewhere is the same folder, moved (the activity log's folder moves). */
  tree?: string }

/** One path that differs: added, changed (content, link target or kind of
 * node) or deleted. A folder added or deleted is listed with everything under it. */
export interface TreeChange { path: string; op: 'add' | 'change' | 'delete'; before?: NodeFacts; after?: NodeFacts }

/** A root: one tree, or several whose entries together form the root (an
 * on-demand version: one snapshot per part); none for nothing. */
export type DiffRoot = string | readonly string[] | undefined;

const AT_ONCE = 8;

/**
 * The paths that differ between two versions, reading only trees whose ids
 * differ: a subtree with the same id on both sides holds the same files and is
 * skipped, so the cost is in proportion to what changed (and its depth), not
 * to the size of the resource. Files compare by content (their blob ids, as
 * content identity does): times, modes and owners are no change. Sorted by
 * path. For the file activity log (B2; wiki planned/files-drive D2).
 */
export async function diffTrees(repository: { tree(id: string): Promise<TreeNode[]> }, from: DiffRoot, to: DiffRoot): Promise<TreeChange[]> {
  const changes: TreeChange[] = [];
  const rootNodes = async (root: DiffRoot): Promise<TreeNode[]> => {
    if (root === undefined) return [];
    const ids = typeof root === 'string' ? [root] : root;
    return (await Promise.all(ids.map((id) => repository.tree(id)))).flat();
  };
  type Work = { path: string; from: () => Promise<TreeNode[]>; to: () => Promise<TreeNode[]> };
  const queue: Work[] = [];
  if (!sameRoot(from, to)) queue.push({ path: '', from: () => rootNodes(from), to: () => rootNodes(to) });
  const nothing = async (): Promise<TreeNode[]> => [];
  const subtree = (node: TreeNode | undefined) => node?.type === 'dir' && typeof node.subtree === 'string'
    ? () => repository.tree(node.subtree as string) : nothing;

  const compare = async (work: Work) => {
    const [before, after] = await Promise.all([work.from(), work.to()]);
    const names = new Map<string, { before?: TreeNode; after?: TreeNode }>();
    for (const node of before) names.set(node.name, { before: node });
    for (const node of after) names.set(node.name, { ...names.get(node.name), after: node });
    for (const [name, pair] of names) {
      const path = work.path ? `${work.path}/${name}` : name;
      const was = pair.before && factsOf(pair.before), now = pair.after && factsOf(pair.after);
      if (was && now && was.type === now.type) {
        if (was.type === 'dir') {
          if (pair.before!.subtree !== pair.after!.subtree) queue.push({ path, from: subtree(pair.before), to: subtree(pair.after) });
        } else if (differs(was, now)) changes.push({ path, op: 'change', before: was, after: now });
        continue;
      }
      if (was && now && was.type !== 'dir' && now.type !== 'dir') { changes.push({ path, op: 'change', before: was, after: now }); continue; }
      if (was) {
        changes.push({ path, op: 'delete', before: was });
        if (was.type === 'dir') queue.push({ path, from: subtree(pair.before), to: nothing });
      }
      if (now) {
        changes.push({ path, op: 'add', after: now });
        if (now.type === 'dir') queue.push({ path, from: nothing, to: subtree(pair.after) });
      }
    }
  };

  const running = new Set<Promise<void>>();
  while (queue.length || running.size) {
    while (queue.length && running.size < AT_ONCE) {
      const task: Promise<void> = compare(queue.shift()!).finally(() => running.delete(task));
      running.add(task);
    }
    await Promise.race(running);
  }
  return changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.op === 'delete' ? -1 : 1));
}

/** A tree node's facts (the same `SnapshotEntry` fields Files reads). */
export function factsOf(node: TreeNode): NodeFacts {
  const type = node.type === 'dir' || node.type === 'file' || node.type === 'symlink' ? node.type : 'other';
  return { type,
    // A node read through restic's own listing carries its identity already (no content list).
    ...(type === 'file' ? { size: Number(node.size ?? 0), identity: typeof node.identity === 'string'
      ? node.identity : contentIdentityOf(node) } : {}),
    ...(type === 'symlink' && typeof node.linktarget === 'string' ? { linkTarget: node.linktarget } : {}),
    ...(type === 'dir' && typeof node.subtree === 'string' ? { tree: node.subtree } : {}),
    ...(node.mtime ? { modifiedAt: Date.parse(node.mtime) } : {}) };
}

function differs(a: NodeFacts, b: NodeFacts): boolean {
  return a.type === 'file' ? a.identity !== b.identity : a.type === 'symlink' ? a.linkTarget !== b.linkTarget : false;
}

function sameRoot(a: DiffRoot, b: DiffRoot): boolean {
  if (a === undefined || b === undefined) return a === b;
  const left = typeof a === 'string' ? [a] : [...a], right = typeof b === 'string' ? [b] : [...b];
  return left.length === right.length && left.every((id, i) => id === right[i]);
}
