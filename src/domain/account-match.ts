/**
 * How a selector names a tavya account (`tavya relay --account nisada`): the
 * one matcher the CLI resolves `--account` with and the server proves its
 * printed commands against (wiki features/person-devices § Exact commands).
 * Pure and dependency-free: the CLI bundles it.
 */

/** An account as a selector sees it. */
export interface AccountUser { id: string; name?: string; email?: string }

/** Lowercase, accents and marks gone, NFC: `nisada` finds “Niṣāda”. */
export function fold(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').normalize('NFC').toLowerCase().trim();
}

/**
 * The accounts a selector names: a user id, an email, or a name — whole, or a
 * unique start of a word — compared without case or accents. Several are
 * returned as they are, for the caller to refuse (never a silent pick).
 * An email (a selector with "@") names only the account with that very email,
 * or that id: tavya's printed commands name the person by it, so another
 * account signed in on the same computer can never be taken for them (CEO,
 * 2026-12-20).
 */
export function matchAccounts<T extends AccountUser>(accounts: T[], selector: string): T[] {
  const wanted = fold(selector);
  if (!wanted) return [];
  if (wanted.includes('@')) return accounts.filter((a) => a.id === selector || fold(a.email ?? '') === wanted);
  const exact = accounts.filter((a) => a.id === selector || fold(a.email ?? '') === wanted || fold(a.name ?? '') === wanted);
  if (exact.length) return exact;
  const words = (a: T) => [a.name ?? '', a.email ?? ''].flatMap((text) => fold(text).split(/[\s@._-]+/)).filter(Boolean);
  return accounts.filter((a) => fold(a.name ?? '').startsWith(wanted) || fold(a.email ?? '').startsWith(wanted)
    || words(a).some((word) => word.startsWith(wanted)));
}
