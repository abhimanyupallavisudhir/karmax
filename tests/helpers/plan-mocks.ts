import http from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * Local stand-ins for the services the plan harnesses call, so their real
 * CLIs (Kimi Code, Antigravity) run whole turns in tests: sign-in, refresh,
 * model calls with an MCP tool call, and the history a resumed session sends.
 * Each CLI is pointed at its stand-in by its own documented variable
 * (Kimi Code: KIMI_CODE_OAUTH_HOST / KIMI_CODE_BASE_URL; Antigravity:
 * GOOGLE_GEMINI_BASE_URL with a Gemini API key).
 */
export interface MockService {
  url: string;
  /** Every request, as `METHOD path`. */
  requests: string[];
  /** The bodies of model calls, parsed. */
  modelCalls: any[];
  /** Grant types the token endpoint saw. */
  grants: string[];
  close(): Promise<void>;
}

async function serve(handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse, service: MockService) => void): Promise<MockService> {
  const service: MockService = { url: '', requests: [], modelCalls: [], grants: [], close: async () => {} };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => { service.requests.push(`${req.method} ${req.url}`); handler(req, body, res, service); });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  service.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  service.close = () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
  return service;
}

const json = (res: http.ServerResponse, status: number, value: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
};

/** Kimi Code's sign-in (device code, refresh) and its coding API. The first
 * model call that offers tavya's control tool gets a call to it; the rest a
 * plain answer. */
export async function mockKimi(opts: { expiresIn?: number; reply?: string; quota?: () => boolean } = {}): Promise<MockService> {
  let issued = 0;
  return serve((req, body, res, service) => {
    const url = req.url ?? '';
    if (url.endsWith('/api/oauth/device_authorization'))
      return json(res, 200, { user_code: 'ABCD-EFGH', device_code: 'device-1', verification_uri: `${service.url}/device`,
        verification_uri_complete: `${service.url}/device?code=ABCD-EFGH`, expires_in: 600, interval: 1 });
    if (url.endsWith('/api/oauth/token')) {
      const grant = new URLSearchParams(body).get('grant_type') ?? '';
      service.grants.push(grant);
      issued++;
      return json(res, 200, { access_token: `kimi-access-${issued}`, refresh_token: `kimi-refresh-${issued}`,
        expires_in: opts.expiresIn ?? 3600, token_type: 'Bearer', scope: 'kimi-code' });
    }
    if (url.endsWith('/models')) return json(res, 200, { data: [{ id: 'kimi-for-coding', display_name: 'Kimi for coding', limit: { context: 262144 } }] });
    if (url.endsWith('/chat/completions')) {
      const call = JSON.parse(body);
      service.modelCalls.push(call);
      if (opts.quota?.()) return json(res, 429, { error: { type: 'rate_limit_reached_error',
        message: "You've reached your usage limit for this billing cycle. Your quota will be refreshed in the next cycle." } });
      const toolResult = (call.messages ?? []).some((message: any) => message.role === 'tool');
      const offered = (call.tools ?? []).some((tool: any) => tool.function?.name === 'mcp__karmax_control__create_review_info');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (delta: unknown, finish: string | null) => res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1,
        model: 'kimi-for-coding', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      if (offered && !toolResult) {
        chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'mcp__karmax_control__create_review_info',
          arguments: JSON.stringify({ caption: 'from Kimi Code in the sandbox' }) } }] }, null);
        chunk({}, 'tool_calls');
      } else {
        chunk({ role: 'assistant', content: opts.reply ?? 'Kimi done.' }, null);
        chunk({}, 'stop');
      }
      res.write('data: [DONE]\n\n');
      return res.end();
    }
    json(res, 404, { error: 'not found' });
  });
}

/** The Gemini API as Antigravity calls it with a Gemini API key. The first
 * model call that offers tavya's control tool gets a call to it. Antigravity
 * also asks for a title in calls of its own, which get a plain answer. */
export async function mockGemini(opts: { reply?: string; quota?: () => boolean } = {}): Promise<MockService> {
  return serve((req, body, res, service) => {
    const url = req.url ?? '';
    if (!/:(stream)?[gG]enerateContent/.test(url)) return json(res, 404, { error: { code: 404, message: 'not found' } });
    const call = JSON.parse(body || '{}');
    service.modelCalls.push(call);
    if (opts.quota?.()) return json(res, 429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED',
      message: 'You exceeded your current quota, please check your plan and billing details.' } });
    const declarations = (call.tools ?? []).flatMap((tool: any) => tool.functionDeclarations ?? []);
    const control = declarations.find((fn: any) => fn.name === 'mcp_karmax_control_create_review_info');
    const answered = (call.contents ?? []).some((content: any) => (content.parts ?? []).some((part: any) => part.functionResponse));
    // Antigravity adds required arguments of its own to each MCP tool (such
    // as `toolSummary`), which a model fills in.
    const required = (control?.parameters ?? control?.parametersJsonSchema)?.required ?? [];
    const part = control && !answered
      ? { functionCall: { name: control.name, args: { ...Object.fromEntries(required.map((name: string) => [name, `${name} from the model`])),
        caption: 'from Antigravity in the sandbox' } } }
      : { text: opts.reply ?? 'Antigravity done.' };
    const payload = { candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP', index: 0 }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 14 } };
    if (url.includes('stream')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify(payload)}\r\n\r\n`);
      return res.end();
    }
    json(res, 200, payload);
  });
}

/** The text of every user turn a model call carried (Kimi: messages; Gemini: contents). */
export function userTexts(call: any): string {
  const kimi = (call.messages ?? []).filter((message: any) => message.role === 'user')
    .map((message: any) => typeof message.content === 'string' ? message.content : JSON.stringify(message.content));
  const gemini = (call.contents ?? []).filter((content: any) => content.role === 'user')
    .flatMap((content: any) => (content.parts ?? []).map((part: any) => part.text ?? ''));
  return [...kimi, ...gemini].join('\n');
}
