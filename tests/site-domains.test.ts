// Which pages a saved login may be typed into (src/domain/site-domains.ts, #1798): never on a domain many people's
// sites share, never across a shared suffix under the one registrable domain it names.
import { describe, expect, it } from 'vitest';
import { isSharedDomain, sharedDomainError, sharedSiteRefusal, siteHost, siteMatches } from '../src/domain/site-domains.js';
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
