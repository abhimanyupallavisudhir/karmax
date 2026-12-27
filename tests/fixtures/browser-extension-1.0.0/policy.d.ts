// The Chrome Web Store's tavya extension 1.0.0 (karmax 4f4fcdf2), kept so tests decide as that browser does.
export function siteAccess(sites: unknown, policy: unknown, url: string, options?: { consoleHosts?: string[]; siteOf?: (host: string) => string }):
  { access: 'allowed' | 'blocked' | 'ask'; site: string; category?: string; label?: string; rule?: string; why?: string };
