/**
 * My files (wiki features/my-files, planned/files-drive § D6): a private
 * project per person in each organization, created on first use, holding one
 * data resource at its root. Pure names and rules shared by the store, the
 * gateway and the console.
 */
import crypto from 'node:crypto';

/** What the console calls a person's own My files. */
export const MY_FILES_NAME = 'My files';
/** The slug My files is reached by, reserved with its stored names (`isMyFilesSlug`). */
export const MY_FILES_SLUG = 'my-files';
/** The name of the one data resource at its root. */
export const MY_FILES_RESOURCE = 'files';

/** The stored (unique, routable) name of `userId`'s My files: `my-files-<12 hex>`,
 * from a hash so addresses never show the account id. */
export function personalProjectName(userId: string): string {
  return `${MY_FILES_SLUG}-${crypto.createHash('sha256').update(`my-files:${userId}`).digest('hex').slice(0, 12)}`;
}

/** Whether a project slug is one only My files may have: `my-files`, or the
 * `my-files-<12 hex>` shape of `personalProjectName`. Any other `my-files-…`
 * ("My files 2025") is an ordinary project's. */
export function isMyFilesSlug(slug: string): boolean {
  return slug === MY_FILES_SLUG || /^my-files-[0-9a-f]{12}$/.test(slug);
}

/** Whether `project` may appear in lists shown to `userId`: everything but
 * another person's My files (nobody's lists show it but its owner's, admins'
 * included: they open it only through its address). */
export function listableBy(project: { personalOwner?: string }, userId: string | undefined): boolean {
  return !project.personalOwner || project.personalOwner === userId;
}
