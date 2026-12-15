import type { PersonalSharing } from './personal-items.js';

/**
 * A sign-in a person gave a task from their own browser (wiki
 * features/browser-extension § Sign-in handover): a `session` vault item of
 * theirs, marked with where it came from and whom it is for.
 */
export interface SignInHandover {
  /** The registrable domain it signs into (the item's one domain). */
  site: string;
  /** The task it was given to: only that task uses it, and it is deleted when
   *  the task ends. Absent: any of its owner's own tasks ("My tasks"), until
   *  they remove it. */
  taskId?: string;
  /** Sealed in the person's browser to that task's computer (the key's id):
   *  tavya stores and carries only ciphertext, and only that computer opens it. */
  sealed?: { kid: string };
  givenAt: number;
  /** The browser it came from, as the extension names it ("Chrome on Linux"). */
  from?: string;
}

export type HandoverScope = 'task' | 'mine';

/** Nobody else's task sees it; its owner's own use it without asking; only its owner decides. */
export const HANDOVER_SHARING: PersonalSharing = Object.freeze({ visibility: 'private', ownTasks: 'allow', decides: 'me' }) as PersonalSharing;

/** May `taskId` use this item, as far as a handover's task binding goes? */
export const handoverReaches = (item: { handover?: SignInHandover }, taskId: string | undefined): boolean =>
  !item.handover?.taskId || item.handover.taskId === taskId;

/** A sealed envelope is larger than the session in it only by its base64 and
 *  header, and the JSON is deflated first; this bounds what the vault item may
 *  hold (its ceiling is 64 KiB for the whole item). */
export const MAX_SEALED_BYTES = 60 * 1024;

/** What the task's agent is told when a sign-in arrives. */
export function handoverNotice(args: { personName: string; site: string; mine: boolean; relay: boolean }): string {
  return [`${args.personName} gave this task their sign-in for **${args.site}**, from their own browser.`,
    `To use it: open ${args.site} in your browser (navigate_page), then call use_session {"domain": "${args.site}"}. The page reloads signed in; check it, then carry on.`,
    args.relay ? `While you use it, ${args.site} goes through ${args.personName}’s computer, so the site sees their usual address.` : '',
    args.mine ? '' : 'It works only in this task and is deleted when the task ends.',
    `Never sign out of ${args.site}: that would sign ${args.personName} out too. Keep it in this browser: moved to another browser or computer, a site such as Google takes it for stolen and signs the account out.`,
  ].filter(Boolean).join(' ');
}
