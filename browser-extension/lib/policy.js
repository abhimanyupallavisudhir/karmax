// Which sites agents may use in a person's browser (wiki features/browser-extension § Sites).
// Agents act freely; only borrowing the person's identity asks: a site Chrome holds sign-in data
// for asks once (the person lends it, for all their tasks), and so does a sign-in with
// Google/GitHub/… (SSO) into a site not yet lent. One module for the extension (which checks every
// navigation) and the server: plain JavaScript without dependencies, so the extension needs no build step.

/** A host without its port, lower-case and without a trailing dot. */
export function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, ''); } catch { return ''; }
}

/** The registrable domain, approximately: the last two labels, or three under a
 * common two-letter country's second level (example.co.uk). The server uses the
 * public suffix list instead; where they differ the extension's is longer, so
 * it errs towards asking. */
export function approxSite(host) {
  const labels = host.split('.');
  if (labels.length <= 2) return host;
  const [second, top] = labels.slice(-2);
  const n = top.length === 2 && ['co', 'com', 'org', 'net', 'gov', 'ac', 'edu', 'gob', 'go', 'or', 'ne', 'gv', 'govt', 'nic'].includes(second) ? 3 : 2;
  return labels.slice(-n).join('.');
}

const isIp = (host) => /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':');
const covers = (entry, host) => host === entry || host.endsWith(`.${entry}`);
const isWeb = (url) => { try { return /^https?:$/.test(new URL(url).protocol); } catch { return false; } };

/** The key a site is kept under: the registrable domain (`siteOf`, the server
 * passes the public suffix list's), else the host; an IP address or `localhost`
 * with its port, since there the port is the site. */
export function siteKey(url, siteOf = approxSite) {
  let parsed;
  try { parsed = new URL(url); } catch { return ''; }
  const host = hostOf(url);
  if (!host) return '';
  if (isIp(host) || host === 'localhost') return parsed.port ? `${host}:${parsed.port}` : host;
  return siteOf(host) || host;
}

/**
 * May agents use this URL now?
 * - `allowed`; `blocked` (tavya itself — `category: 'tavya'` —, not a web page, or a site the person blocked);
 * - `check`: allowed unless the browser holds sign-in data for it (the caller looks: the extension's `signedIn`);
 * - `ask`: a policy from an older tavya that asks before every site it has no rule for.
 * `site`: the lent key that decided it, else the URL's site key.
 *
 * `policy`: {sites: {<key>: {access: 'allowed'|'blocked'}}, identity?, otherSites?}. A key covers its host and
 * subdomains (`host:port` keys only that address); the longest covering key wins.
 * `consoleHosts`: tavya's own hosts (and `host:port`s), never usable: an agent there would act as the person.
 */
export function siteAccess(policy, url, { consoleHosts = [], siteOf } = {}) {
  if (url === 'about:blank') return { access: 'allowed', site: '' };
  let parsed;
  try { parsed = new URL(url); } catch { return { access: 'blocked', site: '', why: 'not a web address' }; }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return { access: 'blocked', site: '', why: 'only web pages (http and https)' };
  const host = hostOf(url);
  const site = siteKey(url, siteOf);
  const withPort = parsed.port ? `${host}:${parsed.port}` : host;
  if (consoleHosts.some((console) => covers(String(console).toLowerCase(), host) || console === withPort))
    return { access: 'blocked', site, category: 'tavya', why: 'tavya itself is never open to agents' };
  let rule;
  for (const [key, value] of Object.entries(policy?.sites ?? {})) {
    if (value?.access !== 'allowed' && value?.access !== 'blocked') continue;
    const matches = key.includes(':') ? key === withPort : covers(key, host);
    if (matches && (!rule || key.length > rule.key.length)) rule = { key, value };
  }
  if (rule?.value.access === 'allowed') return { access: 'allowed', site: rule.key };
  if (rule) return { access: 'blocked', site: rule.key, why: `the person blocked ${rule.key} for agents` };
  if (policy?.identity) return { access: 'check', site };
  if (policy?.otherSites === 'allow') return { access: 'allowed', site };
  return { access: 'ask', site };
}

// ── where a held page came from (wiki features/simple-permissions § Where it came from) ──────────────
// A navigation from a site agents may use, held on its way to one not lent (wikipedia.org's sign-in redirecting to
// auth.wikimedia.org), asks in words that name where it came from. Wording only: the lend is the one site asked for,
// and only a site is ever named — never the address it came from (its path or query).

/** The site a held navigation came from, as the browser said it (`from`): a site key, or undefined for anything
 * that is not a bare host (an address with a path, a query, credentials or a scheme is dropped, never trimmed). */
export function cameFromSite(value, siteOf = approxSite) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!text || text.length > 253 || !/^[a-z0-9-]+(\.[a-z0-9-]+)*(:\d{1,5})?$/.test(text)) return undefined;
  return siteKey(`https://${text}/`, siteOf) || undefined;
}

/** Host labels and path words of a sign-in page's address (auth.wikimedia.org, /login, Special:UserLogin, /oauth2/authorize). */
const SIGN_IN_HOST = /^(auth|login|signin|sso|accounts?|id|idp|passport)$/i;
const SIGN_IN_PATH = /(^|[/_.:=-])(log-?in|sign-?in|sign_in|userlogin|auth|oauth2?|authori[sz]e|sso|saml2?|openid|cas)($|[/.;])/i;

/** Does `url` look like a sign-in page? Its first host label, or a word of its path. */
export function signInAddress(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return false; }
  const first = parsed.hostname.split('.')[0] ?? '';
  return SIGN_IN_HOST.test(first) || SIGN_IN_PATH.test(parsed.pathname);
}

/** Where it came from, in words: "wikipedia.org’s sign-in goes there." when a redirect from `from` took it to a
 * sign-in page (`signIn`), else "wikipedia.org leads there."; `to` names the place instead of "there". */
export function cameFromWords(from, signIn, to = 'there') {
  return signIn ? `${from}’s sign-in goes ${to === 'there' ? 'there' : `through ${to}`}.` : `${from} leads ${to === 'there' ? 'there' : `to ${to}`}.`;
}

// ── single sign-on ────────────────────────────────────────────────────────
/** Query parameters a sign-in page passes the sign-in request on in (Google's `continue`, GitHub's `return_to`). */
const NESTED = ['continue', 'return_to', 'returnTo', 'next', 'followup', 'ReturnUrl', 'returnUrl'];

/** Where an OAuth client's redirect goes: an http(s) URL; Google's popup forms (storagerelay://https/<host>, or
 * `postmessage`/`gis_transform` with an `origin`) say the page's origin instead. */
function redirectOf(params) {
  const redirect = params.get('redirect_uri') ?? '';
  if (isWeb(redirect)) return redirect;
  const relay = /^storagerelay:\/\/(https?)\/([^/?#]+)/i.exec(redirect);
  if (relay) return `${relay[1].toLowerCase()}://${relay[2]}/`;
  const origin = params.get('origin') ?? '';
  if (redirect && isWeb(origin)) return origin;
  return undefined;
}

/**
 * The site a single sign-on request signs the person in to, and the identity provider's (`via`): an OAuth/OIDC
 * authorize request (`client_id` and `redirect_uri`, with `response_type` or `scope` or an authorize path) or a
 * SAML redirect-binding request (`SAMLRequest`: its AssertionConsumerServiceURL, else an http(s) `RelayState`, else
 * an http(s) Issuer). Undefined for anything else, and for a sign-in into the provider's own site.
 */
export function ssoTarget(url, siteOf = approxSite, depth = 0) {
  let parsed;
  try { parsed = new URL(url); } catch { return undefined; }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
  const params = parsed.searchParams;
  const via = siteKey(url, siteOf);
  const found = (to) => {
    if (!to || !isWeb(to)) return undefined;
    const site = siteKey(to, siteOf);
    return site && site !== via ? { site, via, to } : undefined;
  };
  if (params.has('client_id') && params.has('redirect_uri')
    && (params.has('response_type') || params.has('scope') || /oauth|authori[sz]e/i.test(parsed.pathname))) {
    return found(redirectOf(params));
  }
  if (params.has('SAMLRequest')) {
    const xml = samlXml(params.get('SAMLRequest'));
    const acs = xml && /AssertionConsumerServiceURL\s*=\s*["']([^"']+)["']/.exec(xml)?.[1];
    const issuer = xml && /<(?:[\w-]+:)?Issuer\b[^>]*>\s*([^<\s]+)\s*</.exec(xml)?.[1];
    const relay = params.get('RelayState') ?? '';
    for (const to of [acs && unescapeXml(acs), relay, issuer && unescapeXml(issuer)]) {
      const target = found(to);
      if (target) return target;
    }
    return undefined;
  }
  // A sign-in page that carries the request on (accounts.google.com/v3/signin/identifier?continue=…/o/oauth2/auth?…).
  if (depth < 2) {
    for (const name of NESTED) {
      const inner = params.get(name);
      if (!inner) continue;
      let next;
      try { next = new URL(inner, parsed).href; } catch { continue; }
      const target = ssoTarget(next, siteOf, depth + 1);
      if (target) return target;
    }
  }
  return undefined;
}

const unescapeXml = (text) => text.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/** A SAMLRequest's XML: base64 of raw-DEFLATEd XML (the redirect binding), or of the XML itself; undefined if neither. */
function samlXml(value) {
  let bytes;
  try {
    const binary = atob(String(value ?? '').replace(/ /g, '+').replace(/-/g, '+').replace(/_/g, '/'));
    bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  } catch { return undefined; }
  const text = (data) => new TextDecoder().decode(data);
  if (bytes[0] === 0x3c) return text(bytes);
  try { return text(inflateRaw(bytes, 256 * 1024)); } catch { return undefined; }
}

// A raw DEFLATE decoder (RFC 1951, after zlib's puff.c): small, synchronous, for SAML requests only.
const LBASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DBASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DEXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function inflateRaw(input, limit) {
  let pos = 0, buf = 0, cnt = 0;
  const out = [];
  const bits = (n) => {
    while (cnt < n) { if (pos >= input.length) throw new Error('truncated'); buf |= input[pos++] << cnt; cnt += 8; }
    const value = buf & ((1 << n) - 1);
    buf >>>= n; cnt -= n;
    return value;
  };
  const huffman = (lengths) => {
    const count = Array.from({ length: 16 }, () => 0);
    for (const length of lengths) count[length]++;
    count[0] = 0;
    const offs = [0, 0];
    for (let len = 1; len < 15; len++) offs[len + 1] = offs[len] + count[len];
    const symbol = [];
    lengths.forEach((length, s) => { if (length) symbol[offs[length]++] = s; });
    return { count, symbol };
  };
  const decode = ({ count, symbol }) => {
    let code = 0, first = 0, index = 0;
    for (let len = 1; len < 16; len++) {
      code |= bits(1);
      if (code - count[len] < first) return symbol[index + (code - first)];
      index += count[len]; first += count[len]; first <<= 1; code <<= 1;
    }
    throw new Error('bad code');
  };
  for (let last = 0; !last;) {
    last = bits(1);
    const type = bits(2);
    if (type === 0) {
      buf = 0; cnt = 0;
      if (pos + 4 > input.length) throw new Error('truncated');
      const len = input[pos] | (input[pos + 1] << 8);
      pos += 4;
      if (pos + len > input.length) throw new Error('truncated');
      for (let i = 0; i < len; i++) out.push(input[pos++]);
    } else if (type === 1 || type === 2) {
      let lencode, distcode;
      if (type === 1) {
        lencode = huffman(Array.from({ length: 288 }, (_, i) => (i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8)));
        distcode = huffman(Array.from({ length: 30 }, () => 5));
      } else {
        const nlen = bits(5) + 257, ndist = bits(5) + 1, ncode = bits(4) + 4;
        const codeLengths = Array.from({ length: 19 }, () => 0);
        for (let i = 0; i < ncode; i++) codeLengths[ORDER[i]] = bits(3);
        const lencodes = huffman(codeLengths);
        const lengths = [];
        while (lengths.length < nlen + ndist) {
          const symbol = decode(lencodes);
          if (symbol < 16) lengths.push(symbol);
          else {
            const [value, repeat] = symbol === 16 ? [lengths.at(-1), 3 + bits(2)] : symbol === 17 ? [0, 3 + bits(3)] : [0, 11 + bits(7)];
            if (value === undefined) throw new Error('bad lengths');
            for (let i = 0; i < repeat; i++) lengths.push(value);
          }
        }
        lencode = huffman(lengths.slice(0, nlen));
        distcode = huffman(lengths.slice(nlen, nlen + ndist));
      }
      for (;;) {
        let symbol = decode(lencode);
        if (symbol < 256) out.push(symbol);
        else if (symbol === 256) break;
        else {
          symbol -= 257;
          if (symbol >= 29) throw new Error('bad length');
          const len = LBASE[symbol] + bits(LEXT[symbol]);
          const d = decode(distcode);
          if (d >= 30) throw new Error('bad distance');
          const dist = DBASE[d] + bits(DEXT[d]);
          if (dist > out.length) throw new Error('distance too far');
          for (let i = 0; i < len; i++) out.push(out[out.length - dist]);
        }
        if (out.length > limit) throw new Error('too large');
      }
    } else throw new Error('bad block');
    if (out.length > limit) throw new Error('too large');
  }
  return Uint8Array.from(out);
}

// ── sign-in data ──────────────────────────────────────────────────────────
/**
 * Cookies that say nothing of a sign-in: analytics, ads, consent banners, bot checks, load balancers and
 * preferences (Google's NID and consent cookies are set for every visitor). Any other cookie a site has
 * counts as sign-in data (an anonymous session too: the safe side).
 */
export const NOT_SIGN_IN_COOKIES = new RegExp('^(?:' + [
  // analytics and ads
  '_ga', '_ga_.+', '_gid', '_gat.*', '_gcl_.+', '_gac_.+', '_dc_gtm_.+', '__utm.+', '__gads', '__gpi', '__eoi', 'IDE', 'test_cookie',
  '_fbp', '_fbc', '_hj.+', 'ajs_.+', '_uetsid', '_uetvid', '_clck', '_clsk', '_pk_.+', '_sp_.+', 'amp_.+', 'mp_.+_mixpanel',
  '__hstc', '__hssrc', '__hssc', 'hubspotutk', '_mkto_trk', '_rdt_uuid', '_pin_unauth', '_scid.*', '_sctr', '_ttp', '_tt_enable_cookie',
  '_dd_s', 'optimizely.+', '_vwo.+', '_vis_opt.+', 'AMCVS?_.+', 's_cc', 's_sq', 's_fid', '_lfa', 'intercom-id-.+', 'intercom-device-id-.+',
  // consent
  'OptanonConsent', 'OptanonAlertBoxClosed', 'CookieConsent', 'cookieconsent_status', 'cookielawinfo.+', 'euconsent.*', 'usprivacy', '__cmpcc.*',
  // bot checks and load balancers
  '__cf_bm', '_cfuvid', 'cf_clearance', '__cflb', 'AWSALB.*', 'ARRAffinity.*',
  // Google's preferences and consent (its sign-in is SID, HSID, __Secure-1PSID…)
  'NID', 'AEC', 'SOCS', 'CONSENT', '1P_JAR', '__Secure-ENID', 'SEARCH_SAMESITE',
].join('|') + ')$');

/** The cookies (`{name}`) that count as sign-in data. */
export function signInCookies(cookies) {
  return (cookies ?? []).filter((cookie) => cookie?.name && !NOT_SIGN_IN_COOKIES.test(String(cookie.name)));
}

/**
 * Is a sign-in to this host never given to an agent (sites.json
 * `movedSessions.refused`: Google)? Its one-line reason, else undefined. The
 * extension checks before it copies anything and the server refuses it
 * anyway (older extensions), with the same words.
 */
export function refusedSignIn(sites, host) {
  const refused = sites?.movedSessions?.refused;
  const name = String(host ?? '').toLowerCase().replace(/\.$/, '');
  if (!refused || !name) return undefined;
  const hit = (refused.domains ?? []).some((domain) => covers(domain, name))
    || (refused.patterns ?? []).some((pattern) => new RegExp(pattern).test(name));
  return hit ? String(refused.reason) : undefined;
}
