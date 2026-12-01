import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AcpAdapter } from '../src/agent/acp.js';
import { localProviderCli } from '../src/agent/provider-cli.js';

/**
 * What the pinned OpenCode offers and sends when tavya runs it (admin_docs #8,
 * task #1130), against a stand-in OpenRouter that scripts the model:
 *
 *  · web search: OpenCode offers `websearch` only on its own Zen provider
 *    unless told otherwise, so an agent on OpenRouter could only guess URLs;
 *  · a download that saved an "Access Denied" HTML page as `x.pdf` was read
 *    and sent to the model as a PDF, and Google refused the whole request
 *    ("Request contains an invalid argument"), ending the turn.
 */
const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'models-dev-effort.json');
const opencode = localProviderCli('opencode');
const haveOpenCode = path.isAbsolute(opencode) && fs.existsSync(opencode);

// The bytes cbp.gov answered admin_docs #8's `curl -o cbp_6mo.pdf` with.
const ACCESS_DENIED = '<HTML><HEAD>\n<TITLE>Access Denied</TITLE>\n</HEAD><BODY>\n<H1>Access Denied</H1>\n \n'
  + 'You don\'t have permission to access this file on this server.<P>\n</BODY>\n</HTML>\n';
const REAL_PDF = '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n'
  + 'trailer\n<< /Root 1 0 R >>\n%%EOF\n';

describe.skipIf(!haveOpenCode)('the tools OpenCode runs with in tavya', () => {
  let server: http.Server;
  let base = '';
  let requests: any[] = [];
  let readPath = '';
  const saved = { ...process.env };
  let dir = '';

  const chunk = (delta: unknown, finish: string | null = null) => `data: ${JSON.stringify({
    id: 'gen-1', object: 'chat.completion.chunk', created: 1, model: 'google/gemini-4-neon',
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(finish ? { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } : {}),
  })}\n\n`;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (data) => { body += data; });
      req.on('end', () => {
        const sent = body ? JSON.parse(body) : undefined;
        // OpenCode also asks for a title, without tools: not the agent's call.
        if (!(sent?.tools ?? []).length) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'no title here', code: 400 } }));
          return;
        }
        requests.push(sent);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const answered = (sent.messages ?? []).some((message: any) => message.role === 'tool');
        if (!answered) {
          res.write(chunk({ role: 'assistant', content: null, tool_calls: [{ index: 0, id: 'call_1', type: 'function',
            function: { name: 'read', arguments: JSON.stringify({ filePath: readPath }) } }] }));
          res.write(chunk({}, 'tool_calls'));
        } else {
          res.write(chunk({ role: 'assistant', content: 'done' }));
          res.write(chunk({}, 'stop'));
        }
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as any).port}/v1`;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-opencode-tools-'));
    Object.assign(process.env, {
      KARMAX_OPENCODE_CMD: opencode,
      OPENCODE_MODELS_PATH: FIXTURE,
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      KARMAX_HOME: path.join(dir, 'karmax-home'),
    });
  });
  afterAll(() => {
    server?.close();
    for (const key of ['KARMAX_OPENCODE_CMD', 'OPENCODE_MODELS_PATH', 'OPENCODE_DISABLE_MODELS_FETCH', 'KARMAX_HOME']) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  /** One turn in which the model reads `file`; the agent's requests as the vendor received them. */
  async function turn(file: string, content: string) {
    requests = [];
    const home = path.join(dir, 'home');
    fs.mkdirSync(path.join(home, 'config', 'opencode'), { recursive: true });
    fs.writeFileSync(path.join(home, 'config', 'opencode', 'opencode.json'),
      JSON.stringify({ provider: { openrouter: { options: { baseURL: base } } } }));
    const world = path.join(dir, 'world');
    fs.mkdirSync(world, { recursive: true });
    readPath = path.join(world, file);
    fs.writeFileSync(readPath, content);
    const result = await new AcpAdapter('opencode').runTurn({
      profile: { id: 'p', name: 'Agent', provider: 'opencode', modelProvider: 'openrouter', model: 'openrouter/google/gemini-4-neon', role: 'do' },
      world: { handle: { id: 'w', root: world, branch: 'task', base: 'main' } },
      messages: [{ id: 'm', role: 'user', text: `read ${file}`, ts: 0 }],
      systemPrompt: 'Be brief.',
      role: 'do',
      resolvedAuth: { apiKey: 'test-key', configHome: home },
    } as any, { emit() {}, emitActivity() {}, onSession() {} } as any);
    return { result, requests };
  }

  it('offers web search, and keeps a page an error saved as .pdf out of the request', async () => {
    const { result, requests: sent } = await turn('cbp_6mo.pdf', ACCESS_DENIED);
    expect(result.output).toContain('done');
    const tools = sent[0].tools.map((tool: any) => tool.function?.name);
    expect(tools).toContain('webfetch');
    expect(tools).toContain('websearch');
    // The read's result reached the model as text saying what the file is,
    // and no PDF went with it (Google refused the whole request for one).
    expect(sent).toHaveLength(2);
    const followUp = JSON.stringify(sent[1].messages);
    expect(followUp).not.toContain('application/pdf');
    expect(followUp).not.toContain(Buffer.from(ACCESS_DENIED).toString('base64').slice(0, 40));
    expect(followUp).toContain('cbp_6mo.pdf is not a PDF: it holds an HTML page (\\"Access Denied Access Denied');
  }, 120_000);

  it('still attaches a real PDF', async () => {
    const { requests: sent } = await turn('real.pdf', REAL_PDF);
    expect(sent).toHaveLength(2);
    const followUp = JSON.stringify(sent[1].messages);
    expect(followUp).toContain(Buffer.from(REAL_PDF).toString('base64').slice(0, 40));
    expect(followUp).not.toContain('is not a PDF');
  }, 120_000);
});
