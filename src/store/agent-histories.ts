/** One native session's files in one config home, as stored in the managed
 * object store (src/agent/history-archive.ts; table agent_history_archives). */
export interface ArchivedHistoryFile {
  /** Relative to the config home: `projects/…`, `sessions/…` or `archived_sessions/…`. */
  path: string;
  bytes: number;
  sha256: string;
  mtimeMs: number;
  /** Its sealed parts, in order: each a compressed, encrypted object. */
  parts: Array<{ key: string; bytes: number }>;
}

export interface AgentHistoryArchive {
  id: string;
  organizationId: string;
  /** The config home, relative to the config-homes root. */
  home: string;
  provider: 'claude' | 'codex';
  session: string;
  files: ArchivedHistoryFile[];
  /** Codex sessions this one's history is built on (`history_base`), restored with it. */
  bases: string[];
  bytes: number;
  storedBytes: number;
  archivedAt: number;
  /** Set once its files were put back on the host; the next archive replaces it. */
  restoredAt?: number;
}

export type AgentHistoryRow = Omit<AgentHistoryArchive, 'files' | 'bases' | 'bytes' | 'storedBytes' | 'archivedAt' | 'restoredAt'> & {
  files: string; bases: string; bytes: number | string; storedBytes: number | string; archivedAt: number | string; restoredAt?: number | string | null;
};

export function agentHistoryArchive(row: AgentHistoryRow): AgentHistoryArchive {
  return { id: String(row.id), organizationId: String(row.organizationId), home: String(row.home), provider: row.provider,
    session: String(row.session), files: JSON.parse(row.files), bases: JSON.parse(row.bases), bytes: Number(row.bytes),
    storedBytes: Number(row.storedBytes), archivedAt: Number(row.archivedAt),
    ...(row.restoredAt == null ? {} : { restoredAt: Number(row.restoredAt) }) };
}
