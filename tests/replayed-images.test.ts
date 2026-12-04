import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AttachmentStore } from '../src/store/attachments.js';
import { conversationToPromptText, promptSegments } from '../src/agent/history.js';
import { acpPromptBlocks, anthropicPromptContent } from '../src/agent/images.js';
import type { ImageRef, Message } from '../src/domain/types.js';
import type { PlatformToolContext, TurnInput } from '../src/agent/types.js';

/**
 * ceo #2 (2026-11-30 → 12-04): the owner's old screenshots arrived with every new
 * message. They were stored once, each on its own message; but a turn that starts
 * a fresh session replays the whole conversation as one prompt, and the adapters
 * put every message's images after all of its text — so they reached the agent as
 * attachments of the newest message. Each image must stay with its own message.
 */

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64',
);

const sdk = vi.hoisted(() => ({ prompts: [] as any[] }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  tool: (name: string, description: string, shape: Record<string, any>, run: any) => ({ name, description, shape, run }),
  createSdkMcpServer: (opts: { name: string; tools: any[] }) => ({ type: 'sdk', name: opts.name, tools: opts.tools }),
  query: (args: any) => (async function* () {
    const consumed: string[] = [];
    void (async () => { for await (const m of args.prompt) { sdk.prompts.push(m.message.content); consumed.push(m.uuid); } })();
    yield { type: 'system', subtype: 'init', session_id: 'sess-new' };
    await new Promise((resolve) => setTimeout(resolve, 5));
    yield { type: 'assistant', uuid: 'a1', user_message_uuids: consumed, message: { content: [{ type: 'text', text: 'ok' }] } };
    yield { type: 'result', subtype: 'success', session_id: 'sess-new', num_turns: 1 };
  })(),
}));
const { ClaudeAdapter } = await import('../src/agent/claude.js');
const { imagesNamedInText } = await import('../src/agent/codex.js');

function context(): PlatformToolContext {
  return {
    openPr: () => {}, signalCompletion: () => {}, createReviewInfo: () => {}, createSubTask: () => {},
    addCheckout: async () => ({ name: '', root: '', branch: '' }), respondToSubTask: () => {},
    raiseToParent: () => {}, waitForSubtasks: () => {}, saveSkill: () => {}, resolveDecision: () => {},
    confirmDecision: () => {}, requestSpend: async () => ({ status: 'denied' as const }),
    requestWait: () => {}, jobStarted: () => {}, emit: () => {}, emitActivity: () => {},
  };
}

describe('replayed conversations keep each image with its own message', () => {
  let screenshot: ImageRef;
  let conversation: Message[];
  beforeEach(() => {
    process.env.KARMAX_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-replay-img-'));
    screenshot = new AttachmentStore().put(PNG, 'image/png');
    sdk.prompts = [];
    conversation = [
      { id: 'u1', role: 'user', ts: 1, text: 'Why does Google say redirect_uri_mismatch?', images: [screenshot] },
      { id: 'a1', role: 'agent', ts: 2, text: 'The redirect URI is not registered.' },
      { id: 'u2', role: 'user', ts: 3, text: 'No, they keep coming back by themselves' },
    ];
  });

  it('Claude: a fresh session gets the screenshot after its own message, and the newest message without it', async () => {
    await new ClaudeAdapter().runTurn({
      profile: { id: 'p', name: 'p', provider: 'claude', role: 'do', capabilities: [] },
      world: { handle: { id: 'task_replay', root: process.cwd() } } as any,
      resolvedAuth: { configHome: process.cwd() },
      messages: conversation, role: 'do', systemPrompt: 'test',
    } as TurnInput, context());
    const content = sdk.prompts[0];
    expect(content.map((block: any) => block.type)).toEqual(['text', 'image', 'text']);
    expect(content[0].text).toBe('Why does Google say redirect_uri_mismatch?');
    expect(content[1].source.data).toBe(PNG.toString('base64'));
    // The newest message is the last thing said, with no attachment after it.
    expect(content[2].text).toBe('assistant: The redirect URI is not registered.\n\nNo, they keep coming back by themselves');
  });

  it('Claude: a resumed session gets only the new message, without the earlier screenshot', async () => {
    await new ClaudeAdapter().runTurn({
      profile: { id: 'p', name: 'p', provider: 'claude', role: 'do', capabilities: [] },
      world: { handle: { id: 'task_replay', root: process.cwd() } } as any,
      resolvedAuth: { configHome: process.cwd() },
      messages: conversation, deliveredMessages: 2, session: 'sess-old', role: 'do', systemPrompt: 'test',
    } as TurnInput, context());
    expect(sdk.prompts[0]).toBe('No, they keep coming back by themselves');
  });

  it('ACP: the same order, with the instructions ahead of the first message', () => {
    const blocks = acpPromptBlocks(conversation, { before: '<instructions>', empty: 'Begin the task.' });
    expect(blocks.map((block) => block.type)).toEqual(['text', 'image', 'text']);
    expect((blocks[0] as any).text).toBe('<instructions>\n\nWhy does Google say redirect_uri_mismatch?');
    expect((blocks[2] as any).text).toContain('No, they keep coming back by themselves');
  });

  it('text-only prompts are byte-for-byte the conversation text', () => {
    const plain = conversation.map(({ images: _images, ...m }) => m);
    expect(anthropicPromptContent(plain)).toBe(conversationToPromptText(plain));
    expect(anthropicPromptContent([], { empty: 'Continue.' })).toBe('Continue.');
    expect(acpPromptBlocks([], { empty: 'Continue.' })).toEqual([{ type: 'text', text: 'Continue.' }]);
  });

  it('segments join back to the conversation text, each image after its own message', () => {
    const second = { ...screenshot, id: 'b'.repeat(64) };
    const messages: Message[] = [...conversation, { id: 'u3', role: 'user', ts: 4, text: 'and this', images: [second] }];
    const segments = promptSegments(messages);
    expect(segments).toEqual([
      { text: 'Why does Google say redirect_uri_mismatch?', images: [screenshot] },
      { text: 'assistant: The redirect URI is not registered.\n\nNo, they keep coming back by themselves\n\nand this', images: [second] },
    ]);
    expect(segments.map((s) => s.text).join('\n\n')).toBe(conversationToPromptText(messages));
  });

  it('a missing image degrades to the text, still in order', () => {
    const dangling = { id: 'f'.repeat(64), mediaType: 'image/png', bytes: 1 };
    expect(anthropicPromptContent([{ ...conversation[0]!, images: [dangling] }, conversation[2]!]))
      .toBe('Why does Google say redirect_uri_mismatch?\n\nNo, they keep coming back by themselves');
  });

  it('Codex exec (every image on one prompt): a replay names whose images they are', () => {
    const named = imagesNamedInText(conversation);
    expect(named[0]!.text).toBe('Why does Google say redirect_uri_mismatch?\n[attached image 1]');
    expect(named[2]!.text).toBe('No, they keep coming back by themselves');
    // One message is its own images' owner: unchanged.
    expect(imagesNamedInText([conversation[0]!])[0]!.text).toBe('Why does Google say redirect_uri_mismatch?');
  });
});
