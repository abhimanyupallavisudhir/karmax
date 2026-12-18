import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

/** GitHub's Git host as far as Git can tell: `git http-backend` over bare
 * repositories, each private one opening only to its own installation token. */
export async function fakeGithub(root: string, tokens: Record<string, string>, listen: (server: http.Server) => Promise<string>) {
  const seen: Array<{ slug: string; token?: string; endpoint: string }> = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const match = /^\/([^/]+\/[^/]+?)\.git\/(.+)$/.exec(url.pathname);
    if (!match) { res.writeHead(404); return void res.end(); }
    const [, slug, endpoint] = match as unknown as [string, string, string];
    const header = String(req.headers.authorization ?? '');
    const token = header.startsWith('Basic ') ? Buffer.from(header.slice(6), 'base64').toString().split(':')[1] : undefined;
    seen.push({ slug, endpoint, ...(token ? { token } : {}) });
    if (!fs.existsSync(path.join(root, `${slug}.git`))) { res.writeHead(404); return void res.end('Repository not found.'); }
    const expected = tokens[slug];
    if (expected && token !== expected) {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="GitHub"' });
      return void res.end('Invalid username or token.');
    }
    const child = spawn('git', ['http-backend'], { env: { ...process.env, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: '1',
      REQUEST_METHOD: req.method ?? 'GET', PATH_INFO: `/${slug}.git/${endpoint}`, QUERY_STRING: url.search.slice(1),
      CONTENT_TYPE: String(req.headers['content-type'] ?? ''), REMOTE_USER: 'app', REMOTE_ADDR: '127.0.0.1',
      ...(req.headers['content-encoding'] ? { HTTP_CONTENT_ENCODING: String(req.headers['content-encoding']) } : {}),
      ...(req.headers['git-protocol'] ? { GIT_PROTOCOL: String(req.headers['git-protocol']) } : {}) } });
    req.pipe(child.stdin);
    let head = Buffer.alloc(0);
    let started = false;
    child.stdout.on('data', (chunk: Buffer) => {
      if (started) return void res.write(chunk);
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) return;
      const headers: Record<string, string> = {};
      let status = 200;
      for (const line of head.subarray(0, end).toString().split('\r\n')) {
        const [name, ...value] = line.split(':');
        if (name!.toLowerCase() === 'status') status = Number.parseInt(value.join(':'), 10);
        else headers[name!.toLowerCase()] = value.join(':').trim();
      }
      started = true;
      res.writeHead(status, headers);
      res.write(head.subarray(end + 4));
    });
    child.stdout.on('end', () => res.end());
  });
  return { url: await listen(server), seen };
}

