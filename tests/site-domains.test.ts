// Which pages a saved login may be typed into (src/domain/site-domains.ts, #1798): never on a domain many people's
// sites share, never across a shared suffix under the one registrable domain it names.
import { describe, expect, it } from 'vitest';
import { isSharedDomain, NO_SITE, sharedDomainError, sharedRegistrableDomain, sharedSiteRefusal, siteHost, siteMatches, siteToAdd } from '../src/domain/site-domains.js';
import { siteAskAlertText, siteAskText, siteRequestLine } from '../src/domain/vault-ask.js';
import { verbatimLine } from '../src/domain/alert-text.js';
import { domainMatches } from '../src/autonomy/vault-items.js';

describe('shared domains (the Public Suffix List, its private section included)', () => {
  it('are public suffixes and hosting services’ domains', () => {
    for (const domain of ['com', 'co.uk', 'github.io', 'vercel.app', 'pages.dev', 'herokuapp.com', 'netlify.app', 'workers.dev', 'blogspot.com',
      's3.amazonaws.com', 'eu-west-1.compute.amazonaws.com', 'GitHub.IO.', '*.github.io']) expect(isSharedDomain(domain), domain).toBe(true);
  });

  it('are not a site of its own, an address, localhost or an intranet name', () => {
    for (const domain of ['github.com', 'alice.github.io', 'example.co.uk', 'amazonaws.com', 'login.example.com', '127.0.0.1', '::1', 'localhost',
      'intranet', 'router.local', '']) expect(isSharedDomain(domain), domain).toBe(false);
  });

  it('are refused in words a person understands, naming what to put instead', () => {
    expect(sharedDomainError('github.io')).toBe('github.io is shared by many people’s sites, so tavya would type this login on all of them. Name your own site instead (e.g. yours.github.io).');
    expect(sharedDomainError('alice.github.io')).toBeUndefined();
    expect(sharedSiteRefusal('Pages', ['alice.github.io', 'github.io'])).toMatch(/^“Pages” is saved for github\.io, which many people’s sites share, so tavya will not type it on any of them\. Ask the person to edit its sites/);
    expect(sharedSiteRefusal('GitHub', ['github.com'])).toBeUndefined();
  });
});

describe('a site matches', () => {
  it('itself and its subdomains, inside one registrable domain', () => {
    expect(siteMatches('github.com', 'github.com')).toBe(true);
    expect(siteMatches('gist.github.com', 'github.com')).toBe(true);
    expect(siteMatches('alice.github.io', 'alice.github.io')).toBe(true);
    expect(siteMatches('www.alice.github.io', 'alice.github.io')).toBe(true);
    expect(siteMatches('login.windows.net', 'windows.net')).toBe(true);
    expect(siteMatches('127.0.0.1', '127.0.0.1')).toBe(true);
    expect(siteMatches('app.localhost', 'localhost')).toBe(true);
  });

  it('never another person’s site under a shared domain, nor across a shared suffix under the one it names', () => {
    expect(siteMatches('evil.github.io', 'github.io')).toBe(false);
    expect(siteMatches('github.io', 'github.io')).toBe(false);
    expect(siteMatches('bob.github.io', 'alice.github.io')).toBe(false);
    expect(siteMatches('evil.blob.core.windows.net', 'windows.net')).toBe(false);
    expect(siteMatches('evil.s3.amazonaws.com', 'amazonaws.com')).toBe(false);
    expect(siteMatches('evilgithub.com', 'github.com')).toBe(false);
    expect(siteMatches('example.com', 'login.example.com')).toBe(false);
    // The vault's own matcher (finding items, picking the page to type on) is this one.
    expect(domainMatches('evil.github.io', 'github.io')).toBe(false);
  });

  it('names a site by its host however it is typed', () => {
    expect(siteHost('https://GitHub.com/login?next=/')).toBe('github.com');
    expect(siteHost('*.example.com')).toBe('example.com');
    expect(siteHost('example.com/path')).toBe('example.com');
    expect(siteHost(' Example.COM. ')).toBe('example.com');
  });
});

// A site an agent's fill asks to add to a login (#1874, wiki features/login-sites § Adding a site).
describe('the site a refused fill asks to add', () => {
  it('is the field page\'s host, without a www. that still leaves a host under its domain', () => {
    expect(siteToAdd('https://www.onlinebanking.natwest.com')).toEqual({ site: 'onlinebanking.natwest.com' });
    expect(siteToAdd('https://www.natwest.com')).toEqual({ site: 'www.natwest.com' });
    expect(siteToAdd('https://Login.Example.co.uk:8443/x')).toEqual({ site: 'login.example.co.uk' });
    expect(siteToAdd('https://alice.github.io')).toEqual({ site: 'alice.github.io' });
    expect(siteToAdd('https://www.onlinebanking.natwest.com', 'https://onlinebanking.natwest.com/login')).toEqual({ site: 'onlinebanking.natwest.com' });
  });

  it('is never one that is not https, an address, a shared domain or a frame of another site', () => {
    expect(siteToAdd('http://onlinebanking.natwest.com')).toEqual({ refusal: 'http://onlinebanking.natwest.com is not https' });
    expect(siteToAdd('https://10.0.0.7')).toEqual({ refusal: '10.0.0.7 is an address, not a site' });
    expect(siteToAdd('https://intranet')).toEqual({ refusal: 'intranet is an address, not a site' });
    expect(siteToAdd('https://github.io')).toEqual({ refusal: sharedDomainError('github.io') });
    expect(siteToAdd('https://pay.evil.example', 'https://www.onlinebanking.natwest.com/'))
      .toEqual({ refusal: 'the field is in a frame from pay.evil.example, another site than its page (www.onlinebanking.natwest.com)' });
    expect(siteToAdd('not a url')).toHaveProperty('refusal');
  });

  it('matches no page when a login has none (NO_SITE)', () => {
    expect(siteMatches('onlinebanking.natwest.com', NO_SITE)).toBe(false);
    expect(siteMatches('no-site.invalid.evil.example', NO_SITE)).toBe(false);
  });

  it('is said against the login\'s sites: the same registrable domain, or another, which is flagged', () => {
    expect(sharedRegistrableDomain('onlinebanking.natwest.com', ['digidocs.natwest.com'])).toBe('natwest.com');
    expect(sharedRegistrableDomain('secure.rbs.co.uk', ['digidocs.natwest.com', 'app:com.natwest'])).toBeUndefined();
    expect(siteRequestLine('onlinebanking.natwest.com', ['digidocs.natwest.com'])).toBe('Same domain (natwest.com) as its sites: digidocs.natwest.com');
    expect(siteRequestLine('secure.rbs.co.uk', ['digidocs.natwest.com'])).toBe('⚠ Another domain than its sites: digidocs.natwest.com');
    expect(siteRequestLine('a.example.com', ['b.example.com', 'c.example.com', 'd.example.com', 'e.example.com', 'f.example.com']))
      .toBe('Same domain (example.com) as its sites: b.example.com, c.example.com, d.example.com +2');
    expect(siteRequestLine('a.example.com', [])).toBe('⚠ It has no sites yet');
  });

  it('is asked by the login\'s name, never its id; a notification that cannot show the name names it by its first site', () => {
    const item = { type: 'login', label: 'finances/banks/NATWEST 9352', domains: ['digidocs.natwest.com'] } as const;
    expect(siteAskText(item, 'onlinebanking.natwest.com')).toBe('Let agents use “NATWEST 9352” on onlinebanking.natwest.com?');
    expect(siteAskText({ type: 'login', label: 'vi_msrxyzfw9e669c7be1' }, 'x.example.com')).not.toMatch(/vi_/);
    // Site first (a notification shows one line); NATWEST 9352 may not be shown: the login by its domain; another domain flagged.
    const alert = siteAskAlertText(item, 'onlinebanking.natwest.com', false)!;
    expect(alert).toBe('Add onlinebanking.natwest.com to the natwest.com login?');
    expect(verbatimLine(alert, 80)).toBe(alert);
    const risky = siteAskAlertText(item, 'secure.rbs.co.uk', false)!;
    expect(risky).toBe('⚠ Add secure.rbs.co.uk to the natwest.com login?');
    expect(verbatimLine(risky, 80)).toBe(risky);
    const wise = { type: 'login', label: 'money/wise.com/ada', domains: ['wise.com'] } as const;
    expect(siteAskAlertText(wise, 'secure.wise.com', true)).toBe('Add secure.wise.com to “wise.com”?');
    expect(siteAskAlertText(wise, 'wise-pay.com', true)).toBe('⚠ Add wise-pay.com to “wise.com”?');
    expect(siteAskAlertText({ type: 'login', label: 'NATWEST 9352' }, 'a.example.com', false)).toBeUndefined();
  });
});
