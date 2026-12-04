/**
 * `tavya glossary [word]`: tavya's words in a sentence each — the same words the
 * console's ⓘ tips say, read from the server's own /docs/glossary.md (made from
 * web/site.js's glossary), so the CLI never disagrees with the console it talks to.
 * Public: no sign-in needed.
 */
import { CliError, EXIT, type Output } from '../util.js';

export interface GlossaryEntry { term: string; tip: string; also?: string; group: string }

/** The page's `## Group` headings and `- **Term**: tip *Also: …*` lines. */
export function parseGlossary(markdown: string): GlossaryEntry[] {
  const entries: GlossaryEntry[] = [];
  let group = '';
  for (const line of markdown.split('\n')) {
    const heading = line.match(/^## (.+)$/);
    if (heading) { group = heading[1]!.trim(); continue; }
    const entry = line.match(/^- \*\*(.+?)\*\*: (.+?)(?: \*Also: (.+?)\.\*)?$/);
    if (entry && group) entries.push({ term: entry[1]!, tip: entry[2]!, ...(entry[3] ? { also: entry[3] } : {}), group });
  }
  return entries;
}

/** Entries whose name, or one of their other names, contains `word`; all of them without one. */
export function findInGlossary(entries: GlossaryEntry[], word?: string): GlossaryEntry[] {
  if (!word) return entries;
  // "avatar" finds Avatār: letters compare without their accents.
  const plain = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  const wanted = plain(word);
  const named = entries.filter((entry) => plain(entry.term).includes(wanted));
  return named.length ? named : entries.filter((entry) => plain(entry.also ?? '').includes(wanted));
}

export async function glossary(server: string, args: string[], out: Output, fetchImpl: typeof fetch = fetch): Promise<number> {
  const url = new URL('/docs/glossary.md', server).toString();
  const response = await fetchImpl(url).catch((error: Error) => { throw new CliError(`Could not reach ${server}: ${error.message}`); });
  if (!response.ok) throw new CliError(`${server} has no glossary (${response.status}). Update it, or read https://tavya.io/docs/glossary.`);
  const entries = findInGlossary(parseGlossary(await response.text()), args.join(' ').trim() || undefined);
  if (!entries.length) throw new CliError(`No word in the glossary matches “${args.join(' ')}”. Run \`tavya glossary\` for all of them.`, EXIT.notFound);
  const width = Math.max(...entries.map((entry) => entry.term.length));
  const text = entries.map((entry) => `${entry.term.padEnd(width)}  ${entry.tip}${entry.also ? `\n${' '.repeat(width)}  Also: ${entry.also}` : ''}`).join('\n');
  out.result(entries, text);
  return 0;
}
