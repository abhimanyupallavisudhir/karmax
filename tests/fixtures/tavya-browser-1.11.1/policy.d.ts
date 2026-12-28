// tavya's browser on a computer in CLI 1.11.1 (npm @tavya/cli, built from karmax b9390b07), kept so tests decide as that browser does.
export function siteAccess(sites: unknown, policy: unknown, url: string, options?: { consoleHosts?: string[]; siteOf?: (host: string) => string }):
  { access: 'allowed' | 'blocked' | 'ask'; site: string; category?: string; label?: string; rule?: string; why?: string };
