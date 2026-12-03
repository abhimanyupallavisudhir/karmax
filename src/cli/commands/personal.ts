/**
 * `tavya personal`: your own logins and keys, usable in every organization you
 * belong to, and the Avatār deciding for them (wiki features/personal-items).
 * The same routes as Profile → Personal.
 */
import type { Api } from '../api.js';
import { CliError, EXIT, readStdin, table, type Output } from '../util.js';

interface PersonalItem { id: string; type: string; label: string; domains?: string[]; username?: string; fields: string[];
  sharing: { visibility: string; ownTasks: string; decides: string; people?: Record<string, string> }; peopleNames?: Record<string, string> }

const SECRET_FIELD: Record<string, string> = { login: 'password', 'api-key': 'secret', 'ssh-key': 'privateKey', env: 'env', note: 'note' };
const VISIBLE: Record<string, string> = { org: 'organization', organization: 'organization', private: 'private', mine: 'private' };

export const PERSONAL_HELP = `  personal [list]                        Your own logins and keys (every organization you belong to)
  personal add <name> [--type login|api-key|ssh-key|env|note] [--site <domain>]… [--user <name>]
               [--value <secret>|--file <path>|stdin]   Add one (visible to your organizations unless --private)
  personal share <id> [--visible org|private] [--own allow|ask] [--decides me|avatar] [--unshare <user id>]
  personal show <id>                     Print its secret (you yourself, not an agent acting for you)
  personal rm <id>                       Delete it; tasks using it lose it at once
  personal avatar [<organization> <avatar task id>|none]   The Avatār deciding for your items there
  personal managers [list]               Your linked password managers (1Password, Bitwarden)
  personal managers link 1password [--name <label>] < token      A service account token, on stdin
  personal managers link bitwarden --bitwarden-org <id> [--region us|eu] [--name <label>] < token
                                         A Secrets Manager machine account access token, on stdin
  personal managers browse <manager id> [query]   Its items: titles, sites, vaults (never a value)
  personal managers add <manager id> <ref> [--type …] [--name <label>] [--private]
                                         Reference one (op://vault/item[/field], or a Bitwarden secret id):
                                         fetched from the manager at each use, never copied
  personal managers rm <manager id>      Unlink it; the items referencing it go too
`;

export async function personal(api: Api, args: string[], out: Output, flags: Record<string, any>): Promise<void> {
  const [action = 'list', ...rest] = args;
  if (action === 'list' || action === 'ls') {
    const items = await api.get<PersonalItem[]>('/api/user/vault/items');
    return out.result(items, items.length ? table([['ID', 'NAME', 'TYPE', 'SITES', 'VISIBLE', 'MY TASKS', 'DECIDES', 'ALWAYS FOR'],
      ...items.map((item) => [item.id, item.label, item.type, (item.domains ?? []).join(',') || '—', item.sharing.visibility === 'private' ? 'only mine' : 'organizations',
        item.sharing.ownTasks, item.sharing.decides === 'avatar' ? 'my Avatār' : 'me',
        Object.keys(item.sharing.people ?? {}).map((id) => item.peopleNames?.[id] ?? id).join(', ') || '—'])]) : 'No personal items yet.');
  }
  if (action === 'add') {
    const label = rest.join(' ').trim();
    if (!label) throw new CliError('usage: tavya personal add <name> [--type …] [--site …] [--value …]', EXIT.usage);
    const type = String(flags.type ?? 'login');
    const field = SECRET_FIELD[type];
    if (!field) throw new CliError(`--type is one of ${Object.keys(SECRET_FIELD).join(', ')}`, EXIT.usage);
    const secret = flags.value ?? (flags.file ? (await import('node:fs')).readFileSync(String(flags.file), 'utf8') : process.stdin.isTTY ? undefined : await readStdin());
    const created = await api.post<PersonalItem>('/api/user/vault/items', { type, label,
      ...(flags.site?.length ? { domains: flags.site } : {}), ...(flags.user ? { username: String(flags.user) } : {}),
      ...(flags.private ? { sharing: { visibility: 'private' } } : {}),
      ...(secret ? { secrets: { [field]: String(secret).replace(/\n$/, '') } } : {}) });
    return out.result(created, `Added ${created.label} (${created.id}).`);
  }
  const [id] = rest;
  if (action === 'share') {
    if (!id) throw new CliError('usage: tavya personal share <id> [--visible org|private] [--own allow|ask] [--decides me|avatar] [--unshare <user id>]', EXIT.usage);
    const sharing: Record<string, unknown> = {};
    if (flags.visible) { sharing.visibility = VISIBLE[String(flags.visible)]; if (!sharing.visibility) throw new CliError('--visible is org or private', EXIT.usage); }
    if (flags.own) sharing.ownTasks = String(flags.own);
    if (flags.decides) sharing.decides = String(flags.decides);
    if (flags.unshare) {
      const item = (await api.get<PersonalItem[]>('/api/user/vault/items')).find((candidate) => candidate.id === id);
      if (!item) throw new CliError(`no personal item ${id}`, EXIT.usage);
      const people = { ...item.sharing.people };
      delete people[String(flags.unshare)];
      sharing.people = people;
    }
    const saved = await api.post<PersonalItem>('/api/user/vault/items', { id, sharing });
    return out.result(saved, `${saved.label}: ${saved.sharing.visibility === 'private' ? 'only your tasks' : 'visible to your organizations'}, your tasks ${saved.sharing.ownTasks}, ${saved.sharing.decides === 'avatar' ? 'your Avatār decides' : 'you decide'}.`);
  }
  if (action === 'show' || action === 'reveal') {
    if (!id) throw new CliError('usage: tavya personal show <id>', EXIT.usage);
    const { value } = await api.post<{ value: string }>(`/api/user/vault/items/${encodeURIComponent(id)}/reveal`, {});
    return out.result({ id, value }, value);
  }
  if (action === 'rm' || action === 'delete') {
    if (!id) throw new CliError('usage: tavya personal rm <id>', EXIT.usage);
    await api.request('DELETE', `/api/user/vault/items/${encodeURIComponent(id)}`);
    return out.result({ deleted: id }, `Deleted ${id}.`);
  }
  if (action === 'avatar' || action === 'avatars') {
    const [organizationId, avatarId] = rest;
    if (organizationId) {
      if (!avatarId) throw new CliError('usage: tavya personal avatar <organization id> <avatar task id>|none', EXIT.usage);
      await api.request('PUT', '/api/user/personal-avatars', { organizationId, avatarId: avatarId === 'none' ? null : avatarId });
    }
    const { organizations } = await api.get<{ organizations: Array<{ organizationId: string; name: string; avatarId: string | null;
      candidates: Array<{ id: string; name: string }> }> }>('/api/user/personal-avatars');
    return out.result(organizations, table([['ORGANIZATION', 'DECIDES FOR YOU', 'YOUR AVATĀRS'],
      ...organizations.map((org) => [`${org.name} (${org.organizationId})`, org.candidates.find((c) => c.id === org.avatarId)?.name ?? 'you',
        org.candidates.map((c) => `${c.name} (${c.id})`).join(', ') || '—'])]));
  }
  if (action === 'managers' || action === 'manager') return managers(api, rest, out, flags);
  throw new CliError(`unknown personal command "${action}" (list, add, share, show, rm, avatar, managers)`, EXIT.usage);
}

interface ManagerLink { id: string; kind: string; label: string; createdAt: number; bitwarden?: { organizationId: string; region: string } }
interface RemoteItem { ref: string; title: string; type: string; vault?: string; websites?: string[] }

/** `tavya personal managers …`: the same routes as Profile → Personal → Password managers. */
async function managers(api: Api, args: string[], out: Output, flags: Record<string, any>): Promise<void> {
  const [action = 'list', ...rest] = args;
  if (action === 'list' || action === 'ls') {
    const links = await api.get<ManagerLink[]>('/api/user/password-managers');
    return out.result(links, links.length ? table([['ID', 'NAME', 'KIND', 'LINKED'],
      ...links.map((link) => [link.id, link.label, link.kind, new Date(link.createdAt).toISOString().slice(0, 10)])]) : 'No password managers linked.');
  }
  if (action === 'link') {
    const [kind] = rest;
    if (kind !== '1password' && kind !== 'bitwarden') throw new CliError('usage: tavya personal managers link 1password|bitwarden [--bitwarden-org <id>] < token', EXIT.usage);
    // The token comes on stdin, never as an argument (shell history, ps).
    if (process.stdin.isTTY) throw new CliError(`pipe the ${kind === '1password' ? 'service account token' : 'machine account access token'} on stdin, e.g. tavya personal managers link ${kind} < token.txt`, EXIT.usage);
    const token = (await readStdin()).trim();
    const link = await api.post<ManagerLink>('/api/user/password-managers', { kind, token, ...(flags.name ? { label: String(flags.name) } : {}),
      ...(kind === 'bitwarden' ? { bitwarden: { organizationId: flags['bitwarden-org'], ...(flags.region ? { region: String(flags.region) } : {}) } } : {}) });
    return out.result(link, `Linked ${link.label} (${link.id}).`);
  }
  const [id, ...more] = rest;
  if (!id) throw new CliError(`usage: tavya personal managers ${action} <manager id> …`, EXIT.usage);
  if (action === 'browse' || action === 'items') {
    const query = more.join(' ').trim();
    const items = await api.get<RemoteItem[]>(`/api/user/password-managers/${encodeURIComponent(id)}/items${query ? `?query=${encodeURIComponent(query)}` : ''}`);
    return out.result(items, items.length ? table([['REF', 'TITLE', 'TYPE', 'VAULT', 'SITES'],
      ...items.map((item) => [item.ref, item.title, item.type, item.vault ?? '—', (item.websites ?? []).join(',') || '—'])]) : 'Nothing matches.');
  }
  if (action === 'add') {
    const [ref] = more;
    if (!ref) throw new CliError('usage: tavya personal managers add <manager id> <ref> [--type …] [--name <label>] [--private]', EXIT.usage);
    const created = await api.post<PersonalItem>('/api/user/vault/items', { reference: { managerId: id, ref },
      ...(flags.type ? { type: String(flags.type) } : {}), ...(flags.name ? { label: String(flags.name) } : {}),
      ...(flags.private ? { sharing: { visibility: 'private' } } : {}) });
    return out.result(created, `Added ${created.label} (${created.id}), read live from the password manager.`);
  }
  if (action === 'rm' || action === 'unlink' || action === 'delete') {
    const result = await api.request<{ removedItems: number }>('DELETE', `/api/user/password-managers/${encodeURIComponent(id)}`);
    return out.result(result, `Unlinked ${id}${result?.removedItems ? `; removed ${result.removedItems} item${result.removedItems === 1 ? '' : 's'} referencing it` : ''}.`);
  }
  throw new CliError(`unknown command "personal managers ${action}" (list, link, browse, add, rm)`, EXIT.usage);
}
