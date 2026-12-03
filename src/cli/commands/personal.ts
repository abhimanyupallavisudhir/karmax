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
  personal apps [list]                   Your own app accounts, in each organization where you connected them
  personal apps share <id> [--visible org|private] [--own allow|ask] [--decides me|avatar] [--unshare <user id>]
`;

interface PersonalApp { id: string; label: string; toolkit: string; mcp?: { url: string }; status: string; organizationId: string; organizationName: string;
  sharing: PersonalItem['sharing']; peopleNames?: Record<string, string> }

/** The sharing flags of `share`, as a partial sharing; `--unshare` drops one person from `people`. */
function sharingFlags(flags: Record<string, any>, people?: Record<string, string>): Record<string, unknown> {
  const sharing: Record<string, unknown> = {};
  if (flags.visible) { sharing.visibility = VISIBLE[String(flags.visible)]; if (!sharing.visibility) throw new CliError('--visible is org or private', EXIT.usage); }
  if (flags.own) sharing.ownTasks = String(flags.own);
  if (flags.decides) sharing.decides = String(flags.decides);
  if (flags.unshare) {
    const kept = { ...people };
    delete kept[String(flags.unshare)];
    sharing.people = kept;
  }
  return sharing;
}
const sharingText = (sharing: PersonalItem['sharing']) => `${sharing.visibility === 'private' ? 'only your tasks' : 'visible to your organizations'}, your tasks ${sharing.ownTasks}, ${sharing.decides === 'avatar' ? 'your Avatār decides' : 'you decide'}`;

/** `tavya personal apps`: your own app accounts (wiki features/personal-items § App connections). */
async function personalApps(api: Api, args: string[], out: Output, flags: Record<string, any>): Promise<void> {
  const [action = 'list', id] = args;
  if (action === 'list' || action === 'ls') {
    const apps = await api.get<PersonalApp[]>('/api/user/connections');
    return out.result(apps, apps.length ? table([['ID', 'APP', 'ORGANIZATION', 'VISIBLE', 'MY TASKS', 'DECIDES', 'ALWAYS FOR'],
      ...apps.map((app) => [app.id, app.label, app.organizationName, app.sharing.visibility === 'private' ? 'only mine' : 'organization',
        app.sharing.ownTasks, app.sharing.decides === 'avatar' ? 'my Avatār' : 'me',
        Object.keys(app.sharing.people ?? {}).map((person) => app.peopleNames?.[person] ?? person).join(', ') || '—'])])
      : 'No app accounts of yours yet: connect one in Settings → Connected apps.');
  }
  if (action === 'share') {
    if (!id) throw new CliError('usage: tavya personal apps share <id> [--visible org|private] [--own allow|ask] [--decides me|avatar] [--unshare <user id>]', EXIT.usage);
    const prior = flags.unshare ? (await api.get<PersonalApp[]>('/api/user/connections')).find((app) => app.id === id) : undefined;
    if (flags.unshare && !prior) throw new CliError(`no app account ${id} of yours`, EXIT.usage);
    const saved = await api.request<PersonalApp>('PATCH', `/api/user/connections/${encodeURIComponent(id)}`, { sharing: sharingFlags(flags, prior?.sharing.people) });
    return out.result(saved, `${saved.label} (${saved.organizationName}): ${sharingText(saved.sharing)}.`);
  }
  throw new CliError(`unknown personal apps command "${action}" (list, share)`, EXIT.usage);
}

export async function personal(api: Api, args: string[], out: Output, flags: Record<string, any>): Promise<void> {
  const [action = 'list', ...rest] = args;
  if (action === 'apps' || action === 'app') return personalApps(api, rest, out, flags);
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
    const item = flags.unshare ? (await api.get<PersonalItem[]>('/api/user/vault/items')).find((candidate) => candidate.id === id) : undefined;
    if (flags.unshare && !item) throw new CliError(`no personal item ${id}`, EXIT.usage);
    const saved = await api.post<PersonalItem>('/api/user/vault/items', { id, sharing: sharingFlags(flags, item?.sharing.people) });
    return out.result(saved, `${saved.label}: ${sharingText(saved.sharing)}.`);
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
  throw new CliError(`unknown personal command "${action}" (list, add, share, show, rm, avatar, apps)`, EXIT.usage);
}
