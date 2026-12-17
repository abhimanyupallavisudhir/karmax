import { afterEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import http from 'node:http';
import { capsOf, projectFilesFixture } from './helpers/project-files-fixture.js';
import { AUTH_FAILURES } from '../src/gateway/webdav.js';
import { projectFolder } from '../src/domain/dav.js';
import { davClient } from './helpers/dav-client.js';

/**
 * WebDAV over Files (wiki features/project-files § WebDAV; planned/files-drive
 * P4-1): every method of RFC 4918 classes 1 and 2 against a real gateway, real
 * bare "GitHub" remotes and real restic data, read and written through Files'
 * own routes. PostgreSQL too when KARMAX_TEST_POSTGRES_URL is set (WebDAV's
 * locks and dead properties are new SQL).
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.restoreAllMocks(); });

const databases = [{ name: 'SQLite', url: undefined as string | undefined },
  ...(process.env.KARMAX_TEST_POSTGRES_URL ? [{ name: 'PostgreSQL', url: process.env.KARMAX_TEST_POSTGRES_URL }] : [])];

async function freshSchema(url: string): Promise<string> {
  const { default: pg } = await import('pg');
  const schema = `karmax_test_${crypto.randomBytes(6).toString('hex')}`;
  const admin = async (sql: string) => { const client = new pg.Client({ connectionString: url }); await client.connect(); try { await client.query(sql); } finally { await client.end(); } };
  await admin(`CREATE SCHEMA ${schema}`);
  cleanups.push(() => admin(`DROP SCHEMA ${schema} CASCADE`));
  const scoped = new URL(url);
  scoped.searchParams.set('options', `-c search_path=${schema}`);
  return scoped.toString();
}

async function fixture(database?: string) {
  const f = await projectFilesFixture(cleanups, database ? { store: await freshSchema(database) } : {});
  const maintainer = await f.tokenFor(capsOf('maintainer') as string[]);
  const viewer = f.viewer;
  const dav = davClient(f.server.url);
  const organization = (await (await fetch(`${f.server.url}/api/organizations`, { headers: { authorization: `Bearer ${maintainer}` } })).json() as any[])[0];
  const project = (await (await fetch(`${f.server.url}/api/projects`, { headers: { authorization: `Bearer ${maintainer}` } })).json() as any[])[0];
  const root = `/dav/${organization.slug}/${projectFolder(project.name)}`;
  const raw = async (path: string) => { const got = await f.get(path, maintainer, true); return got.status === 200 ? got.text() : `#${got.status}`; };
  const activity = async (path: string) => (await (await fetch(`${f.server.url}/api/projects/${f.project.id}/files/activity?path=${encodeURIComponent(path)}`,
    { headers: { authorization: `Bearer ${maintainer}` } })).json() as any).activity ?? [];
  return { ...f, maintainer, viewer, dav, organization, projectView: project, root, raw, activity };
}

describe.each(databases)('WebDAV over Files ($name)', ({ url }) => {
  it('says what it is, asks for an app password, and limits failed sign-ins per address without locking out a right one', async () => {
    const f = await fixture(url);
    const options = await f.dav.request(undefined, 'OPTIONS', `${f.root}/`);
    expect(options.status).toBe(200);
    expect(options.headers.get('dav')).toBe('1, 2');
    expect(options.headers.get('allow')).toContain('PROPFIND');
    expect(options.headers.get('allow')).toContain('LOCK');
    const anonymous = await f.dav.request(undefined, 'PROPFIND', `${f.root}/`, { headers: { depth: '0' } });
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get('www-authenticate')).toMatch(/^Basic realm="tavya"/);
    // A browser's cookie is never a credential here.
    expect((await f.dav.request(undefined, 'PROPFIND', `${f.root}/`, { headers: { depth: '0', cookie: 'krmax_session=x' } })).status).toBe(401);
    // Any user name; the password is the token. Also a Bearer (a CLI login).
    expect((await f.dav.propfind(f.maintainer, `${f.root}/`, '0')).status).toBe(207);
    expect((await f.dav.request(undefined, 'PROPFIND', `${f.root}/`, { headers: { depth: '0', authorization: `Bearer ${f.maintainer}` } })).status).toBe(207);
    for (let i = 0; i < AUTH_FAILURES.max; i++) expect((await f.dav.propfind(`wrong-${i}`, `${f.root}/`, '0')).status).toBe(401);
    const limited = await f.dav.propfind('wrong-again', `${f.root}/`, '0');
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    // A right password from the same address still gets in (one client retrying a revoked one must not lock out its office).
    expect((await f.dav.propfind(f.maintainer, `${f.root}/`, '0')).status).toBe(207);
    expect((await f.dav.propfind('wrong-still', `${f.root}/`, '0')).status).toBe(429);
  }, 60_000);

  it('shows exactly Files\' tree: organizations, projects, the project\'s top level, folders and files with their live properties', async () => {
    const f = await fixture(url);
    const top = await f.dav.propfind(f.maintainer, '/dav/', '1');
    expect(top.status).toBe(207);
    expect(f.dav.hrefs(top.text)).toEqual(['/dav/', `/dav/${f.organization.slug}/`]);
    const organization = await f.dav.propfind(f.maintainer, `/dav/${f.organization.slug}/`, '1');
    expect(f.dav.hrefs(organization.text)).toContain(`${f.root}/`);
    // The project's top level: as Files lists it (repository, wiki, …).
    const files = await (await f.get('', f.maintainer)).json();
    const listed = await f.dav.propfind(f.maintainer, `${f.root}/`, '1');
    expect(listed.status).toBe(207);
    expect(f.dav.hrefs(listed.text).slice(1).map((href) => href.slice(f.root.length + 1).replace(/\/$/, '')).sort())
      .toEqual(files.entries.map((entry: any) => entry.name).sort());
    // A folder deep in data, and a data file's properties.
    const data = await f.dav.propfind(f.maintainer, `${f.root}/site/data/raw/pages/`, '1');
    expect(f.dav.hrefs(data.text)).toEqual([`${f.root}/site/data/raw/pages/`, `${f.root}/site/data/raw/pages/a.txt`, `${f.root}/site/data/raw/pages/b.csv`]);
    const a = f.dav.block(data.text, 'a.txt');
    expect(a).toContain('<D:getcontentlength>6</D:getcontentlength>');
    expect(a).toContain('<D:resourcetype></D:resourcetype>');
    expect(a).toContain('<D:getcontenttype>text/plain</D:getcontenttype>');
    expect(a).toMatch(/<D:getlastmodified>[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} /);
    // The entity tag is the content's identity: Files' own ETag for the file.
    const etag = (await f.get('site/data/raw/pages/a.txt', f.maintainer, true)).headers.get('etag');
    expect(a).toContain(`<D:getetag>${etag!.replace(/"/g, '&quot;')}</D:getetag>`);
    expect(f.dav.block(data.text, 'pages/')).toContain('<D:collection/>');
    // Git files too, with their blob as the tag, and depth 0 on one file.
    const readme = await f.dav.propfind(f.maintainer, `${f.root}/site/README.md`, '0');
    expect(f.dav.hrefs(readme.text)).toEqual([`${f.root}/site/README.md`]);
    expect(readme.text).toContain(`<D:getetag>${(await f.get('site/README.md', f.maintainer, true)).headers.get('etag')!.replace(/"/g, '&quot;')}</D:getetag>`);
    expect(readme.text).toMatch(/<D:getlastmodified>/);
    // A folder bigger than the first page: all of it, in order, once (the rest read a page at a time too).
    (f.gateway as any).webdav().listingPage = 1;
    (f.gateway as any).webdav().restPage = 1;
    expect(f.dav.hrefs((await f.dav.propfind(f.maintainer, `${f.root}/site/data/raw/pages/`, '1')).text))
      .toEqual([`${f.root}/site/data/raw/pages/`, `${f.root}/site/data/raw/pages/a.txt`, `${f.root}/site/data/raw/pages/b.csv`]);
    expect(f.dav.hrefs((await f.dav.propfind(f.maintainer, `${f.root}/site/src/`, '1')).text).length)
      .toBe(1 + (await (await f.get('site/src', f.maintainer)).json()).entries.length);
    (f.gateway as any).webdav().listingPage = 5_000;
    (f.gateway as any).webdav().restPage = 10_000;
    // Names with spaces and a hash survive.
    expect(f.dav.hrefs((await f.dav.propfind(f.maintainer, `${f.root}/site/src/`, '1')).text)).toContain(`${f.root}/site/src/weird name #1.txt`);
    // Depth infinity is refused, saying why.
    const infinite = await f.dav.propfind(f.maintainer, `${f.root}/`, 'infinity');
    expect(infinite.status).toBe(403);
    expect(infinite.text).toContain('propfind-finite-depth');
    // A named property, and one that does not exist.
    const named = await f.dav.propfind(f.maintainer, `${f.root}/site/data/raw/pages/a.txt`, '0',
      '<?xml version="1.0"?><D:propfind xmlns:D="DAV:"><D:prop><D:getcontentlength/><X:nope xmlns:X="urn:x"/></D:prop></D:propfind>');
    expect(named.text).toContain('HTTP/1.1 200 OK');
    expect(named.text).toContain('HTTP/1.1 404 Not Found');
    expect((await f.dav.propfind(f.maintainer, `${f.root}/site/nothing-here`, '0')).status).toBe(404);
    // Malformed XML is a 400.
    expect((await f.dav.propfind(f.maintainer, `${f.root}/`, '0', '<D:propfind xmlns:D="DAV:"><D:prop>')).status).toBe(400);
  }, 60_000);

  it('reads by range, with entity tags (If-None-Match, If-Range)', async () => {
    const f = await fixture(url);
    const big = f.corpus.find((file) => file.path === 'big.bin')!.data;
    const whole = await fetch(`${f.server.url}${f.root}/site/data/raw/big.bin`, { headers: { authorization: `Bearer ${f.maintainer}` } });
    expect(whole.status).toBe(200);
    expect(whole.headers.get('content-type')).toBe('application/octet-stream');
    expect(Buffer.from(await whole.arrayBuffer()).equals(big)).toBe(true);
    const etag = whole.headers.get('etag')!;
    const tail = await f.dav.request(f.maintainer, 'GET', `${f.root}/site/data/raw/big.bin`, { headers: { range: 'bytes=-100' } });
    expect(tail.status).toBe(206);
    expect(tail.headers.get('content-range')).toBe(`bytes ${big.length - 100}-${big.length - 1}/${big.length}`);
    expect((await f.dav.request(f.maintainer, 'GET', `${f.root}/site/data/raw/big.bin`, { headers: { 'if-none-match': etag } })).status).toBe(304);
    const stale = await fetch(`${f.server.url}${f.root}/site/data/raw/big.bin`, { headers: { authorization: `Bearer ${f.maintainer}`, range: 'bytes=0-9', 'if-range': '"old"' } });
    expect(stale.status).toBe(200);
    const head = await f.dav.request(f.maintainer, 'HEAD', `${f.root}/site/data/raw/pages/a.txt`);
    expect([head.status, head.headers.get('content-length'), head.text]).toEqual([200, '6', '']);
    expect((await f.dav.request(f.maintainer, 'GET', `${f.root}/site/README.md`)).text).toBe('# Site\n\nSee [the guide](docs/guide.md).\n');
    // Names beyond Latin-1 (litmus put_get_utf8_segment): written and read back, here and in Files.
    const unicode = `${f.root}/site/data/raw/${encodeURIComponent('€ résumé 日本.txt')}`;
    expect((await f.dav.request(f.maintainer, 'PUT', unicode, { body: 'unicode\n' })).status).toBe(201);
    expect((await f.dav.request(f.maintainer, 'GET', unicode)).text).toBe('unicode\n');
    const inFiles = await f.get('site/data/raw/€ résumé 日本.txt', f.maintainer, true);
    expect([inFiles.status, inFiles.headers.get('content-disposition')]).toEqual([200, `inline; filename="_ r_sum_ __.txt"; filename*=UTF-8''${encodeURIComponent('€ résumé 日本.txt')}`]);
    // A fragment names nothing: refused, never taken as its folder (litmus delete_fragment).
    expect((await new Promise<number>((resolve) => {
      const target = new URL(f.server.url);
      http.request({ hostname: target.hostname, port: target.port, method: 'DELETE', path: `${f.root}/site/data/raw/pages/#frag`, headers: { authorization: `Bearer ${f.maintainer}` } },
        (response) => { response.resume(); resolve(response.statusCode!); }).end();
    }))).toBe(400);
    expect((await f.get('site/data/raw/pages', f.maintainer)).status).toBe(200);
    // What a writer put there is served as Files serves it: an active document sandboxed (never same-origin script), nothing sniffed.
    for (const [name, body, type] of [['x.html', '<script>parent.document.cookie</script>', 'text/plain'], ['x.svg', '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>', 'image/svg+xml'],
      ['x.bin', 'MZ\u0000\u0001', 'application/octet-stream']] as const) {
      expect((await f.dav.request(f.maintainer, 'PUT', `${f.root}/site/data/raw/${name}`, { body })).status).toBe(201);
      for (const method of ['GET', 'HEAD']) {
        const served = await f.dav.request(f.maintainer, method, `${f.root}/site/data/raw/${name}`);
        expect([name, method, served.status, served.headers.get('content-type')?.split(';')[0]]).toEqual([name, method, 200, type]);
        expect(served.headers.get('content-security-policy')).toMatch(/^sandbox/);
        expect(served.headers.get('x-content-type-options')).toBe('nosniff');
        expect(served.headers.get('content-disposition')).toMatch(type === 'application/octet-stream' ? /^attachment/ : /^inline/);
      }
    }
  }, 60_000);

  it('writes: PUT (one request, chunked, resumable), logged via sync; conditions answer 412, never overwriting a newer version', async () => {
    const f = await fixture(url);
    const put = (route: string, body: string | Buffer, headers: Record<string, string> = {}) => f.dav.request(f.maintainer, 'PUT', `${f.root}/${route}`, { body, headers });
    const made = await put('site/data/raw/new.txt', 'hello\n');
    expect(made.status).toBe(201);
    expect(made.headers.get('etag')).toMatch(/^".+"$/);
    expect(await f.raw('site/data/raw/new.txt')).toBe('hello\n');
    expect((await f.activity('site/data/raw/new.txt'))[0]).toMatchObject({ op: 'add', via: 'sync' });
    // Replacing answers 204; a stale If-Match is 412 and changes nothing; If-None-Match: * on something there is 412.
    const etag = made.headers.get('etag')!;
    expect((await put('site/data/raw/new.txt', 'second\n', { 'if-match': etag })).status).toBe(204);
    expect((await put('site/data/raw/new.txt', 'third\n', { 'if-match': etag })).status).toBe(412);
    expect((await put('site/data/raw/new.txt', 'fourth\n', { 'if-none-match': '*' })).status).toBe(412);
    expect(await f.raw('site/data/raw/new.txt')).toBe('second\n');
    expect((await put('site/data/raw/fresh.txt', 'x', { 'if-match': '*' })).status).toBe(412);
    expect((await put('site/data/raw/fresh.txt', 'x', { 'if-none-match': '*' })).status).toBe(201);
    // A concurrent change between the check and the write is caught under the write's own lock.
    const meanwhile = await fetch(`${f.server.url}/api/projects/${f.project.id}/files/changes`, { method: 'POST',
      headers: { authorization: `Bearer ${f.maintainer}`, 'content-type': 'application/json' },
      body: JSON.stringify({ changes: [{ op: 'write', path: 'site/data/raw/fresh.txt', text: 'from Files\n' }] }) });
    expect(meanwhile.status).toBe(200);
    expect((await put('site/data/raw/fresh.txt', 'late\n', { 'if-match': '"x-stale"' })).status).toBe(412);
    // Chunked transfer encoding (Finder), with and without X-Expected-Entity-Length.
    for (const [name, extra] of [['chunked.bin', {}], ['finder.bin', { 'x-expected-entity-length': '70000' }]] as const) {
      const bytes = crypto.randomBytes(70_000);
      const status = await new Promise<number>((resolve, reject) => {
        const target = new URL(`${f.server.url}${f.root}/site/data/raw/${name}`);
        const request = http.request({ hostname: target.hostname, port: target.port, path: target.pathname, method: 'PUT',
          headers: { authorization: `Bearer ${f.maintainer}`, 'transfer-encoding': 'chunked', ...extra } }, (response) => { response.resume(); resolve(response.statusCode!); });
        request.on('error', reject);
        for (let at = 0; at < bytes.length; at += 10_000) request.write(bytes.subarray(at, at + 10_000));
        request.end();
      });
      expect([name, status]).toEqual([name, 201]);
      expect(Buffer.from(await (await f.get(`site/data/raw/${name}`, f.maintainer, true)).arrayBuffer()).equals(bytes)).toBe(true);
    }
    // A large file into data goes through Files' resumable path (parts chunked into the repository as they arrive).
    const large = crypto.randomBytes(17 * 1024 * 1024);
    const created = vi.spyOn((f.gateway as any).resumableUploads(), 'create');
    expect((await put('site/data/raw/large.bin', large)).status).toBe(201);
    expect(created).toHaveBeenCalledTimes(1);
    expect(Buffer.from(await (await f.get('site/data/raw/large.bin', f.maintainer, true)).arrayBuffer()).equals(large)).toBe(true);
    // Into a repository: a commit, as Files makes.
    expect((await put('site/docs/new.md', '# New\n')).status).toBe(201);
    expect(await f.raw('site/docs/new.md')).toBe('# New\n');
    expect((await f.activity('site/docs/new.md'))[0]).toMatchObject({ op: 'add', via: 'sync' });
    // No folder there: 409. A folder there: 405.
    expect((await put('site/data/raw/missing/x.txt', 'x')).status).toBe(409);
    expect((await put('site/data/raw/pages', 'x')).status).toBe(405);
  }, 180_000);

  it('makes folders, deletes into Trash, moves and copies (Overwrite, Depth), within one project', async () => {
    const f = await fixture(url);
    const req = (method: string, route: string, headers: Record<string, string> = {}) => f.dav.request(f.maintainer, method, `${f.root}/${route}`, { headers });
    const destination = (route: string) => `${f.server.url}${f.root}/${route}`;
    expect((await req('MKCOL', 'site/data/raw/folder')).status).toBe(201);
    expect((await req('MKCOL', 'site/data/raw/folder')).status).toBe(405);
    expect((await req('MKCOL', 'site/data/raw/no/such')).status).toBe(409);
    expect((await f.dav.request(f.maintainer, 'MKCOL', `${f.root}/site/data/raw/body`, { body: '<x/>' })).status).toBe(415);
    expect((await f.get('site/data/raw/folder', f.maintainer)).status).toBe(200);
    // MOVE renames; Overwrite: F refuses an existing destination (412), T replaces it (204).
    expect((await req('MOVE', 'site/data/raw/pages/a.txt', { destination: destination('site/data/raw/folder/a.txt') })).status).toBe(201);
    expect(await f.raw('site/data/raw/folder/a.txt')).toBe('alpha\n');
    expect(await f.raw('site/data/raw/pages/a.txt')).toBe('#404');
    expect((await req('COPY', 'site/data/raw/pages/b.csv', { destination: destination('site/data/raw/folder/a.txt'), overwrite: 'F' })).status).toBe(412);
    expect((await req('COPY', 'site/data/raw/pages/b.csv', { destination: destination('site/data/raw/folder/a.txt') })).status).toBe(204);
    expect(await f.raw('site/data/raw/folder/a.txt')).toBe('x,y\n1,2\n');
    expect(await f.raw('site/data/raw/pages/b.csv')).toBe('x,y\n1,2\n');
    // COPY of a folder with Depth: 0 makes only the folder.
    expect((await req('COPY', 'site/data/raw/folder', { destination: destination('site/data/raw/empty-copy'), depth: '0' })).status).toBe(201);
    expect((await (await f.get('site/data/raw/empty-copy', f.maintainer)).json()).entries).toEqual([]);
    expect((await req('COPY', 'site/data/raw/folder', { destination: destination('site/data/raw/full-copy') })).status).toBe(201);
    expect(await f.raw('site/data/raw/full-copy/a.txt')).toBe('x,y\n1,2\n');
    // Elsewhere: another server's address 502; into itself 409; onto itself 403; missing destination folder 409.
    expect((await req('MOVE', 'site/data/raw/folder', { destination: 'http://elsewhere.example/dav/x/y/z' })).status).toBe(502);
    expect((await req('MOVE', 'site/data/raw/folder', { destination: destination('site/data/raw/folder/inner') })).status).toBe(409);
    expect((await req('MOVE', 'site/data/raw/folder', { destination: destination('site/data/raw/folder') })).status).toBe(403);
    expect((await req('MOVE', 'site/data/raw/folder', { destination: destination('site/data/raw/nope/folder') })).status).toBe(409);
    // DELETE goes to Trash, where Files restores it from.
    expect((await req('DELETE', 'site/data/raw/full-copy')).status).toBe(204);
    expect((await req('DELETE', 'site/data/raw/full-copy')).status).toBe(404);
    const trash = await (await fetch(`${f.server.url}/api/projects/${f.project.id}/files/trash`, { headers: { authorization: `Bearer ${f.maintainer}` } })).json() as any;
    const item = trash.items.find((one: any) => one.path === 'site/data/raw/full-copy');
    expect(item).toBeDefined();
    const restored = await fetch(`${f.server.url}/api/projects/${f.project.id}/files/trash/restore`, { method: 'POST',
      headers: { authorization: `Bearer ${f.maintainer}`, 'content-type': 'application/json' }, body: JSON.stringify({ ids: [item.id] }) });
    expect(restored.status).toBe(200);
    expect(await f.raw('site/data/raw/full-copy/a.txt')).toBe('x,y\n1,2\n');
    // Git: a move is a commit, a delete too.
    expect((await req('MOVE', 'site/docs/guide.md', { destination: destination('site/docs/handbook.md') })).status).toBe(201);
    expect(await f.raw('site/docs/handbook.md')).toBe('## Guide\n');
    expect((await req('DELETE', 'site/docs/handbook.md')).status).toBe(204);
    expect(await f.raw('site/docs/handbook.md')).toBe('#404');
    // The project's own top level and the repository's folder are not deleted from here.
    expect((await f.dav.request(f.maintainer, 'DELETE', `${f.root}/`)).status).toBe(403);
  }, 120_000);

  it('keeps dead properties (PROPPATCH), refuses protected ones, and carries them with a move', async () => {
    const f = await fixture(url);
    const patch = (route: string, body: string) => f.dav.request(f.maintainer, 'PROPPATCH', `${f.root}/${route}`, { body, headers: { 'content-type': 'application/xml' } });
    const set = await patch('site/data/raw/pages/a.txt', `<?xml version="1.0"?><D:propertyupdate xmlns:D="DAV:" xmlns:Z="urn:schemas-microsoft-com:">
      <D:set><D:prop><Z:Win32LastModifiedTime>Mon, 14 Dec 2026 10:00:00 GMT</Z:Win32LastModifiedTime><t:v xmlns:t="urn:t"><foo xmlns="http://bar"/></t:v></D:prop></D:set></D:propertyupdate>`);
    expect(set.status).toBe(207);
    expect(set.text).toContain('HTTP/1.1 200 OK');
    const read = await f.dav.propfind(f.maintainer, `${f.root}/site/data/raw/pages/a.txt`, '0',
      '<?xml version="1.0"?><D:propfind xmlns:D="DAV:"><D:prop><Z:Win32LastModifiedTime xmlns:Z="urn:schemas-microsoft-com:"/><t:v xmlns:t="urn:t"/></D:prop></D:propfind>');
    expect(read.text).toContain('Mon, 14 Dec 2026 10:00:00 GMT</n0:Win32LastModifiedTime>');
    expect(read.text).toMatch(/<n0:v xmlns:n0="urn:t"><n1:foo xmlns:n1="http:\/\/bar"\/><\/n0:v>/);
    // In a listing too (allprop carries dead properties).
    expect(f.dav.block((await f.dav.propfind(f.maintainer, `${f.root}/site/data/raw/pages/`, '1')).text, 'a.txt')).toContain('Win32LastModifiedTime');
    // Protected live properties: 403, and nothing else of the same request is applied (424).
    const refused = await patch('site/data/raw/pages/a.txt', `<?xml version="1.0"?><D:propertyupdate xmlns:D="DAV:"><D:set><D:prop>
      <D:getetag>"x"</D:getetag><q:other xmlns:q="urn:q">1</q:other></D:prop></D:set></D:propertyupdate>`);
    expect(refused.text).toContain('HTTP/1.1 403 Forbidden');
    expect(refused.text).toContain('HTTP/1.1 424 Failed Dependency');
    expect((await f.dav.propfind(f.maintainer, `${f.root}/site/data/raw/pages/a.txt`, '0')).text).not.toContain('urn:q');
    // A move carries them; the old path has none.
    expect((await f.dav.request(f.maintainer, 'MOVE', `${f.root}/site/data/raw/pages/a.txt`, { headers: { destination: `${f.server.url}${f.root}/site/data/raw/moved.txt` } })).status).toBe(201);
    expect((await f.dav.propfind(f.maintainer, `${f.root}/site/data/raw/moved.txt`, '0')).text).toContain('Win32LastModifiedTime');
    // Remove.
    await patch('site/data/raw/moved.txt', `<?xml version="1.0"?><D:propertyupdate xmlns:D="DAV:"><D:remove><D:prop><Z:Win32LastModifiedTime xmlns:Z="urn:schemas-microsoft-com:"/></D:prop></D:remove></D:propertyupdate>`);
    expect((await f.dav.propfind(f.maintainer, `${f.root}/site/data/raw/moved.txt`, '0')).text).not.toContain('Win32LastModifiedTime');
    // A viewer can't.
    expect((await f.dav.request(f.viewer, 'PROPPATCH', `${f.root}/site/data/raw/moved.txt`, { body: `<?xml version="1.0"?><D:propertyupdate xmlns:D="DAV:"><D:set><D:prop><q:o xmlns:q="urn:q">1</q:o></D:prop></D:set></D:propertyupdate>` })).text)
      .toContain('HTTP/1.1 403 Forbidden');
  }, 60_000);

  it('locks (class 2): a lock binds WebDAV writes until its token is given, times out, refreshes, and a LOCK on nothing makes an empty file', async () => {
    const f = await fixture(url);
    const other = (await f.tokens.mintPrincipal('user:bob', capsOf('maintainer') as string[], f.project.id)).token;
    const lockBody = '<?xml version="1.0"?><D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype><D:owner><D:href>mailto:alice@example.test</D:href></D:owner></D:lockinfo>';
    const route = `${f.root}/site/data/raw/pages/a.txt`;
    const locked = await f.dav.request(f.maintainer, 'LOCK', route, { body: lockBody, headers: { timeout: 'Second-120', depth: '0' } });
    expect(locked.status).toBe(200);
    const token = /^<(.+)>$/.exec(locked.headers.get('lock-token')!)![1]!;
    expect(token).toMatch(/^opaquelocktoken:/);
    expect(locked.text).toContain('<D:timeout>Second-120</D:timeout>');
    expect(locked.text).toContain('mailto:alice@example.test');
    // Shown in lockdiscovery.
    expect((await f.dav.propfind(f.maintainer, route, '0')).text).toContain(token);
    // Without the token: 423, also for the person who holds it; someone else's lock conflicts (423); with it: written.
    expect((await f.dav.request(f.maintainer, 'PUT', route, { body: 'one\n' })).status).toBe(423);
    expect((await f.dav.request(other, 'PUT', route, { body: 'two\n', headers: { if: `(<${token}>)` } })).status).toBe(423);
    expect((await f.dav.request(other, 'LOCK', route, { body: lockBody })).status).toBe(423);
    expect((await f.dav.request(f.maintainer, 'DELETE', route)).status).toBe(423);
    expect((await f.dav.request(f.maintainer, 'PUT', route, { body: 'three\n', headers: { if: `(<${token}>)` } })).status).toBe(204);
    expect(await f.raw('site/data/raw/pages/a.txt')).toBe('three\n');
    // A lock binds WebDAV clients only: Files writes through it (stated).
    const files = await fetch(`${f.server.url}/api/projects/${f.project.id}/files/changes`, { method: 'POST',
      headers: { authorization: `Bearer ${other}`, 'content-type': 'application/json' }, body: JSON.stringify({ changes: [{ op: 'write', path: 'site/data/raw/pages/a.txt', text: 'files\n' }] }) });
    expect(files.status).toBe(200);
    // If header: a false etag condition is 412; Not of a bogus token holds.
    expect((await f.dav.request(f.maintainer, 'PUT', route, { body: 'x', headers: { if: `(<${token}> ["nope"])` } })).status).toBe(412);
    expect((await f.dav.request(f.maintainer, 'PUT', route, { body: 'four\n', headers: { if: `(<${token}>) (Not <DAV:no-lock>)` } })).status).toBe(204);
    // Refresh, then unlock (someone else can't).
    const refreshed = await f.dav.request(f.maintainer, 'LOCK', route, { headers: { if: `(<${token}>)`, timeout: 'Second-300' } });
    expect(refreshed.status).toBe(200);
    expect(refreshed.text).toContain('<D:timeout>Second-300</D:timeout>');
    expect((await f.dav.request(other, 'UNLOCK', route, { headers: { 'lock-token': `<${token}>` } })).status).toBe(403);
    expect((await f.dav.request(f.maintainer, 'UNLOCK', route, { headers: { 'lock-token': `<${token}>` } })).status).toBe(204);
    expect((await f.dav.request(other, 'PUT', route, { body: 'free\n' })).status).toBe(204);
    // A depth-infinity lock on a folder covers what is made in it; it times out.
    const folder = await f.dav.request(f.maintainer, 'LOCK', `${f.root}/site/data/raw/pages`, { body: lockBody, headers: { timeout: 'Second-1' } });
    expect(folder.status).toBe(200);
    expect((await f.dav.request(other, 'PUT', `${f.root}/site/data/raw/pages/new.txt`, { body: 'x' })).status).toBe(423);
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect((await f.dav.request(other, 'PUT', `${f.root}/site/data/raw/pages/new.txt`, { body: 'x' })).status).toBe(201);
    // LOCK on nothing: an empty file, 201.
    const fresh = await f.dav.request(f.maintainer, 'LOCK', `${f.root}/site/data/raw/locked-new.txt`, { body: lockBody });
    expect(fresh.status).toBe(201);
    expect(await f.raw('site/data/raw/locked-new.txt')).toBe('');
    // Shared locks share.
    const shared = lockBody.replace('<D:exclusive/>', '<D:shared/>');
    expect((await f.dav.request(f.maintainer, 'LOCK', `${f.root}/site/data/raw/pages/b.csv`, { body: shared })).status).toBe(200);
    expect((await f.dav.request(other, 'LOCK', `${f.root}/site/data/raw/pages/b.csv`, { body: shared })).status).toBe(200);
    expect((await f.dav.request(other, 'LOCK', `${f.root}/site/data/raw/pages/b.csv`, { body: lockBody })).status).toBe(423);
  }, 60_000);

  it('bounds what a client can make it keep: a lock\'s owner, live locks per person, dead properties per file', async () => {
    const f = await fixture(url);
    const lockBody = (owner: string) => `<?xml version="1.0"?><D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype><D:owner>${owner}</D:owner></D:lockinfo>`;
    // An owner over 1 KiB is not kept (the lock is): it would be repeated in every lockdiscovery below the lock.
    const big = await f.dav.request(f.maintainer, 'LOCK', `${f.root}/site/data/raw/pages`, { body: lockBody(`<D:href>${'x'.repeat(2_000)}</D:href>`) });
    expect(big.status).toBe(200);
    expect(big.text).not.toContain('xxxxxxxxxx');
    expect((await f.dav.propfind(f.maintainer, `${f.root}/site/data/raw/pages/`, '1')).text).not.toContain('xxxxxxxxxx');
    const small = await f.dav.request(f.maintainer, 'LOCK', `${f.root}/site/data/raw/big.bin`, { body: lockBody('<D:href>me</D:href>') });
    expect(small.text).toContain('<D:href>me</D:href>');
    // Live locks per person in a project (tests make the cap small): over it, refused.
    (f.gateway as any).webdav().locksPerPrincipal = 3;
    const readme = await f.dav.request(f.maintainer, 'LOCK', `${f.root}/site/README.md`, { body: lockBody('a') });
    expect(readme.status).toBe(200);
    const readmeToken = readme.headers.get('lock-token')!;
    const over = await f.dav.request(f.maintainer, 'LOCK', `${f.root}/site/data/raw/x.txt`, { body: lockBody('a') });
    expect(over.status).toBe(403);
    expect(over.text).toMatch(/locks/i);
    (f.gateway as any).webdav().locksPerPrincipal = 1_000;
    // Dead properties: a value over 4 KiB, or more than 64 on one file, is 507 (RFC 4918 §9.2.1), and nothing of that request applies (424).
    const patch = (props: string) => f.dav.request(f.maintainer, 'PROPPATCH', `${f.root}/site/README.md`, { body:
      `<?xml version="1.0"?><D:propertyupdate xmlns:D="DAV:"><D:set><D:prop>${props}</D:prop></D:set></D:propertyupdate>`, headers: { if: `(${readmeToken})` } });
    const huge = await patch(`<q:big xmlns:q="urn:q">${'y'.repeat(5_000)}</q:big><q:ok xmlns:q="urn:q">1</q:ok>`);
    expect(huge.status).toBe(207);
    expect(huge.text).toContain('HTTP/1.1 507 Insufficient Storage');
    expect(huge.text).toContain('HTTP/1.1 424 Failed Dependency');
    const crowd = await patch(Array.from({ length: 65 }, (_, i) => `<q:p${i} xmlns:q="urn:q">${i}</q:p${i}>`).join(''));
    expect(crowd.text).toContain('HTTP/1.1 507 Insufficient Storage');
    const read = (await f.dav.propfind(f.maintainer, `${f.root}/site/README.md`, '0')).text;
    expect(read).not.toContain('urn:q');
    expect((await patch(Array.from({ length: 64 }, (_, i) => `<q:p${i} xmlns:q="urn:q">${i}</q:p${i}>`).join(''))).text).toContain('HTTP/1.1 200 OK');
  }, 60_000);

  it('answers 507 when the organization\'s storage is full, as Files does', async () => {
    const f = await fixture(url);
    vi.spyOn(f.store, 'storageLocationUsageForQuota').mockResolvedValue({ locationId: 'loc', retainedBytes: 1000, quotaBytes: 1000, availableBytes: 0 });
    await f.store.createResourceAttachment({ organizationId: f.project.organizationId!, projectId: f.project.id,
      name: 'located', driver: 'volume@1', target: { kind: 'path', path: 'located' }, access: 'write', isolation: 'fork',
      source: {}, credentialHandles: [], publish: 'review', storageLocationId: 'loc' });
    const answer = await f.dav.request(f.maintainer, 'PUT', `${f.root}/site/located/big.bin`, { body: crypto.randomBytes(200_000) });
    expect(answer.status).toBe(507);
    const resumable = await f.dav.request(f.maintainer, 'PUT', `${f.root}/site/located/huge.bin`, { body: crypto.randomBytes(17 * 1024 * 1024) });
    expect(resumable.status).toBe(507);
  }, 120_000);

  it('reaches only what Files does: a viewer reads and never writes; another project is not named', async () => {
    const f = await fixture(url);
    expect((await f.dav.propfind(f.viewer, `${f.root}/site/`, '1')).status).toBe(207);
    expect((await f.dav.request(f.viewer, 'GET', `${f.root}/site/README.md`)).status).toBe(200);
    expect((await f.dav.request(f.viewer, 'PUT', `${f.root}/site/x.md`, { body: 'x' })).status).toBe(403);
    expect((await f.dav.request(f.viewer, 'DELETE', `${f.root}/site/README.md`)).status).toBe(403);
    expect((await f.dav.request(f.viewer, 'MKCOL', `${f.root}/site/new`)).status).toBe(403);
    // A token for another project: this one is not there (404), not refused (403).
    const elsewhere = await f.store.createProject('Elsewhere', {}, f.project.organizationId);
    const stranger = (await f.tokens.mintPrincipal('user:eve', capsOf('maintainer') as string[], elsewhere.id)).token;
    for (const method of ['PROPFIND', 'GET', 'PUT', 'DELETE', 'MKCOL'])
      expect([method, (await f.dav.request(stranger, method, `${f.root}/site/README.md`, { headers: { depth: '0' }, ...(method === 'PUT' ? { body: 'x' } : {}) })).status])
        .toEqual([method, 404]);
    expect(f.dav.hrefs((await f.dav.propfind(stranger, `/dav/${f.organization.slug}/`, '1')).text)).not.toContain(`${f.root}/`);
  }, 60_000);

  it('takes the write sequences Finder, Explorer and Office send (replayed: no macOS or Windows here)', async () => {
    const f = await fixture(url);
    const at = (name: string) => `${f.root}/site/data/raw/${encodeURIComponent(name)}`;
    const lockBody = (owner: string) => `<?xml version="1.0" encoding="utf-8"?><D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype><D:owner><D:href>${owner}</D:href></D:owner></D:lockinfo>`;
    const tokenOf = (answer: { headers: Headers }) => /^<(.+)>$/.exec(answer.headers.get('lock-token')!)![1]!;
    // Finder copying report.pdf in: a look, an empty file, a lock, its AppleDouble file, the bytes chunked with the expected length, a look, unlock.
    expect((await f.dav.propfind(f.maintainer, at('report.pdf'), '0')).status).toBe(404);
    expect((await f.dav.request(f.maintainer, 'PUT', at('report.pdf'), { body: '' })).status).toBe(201);
    const finder = await f.dav.request(f.maintainer, 'LOCK', at('report.pdf'), { body: lockBody('http://www.apple.com/webdav_fs/'), headers: { depth: '0', timeout: 'Second-600' } });
    expect(finder.status).toBe(200);
    const token = tokenOf(finder);
    expect((await f.dav.request(f.maintainer, 'PUT', at('._report.pdf'), { body: Buffer.alloc(4096, 1) })).status).toBe(201);
    const bytes = crypto.randomBytes(300_000);
    const status = await new Promise<number>((resolve, reject) => {
      const target = new URL(`${f.server.url}${at('report.pdf')}`);
      const request = http.request({ hostname: target.hostname, port: target.port, path: target.pathname, method: 'PUT', headers: { authorization: `Bearer ${f.maintainer}`,
        'transfer-encoding': 'chunked', 'x-expected-entity-length': String(bytes.length), if: `<${f.server.url}${at('report.pdf')}> (<${token}>)` } }, (response) => { response.resume(); resolve(response.statusCode!); });
      request.on('error', reject);
      request.end(bytes);
    });
    expect(status).toBe(204);
    expect((await f.dav.propfind(f.maintainer, at('report.pdf'), '0')).text).toContain(`<D:getcontentlength>${bytes.length}</D:getcontentlength>`);
    expect((await f.dav.request(f.maintainer, 'UNLOCK', at('report.pdf'), { headers: { 'lock-token': `<${token}>` } })).status).toBe(204);
    expect(Buffer.from(await (await f.get('site/data/raw/report.pdf', f.maintainer, true)).arrayBuffer()).equals(bytes)).toBe(true);
    // Explorer (the WebClient service): an empty file, a lock, Win32 times, the bytes, the times again, unlock.
    const win32 = `<?xml version="1.0" encoding="utf-8" ?><D:propertyupdate xmlns:D="DAV:" xmlns:Z="urn:schemas-microsoft-com:"><D:set><D:prop>
      <Z:Win32CreationTime>Mon, 14 Dec 2026 09:00:00 GMT</Z:Win32CreationTime><Z:Win32LastAccessTime>Mon, 14 Dec 2026 09:00:00 GMT</Z:Win32LastAccessTime>
      <Z:Win32LastModifiedTime>Mon, 14 Dec 2026 09:00:00 GMT</Z:Win32LastModifiedTime><Z:Win32FileAttributes>00000020</Z:Win32FileAttributes></D:prop></D:set></D:propertyupdate>`;
    expect((await f.dav.request(f.maintainer, 'PUT', at('budget.xlsx'), { body: '' })).status).toBe(201);
    const explorer = await f.dav.request(f.maintainer, 'LOCK', at('budget.xlsx'), { body: lockBody('DOMAIN\\grace'), headers: { timeout: 'Second-3600' } });
    expect(explorer.status).toBe(200);
    const winToken = tokenOf(explorer);
    const patched = await f.dav.request(f.maintainer, 'PROPPATCH', at('budget.xlsx'), { body: win32, headers: { if: `(<${winToken}>)` } });
    expect([patched.status, patched.text.includes('HTTP/1.1 200 OK'), patched.text.includes('403')]).toEqual([207, true, false]);
    expect((await f.dav.request(f.maintainer, 'PUT', at('budget.xlsx'), { body: 'v1', headers: { if: `(<${winToken}>)` } })).status).toBe(204);
    expect((await f.dav.request(f.maintainer, 'PROPPATCH', at('budget.xlsx'), { body: win32, headers: { if: `(<${winToken}>)` } })).status).toBe(207);
    // Office saving through the drive: its owner file, a temporary file, the original renamed away, the temporary into its place, then cleanup.
    expect((await f.dav.request(f.maintainer, 'PUT', at('~$budget.xlsx'), { body: 'owner' })).status).toBe(201);
    expect((await f.dav.request(f.maintainer, 'PUT', at('budget.xlsx.tmp1'), { body: 'v2' })).status).toBe(201);
    expect((await f.dav.request(f.maintainer, 'MOVE', at('budget.xlsx'), { headers: { destination: `${f.server.url}${at('budget.xlsx.old')}`, if: `(<${winToken}>)` } })).status).toBe(201);
    expect((await f.dav.request(f.maintainer, 'MOVE', at('budget.xlsx.tmp1'), { headers: { destination: `${f.server.url}${at('budget.xlsx')}` } })).status).toBe(201);
    expect((await f.dav.request(f.maintainer, 'DELETE', at('budget.xlsx.old'))).status).toBe(204);
    expect((await f.dav.request(f.maintainer, 'DELETE', at('~$budget.xlsx'))).status).toBe(204);
    expect(await f.raw('site/data/raw/budget.xlsx')).toBe('v2');
    // Nothing of the desktops' own is in Files.
    const names = (await (await f.get('site/data/raw', f.maintainer)).json()).entries.map((entry: any) => entry.name);
    expect(names.filter((name: string) => name.startsWith('._') || name.startsWith('~$'))).toEqual([]);
  }, 60_000);

  it('takes what desktops leave behind (.DS_Store, ._*, Thumbs.db, desktop.ini, ~$*) and keeps none of it', async () => {
    const f = await fixture(url);
    for (const name of ['.DS_Store', '._a.txt', 'Thumbs.db', 'desktop.ini', '~$report.docx']) {
      const route = `${f.root}/site/data/raw/pages/${encodeURIComponent(name)}`;
      expect([name, (await f.dav.request(f.maintainer, 'PUT', route, { body: 'junk' })).status]).toEqual([name, 201]);
      expect([name, (await f.dav.propfind(f.maintainer, route, '0')).status]).toEqual([name, 404]);
      expect([name, (await f.dav.request(f.maintainer, 'DELETE', route)).status]).toEqual([name, 204]);
    }
    // MOVE of an AppleDouble file that was never kept (Finder renames it beside its file): done, nothing moves.
    expect((await f.dav.request(f.maintainer, 'MOVE', `${f.root}/site/data/raw/pages/._a.txt`, { headers: { destination: `${f.server.url}${f.root}/site/data/raw/pages/._c.txt` } })).status).toBe(201);
    expect((await (await f.get('site/data/raw/pages', f.maintainer)).json()).entries.map((entry: any) => entry.name).sort()).toEqual(['a.txt', 'b.csv']);
  }, 60_000);
});
