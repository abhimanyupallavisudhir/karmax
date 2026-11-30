import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';

/**
 * Google's sign-in endpoints for a test of the Antigravity CLI's own sign-in
 * and token renewal: a proxy (Antigravity is a Go program and honours
 * HTTPS_PROXY and SSL_CERT_FILE) whose TLS end has a certificate from a
 * throwaway CA. It answers the token endpoint (code and refresh grants), the
 * user's profile and Code Assist's account lookup, and records each request
 * with its bearer token. Nothing leaves this machine.
 */
export interface GoogleSignIn {
  /** Environment for the CLI: the proxy and the CA bundle that trusts it. */
  env: Record<string, string>;
  requests: Array<{ host: string; path: string; grant?: string; bearer?: string }>;
  close(): Promise<void>;
}

export function opensslAvailable(): boolean {
  return spawnSync('openssl', ['version'], { encoding: 'utf8' }).status === 0;
}

export async function googleSignIn(opts: { expiresIn?: number } = {}): Promise<GoogleSignIn> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-google-'));
  const run = (args: string[]) => {
    const result = spawnSync('openssl', args, { cwd: dir, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`openssl ${args[0]} failed: ${result.stderr}`);
  };
  run(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '2', '-subj', '/CN=karmax test CA']);
  fs.writeFileSync(path.join(dir, 'san.cnf'), ['[req]', 'distinguished_name=dn', '[dn]', '[ext]',
    'subjectAltName=DNS:*.googleapis.com,DNS:googleapis.com,DNS:accounts.google.com,DNS:*.google.com,DNS:antigravity.google,DNS:*.antigravity.google',
    'basicConstraints=CA:FALSE', 'extendedKeyUsage=serverAuth'].join('\n'));
  run(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=googleapis.com']);
  run(['x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'server.crt', '-days', '2',
    '-extfile', 'san.cnf', '-extensions', 'ext']);
  const system = ['/etc/ssl/certs/ca-certificates.crt', '/etc/pki/tls/certs/ca-bundle.crt'].find((file) => fs.existsSync(file));
  fs.writeFileSync(path.join(dir, 'bundle.crt'), `${system ? fs.readFileSync(system, 'utf8') : ''}\n${fs.readFileSync(path.join(dir, 'ca.crt'), 'utf8')}`);

  const requests: GoogleSignIn['requests'] = [];
  let issued = 0;
  const json = (res: http.ServerResponse, value: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
  const server = https.createServer({ key: fs.readFileSync(path.join(dir, 'server.key')), cert: fs.readFileSync(path.join(dir, 'server.crt')) }, (req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const host = String(req.headers.host ?? '').replace(/:443$/, '');
      const grant = new URLSearchParams(body).get('grant_type') ?? undefined;
      const bearer = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''))?.[1];
      requests.push({ host, path: req.url ?? '', ...(grant ? { grant } : {}), ...(bearer ? { bearer } : {}) });
      if (host === 'oauth2.googleapis.com') {
        issued++;
        return json(res, { access_token: `ya29.test-access-${issued}`, ...(grant === 'authorization_code' ? { refresh_token: '1//test-refresh' } : {}),
          expires_in: opts.expiresIn ?? 3599, token_type: 'Bearer', scope: 'https://www.googleapis.com/auth/cloud-platform openid',
          id_token: `x.${Buffer.from(JSON.stringify({ email: 'person@example.com', sub: '1' })).toString('base64url')}.y` });
      }
      if ((req.url ?? '').includes('userinfo')) return json(res, { email: 'person@example.com', id: '1', verified_email: true });
      if ((req.url ?? '').includes('loadCodeAssist'))
        return json(res, { currentTier: { id: 'standard-tier', name: 'Google AI Pro' }, cloudaicompanionProject: 'test-project' });
      json(res, {});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const proxy = http.createServer((_req, res) => { res.writeHead(400).end(); });
  proxy.on('connect', (_req, socket, head) => {
    const upstream = net.connect((server.address() as AddressInfo).port, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  return {
    env: { HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl, SSL_CERT_FILE: path.join(dir, 'bundle.crt') },
    requests,
    async close() {
      for (const instance of [server, proxy]) { instance.closeAllConnections(); await new Promise<void>((resolve) => instance.close(() => resolve())); }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
