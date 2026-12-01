import { Client, StreamableHTTPClientTransport, SSEClientTransport, discoverOAuthProtectedResourceMetadata } from '@modelcontextprotocol/client';
import { publicFetch, publicStreamFetch } from './http.js';
import { ELICITATION_CAPABILITY, type ElicitingCalls } from './elicit-call.js';
import { sessionStream } from './session-stream.js';
import { CLIENT_INFO, INPUT_ROUNDS, UNCHECKED_SCHEMAS, negotiation } from './protocol.js';

export type RemoteMcpTransport = { type: 'http' | 'sse'; url: string };

/** A bounded MCP client for a remote server, used from the shared gateway. It
 * never follows the server to another origin, and never compiles server-provided
 * JSON Schema in the shared process. It speaks 2026-07-28 with a server that
 * offers it, else 2025-11-25 (protocol.ts). */
export async function openRemoteMcp(transport: RemoteMcpTransport, headers: Record<string, string>, timeout = 15_000,
  /** A session whose server may ask the person (elicitation): declared only where an answer can reach it. */
  eliciting?: ElicitingCalls,
  /** The guarded network under the session (a resource read may answer more than a tool call). */
  network: typeof fetch = publicStreamFetch): Promise<Client> {
  const client = new Client({ ...CLIENT_INFO }, { capabilities: eliciting ? { ...ELICITATION_CAPABILITY } : {},
    jsonSchemaValidator: UNCHECKED_SCHEMAS, versionNegotiation: negotiation(transport.type, timeout),
    inputRequired: { maxRounds: INPUT_ROUNDS }, listMaxPages: 10 });
  const endpoint = new URL(transport.url);
  const remote = remoteFetch(transport, headers, network);
  challenges.set(client, remote.challenge);
  const stream = sessionStream(remote.fetch);
  const fetcher = stream.fetch;
  const connection = transport.type === 'sse'
    ? new SSEClientTransport(endpoint, { fetch: fetcher, eventSourceInit: { fetch: fetcher } } as any)
    : new StreamableHTTPClientTransport(endpoint, { fetch: fetcher });
  eliciting?.install(client);
  try {
    await client.connect(connection, { timeout });
    // A 2025-11-25 session's questions may come on its own stream; 2026-07-28 has none (questions are results).
    if (eliciting && transport.type === 'http' && client.getProtocolEra() === 'legacy') await stream.ready();
    return client;
  }
  catch (error) {
    await client.close().catch(() => {});
    // A refusal at connect (no session yet) still says why: `authChallenge(error)`.
    if (error && typeof error === 'object') challenges.set(error, remote.challenge);
    throw error;
  }
}

export interface AuthChallenge { status: number; error?: string; scope?: string }
const challenges = new WeakMap<object, () => AuthChallenge | undefined>();
/** The last 401/403 a session's server answered (or the error its connecting ended in), with its `WWW-Authenticate` error and scope. */
export const authChallenge = (subject: unknown): AuthChallenge | undefined =>
  subject && typeof subject === 'object' ? challenges.get(subject)?.() : undefined;

/**
 * Requests to one remote server from the shared gateway: never to another
 * origin, through the public-network guard, with the connection's headers;
 * it remembers what the server said about a refusal (RFC 6750): a missing
 * scope is the owner's to grant by signing in again.
 */
export function remoteFetch(transport: RemoteMcpTransport, headers: Record<string, string>, network: typeof fetch = publicStreamFetch): { fetch: typeof fetch; challenge: () => AuthChallenge | undefined } {
  const endpoint = new URL(transport.url);
  let last: AuthChallenge | undefined;
  const fetcher: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (new URL(request.url).origin !== endpoint.origin) throw new Error('MCP endpoint changed origin');
    const merged = new Headers(request.headers);
    for (const [name, value] of Object.entries(headers)) merged.set(name, value);
    const response = await network(new Request(request, { headers: merged }));
    if (response.status === 401 || response.status === 403) last = { status: response.status, ...bearerChallenge(response.headers.get('www-authenticate')) };
    return response;
  };
  return { fetch: fetcher, challenge: () => last };
}
/** `Bearer error="insufficient_scope", scope="a b"` → its error and scope (bounded, quoted or token values). */
export function bearerChallenge(header: string | null): { error?: string; scope?: string } {
  if (!header || !/^\s*Bearer\b/i.test(header)) return {};
  const value = (name: string) => header.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]{0,1000})"|([^\\s,]{1,200}))`, 'i'));
  const error = value('error'); const scope = value('scope');
  return { ...(error ? { error: error[1] ?? error[2] } : {}), ...(scope ? { scope: scope[1] ?? scope[2] } : {}) };
}

const MODERN = '2026-07-28';
/** The first request of a session, as each revision makes it: `server/discover` (2026-07-28), then `initialize`. */
const OPENING: { headers: Record<string, string>; body: unknown }[] = [
  { headers: { 'mcp-protocol-version': MODERN, 'mcp-method': 'server/discover' },
    body: { jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN,
      'io.modelcontextprotocol/clientInfo': CLIENT_INFO, 'io.modelcontextprotocol/clientCapabilities': {} } } } },
  { headers: {}, body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: CLIENT_INFO } } },
];

/** Whether a remote server asks for OAuth sign-in: HTTP 401 to its first request, or protected-resource metadata. */
export async function remoteMcpAuth(transport: RemoteMcpTransport): Promise<'oauth' | 'none'> {
  let response!: Response;
  for (const opening of transport.type === 'sse' ? [undefined] : OPENING) {
    response = await publicStreamFetch(new Request(transport.url, !opening
      ? { headers: { accept: 'text/event-stream' } }
      : { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...opening.headers },
        body: JSON.stringify(opening.body) }));
    await response.body?.cancel().catch(() => {});
    // A server that does not know `server/discover` refuses it (a 2025-11-25 server): ask it to initialize instead.
    if (response.ok || response.status === 401 || response.status === 429 || response.status >= 500) break;
  }
  if (response.status === 401) return 'oauth';
  if (!response.ok) throw new Error(response.status === 429 ? 'The MCP server is getting too many requests. Try again in a few minutes.'
    : response.status >= 500 ? 'The MCP server isn’t responding right now. Try again in a few minutes.'
      : 'The MCP server refused the connection. Check its address.');
  // Some servers answer initialize without a token and refuse only tool calls
  // (Google's Workspace servers): one that publishes protected-resource
  // metadata (RFC 9728) naming an authorization server is signed in to.
  try {
    const metadata = await discoverOAuthProtectedResourceMetadata(transport.url, undefined, publicFetch);
    if (metadata.authorization_servers?.length) return 'oauth';
  } catch { /* none published: an open server */ }
  return 'none';
}

/** Whether a server authorizes through GitHub (as GitHub's own MCP server does).
 * GitHub registers no clients on demand, so such servers sign in with the
 * installation's GitHub App instead of the generic MCP OAuth flow. */
export async function authorizesWithGitHub(transport: RemoteMcpTransport): Promise<boolean> {
  try {
    const metadata = await discoverOAuthProtectedResourceMetadata(transport.url, undefined, publicFetch);
    return metadata.authorization_servers?.some((server) => server.replace(/\/$/, '') === 'https://github.com/login/oauth') ?? false;
  } catch { return false; }
}
