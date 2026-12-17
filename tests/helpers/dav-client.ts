// A WebDAV client for tests (tests/webdav*.test.ts, benchmarks).

export interface DavAnswer { status: number; headers: Headers; text: string }

/** A WebDAV client for tests: `who` is a token (sent as an app password over Basic). */
export function davClient(base: string) {
  const request = async (token: string | undefined, method: string, route: string, options: { body?: string | Buffer; headers?: Record<string, string> } = {}): Promise<DavAnswer> => {
    const response = await fetch(`${base}${route}`, { method, headers: { ...(token ? { authorization: `Basic ${Buffer.from(`me:${token}`).toString('base64')}` } : {}),
      ...options.headers }, ...(options.body !== undefined ? { body: options.body as string } : {}) });
    return { status: response.status, headers: response.headers, text: await response.text() };
  };
  const propfind = (token: string, route: string, depth: '0' | '1' | 'infinity', body?: string) => request(token, 'PROPFIND', route,
    { headers: { depth, 'content-type': 'application/xml' }, ...(body ? { body } : {}) });
  /** The hrefs of a multistatus, decoded. */
  const hrefs = (text: string) => [...text.matchAll(/<D:href>([^<]*)<\/D:href>/g)].map((match) => decodeURIComponent(match[1]!));
  /** One response's block by its href's end. */
  const block = (text: string, end: string) => text.split('<D:response>').find((part) => decodeURIComponent(/<D:href>([^<]*)</.exec(part)?.[1] ?? '').endsWith(end)) ?? '';
  return { request, propfind, hrefs, block };
}

