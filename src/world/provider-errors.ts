/** Only control-plane status or a typed SDK error proves deletion. Network
 * failures (including ENOTFOUND) must never authorize recovery or reaping. */
export function isMissingSandbox(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const value = error as { status?: number; statusCode?: number; response?: { status?: number }; name?: string };
  return value.status === 404 || value.statusCode === 404 || value.response?.status === 404
    || value.name === 'SandboxNotFoundError' || value.name === 'DaytonaNotFoundError';
}

/** What providers answer when they do not accept the key at all (AWS spells
 * a 401 as a 403 for some of them). Not a missing permission, a quota or a
 * rate limit: those answer 403/429 with other codes and pass or need another
 * change than a new key. */
const KEY_REFUSED_CODES = new Set(['unauthorized', 'AuthFailure', 'InvalidClientTokenId', 'UnrecognizedClientException',
  'SignatureDoesNotMatch', 'ExpiredToken', 'UNAUTHENTICATED']);

/** The provider does not accept the account's key: revoked, expired, deleted
 * with its project. Only whoever holds the account can fix it, by entering a
 * key that works; retrying or anything tavya changes cannot. */
export function isKeyRefused(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const value = error as { status?: number; statusCode?: number; response?: { status?: number }; name?: string; code?: unknown; reason?: unknown };
  return value.status === 401 || value.statusCode === 401 || value.response?.status === 401
    || value.name === 'AuthenticationError'
    || KEY_REFUSED_CODES.has(String(value.code ?? '')) || KEY_REFUSED_CODES.has(String(value.reason ?? ''));
}
