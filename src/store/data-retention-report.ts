import crypto from 'node:crypto';
import { holdKey, type DataRetentionPreview } from './data-retention.js';

/**
 * The dry-run list of what releasing finished tasks' earlier data holds lets
 * the retention delete, as the owner reads and approves it, and what the
 * approved run (POST /api/settings/storage-retention/earlier-holds) takes.
 * Wiki features/managed-storage.
 */

/** Exact stored sizes, when measured with the repositories' keys: each
 * item's (the data its snapshot references, compressed and deduplicated) and
 * what deleting all of a repository's items frees. */
export interface ExactSizes {
  items: Record<string, { storedBytes?: number; error?: string }>;
  resources: Record<string, { freedBytes?: number; error?: string }>;
}

/** What the approved run takes, and a digest naming this exact list. */
export function approvalList(report: DataRetentionPreview) {
  const holds = report.holds.map(holdKey).sort(), revisions = report.items.map((item) => item.revisionId).sort();
  return { at: new Date(report.at).toISOString(), digest: digest(holds, revisions), holds, revisions };
}

function digest(holds: string[], revisions: string[]): string {
  return crypto.createHash('sha256').update(JSON.stringify({ holds, revisions })).digest('hex').slice(0, 16);
}

/** Decimal, as Cloudflare bills: 1 GB = 10⁹ bytes. */
export function decimalSize(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`;
  if (bytes >= 1e3) return `${(bytes / 1e3).toFixed(1)} kB`;
  return `${bytes} B`;
}

export function retentionListMarkdown(report: DataRetentionPreview, exact?: ExactSizes): string {
  const size = decimalSize;
  const day = (ms?: number) => ms ? new Date(ms).toISOString().slice(0, 10) : '—';
  const cell = (text: string) => text.replace(/\|/g, '\\|').replace(/\s+/g, ' ');
  const task = (id: string) => {
    const known = report.tasks[id];
    return known ? `${known.num === undefined ? '' : `#${known.num} `}${cell(known.title)} (\`${id}\`)` : `\`${id}\``;
  };
  const measured = (value: { storedBytes?: number; freedBytes?: number; error?: string } | undefined, field: 'storedBytes' | 'freedBytes') =>
    value?.[field] !== undefined ? size(value[field]!) : value?.error ? 'unreadable' : '—';
  const logical = report.items.reduce((sum, item) => sum + item.bytes, 0);
  const estimate = report.resources.reduce((sum, entry) => sum + entry.estimatedBytes, 0);
  const freed = exact ? report.resources.reduce((sum, entry) => sum + (exact.resources[entry.attachmentId]?.freedBytes ?? 0), 0) : undefined;
  const unmeasured = exact ? report.resources.filter((entry) => exact.resources[entry.attachmentId]?.freedBytes === undefined) : [];
  const { holds, revisions } = approvalList(report);
  const nonData = report.holds.length - report.stale.leases - report.stale.baselines - report.stale.deliveries;
  const lines = [
    '# Data finished tasks still hold: dry run',
    '',
    `Read-only, ${new Date(report.at).toISOString().replace('T', ' ').slice(0, 16)} UTC. Nothing was deleted or changed.`,
    '',
    `**Releasing these holds lets the retention delete ${report.items.length} items: ${report.released.versions} older versions and `
      + `${report.released.captures} task data copies.**`,
    '',
    ...(freed !== undefined
      ? [`- **Stored data freed: ${size(freed)} exactly**${unmeasured.length ? ` (${unmeasured.length} resource(s) could not be measured; `
        + `their estimate is ${size(unmeasured.reduce((sum, entry) => sum + entry.estimatedBytes, 0))})` : ''}: the data only these items `
        + 'reference, compressed as stored, measured with restic. It leaves R2 after the next prune and the 30-day delayed delete.']
      : []),
    `- ${freed !== undefined ? 'Estimate from the database alone:' : '**Stored data freed: about'} ${size(estimate)}${freed !== undefined ? '' : '**'} `
      + '(what each resource had stored by the time of its newest item listed). Not a bound: usually less is freed, because versions share data, '
      + 'but data saved before a repository recorded its files is not counted.',
    `- Their logical sizes (the files each holds) add up to ${size(logical)}.`,
    `- Held by ${report.stale.tasks} finished tasks: ${report.stale.leases} data leases, ${report.stale.baselines} park baselines, `
      + `${report.stale.deliveries} delivery records${nonData > 0 ? ` (and ${nonData} leases of data with no version, such as secrets)` : ''}.`,
    `- Besides these, the retention as it runs now would delete ${report.today.versions} older versions and ${report.today.captures} task data copies.`,
    `- List \`${digest(holds, revisions)}\`: the approved run releases exactly these ${holds.length} holds and deletes exactly these `
      + `${revisions.length} items, and refuses to run if releasing them would free anything else.`,
    '',
    'A finished task here is done or cancelled more than a day ago, and its computer was deleted with no saved workspace left to restore '
      + '(none a fork, a resume or recovery could start from). Failed tasks, open reviews, pending data pull requests and deliveries '
      + 'waiting for a parent keep theirs. Deleting a version removes its record at once: the 30-day delayed delete is not an undo '
      + '(recovery means restoring a database backup).',
    ...(exact ? ['', 'Exact figures: an item\'s *stored size* is all the data its snapshot references, compressed and deduplicated as stored '
      + '(items share most of it, so these do not add up); a resource\'s *freed* is what only its listed items reference.'] : []),
    '',
    '## By resource',
    '',
    `| Project | Resource | Older versions | Task data copies | Logical size |${exact ? ' Freed (exact) |' : ''} Estimate (database) |`,
    `|---|---|---:|---:|---:|${exact ? '---:|' : ''}---:|`,
    ...report.resources.map((entry) => `| ${cell(entry.project)} | ${cell(entry.resource)} (\`${entry.attachmentId}\`) | ${entry.versions} | `
      + `${entry.captures} | ${size(entry.logicalBytes)} |${exact ? ` ${measured(exact.resources[entry.attachmentId], 'freedBytes')} |` : ''} `
      + `${size(entry.estimatedBytes)} of ${size(entry.storedBytes)} stored |`),
    `| **Total** | | **${report.released.versions}** | **${report.released.captures}** | **${size(logical)}** |`
      + `${freed !== undefined ? ` **${size(freed)}** |` : ''} **${size(estimate)}** |`,
    '',
    '## Every item',
    '',
    `| # | What | Project | Resource | Saved | Logical size |${exact ? ' Stored size (exact) |' : ''} Kept by the holds of | Version |`,
    `|---:|---|---|---|---|---:|${exact ? '---:|' : ''}---|---|`,
    ...report.items.map((item, i) => `| ${i + 1} | ${item.kind === 'version' ? 'older version' : 'task data copy'} | ${cell(item.project)} | `
      + `${cell(item.resource)} | ${day(item.createdAt)} | ${size(item.bytes)} |${exact ? ` ${measured(exact.items[item.revisionId], 'storedBytes')} |` : ''} `
      + `${item.tasks.map(task).join(', ') || '—'} | \`${item.revisionId}\` |`),
    '',
    '## Holds released',
    '',
    '| Task | Status | Ended | Leases | Baselines | Delivery records |',
    '|---|---|---|---:|---:|---:|',
    ...[...new Set(report.holds.map((hold) => hold.taskId))].sort((a, b) => (report.tasks[a]?.endedAt ?? 0) - (report.tasks[b]?.endedAt ?? 0))
      .map((id) => {
        const mine = report.holds.filter((hold) => hold.taskId === id);
        const count = (kind: string) => mine.filter((hold) => hold.kind === kind).length;
        return `| ${task(id)} | ${report.tasks[id]?.status ?? '—'} | ${day(report.tasks[id]?.endedAt)} | ${count('lease')} | ${count('baseline')} | ${count('delivery')} |`;
      }),
  ];
  return `${lines.join('\n')}\n`;
}
