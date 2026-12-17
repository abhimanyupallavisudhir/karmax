/**
 * What tavya writes in a pull request's description, and how it refreshes it
 * without destroying what anyone else wrote there (wiki features/pr-descriptions).
 *
 * tavya owns one section of the body, between two hidden markers that carry a
 * hash of what it wrote:
 *
 *   <!-- tavya:description <hash> -->
 *   …the text…
 *
 *   tavya task #12 · branch …
 *   <!-- /tavya:description <hash> -->
 *
 * On a refresh, text outside the section is always kept, so a person can add
 * notes above or below it. The section itself is rewritten only while it still
 * matches its hash: once someone edits inside it, or deletes a marker, the body
 * is theirs and tavya leaves it alone. A hash alone would freeze the whole body
 * at the first line anyone added; markers alone would overwrite a person's edit
 * inside them.
 */
import { createHash } from 'node:crypto';
import { BRAND } from '../domain/brand.js';
import { isGitDerivedReviewSummary } from '../domain/changed-files.js';

/** GitHub refuses a longer body ("maximum is 65536 characters"). Measured here
 * in UTF-8 bytes, which are never fewer than characters however GitHub counts. */
export const GITHUB_BODY_LIMIT = 65_536;

/** What tavya puts in its section of a pull request's description. */
export interface PrDescription {
  /** The description itself: cut to fit when the body would be too long. */
  text: string;
  /** Kept whole beneath it: the task and branch the pull request came from. */
  footer?: string;
}

/** The text before the old (pre-marker) footer when nothing was written. */
export const LEGACY_PLACEHOLDER = '_No review summary was recorded for this task._';
const TRUNCATED = '\n\n… (truncated)';
const MARK = `${BRAND}:description`;
const HASH_LENGTH = 32;
const opening = (hash: string) => `<!-- ${MARK} ${hash} -->`;
const closing = (hash: string) => `<!-- /${MARK} ${hash} -->`;
const OPENING = new RegExp(`<!-- ${MARK} ([0-9a-f]{${HASH_LENGTH}}) -->`);
const FRAME = Buffer.byteLength(`${opening('0'.repeat(HASH_LENGTH))}\n\n${closing('0'.repeat(HASH_LENGTH))}`);

const bytes = (text: string) => Buffer.byteLength(text);
/** GitHub's editor saves CRLF line endings: the same text either way. */
const normal = (text: string) => text.replace(/\r\n?/g, '\n');
const digest = (content: string) => createHash('sha256').update(normal(content)).digest('hex').slice(0, HASH_LENGTH);

/** `text` within `budget` UTF-8 bytes: whole when it fits, else cut at a line
 * (never inside a character), a code block it leaves open closed, and marked. */
export function fitText(text: string, budget: number): string {
  if (bytes(text) <= budget) return text;
  let room = budget - bytes(TRUNCATED);
  if (room <= 0) return '';
  let cut = '';
  for (const character of text) {
    const size = bytes(character);
    if (size > room) break;
    cut += character;
    room -= size;
  }
  // End at a line when one ends near the cut: a word or table row cut in half
  // reads worse than a slightly shorter text.
  const line = cut.lastIndexOf('\n');
  if (line > 0 && cut.length - line < 2_000) cut = cut.slice(0, line);
  // A fence left open would swallow the truncation note and everything after it.
  let fence = openFence(cut);
  while (fence && bytes(cut) + bytes(`\n${fence}`) + bytes(TRUNCATED) > budget) {
    cut = cut.slice(0, cut.lastIndexOf('\n') > 0 ? cut.lastIndexOf('\n') : 0);
    fence = openFence(cut);
  }
  return `${cut.trimEnd()}${fence ? `\n${fence}` : ''}${TRUNCATED}`;
}

/** The fence (``` or ~~~, at its length) that a Markdown text leaves open. */
function openFence(text: string): string | undefined {
  let open: string | undefined;
  for (const line of text.split('\n')) {
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (!fence) continue;
    if (!open) open = fence;
    else if (fence[0] === open[0] && fence.length >= open.length && !line.trim().slice(fence.length).trim()) open = undefined;
  }
  return open;
}

/** tavya's section within `budget` bytes, or undefined when not even its footer fits. */
function section(description: PrDescription, budget: number): string | undefined {
  const footer = description.footer?.trim() ?? '';
  const room = budget - FRAME - (footer ? bytes(footer) + 2 : 0);
  if (room < 0) return undefined;
  const content = [fitText(normal(description.text).trim(), room), footer].filter(Boolean).join('\n\n');
  const hash = digest(content);
  return `${opening(hash)}\n${content}\n${closing(hash)}`;
}

/** The body of a pull request tavya opens. */
export function newPrBody(description: PrDescription, limit = GITHUB_BODY_LIMIT): string {
  return section(description, limit) ?? '';
}

/** tavya's section in a body, and whether it is still exactly what tavya wrote. */
function ownSection(body: string): { start: number; end: number; untouched: boolean } | undefined {
  const open = OPENING.exec(body);
  if (!open) return undefined;
  const close = closing(open[1]!);
  const end = body.indexOf(close, open.index + open[0].length);
  if (end < 0) return undefined;
  const content = body.slice(open.index + open[0].length, end).replace(/^\r?\n/, '').replace(/\r?\n$/, '');
  return { start: open.index, end: end + close.length, untouched: digest(content) === open[1] };
}

/** A body from before the markers that holds nothing anyone wrote: a count of
 * files (or the placeholder), then tavya's footer. Any other unmarked body may
 * be a person's or an agent's, so it is left as it is. */
export function isLegacyPrBody(body: string): boolean {
  const text = normal(body);
  const cut = text.lastIndexOf('\n\n---\n');
  if (cut < 0) return false;
  const code = '`[^`\\n]+`';
  const footer = new RegExp(`^${BRAND} task (?:#\\d+ \\(${code}\\)|${code}) · branch ${code}(?: · repo ${code})?$`);
  if (!footer.test(text.slice(cut + '\n\n---\n'.length))) return false;
  const summary = text.slice(0, cut).replace(new RegExp(`\\n\\nRequested in ${BRAND} by [^\\n]*, who has no GitHub account linked; `
    + `the ${BRAND} GitHub App opened this pull request for them\\.$`), '');
  return summary === LEGACY_PLACEHOLDER || isGitDerivedReviewSummary(summary);
}

/** Whether tavya may still write a pull request's description: nothing is in
 * it, it is tavya's old unmarked one, or tavya's section is as tavya wrote it. */
export function tavyaOwnsPrBody(current: string | null | undefined): boolean {
  if (!current?.trim()) return true;
  const own = ownSection(current);
  return own ? own.untouched : isLegacyPrBody(current);
}

/**
 * The body to write over a pull request's `current` one, or undefined to leave
 * it as it is: someone edited tavya's section or removed it, the body is
 * someone's own, or nothing would change.
 */
export function refreshedPrBody(current: string | null | undefined, description: PrDescription): string | undefined {
  if (!current?.trim()) return newPrBody(description);
  const own = ownSection(current);
  if (!own) return isLegacyPrBody(current) ? newPrBody(description) : undefined;
  if (!own.untouched) return undefined;
  const before = current.slice(0, own.start);
  const after = current.slice(own.end);
  const mine = section(description, GITHUB_BODY_LIMIT - bytes(before) - bytes(after));
  if (mine === undefined) return undefined;
  const next = before + mine + after;
  return normal(next) === normal(current) ? undefined : next;
}
