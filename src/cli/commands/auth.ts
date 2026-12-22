import { spawn } from 'node:child_process';
import os from 'node:os';
import process from 'node:process';
import { Api, CLI_CLIENT_ID, HttpError, retryAfterSeconds, selectorFor, statusWords, tokenCredential } from '../api.js';
import { accountName, Credentials, matchAccounts, type Account, type StoredCredential } from '../config.js';
import { completionHint } from '../completion-install.js';
import { followLogin, followLogout, revokeCredential } from '../service-accounts.js';
import { CliError, EXIT, choose, confirm, interactive, table, type Output } from '../util.js';

interface DeviceCode { device_code: string; user_code: string; verification_uri: string; verification_uri_complete?: string;
  expires_in: number; interval?: number }

/**
 * Sign in with the device flow (RFC 8628): works over SSH and without a browser
 * here. Each sign-in ADDS an account (wiki features/cli-multi-account): the
 * browser that confirms decides which, and its page says who it is and offers
 * another account. The account becomes active. `account` re-signs-in an account
 * this computer knows (its sign-in ended): the server refuses another one.
 */
export async function login(server: string, out: Output, options: { name?: string; browser: boolean; account?: string;
  credentials?: Credentials }): Promise<Account> {
  const credentials = options.credentials ?? new Credentials();
  const known = credentials.accounts(server);
  // `--account nisada` for an account this computer never held (`tavya relay --account nisada` from any state): the browser
  // is asked for that account by name, and an approval as any other is refused here too (nothing saved for it).
  const named = options.account ? matchAccounts(known, options.account) : [];
  const wanted = named.length || !options.account ? (options.account ? pickAccount(known, options.account, server, { signedOutToo: true }) : undefined) : undefined;
  const expect = options.account && !wanted ? options.account : undefined;
  const name = options.name ?? `tavya CLI on ${os.hostname()}`;
  const form = (fields: Record<string, string>) => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(fields) });
  let response: Response;
  try { response = await fetch(new URL('/oauth/device', server), form({ client_id: CLI_CLIENT_ID, name, ...(wanted ? { login_hint: wanted.id } : {}),
    ...(expect ? { account_hint: expect } : {}) })); }
  catch (error) { throw new CliError(`cannot reach ${server}: ${(error as Error & { cause?: Error }).cause?.message ?? (error as Error).message}`); }
  if (response.status === 429 || response.status >= 500) throw new CliError(`cannot sign in yet: ${statusWords(response.status, response.headers)}`);
  if (!response.ok) throw new CliError(`${server} does not offer CLI sign-in; is it a tavya server?`);
  const device = await response.json() as DeviceCode;
  const link = device.verification_uri_complete ?? device.verification_uri;
  const signedIn = known.filter((account) => !account.signedOut);
  const wantedName = wanted ? accountName(wanted, known) : '';
  const as = wanted ? `\nConfirm in a browser signed in to tavya as ${wantedName}${wanted.email && !wantedName.includes(wanted.email) ? ` (${wanted.email})` : ''}.`
    : expect ? `\nConfirm in a browser signed in to tavya as ${expect} (the page’s “Use another account” switches).`
    : signedIn.length ? `\nTo add another account, confirm in a browser signed in as it (the page’s “Use another account” switches).`
      + `\nSigned in here: ${signedIn.map((account) => accountName(account, known)).join(', ')}.` : '';
  process.stderr.write(`\nOpen ${link}\nand confirm the code ${device.user_code}${as}\n\n`);
  if (options.browser && interactive()) openBrowser(link);
  let interval = Math.max(1, device.interval ?? 5) * 1000;
  const deadline = Date.now() + device.expires_in * 1000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, interval));
    const polled = await fetch(new URL('/oauth/token', server), form({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: device.device_code, client_id: CLI_CLIENT_ID }));
    const body = await polled.json().catch(() => ({})) as Record<string, unknown>;
    if (polled.ok && typeof body.access_token === 'string') return added(server, out, credentials, tokenCredential(body, CLI_CLIENT_ID), wanted, expect);
    // The network's limit, not an answer about this code: wait as it says.
    if (polled.status === 429 && body.error !== 'slow_down') { await new Promise((resolve) => setTimeout(resolve, (retryAfterSeconds(polled.headers) ?? 5) * 1000)); continue; }
    if (body.error === 'authorization_pending') continue;
    if (body.error === 'slow_down') { interval += 5000; continue; }
    if (body.error === 'access_denied') throw new CliError('sign-in was denied', EXIT.auth);
    if (body.error === 'expired_token') break;
    throw new CliError(`sign-in failed: ${String(body.error_description ?? body.error ?? statusWords(polled.status, polled.headers))}`, EXIT.auth);
  }
  throw new CliError('the code expired before it was confirmed; run `tavya login` again', EXIT.auth);
}

/** A confirmed sign-in: who it is, stored as that account (a new one, or the same one renewed in place), made active. */
async function added(server: string, out: Output, credentials: Credentials, credential: StoredCredential, wanted?: Account, expect?: string): Promise<Account> {
  const user = await me(new Api(server, credentials, credential.accessToken)).catch(() => undefined);
  if (!user?.id) {
    await revokeCredential(server, credential);
    throw new CliError(`${server} did not say who signed in; nothing was saved`, EXIT.failed);
  }
  if (wanted && user.id !== wanted.id) {
    // An older server ignores the hint: the CLI checks too.
    await revokeCredential(server, credential);
    throw new CliError(`that was ${user.name ?? user.email ?? user.id}, not ${accountName(wanted, credentials.accounts(server))}; `
      + 'confirm in a browser signed in as the account you mean (“Use another account” on the page)', EXIT.auth);
  }
  if (expect && matchAccounts([{ id: user.id, ...(user.name ? { name: user.name } : {}), ...(user.email ? { email: user.email } : {}) }], expect).length !== 1) {
    // Never relay (or act) as an account the command did not name: an older server ignores the hint, so the CLI checks too.
    await revokeCredential(server, credential);
    throw new CliError(`that was ${user.name ?? user.email ?? user.id}, not “${expect}”; nothing was saved. Confirm in a browser signed in as ${expect} `
      + '(“Use another account” on the page)', EXIT.auth);
  }
  const before = credentials.accounts(server);
  const previous = before.find((account) => account.id === user.id);
  const replaced = previous ? credentials.get(server, user.id) : undefined;
  const wasActive = credentials.active(server);
  await credentials.save(server, { id: user.id, ...(user.name ? { name: user.name } : {}), ...(user.email ? { email: user.email } : {}) }, credential, { activate: true });
  await credentials.setDefault(server);
  // The same account again: its older sign-in here ends (one per account on this computer).
  if (replaced?.refreshToken && replaced.refreshToken !== credential.refreshToken) await revokeCredential(server, replaced);
  const account = credentials.account(server, user.id)!;
  const all = credentials.accounts(server);
  const name = accountName(account, all);
  const lines: string[] = [];
  if (previous && !previous.signedOut && !wanted)
    lines.push(`That was ${name} again (already signed in here; its sign-in is renewed). To add another account, confirm in a browser signed in as it.`);
  else lines.push(`Signed in to ${server} as ${name}${previous?.signedOut ? ' again' : ''}.`);
  const others = all.filter((other) => other.id !== account.id && !other.signedOut);
  if (others.length && !previous) lines.push(`${others.length + 1} accounts here; this one is active${wasActive && wasActive.id !== account.id
    ? ` (\`tavya use ${selectorFor(wasActive, all)}\` switches back)` : ''}.`);
  const service = await followLogin(server, account, credential.accessToken).catch(() => undefined);
  if (service) lines.push(service);
  // Once, on a terminal, when the shell in use has no completion yet.
  const hint = interactive() && !out.json && !out.quiet ? completionHint() : undefined;
  if (hint) lines.push(hint);
  out.result({ server, user: { id: account.id, name: account.name ?? null, email: account.email ?? null }, accounts: all.length }, lines.join('\n'));
  return account;
}

/**
 * The account a selector names on a server (id, email, name; without case or
 * accents). None or several: refused, naming the choices.
 */
export function pickAccount(accounts: Account[], selector: string, server: string, options: { signedOutToo?: boolean } = {}): Account {
  const pool = options.signedOutToo ? accounts : accounts.filter((account) => !account.signedOut);
  const found = matchAccounts(pool, selector);
  if (found.length === 1) return found[0]!;
  if (!found.length) throw new CliError(`no account “${selector}” on ${server}${pool.length ? `; here: ${pool.map((a) => accountName(a, accounts)).join(', ')}`
    : ''} (\`tavya login\` adds one)`, EXIT.notFound);
  throw new CliError(`“${selector}” names ${found.length} accounts on ${server}: ${found.map((a) => `${accountName(a, accounts)} [${a.id}]`).join(', ')}; `
    + 'use its id', EXIT.usage);
}

/** `tavya logout [<account>] [--all]`: forget an account here, revoking its sign-in (and the relay service's for it). */
export async function logout(server: string, out: Output, options: { account?: string; all?: boolean } = {}, credentials = new Credentials()) {
  const accounts = credentials.accounts(server);
  if (!accounts.length) return out.result({ server, signedIn: false }, `Not signed in to ${server}.`);
  let targets: Account[];
  if (options.all) targets = accounts;
  else if (options.account) targets = [pickAccount(accounts, options.account, server, { signedOutToo: true })];
  else {
    const signedIn = accounts.filter((account) => !account.signedOut);
    const active = credentials.active(server);
    if (signedIn.length > 1 && interactive()) {
      const index = await choose(`Sign out which account of ${server}?`, signedIn.map((a) => `${accountName(a, accounts)}${a.active ? ' (active)' : ''}`));
      if (index === undefined) return out.result({ server, signedOut: [] }, 'Nothing changed.');
      targets = [signedIn[index]!];
    } else targets = active ? [active] : signedIn.length === 1 ? signedIn : [];
    if (!targets.length) throw new CliError(`say which account: ${accounts.map((a) => `\`tavya logout ${selectorFor(a, accounts)}\``).join(', ')}, or --all`, EXIT.usage);
  }
  const names: string[] = [];
  for (const account of targets) {
    const credential = credentials.get(server, account.id);
    if (credential) await revokeCredential(server, credential);
    await credentials.remove(server, account.id);
    const service = await followLogout(server, account.id).catch(() => false);
    names.push(`${accountName(account, accounts)}${service ? ' (and the relay service’s sign-in for it)' : ''}`);
  }
  const active = credentials.active(server);
  const left = credentials.accounts(server).filter((account) => !account.signedOut);
  const next = active ? ` Active: ${accountName(active, left)}.`
    : left.length ? ` No account is active; choose one: ${left.map((a) => `\`tavya use ${selectorFor(a, left)}\``).join(', ')}.` : '';
  out.result({ server, signedOut: targets.map((a) => a.id), active: active?.id ?? null },
    `Signed out ${names.join(', ')} of ${server}.${next}`);
}

/** `tavya use <account>`: make it the active account (of its server, and that server the default). */
export async function use(server: string, selector: string | undefined, out: Output, credentials = new Credentials()) {
  if (!selector) throw new CliError('usage: tavya use <account> (`tavya accounts` lists them)', EXIT.usage);
  // An account of another server, if it names one there and none here.
  let where = server;
  let accounts = credentials.accounts(where);
  if (!matchAccounts(accounts, selector).length) {
    const elsewhere = credentials.servers().filter((s) => s !== server && matchAccounts(credentials.accounts(s), selector).length);
    if (elsewhere.length === 1) { where = elsewhere[0]!; accounts = credentials.accounts(where); }
  }
  const account = pickAccount(accounts, selector, where, { signedOutToo: true });
  if (account.signedOut) throw new CliError(`${accountName(account, accounts)}’s sign-in ended; \`tavya login --account ${selectorFor(account, accounts)}\` signs it in again`, EXIT.auth);
  await credentials.setActive(where, account.id);
  out.result({ server: where, active: account.id }, `Using ${accountName(account, accounts)} on ${where}.`);
}

interface RelayState { online: boolean; label?: string }

/** `tavya accounts`: every account here, by server, the active one marked, and whether its relay is online. */
export async function accounts(out: Output, options: { names?: boolean; server?: string } = {}, credentials = new Credentials()) {
  const all = credentials.accounts(options.server);
  // The words that name each account, nothing from the network (what 1.5.0's completion scripts ran).
  if (options.names) {
    process.stdout.write(all.map((account) => selectorFor(account, credentials.accounts(account.server))).join('\n') + (all.length ? '\n' : ''));
    return;
  }
  if (!all.length) return out.result([], 'No accounts; `tavya login` adds one.');
  const relays = await Promise.all(all.map(async (account): Promise<RelayState | undefined> => {
    if (account.signedOut) return undefined;
    const api = new Api(account.server, credentials, '', account.id, { pinned: true });
    return Promise.race([api.get<{ relay: RelayState }>('/api/user/relay').then((value) => value.relay),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 3000).unref())]).catch(() => undefined);
  }));
  const rows: string[][] = [];
  const json: unknown[] = [];
  for (const server of new Set(all.map((account) => account.server))) {
    const here = all.filter((account) => account.server === server);
    rows.push([server, '', '', '']);
    for (const account of here) {
      const relay = relays[all.indexOf(account)];
      const state = account.signedOut ? `signed out ${new Date(account.signedOut.at).toLocaleDateString()}: ${account.signedOut.reason.replace(/[.;]+$/, '')}`
        + ` — \`tavya login --account ${selectorFor(account, here)}\``
        : relay === undefined ? 'relay: ?' : relay.online ? `relay: online${relay.label ? ` (${relay.label})` : ''}` : 'relay: offline';
      rows.push([`${account.active ? '*' : ' '} ${accountName(account, here)}`, account.email ?? '', account.id, state]);
      json.push({ server, id: account.id, name: account.name ?? null, email: account.email ?? null, active: account.active,
        ...(account.signedOut ? { signedOut: account.signedOut } : {}), relay: relay ?? null });
    }
  }
  out.result(json, table(rows));
}

/**
 * `tavya logout --everywhere`: end every session and sign-in of yours, on
 * every device, and stop every task acting for you (wiki
 * features/sign-out-everywhere). Says what stops and asks first, unless --yes.
 */
export async function logoutEverywhere(api: Api, out: Output, options: { yes: boolean }) {
  const preview = await api.get<{ sessions: number; apps: number; total: number;
    stopping: Array<{ num?: number; title: string; kind: string; inside?: number }> }>('/api/user/sign-out-everywhere');
  const lines = preview.stopping.slice(0, 20).map((item) => `  ${item.num ? `#${item.num} ` : ''}${item.title}${item.kind === 'task' ? '' : ` (${item.kind})`}${item.inside ? ` +${item.inside}` : ''}`);
  process.stderr.write(`Ends ${preview.sessions} session${preview.sessions === 1 ? '' : 's'} and ${preview.apps} app sign-in${preview.apps === 1 ? '' : 's'} (this one too)`
    + ` and stops ${preview.total} task${preview.total === 1 ? '' : 's'} acting for you${lines.length ? ':' : '.'}\n${lines.join('\n')}${lines.length ? '\n' : ''}`
    + `${preview.stopping.length > 20 ? `  … and ${preview.stopping.length - 20} more\n` : ''}`);
  if (!options.yes) {
    if (!interactive()) throw new CliError('pass --yes to sign out everywhere without a terminal', EXIT.usage);
    if (!(await confirm('Sign out everywhere?'))) return out.result({ signedOut: false }, 'Nothing changed.');
  }
  const account = api.account;
  const result = await api.post<{ stopped: string[] }>('/api/user/sign-out-everywhere', {});
  // Every sign-in of this account ended on the server, the relay service's too: forget them here.
  if (account) {
    await api.store.remove(api.server, account.id);
    await followLogout(api.server, account.id).catch(() => false);
  }
  out.result(result, `Signed out everywhere. ${result.stopped.length} task${result.stopped.length === 1 ? '' : 's'} stopped; sign in again and authorize again what you want to keep.`);
}

export interface Me { id?: string; name?: string; email?: string }

export async function me(api: Api): Promise<Me | undefined> {
  try { const value = await api.get<Record<string, any>>('/api/user/me'); return { id: value.id, name: value.name, email: value.email }; }
  catch (error) {
    if (!(error instanceof HttpError) || error.status !== 404) throw error;
    const session = await api.get<Record<string, any>>('/api/session');
    return session.user && typeof session.user === 'object' ? { id: session.user.id, name: session.user.name, email: session.user.email } : undefined;
  }
}

export async function whoami(api: Api, out: Output) {
  const user = await me(api);
  const all = api.store.accounts(api.server);
  const signedIn = all.filter((account) => !account.signedOut);
  const stored = user?.id && api.account?.id === user.id ? all.find((account) => account.id === user.id) : undefined;
  // A name or email changed on the server is what `accounts` shows from now on.
  if (stored && user && ((user.name && user.name !== stored.name) || (user.email && user.email !== stored.email)))
    await api.store.updateUser(api.server, { id: stored.id, ...(user.name ? { name: user.name } : {}), ...(user.email ? { email: user.email } : {}) });
  const name = stored ? accountName({ ...stored, ...user, id: stored.id }, all) : user?.name ?? user?.email ?? user?.id ?? 'an agent or token';
  const more = stored && signedIn.length > 1 ? ` · ${stored.active ? 'active; ' : ''}${signedIn.length} accounts here (\`tavya accounts\`)` : '';
  out.result({ server: api.server, user, accounts: signedIn.length, ...(stored ? { active: stored.active } : {}) }, `${name} on ${api.server}${more}`);
}

export async function token(api: Api, args: string[], out: Output, flags: { name?: string; level?: string; project?: string[];
  organization?: string; expires?: string }) {
  const [action = 'list', id] = args;
  if (action === 'create') {
    const days = flags.expires?.trim().toLowerCase() === 'never' ? null : Number(flags.expires ?? 30);
    if (days !== null && (!Number.isInteger(days) || days < 1)) throw new CliError('--expires is a number of days, or never', EXIT.usage);
    const created = await api.post<{ id: string; token: string; expiresAt: number | null }>('/api/user/tokens', {
      name: flags.name ?? `token ${new Date().toISOString().slice(0, 10)}`, ...(flags.level ? { level: flags.level } : {}),
      ...(flags.project?.length ? { projectIds: flags.project } : {}), ...(flags.organization ? { organizationId: flags.organization } : {}),
      expiresInDays: days });
    return out.result(created, created.token);
  }
  if (action === 'list' || action === 'ls') {
    const { grants } = await api.get<{ grants: Array<{ id: string; name: string; kind: string; scope: string; createdAt: number;
      lastUsedAt?: number | null; expiresAt?: number | null; current?: boolean }> }>('/api/user/app-grants');
    const date = (value?: number | null) => value ? new Date(value).toISOString().slice(0, 10) : '—';
    const expires = (grant: { kind: string; expiresAt?: number | null }) => grant.kind === 'token' && grant.expiresAt === null ? 'never' : date(grant.expiresAt);
    return out.result(grants, table([['ID', 'NAME', 'KIND', 'SCOPE', 'LAST USED', 'EXPIRES'],
      ...grants.map((grant) => [grant.id, `${grant.name}${grant.current ? ' (this one)' : ''}`, grant.kind, grant.scope, date(grant.lastUsedAt), expires(grant)])]));
  }
  if (action === 'revoke' || action === 'rm') {
    if (!id) throw new CliError('usage: tavya token revoke <id>', EXIT.usage);
    await api.request('DELETE', `/api/user/app-grants/${encodeURIComponent(id)}`);
    return out.result({ revoked: id }, `Revoked ${id}.`);
  }
  throw new CliError(`unknown token command "${action}" (create, list, revoke)`, EXIT.usage);
}

function openBrowser(url: string): void {
  const [command, args] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  try { spawn(command as string, args as string[], { stdio: 'ignore', detached: true }).on('error', () => undefined).unref(); } catch { /* print only */ }
}
