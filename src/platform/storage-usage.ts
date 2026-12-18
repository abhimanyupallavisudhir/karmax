import type { Store } from '../store/db.js';
import { STORAGE_POLICY } from '../world/managed-storage.js';

// The organization's storage meter (wiki planned/files-drive D5,
// features/project-files § Storage meter): what it stores against its limit,
// and each project's data, all from write-time totals (no scan of files).
//
// The total is the same figure the quota enforces and Plan & billing shows
// (Store.storageLocationUsage of the managed store): project data (every
// version, deduplicated, as resource_repository_files records it), saved task
// workspaces, review files and repositories tavya hosts. Who sees it matches
// Plan & billing (GET …/entitlements): organization:read. A project's figure is
// its data only, shown to callers who may read that project.

/** Where the meter turns "nearly full": Plan & billing's own meter rule (planMeter). */
export const STORAGE_NEAR_SHARE = 0.8;

export type StorageState = 'ok' | 'near' | 'full';

export interface OrganizationStorageUsage {
  /** Everything the limit counts. */
  usedBytes: number;
  /** null: no limit (a private installation without a cap). */
  quotaBytes: number | null;
  /** Of `usedBytes`, data resources' repositories (with those of deleted resources whose files remain). */
  dataBytes: number;
  /** Of `usedBytes`, saved task workspaces, review files and hosted repositories. */
  otherBytes: number;
  /** full: at or over the limit, adding data is paused; near: past 80 %. */
  state: StorageState;
  /** Since when it has been over, and when its data starts being deleted (hosted). */
  overQuota?: { since: number; deleteAt: number };
}

export interface StorageUsageView {
  organizationId: string;
  /** Absent for a caller who may not see the organization's usage. */
  organization?: OrganizationStorageUsage;
  /** Each project the caller may read, with its stored data. */
  projects: Array<{ projectId: string; bytes: number }>;
}

export class StorageUsageNotFound extends Error {
  readonly status = 404;
}

export function storageState(usedBytes: number, quotaBytes: number | null): StorageState {
  if (quotaBytes == null || quotaBytes <= 0) return 'ok';
  if (usedBytes >= quotaBytes) return 'full';
  return usedBytes >= quotaBytes * STORAGE_NEAR_SHARE ? 'near' : 'ok';
}

/**
 * The meter for one caller. `seeTotal`: whether they may see the
 * organization's usage (organization:read). `readable`: whether they may read
 * a project. `projectId` narrows the projects to one; a project that is not in
 * the organization and one the caller may not read are refused alike.
 */
export async function storageUsageView(store: Store, organizationId: string, access: {
  seeTotal: boolean; readable: (projectId: string) => Promise<boolean>; projectId?: string;
}): Promise<StorageUsageView> {
  // An organization that does not exist answers exactly as one the caller may
  // not read: what a refusal says depends only on what the caller may see.
  const exists = Boolean(await store.getOrganization(organizationId));
  const inOrganization = exists ? await store.listOrganizationProjects(organizationId) : [];
  const wanted = access.projectId ? inOrganization.filter((project) => project.id === access.projectId) : inOrganization;
  const readable: string[] = [];
  for (const project of wanted) if (await access.readable(project.id)) readable.push(project.id);
  if (access.projectId && !readable.length) throw new StorageUsageNotFound('project not found');
  if (!exists || (!access.seeTotal && !readable.length)) throw new StorageUsageNotFound('organization not found');
  const byProject = await store.managedRepositoryBytesByProject(organizationId);
  return {
    organizationId,
    ...(access.seeTotal ? { organization: await organizationUsage(store, organizationId) } : {}),
    projects: readable.map((projectId) => ({ projectId, bytes: byProject.get(projectId) ?? 0 })),
  };
}

async function organizationUsage(store: Store, organizationId: string): Promise<OrganizationStorageUsage> {
  const usage = await store.managedStorageUsage(organizationId);
  const usedBytes = usage.retainedBytes;
  const quotaBytes = usage.quotaBytes ?? null;
  // Every resource repository in managed storage, also of resources deleted while their files remain (not in any project's figure).
  const dataBytes = Math.min(usedBytes, await store.managedRepositoryBytes(organizationId));
  const over = await store.storageOverQuota(organizationId);
  return {
    usedBytes, quotaBytes, dataBytes, otherBytes: Math.max(0, usedBytes - dataBytes),
    state: storageState(usedBytes, quotaBytes),
    ...(over ? { overQuota: { since: over.since, deleteAt: over.since + STORAGE_POLICY.overQuotaDeletionMs } } : {}),
  };
}
