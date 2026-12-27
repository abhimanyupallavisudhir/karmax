/**
 * Links to a task's tabs (wiki features/browser-extension § Show tab, § Tab links): what an agent writes is resolved
 * when its message, ask or Status item is saved, so a link the person sees always names one of this task's own open
 * tabs and becomes its Show tab button. Agents get each tab's ready-made link (`show_tab`) from person_browser; what
 * they naturally write instead is understood:
 * - a markdown link to `<this task's address>#tab-N` (absolute, or a path), or to a bare `#tab-N`;
 * - a bare `<address>#tab-N` URL, or a bare `#tab-N` in prose.
 * A reference to an open tab of this task becomes `[label](<address>#tab-N)`. One that cannot be (the tab closed, or
 * another task's address) is left as plain text — never a button that shows nothing — with a one-line note for the
 * agent naming the right link. Text in code (inline or fenced) is never touched.
 */
import { tabAnchor } from './console-links.js';

/** One of the task's tabs in its person's browser, as kept for Show tab. */
export interface KnownTab { page: number; title?: string; site?: string }

/** A tab's name as people read it: its title, else its site, else "Tab N". */
export function tabLabel(tab: KnownTab): string {
  const title = (tab.title ?? '').replace(/[[\]\n]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  return title || tab.site || `Tab ${tab.page}`;
}

/** A tab's ready-made link, the markdown to paste (person_browser's `show_tab`). */
export function tabLink(address: string, tab: KnownTab): string {
  return `[${tabLabel(tab)}](${address}${tabAnchor(tab.page)})`;
}

const TAB = /#tab-(\d+)$/;

/** Does `href` (with its #tab-N) name this task: no path, the task's own path, or its address? */
function namesThisTask(href: string, address: string): boolean | undefined {
  const at = href.indexOf('#');
  const base = href.slice(0, at).replace(/\/(?:status|parameters|timing)\/?$/, '').replace(/\/+$/, '').replace(/\?.*$/, '');
  if (!base) return true;
  // An address without an origin (a console served from no fixed origin) is a path of whatever origin shows it.
  let own: URL;
  try { own = new URL(address, 'https://console.invalid'); } catch { return undefined; }
  const ownPath = own.pathname.replace(/\/+$/, '');
  if (base === ownPath) return true;
  try {
    const url = new URL(base, own);
    return url.origin === own.origin && url.pathname.replace(/\/+$/, '') === ownPath;
  } catch { return false; }
}

/**
 * `text` with every tab reference resolved against this task's `tabs` (at its `address`), and a note for each
 * reference that could not be: what to write instead.
 */
export function resolveTabLinks(text: string, context: { address: string; tabs: KnownTab[] }): { text: string; notes: string[] } {
  if (!text || !text.includes('#tab-')) return { text, notes: [] };
  const { address, tabs } = context;
  const notes: string[] = [];
  const open = (page: number) => tabs.find((tab) => tab.page === page);
  const right = () => tabs.length
    ? `this task's open ${tabs.length === 1 ? 'tab is' : 'tabs are'} ${tabs.slice(0, 3).map((tab) => tabLink(address, tab)).join(', ')}`
    : 'this task has no tab open in its person’s browser now';
  const unresolved = (written: string, why: string) => {
    notes.push(`Your link “${written.slice(0, 80)}” ${why}, so it shows as plain text; ${right()} (person_browser answers give each tab's show_tab link: paste it).`);
  };
  /** One reference: the replacement for `whole` (a link, or plain text). */
  const resolve = (whole: string, href: string, label: string | undefined): string => {
    const page = Number(TAB.exec(href)?.[1]);
    const ours = namesThisTask(href, address);
    if (!ours) { unresolved(whole, 'names another task’s tab'); return label ?? whole; }
    const tab = open(page);
    if (!tab) { unresolved(whole, `names tab ${page}, which is not open`); return label ?? whole; }
    return `[${label?.trim() ? label.replace(/[[\]]/g, '') : tabLabel(tab)}](${address}${tabAnchor(page)})`;
  };
  // Code (fenced blocks and inline spans) is left as written.
  const parts = text.split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/);
  const out = parts.map((part, index) => {
    if (index % 2 === 1) return part;
    // One pass, so a link it writes is never read again: [label](href#tab-N), or a bare URL, path or #tab-N.
    return part.replace(/\[([^\]\n]*)\]\(\s*<?([^)\s>]*#tab-\d+)>?\s*\)|(^|[^\w(\]/#-])((?:https?:\/\/[^\s<>()[\]]*?|\/[^\s<>()[\]]*?)?#tab-\d+)(?![\w-])/g,
      (whole, label: string | undefined, href: string | undefined, before: string | undefined, bare: string | undefined) =>
        href !== undefined ? resolve(whole, href, label) : `${before ?? ''}${resolve(bare!, bare!, undefined)}`);
  });
  return { text: out.join(''), notes: [...new Set(notes)] };
}
