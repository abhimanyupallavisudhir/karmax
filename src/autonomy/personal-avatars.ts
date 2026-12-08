/**
 * The authorized agent a person chose to decide asks for their personal items, one per
 * organization (wiki features/personal-items § Who decides): an authorized agent lives
 * in a project, and what its fork decides acts within that organization.
 * Only the id is stored here; whether it may still decide is judged live
 * (src/platform/personal-owner.ts).
 */
export const personalAvatarKey = (userId: string, organizationId: string) => `personal-avatar:${userId}:${organizationId}`;
export const personalAvatarPrefix = (userId: string) => `personal-avatar:${userId}:`;

export async function personalAvatarId(store: { kvGet(k: string): (string | undefined) | Promise<string | undefined> },
  userId: string, organizationId: string): Promise<string | undefined> {
  return (await store.kvGet(personalAvatarKey(userId, organizationId))) || undefined;
}
