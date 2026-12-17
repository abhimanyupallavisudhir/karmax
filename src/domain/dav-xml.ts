/**
 * The XML WebDAV speaks (RFC 4918), read and written without a dependency:
 * a small namespace-aware parser for request bodies (PROPFIND, PROPPATCH,
 * LOCK; never more than a few KB) and the writers for answers. Wiki
 * features/project-files § WebDAV.
 *
 * Safe by refusal: a DOCTYPE (and so any entity definition) is refused, so
 * there is no external entity and no entity expansion; only XML's five named
 * entities and character references are read. Anything not well formed is a
 * `DavXmlError` (the gateway answers 400).
 */

export const DAV = 'DAV:';

export class DavXmlError extends Error {}

export interface XmlElement {
  /** Its namespace URI ('' for none). */
  ns: string;
  /** Its local name. */
  name: string;
  /** Attributes by `{ns}name` (`name` alone when unqualified); namespace declarations are not attributes. */
  attrs: Record<string, string>;
  children: XmlNode[];
  /** `xml:lang` in scope, if any (a dead property keeps it). */
  lang?: string;
}
export type XmlNode = XmlElement | string;

const NAME = /^[A-Za-z_À-￿][\w.\-·À-￿]*(?::[A-Za-z_À-￿][\w.\-·À-￿]*)?$/;
const XML_NS = 'http://www.w3.org/XML/1998/namespace';

function decode(text: string, at: number): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);?/g, (whole, body: string) => {
    if (!whole.endsWith(';')) throw new DavXmlError(`Unterminated reference near ${at}`);
    if (body[0] === '#') {
      const code = body[1] === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code > 0x10ffff || code === 0 || (code >= 0xd800 && code <= 0xdfff)) throw new DavXmlError(`Bad character reference near ${at}`);
      return String.fromCodePoint(code);
    }
    const named: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
    if (!(body in named)) throw new DavXmlError(`Unknown entity &${body}; near ${at}`);
    return named[body]!;
  });
}

/** Parse a document into its root element. */
export function parseXml(input: string | Buffer): XmlElement {
  let text = typeof input === 'string' ? input : input.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let i = 0;
  const stack: Array<{ el: XmlElement; raw: string; scope: Map<string, string> }> = [];
  let root: XmlElement | undefined;
  const skipSpace = () => { while (i < text.length && /\s/.test(text[i]!)) i++; };
  const resolve = (raw: string, scope: Map<string, string>, attribute: boolean): { ns: string; name: string } => {
    const colon = raw.indexOf(':');
    if (colon < 0) return { ns: attribute ? '' : scope.get('') ?? '', name: raw };
    const prefix = raw.slice(0, colon);
    if (prefix === 'xml') return { ns: XML_NS, name: raw.slice(colon + 1) };
    const ns = scope.get(prefix);
    if (ns === undefined || ns === '') throw new DavXmlError(`Unbound prefix ${prefix}`);
    return { ns, name: raw.slice(colon + 1) };
  };
  while (i < text.length) {
    if (text.startsWith('<?', i)) {
      const end = text.indexOf('?>', i + 2);
      if (end < 0) throw new DavXmlError('Unterminated processing instruction');
      i = end + 2; continue;
    }
    if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4);
      if (end < 0) throw new DavXmlError('Unterminated comment');
      i = end + 3; continue;
    }
    if (text.startsWith('<!DOCTYPE', i) || text.startsWith('<!ENTITY', i)) throw new DavXmlError('A DOCTYPE is not accepted');
    if (text.startsWith('<![CDATA[', i)) {
      if (!stack.length) throw new DavXmlError('Text outside the root element');
      const end = text.indexOf(']]>', i + 9);
      if (end < 0) throw new DavXmlError('Unterminated CDATA');
      stack[stack.length - 1]!.el.children.push(text.slice(i + 9, end));
      i = end + 3; continue;
    }
    if (text[i] === '<' && text[i + 1] === '/') {
      const end = text.indexOf('>', i);
      if (end < 0) throw new DavXmlError('Unterminated end tag');
      const raw = text.slice(i + 2, end).trim();
      const open = stack.pop();
      if (!open || open.raw !== raw) throw new DavXmlError(`Mismatched end tag </${raw}>`);
      if (!stack.length) root = open.el;
      i = end + 1; continue;
    }
    if (text[i] === '<') {
      if (root) throw new DavXmlError('More than one root element');
      i++;
      const start = i;
      while (i < text.length && !/[\s/>]/.test(text[i]!)) i++;
      const raw = text.slice(start, i);
      if (!NAME.test(raw)) throw new DavXmlError(`Bad element name ${JSON.stringify(raw)}`);
      const parent = stack[stack.length - 1];
      const scope = new Map(parent?.scope ?? []);
      const rawAttrs: Array<[string, string]> = [];
      let lang = parent?.el.lang;
      for (;;) {
        skipSpace();
        if (text[i] === '>' || text.startsWith('/>', i)) break;
        if (i >= text.length) throw new DavXmlError('Unterminated start tag');
        const nameStart = i;
        while (i < text.length && !/[\s=/>]/.test(text[i]!)) i++;
        const attr = text.slice(nameStart, i);
        if (!NAME.test(attr)) throw new DavXmlError(`Bad attribute name ${JSON.stringify(attr)}`);
        skipSpace();
        if (text[i] !== '=') throw new DavXmlError(`Attribute ${attr} has no value`);
        i++; skipSpace();
        const quote = text[i];
        if (quote !== '"' && quote !== "'") throw new DavXmlError(`Attribute ${attr} is not quoted`);
        const close = text.indexOf(quote, i + 1);
        if (close < 0) throw new DavXmlError('Unterminated attribute value');
        const value = text.slice(i + 1, close);
        if (value.includes('<')) throw new DavXmlError('< in an attribute value');
        if (rawAttrs.some(([seen]) => seen === attr)) throw new DavXmlError(`Attribute ${attr} given twice`);
        rawAttrs.push([attr, decode(value, i)]);
        i = close + 1;
      }
      for (const [attr, value] of rawAttrs) {
        if (attr === 'xmlns') scope.set('', value);
        else if (attr.startsWith('xmlns:')) {
          if (!value) throw new DavXmlError(`Empty namespace for prefix ${attr.slice(6)}`);
          scope.set(attr.slice(6), value);
        } else if (attr === 'xml:lang') lang = value;
      }
      const { ns, name } = resolve(raw, scope, false);
      const attrs: Record<string, string> = {};
      for (const [attr, value] of rawAttrs) {
        if (attr === 'xmlns' || attr.startsWith('xmlns:')) continue;
        const resolved = resolve(attr, scope, true);
        attrs[resolved.ns ? `{${resolved.ns}}${resolved.name}` : resolved.name] = value;
      }
      const el: XmlElement = { ns, name, attrs, children: [], ...(lang !== undefined ? { lang } : {}) };
      if (parent) parent.el.children.push(el);
      if (text.startsWith('/>', i)) {
        i += 2;
        if (!parent) root = el;
      } else {
        i++;
        stack.push({ el, raw, scope });
      }
      continue;
    }
    const next = text.indexOf('<', i);
    const chunk = text.slice(i, next < 0 ? text.length : next);
    if (!stack.length) {
      if (chunk.trim()) throw new DavXmlError('Text outside the root element');
    } else stack[stack.length - 1]!.el.children.push(decode(chunk, i));
    i = next < 0 ? text.length : next;
  }
  if (stack.length) throw new DavXmlError(`Unclosed element <${stack[stack.length - 1]!.raw}>`);
  if (!root) throw new DavXmlError('No root element');
  return root;
}

/** The element children (text between them dropped). */
export const elements = (el: XmlElement): XmlElement[] => el.children.filter((child): child is XmlElement => typeof child !== 'string');
export const child = (el: XmlElement, ns: string, name: string): XmlElement | undefined =>
  elements(el).find((candidate) => candidate.ns === ns && candidate.name === name);
export const textOf = (el: XmlElement): string => el.children.map((node) => typeof node === 'string' ? node : textOf(node)).join('');

export function escapeXml(value: string): string {
  return value.replace(/[&<>"]/g, (c) => c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;')
    // Characters XML 1.0 cannot carry at all are left out.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '');
}

/**
 * An element written on its own, every namespace it uses declared on it (so
 * it can be stored and later placed in any answer): a dead property's value
 * comes back as it was set, namespaces and `xml:lang` included.
 */
export function serializeElement(el: XmlElement): string {
  const prefixes = new Map<string, string>();
  const write = (node: XmlElement, declared: Map<string, string>, top: boolean): string => {
    const own = new Map(declared);
    const decls: string[] = [];
    const prefixFor = (ns: string) => {
      if (ns === XML_NS) return 'xml';
      let prefix = own.get(ns);
      if (!prefix) {
        prefix = prefixes.get(ns) ?? `n${prefixes.size}`;
        prefixes.set(ns, prefix);
        own.set(ns, prefix);
        decls.push(` xmlns:${prefix}="${escapeXml(ns)}"`);
      }
      return prefix;
    };
    let tag: string;
    if (node.ns) tag = `${prefixFor(node.ns)}:${node.name}`;
    else { tag = node.name; if (own.get('') !== '') { decls.push(' xmlns=""'); own.set('', ''); } }
    const attrs = Object.entries(node.attrs).map(([key, value]) => {
      const qualified = /^\{(.*)\}(.*)$/.exec(key);
      return ` ${qualified ? `${prefixFor(qualified[1]!)}:${qualified[2]}` : key}="${escapeXml(value)}"`;
    });
    if (top && node.lang !== undefined) attrs.push(` xml:lang="${escapeXml(node.lang)}"`);
    const body = node.children.map((childNode) => typeof childNode === 'string' ? escapeXml(childNode) : write(childNode, own, false)).join('');
    return `<${tag}${decls.join('')}${attrs.join('')}${body ? `>${body}</${tag}>` : '/>'}`;
  };
  // The default namespace starts undeclared: an element without one says so.
  return write(el, new Map([['', '']]), true);
}

/** A property's name as one empty element (for propname answers and 404 propstats). */
export function emptyElement(ns: string, name: string): string {
  return ns ? `<x:${name} xmlns:x="${escapeXml(ns)}"/>` : `<${name} xmlns=""/>`;
}
