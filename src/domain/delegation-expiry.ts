/**
 * A task's human delegation lasts as long as the task and its person's
 * authority: it never lapses by the clock. What bounds it is live: a turn acts
 * with no more than its person can do now (`personGrantNow` in
 * platform/task-authority.ts), and revocation (the task deleted, the person
 * deprovisioned, removed from the project, their account closed, a stop by
 * hand) ends it; each mint and use also checks the person still has access
 * where its task acts (TokenAuthority `personActs`). Until 2026-11-17
 * delegations lasted 30 days, which stopped every series a month after its
 * person last touched it (#977, #982, #1078, #1080); one that lapsed so is
 * re-made from its task's recorded grant (platform/delegation-restore.ts).
 * Kept as the stored `expiresAt` of every delegation, for older readers.
 */
export const DELEGATION_NO_EXPIRY = Number.MAX_SAFE_INTEGER;
