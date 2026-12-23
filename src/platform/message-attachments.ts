import type { Store } from '../store/db.js';
import type { FileUploadRow } from '../store/file-uploads.js';
import type { ResourceAttachment } from '../domain/types.js';
import { ATTACHMENTS_FOLDER, attachmentFolder, dataFileRefId, messageAttachmentsData, type DataFileRef } from '../domain/message-attachments.js';
import { sanitizeAttachmentName } from '../store/attachments.js';
import { numberedName } from '../gateway/link-uploads.js';
import { contentIdentity } from '../world/restic-native/identity.js';
import { FileConflictError } from '../world/project-file-changes.js';
import { UploadError, type ResumableUploads } from '../world/resumable-uploads.js';
import { newId } from '../util/id.js';

/**
 * A large file attached to a message, kept in the project's Files (wiki
 * features/message-attachments; src/domain/message-attachments.ts): the
 * project's Attachments data, made quietly by the first one; where an upload
 * goes; and a finished upload written there under a free name, answered as
 * the `FileRef` the message carries.
 */

/** Said to whoever may not attach such a file (never a rule's name). */
export const MAY_NOT_ATTACH = 'Files over 25 MB go into this project’s Files, and you can’t add files there.';
/** An installation with no project data. */
export const NO_DATA_HERE = 'Files over 25 MB need project data, which this installation doesn’t have.';

export interface MessageAttachmentsDeps {
  store: Store;
  uploads: () => ResumableUploads;
  /** Where the organization's new data goes (its default storage). */
  storageLocationFor(organizationId: string): Promise<string | undefined>;
  /** Whether something is at this Files path of the project now (its default view). */
  exists(projectId: string, path: string): Promise<boolean>;
  /** The names in a folder of Files now (none when it isn't there yet). */
  names(projectId: string, folder: string): Promise<ReadonlySet<string>>;
  /** The content identity of the file at `path` now, if any. */
  identity(projectId: string, path: string): Promise<string | undefined>;
  /** Write one new file from a complete upload's blobs (FileConflictError when the name is taken meanwhile); the data version it made. */
  write(projectId: string, path: string, stored: { attachmentId: string; content: string[]; size: number }, actor: string): Promise<string | undefined>;
  /** A complete upload written: its row and anchor go. */
  used(upload: FileUploadRow): Promise<void>;
  now?: () => number;
}

export class MessageAttachments {
  constructor(private readonly deps: MessageAttachmentsDeps) {}

  private now(): number { return (this.deps.now ?? Date.now)(); }

  /**
   * The project's Attachments data: one per project, even when two first
   * attachments race, on this host or another (a claim in kv makes one of
   * them the maker; a claim older than a minute is a maker that died). Its
   * folder is `Attachments` at the top level of Files, or `Attachments 2`… when
   * something else is there already.
   */
  async resource(projectId: string): Promise<ResourceAttachment> {
    const { store } = this.deps;
    const key = `message-attachments:${projectId}`;
    for (let attempt = 0; ; attempt++) {
      const found = (await store.listResourceAttachments(projectId, true)).find(messageAttachmentsData);
      if (found) return found;
      const claim = JSON.stringify({ at: this.now(), by: newId('claim') });
      if (await store.kvClaim(key, claim)) {
        try {
          const project = await store.getProject(projectId);
          if (!project?.organizationId) throw new UploadError('project not found', 404);
          const resources = await store.listResourceAttachments(projectId, true);
          const names = new Set(resources.map((resource) => resource.name));
          let folder = ATTACHMENTS_FOLDER;
          for (let n = 2; names.has(folder) || await this.deps.exists(projectId, folder); n++) folder = `${ATTACHMENTS_FOLDER} ${n}`;
          const made = await store.createResourceAttachment({ id: newId('resource'), organizationId: project.organizationId, projectId, name: folder,
            driver: 'volume@1', target: { kind: 'path', path: folder }, access: 'write', isolation: 'fork', source: { messageAttachments: true },
            credentialHandles: [], storageLocationId: await this.deps.storageLocationFor(project.organizationId), publish: 'review',
            // Tasks are not given it: an agent fetches the file a message names (tavya-data get). Turned on, it comes on demand, never whole.
            enabled: false, onDemand: true });
          await store.appendAudit({ principalId: 'system', action: 'resource:create', scopeKey: `project:${projectId}`,
            detail: { resourceId: made.id, driver: 'volume@1', via: 'message-attachments' } });
          return made;
        } finally { await store.kvCompareAndSet(key, claim, undefined).catch(() => false); }
      }
      const held = await store.kvGet(key);
      let at = 0;
      try { at = Number(JSON.parse(held ?? '{}').at) || 0; } catch { /* unreadable: stale */ }
      if (held !== undefined && this.now() - at > 60_000) await store.kvCompareAndSet(key, held, undefined).catch(() => false);
      if (attempt >= 300) throw new UploadError('This project’s Attachments are being made: try again.', 409);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /** A new upload of `name` (`size` bytes) into the project's Attachments, as `principal`: a resumable upload (tus) like Files' own. */
  async create(input: { organizationId: string; projectId: string; principal: string; name: string; mediaType?: string; size: number }): Promise<FileUploadRow> {
    const resource = await this.resource(input.projectId);
    if (resource.target.kind !== 'path') throw new UploadError('This project’s Attachments have no folder.', 409);
    const name = sanitizeAttachmentName(input.name);
    const path = `${attachmentFolder(resource.target.path, this.now())}/${name}`;
    return this.deps.uploads().create({ organizationId: input.organizationId, projectId: input.projectId, principal: input.principal,
      attachmentId: resource.id, madeAttachment: false, path, view: { kind: 'default' }, size: input.size,
      metadata: { filename: name, ...(input.mediaType ? { type: input.mediaType } : {}) } });
  }

  /**
   * A complete upload into the Attachments, written under its name or the
   * first free one ("a (1).mov"), never replacing a file: the reference a
   * message carries. Once only: asked again (a retry after a dropped answer),
   * it answers the same reference.
   */
  async finish(uploadId: string, principal: string, projectId: string, actor: string): Promise<DataFileRef> {
    const { store } = this.deps;
    const key = `message-attachment:${projectId}:${uploadId}`;
    const saved = await store.kvGet(key);
    const record = saved ? JSON.parse(saved) as { principal: string; ref?: DataFileRef; saving?: string } : undefined;
    if (record?.ref && record.principal === principal) return record.ref;
    const uploads = this.deps.uploads();
    return uploads.whileHeld(uploadId, principal, projectId, async (upload) => {
      const resource = await store.getResourceAttachment(upload.attachmentId);
      if (!resource || !messageAttachmentsData(resource) || resource.projectId !== projectId) throw new UploadError('That upload isn’t an attachment.', 400);
      const { content } = await uploads.complete(upload.id, principal, projectId);
      const folder = upload.path.split('/').slice(0, -1).join('/');
      const name = upload.path.split('/').pop()!;
      const answer = async (path: string, version: string | undefined): Promise<DataFileRef> => {
        const data = { projectId, path, place: resource.id, ...(version ? { version } : {}) };
        const ref: DataFileRef = { id: dataFileRefId(data), name: path.split('/').pop()!, mediaType: mediaTypeOf(upload.metadata.type),
          bytes: upload.size, data };
        await store.kvSet(key, JSON.stringify({ principal, ref }));
        await this.deps.used(upload).catch(() => undefined);
        return ref;
      };
      // Cut off between its write and its record: the file it wrote is there, with these bytes.
      if (record?.saving && await this.deps.identity(projectId, record.saving) === contentIdentity(content))
        return answer(record.saving, (await store.getResourceAttachment(resource.id))?.currentRevisionId);
      const taken = new Set(await this.deps.names(projectId, folder));
      for (let attempt = 0; attempt < 50; attempt++) {
        const candidate = `${folder}/${numberedName(name, taken)}`;
        await store.kvSet(key, JSON.stringify({ principal, saving: candidate }));
        try {
          const version = await this.deps.write(projectId, candidate, { attachmentId: upload.attachmentId, content, size: upload.size }, actor);
          return await answer(candidate, version);
        } catch (error) {
          if (error instanceof FileConflictError) { taken.add(candidate.split('/').pop()!); continue; }
          throw error;
        }
      }
      throw new UploadError('Too many files of that name today: rename it and attach it again.', 409);
    });
  }
}

/** A media type as a reference keeps it: only a well-formed one, else bytes. */
function mediaTypeOf(value: string | undefined): string {
  const type = String(value ?? '').split(';', 1)[0]!.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(type) ? type : 'application/octet-stream';
}
