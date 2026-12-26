import { slug } from '../cli/ref-syntax.js';

/**
 * Where the console shows a task, a project or an organization (web/app.js
 * parseRoute is the reader): `/<org>/<project>/tasks/<n>`. One builder for
 * every message that links into the console — agents' prompts, push
 * notifications, chat replies — so they all agree with the router.
 */
export interface LinkOrganization { name: string; slug?: string }
export interface LinkProject { name: string }
/** `attempt`: the number of an attempt other than the one the task's number opens. */
export interface LinkTask { id: string; num?: number; attempt?: number }

/** The console's address: the installation's public URL, else the gateway's; '' leaves paths relative. */
export function consoleOrigin(env: NodeJS.ProcessEnv = process.env): string {
  return (env.KARMAX_PUBLIC_URL?.trim() || env.KARMAX_GATEWAY_URL?.trim() || '').replace(/\/+$/, '');
}

export function organizationPath(organization: LinkOrganization): string {
  return `/${encodeURIComponent(organization.slug || slug(organization.name))}`;
}

/** A project without an organization keeps the pre-organization form the router still reads. */
export function projectPath(project: LinkProject, organization?: LinkOrganization): string {
  const name = encodeURIComponent(slug(project.name));
  return organization ? `${organizationPath(organization)}/${name}` : `/projects/${name}`;
}

/**
 * Where on a task's page a message is (web/app.js messageHash builds the same):
 * `#message-<id>`, or `#message-<role>/<id>` in another agent's transcript.
 * The console opens the task there, reading earlier messages to reach it
 * (wiki features/bookmarks).
 */
export function messageAnchor(role: string, messageId: string): string {
  return `#message-${role && role !== 'do' ? `${encodeURIComponent(role)}/` : ''}${encodeURIComponent(messageId)}`;
}

/**
 * A task's one address (web/app.js taskAddress builds the same; tests/console-links.test.ts
 * holds them together): its number, then `?attempt=<n>` for an attempt other
 * than its principal. `tab` is one a person chose: the conversation, which
 * opens by default, is never spelled out. Only what has no number (a draft, a
 * task's pull request) is named by its id.
 */
export function taskPath(task: LinkTask, project: LinkProject, organization?: LinkOrganization, tab?: 'status' | 'parameters' | 'timing'): string {
  return `${projectPath(project, organization)}/tasks/${task.num ?? encodeURIComponent(task.id)}${tab ? `/${tab}` : ''}${
    task.num != null && task.attempt ? `?attempt=${task.attempt}` : ''}`;
}

/**
 * A link to one of a task's pages in its person's browser (wiki features/browser-extension
 * § Show tab): the task's address with `#tab-<page>`, person_browser's page_id. The console
 * draws it as a Show tab button that brings that tab to the front (web/app.js showTabLink).
 */
export function tabAnchor(page: number): string {
  return `#tab-${page}`;
}
