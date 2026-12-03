/**
 * `tavya personal`: your own logins, keys and payment cards, usable in every
 * organization you belong to, and the Avatār deciding for them (wiki features/personal-items).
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
  personal cards [list]                  Your own payment cards (every organization you belong to)
  personal cards add <name> --limit <amount> [--currency usd] [--private]
               card details on stdin: "<number> <cvc> <MM/YYYY>"   Register one you hold; its limit is your budget for it
  personal cards share <id> [--visible org|private] [--own allow|ask] [--decides me|avatar] [--unshare <user id>]
  personal cards limit <id> <amount>     Change your budget for it
  personal cards rm <id>                 Remove it; tasks using it lose it at once
  personal cards approve|deny <payment request id> [--always]   Decide a payment someone's task asks of your card
`;

interface PersonalCard { id: string; label: string; cap: number; spent: number; remaining: number; currency?: string; last4?: string;
  sharing: PersonalItem['sharing']; peopleNames?: Record<string, string> }

/** `12.5` USD → 1250: amounts are typed in the currency's main unit. */
function minorUnits(amount: string, currency: string): number {
  const digits = new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
  const value = Math.round(Number(amount) * 10 ** digits);
  if (!Number.isSafeInteger(value) || value <= 0) throw new CliError(`${amount} is not a positive amount of ${currency.toUpperCase()}`, EXIT.usage);
  return value;
}
const shown = (minor: number, currency = 'usd') => {
  const code = currency.toUpperCase();
  const digits = new Intl.NumberFormat('en', { style: 'currency', currency: code }).resolvedOptions().maximumFractionDigits ?? 2;
  return `${(minor / 10 ** digits).toFixed(digits)} ${code}`;
};

async function cards(api: Api, args: string[], out: Output, flags: Record<string, any>): Promise<void> {
  const [action = 'list', id, value] = args;
  const sharingWords = (card: PersonalCard) => `${card.sharing.visibility === 'private' ? 'only your tasks' : 'visible to your organizations'}, your tasks ${card.sharing.ownTasks}, ${card.sharing.decides === 'avatar' ? 'your Avatār decides' : 'you decide'}`;
  if (action === 'list' || action === 'ls') {
    const list = await api.get<PersonalCard[]>('/api/user/cards');
    return out.result(list, list.length ? table([['ID', 'NAME', 'CARD', 'LIMIT', 'LEFT', 'VISIBLE', 'MY TASKS', 'DECIDES', 'ALWAYS FOR'],
      ...list.map((card) => [card.id, card.label, card.last4 ? `•••• ${card.last4}` : '—', shown(card.cap, card.currency), shown(card.remaining, card.currency),
        card.sharing.visibility === 'private' ? 'only mine' : 'organizations', card.sharing.ownTasks, card.sharing.decides === 'avatar' ? 'my Avatār' : 'me',
        Object.keys(card.sharing.people ?? {}).map((person) => card.peopleNames?.[person] ?? person).join(', ') || '—'])]) : 'No cards yet.');
  }
  if (action === 'add') {
    const label = [id, value].filter(Boolean).join(' ').trim();
    const currency = String(flags.currency ?? 'usd').toLowerCase();
    if (!label || !flags.limit) throw new CliError('usage: tavya personal cards add <name> --limit <amount> [--currency usd] [--private] (details on stdin)', EXIT.usage);
    // Never a flag: it would stay in the shell's history.
    const [number, cvc, expiry] = (process.stdin.isTTY ? '' : await readStdin()).trim().split(/\s+/);
    const [month, year] = String(expiry ?? '').split('/');
    if (!number || !cvc || !month || !year) throw new CliError('card details on stdin: "<number> <cvc> <MM/YYYY>"', EXIT.usage);
    const created = await api.post<PersonalCard>('/api/user/cards', { label, cap: minorUnits(String(flags.limit), currency), currency,
      details: { number, cvc, expMonth: Number(month), expYear: Number(year.length === 2 ? `20${year}` : year) },
      ...(flags.private ? { sharing: { visibility: 'private' } } : {}) });
    return out.result(created, `Added ${created.label} (${created.id}), limit ${shown(created.cap, created.currency)}.`);
  }
  if (action === 'share') {
    if (!id) throw new CliError('usage: tavya personal cards share <id> [--visible org|private] [--own allow|ask] [--decides me|avatar] [--unshare <user id>]', EXIT.usage);
    const sharing: Record<string, unknown> = {};
    if (flags.visible) { sharing.visibility = VISIBLE[String(flags.visible)]; if (!sharing.visibility) throw new CliError('--visible is org or private', EXIT.usage); }
    if (flags.own) sharing.ownTasks = String(flags.own);
    if (flags.decides) sharing.decides = String(flags.decides);
    if (flags.unshare) {
      const card = (await api.get<PersonalCard[]>('/api/user/cards')).find((candidate) => candidate.id === id);
      if (!card) throw new CliError(`no card ${id} of yours`, EXIT.usage);
      const people = { ...card.sharing.people };
      delete people[String(flags.unshare)];
      sharing.people = people;
    }
    const saved = await api.request<PersonalCard>('PATCH', `/api/user/cards/${encodeURIComponent(id)}`, { sharing });
    return out.result(saved, `${saved.label}: ${sharingWords(saved)}.`);
  }
  if (action === 'limit') {
    if (!id || !value) throw new CliError('usage: tavya personal cards limit <id> <amount>', EXIT.usage);
    const card = (await api.get<PersonalCard[]>('/api/user/cards')).find((candidate) => candidate.id === id);
    if (!card) throw new CliError(`no card ${id} of yours`, EXIT.usage);
    const saved = await api.request<PersonalCard>('PATCH', `/api/user/cards/${encodeURIComponent(id)}`, { cap: minorUnits(value, card.currency ?? 'usd') });
    return out.result(saved, `${saved.label}: limit ${shown(saved.cap, saved.currency)}, ${shown(saved.remaining, saved.currency)} left.`);
  }
  if (action === 'rm' || action === 'delete') {
    if (!id) throw new CliError('usage: tavya personal cards rm <id>', EXIT.usage);
    await api.request('DELETE', `/api/user/cards/${encodeURIComponent(id)}`);
    return out.result({ deleted: id }, `Removed ${id}.`);
  }
  if (action === 'approve' || action === 'deny') {
    if (!id) throw new CliError(`usage: tavya personal cards ${action} <payment request id>${action === 'approve' ? ' [--always]' : ''}`, EXIT.usage);
    const result = await api.post<{ status: string; reason?: string }>(`/api/payments/requests/${encodeURIComponent(id)}/${action}`,
      action === 'approve' && flags.always ? { always: true } : {});
    return out.result(result, result.status === 'granted' ? 'Approved.' : `${result.status}${result.reason ? `: ${result.reason}` : ''}`);
  }
  throw new CliError(`unknown personal cards command "${action}" (list, add, share, limit, rm, approve, deny)`, EXIT.usage);
}

export async function personal(api: Api, args: string[], out: Output, flags: Record<string, any>): Promise<void> {
  const [action = 'list', ...rest] = args;
  if (action === 'cards' || action === 'card') return cards(api, rest, out, flags);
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
  throw new CliError(`unknown personal command "${action}" (list, add, share, show, rm, avatar, cards)`, EXIT.usage);
}
