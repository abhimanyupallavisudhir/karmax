import { NotFoundError, ValidationError } from './errors.js';
import {
  BOOKMARKS_PER_TASK_MAX, bookmarkAuthor, bookmarkExcerpt, bookmarkText, findBookmarkedMessage, sortBookmarks, storableText, validMessageId, validRole,
  type BookmarkRow, type BookmarkView,
} from '../domain/bookmarks.js';
import { BRAND } from '../domain/brand.js';
import type { Message, TaskView } from '../domain/types.js';

/**
 * A task's bookmarks (wiki features/bookmarks), behind the API's checks:
 * KarmaxApi authorizes the caller (task:read to read them,
 * task:conversation:message to change them) and names it; this resolves the
 * message, keeps its copy, labels people and writes the audit log. No
 * workflow is involved, and nothing here tells an agent anything.
 */

export interface BookmarkStore {
  bookmarkRows(taskId: string): Promise<BookmarkRow[]>;
  addBookmark(row: BookmarkRow, max: number): Promise<{ row: BookmarkRow; created: boolean }>;
  removeBookmark(taskId: string, role: string, messageId: string): Promise<BookmarkRow | undefined>;
  userDisplayName(userId: string): Promise<string | undefined>;
  getTask(taskId: string): Promise<{ num?: number } | undefined>;
  appendAudit(entry: { principalId: string; action: string; scopeKey?: string; detail?: Record<string, unknown> }): Promise<number> | number;
}

/** Whoever reads or changes bookmarks, as they are recorded. */
export interface BookmarkCaller {
  /** `user:<id>`, `agent` (the task's own agents) or `task:<id>` (another task's agent). */
  actor: string;
  /** For the audit log. */
  principal: string;
}

/** The task a bookmark is made in: its view (the messages), and whom an unsigned person's message is from. */
export interface BookmarkTask {
  id: string;
  projectId: string;
  view?: Pick<TaskView, 'messages' | 'transcripts' | 'participants'>;
  /** The task's creator (`user:<id>`): the opening prompt and other unsigned messages are theirs. */
  creator?: string;
}

export class TaskBookmarks {
  constructor(private readonly store: BookmarkStore, private readonly now: () => number = Date.now) {}

  /** A name for whoever pinned one: the person's, "Agent", or "Task #N". */
  async label(actor: string | undefined): Promise<string | undefined> {
    if (!actor) return undefined;
    if (actor === 'agent') return 'Agent';
    if (actor.startsWith('user:')) return (await this.store.userDisplayName(actor.slice(5))) || 'Someone';
    if (actor.startsWith('task:')) {
      const num = (await this.store.getTask(actor.slice(5)).catch(() => undefined))?.num;
      return `Task ${num != null ? `#${num}` : actor.slice(5)}`;
    }
    return undefined;
  }

  /** As the API answers it: `index` from the task's view now, `text` only when asked. */
  async view(row: BookmarkRow, options: { caller?: BookmarkCaller; view?: BookmarkTask['view']; text?: boolean } = {}): Promise<BookmarkView> {
    const found = options.view ? findBookmarkedMessage(options.view, row.role, row.messageId) : undefined;
    const createdByLabel = await this.label(row.createdBy);
    return { messageId: row.messageId, role: row.role, messageRole: row.messageRole, ...(row.author ? { author: row.author } : {}),
      authorLabel: row.authorLabel, at: row.messageTs, excerpt: bookmarkExcerpt(row.text), ...(options.text ? { text: row.text } : {}),
      createdBy: row.createdBy, ...(createdByLabel ? { createdByLabel } : {}), createdAt: row.createdAt,
      ...(found ? { index: found.index } : {}), ...(options.caller && options.caller.actor === row.createdBy ? { mine: true as const } : {}) };
  }

  /** Every bookmark of the task, in conversation order. */
  async list(taskId: string, options: { caller?: BookmarkCaller; view?: BookmarkTask['view']; text?: boolean } = {}): Promise<BookmarkView[]> {
    const rows = await this.store.bookmarkRows(taskId);
    return sortBookmarks(await Promise.all(rows.map((row) => this.view(row, options))));
  }

  /** One, with its text. */
  async get(taskId: string, role: string, messageId: string, options: { caller?: BookmarkCaller; view?: BookmarkTask['view'] } = {}): Promise<BookmarkView> {
    const row = (await this.store.bookmarkRows(taskId)).find((candidate) => candidate.role === role && candidate.messageId === messageId);
    if (!row) throw new NotFoundError(`message ${messageId} is not bookmarked`);
    return this.view(row, { ...options, text: true });
  }

  /**
   * Bookmark a message of the task's conversation. It must be one the task
   * has: its stored transcript (every message, also those a page has not
   * loaded) or a person's message the workflow has not republished yet
   * (`posted`). Bookmarking one twice is not an error: the first stands.
   */
  async add(task: BookmarkTask, caller: BookmarkCaller, input: { messageId?: unknown; role?: unknown }, posted?: (role: string, messageId: string) => Promise<Message | undefined>)
    : Promise<{ bookmark: BookmarkView; created: boolean }> {
    const role = input.role === undefined || input.role === null || input.role === '' ? 'do' : input.role;
    if (!validRole(role)) throw new ValidationError('role must name a conversation: do, or another agent\'s');
    if (!validMessageId(input.messageId)) throw new ValidationError('messageId must name a message of the conversation');
    const messageId = input.messageId;
    const found = findBookmarkedMessage(task.view, role, messageId)?.message ?? await posted?.(role, messageId);
    if (!found) throw new NotFoundError(`no message ${messageId} in this conversation`);
    const { author, origin } = bookmarkAuthor(found);
    const authorLabel = await this.authorLabel(found, origin, author, task);
    // Every text the row keeps is storable alike in SQLite and PostgreSQL; the key
    // (task id, role ≤ 64, message id ≤ 200 characters: ≤ 1 KB) is what is indexed.
    const row: BookmarkRow = { taskId: task.id, role, messageId, messageRole: found.role, ...(author ? { author: storableText(author) } : {}),
      authorLabel: storableText(authorLabel),
      messageTs: Number(found.ts) > 100_000_000_000 ? Number(found.ts) : 0, text: bookmarkText(found.text),
      createdBy: caller.actor, createdAt: this.now() };
    const result = await this.store.addBookmark(row, BOOKMARKS_PER_TASK_MAX);
    if (result.created) await this.audit(caller, task.projectId, 'bookmark.added', result.row);
    return { bookmark: await this.view(result.row, { caller, ...(task.view ? { view: task.view } : {}) }), created: result.created };
  }

  /** Remove a bookmark; anyone who may message the task may, whoever added it (it is shared, like a pin). */
  async remove(task: Pick<BookmarkTask, 'id' | 'projectId'>, caller: BookmarkCaller, role: string, messageId: string): Promise<boolean> {
    if (!validRole(role) || !validMessageId(messageId)) throw new ValidationError('name the bookmarked message by its conversation and id');
    const removed = await this.store.removeBookmark(task.id, role, messageId);
    if (removed) await this.audit(caller, task.projectId, 'bookmark.removed', removed);
    return !!removed;
  }

  /** Who wrote a message, in words (web/app.js messageSpeaker). */
  private async authorLabel(message: Message, origin: 'agent' | 'platform' | 'person', author: string | undefined, task: BookmarkTask): Promise<string> {
    if (origin === 'agent') return task.view?.participants?.find((p) => p.key === (message.author || 'do'))?.label ?? 'Agent';
    if (origin === 'platform') return BRAND;
    if (message.authorLabel) return message.authorLabel;
    const who = author ?? task.creator;
    if (who?.startsWith('user:')) return (await this.store.userDisplayName(who.slice(5))) || 'Someone';
    if (who?.startsWith('task:')) return (await this.label(who)) ?? 'Someone';
    return 'Someone';
  }

  private async audit(caller: BookmarkCaller, projectId: string, action: string, row: BookmarkRow): Promise<void> {
    await this.store.appendAudit({ principalId: caller.principal, action, scopeKey: `project:${projectId}`,
      detail: { taskId: row.taskId, role: row.role, messageId: row.messageId, author: row.author ?? null, excerpt: bookmarkExcerpt(row.text), by: caller.actor } });
  }
}
