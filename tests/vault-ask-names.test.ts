import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { VaultItems } from '../src/autonomy/vault-items.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { taskRequests } from '../src/platform/task-asks.js';
import { unnamedVaultItem, vaultAskText, vaultItemName, vaultItemPhrase } from '../src/domain/vault-ask.js';

/**
 * A vault request names its item as the Vault page does — "Show “Wise” to the
 * agent?" / "Use “Wise” without seeing it?" — never by its id (the owner saw
 * "Reveal vi_msrxyzgcb6f0946063", 2026-12-28). src/domain/vault-ask.ts.
 */

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const step of cleanup.reverse()) await step(); cleanup = []; });

const ID = /\bvi_[a-z0-9]+/i;

describe('the name a sentence gives a vault item', () => {
  it('names a password-store path by its site segment, else its last segment; a plain label as it is', () => {
    expect(vaultItemName('finances/banks/wise.com/alice@example.com')).toBe('wise.com');
    expect(vaultItemName('finances/banks/WISE')).toBe('WISE');
    expect(vaultItemName('software/www.overleaf.com/alice@example.com')).toBe('www.overleaf.com');
    expect(vaultItemName('Wise')).toBe('Wise');
    expect(vaultItemName('Stripe live key')).toBe('Stripe live key');
  });

  it('adds the site when it says something the name does not, and never shows an id', () => {
    expect(vaultItemPhrase({ label: 'Wise', domains: ['wise.com'] })).toBe('“Wise” (wise.com)');
    expect(vaultItemPhrase({ label: 'finances/banks/wise.com/alice@example.com', domains: ['wise.com'] })).toBe('“wise.com”');
    expect(vaultItemPhrase(undefined)).toBe('a saved credential');
    expect(vaultItemPhrase({ label: 'vi_msrxyzgcb6f0946063', type: 'login' })).toBe('a saved login');
    expect(unnamedVaultItem('api-key')).toBe('a saved key');
  });

  it('asks in the Vault page words, and names something not in the vault by what was asked, never an id', () => {
    expect(vaultAskText({ mode: 'reveal', itemId: 'vi_1' }, { label: 'Wise' })).toBe('Show “Wise” to the agent?');
    expect(vaultAskText({ mode: 'use', itemId: 'vi_1' }, { label: 'Wise' })).toBe('Use “Wise” without seeing it?');
    expect(vaultAskText({ mode: 'use', kind: 'reset', itemId: 'vi_1' }, { label: 'Wise' })).toBe('“Wise” didn’t work');
    expect(vaultAskText({ mode: 'use', itemId: 'vi_gone' }, undefined)).toBe('Use a saved credential without seeing it?');
    // An agent that asked for an id no longer in the vault: its `name` is that id.
    expect(vaultAskText({ mode: 'reveal', name: 'vi_msrxyzgcb6f0946063' }, undefined)).not.toMatch(ID);
    expect(vaultAskText({ mode: 'use', domain: 'wise.com' }, undefined)).toBe('Use a sign-in for wise.com without seeing it?');
    expect(vaultAskText({ mode: 'use', wants: { label: 'Stripe key' } }, undefined)).toBe('Use “Stripe key” without seeing it?');
  });

  it('is the same rule in the console (web/app.js) as on the server', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'web', 'app.js'), 'utf8');
    const body = (name: string) => {
      const start = src.indexOf(`function ${name}(`);
      let depth = 0;
      for (let at = src.indexOf('{', start); at < src.length; at++) {
        if (src[at] === '{') depth++;
        else if (src[at] === '}' && --depth === 0) return src.slice(start, at + 1);
      }
      throw new Error(name);
    };
    const web = new Function(`${body('vaultItemName')}\n${body('unnamedVaultItem')}\n${body('vaultItemPhrase')}\nreturn { vaultItemPhrase };`)() as { vaultItemPhrase: typeof vaultItemPhrase };
    for (const item of [undefined, { label: 'Wise', domains: ['wise.com'] }, { label: 'finances/banks/WISE' }, { label: 'vi_abc', type: 'ssh-key' },
      { label: 'finances/banks/wise.com/alice@example.com', domains: ['wise.com'] }, { label: 'a/b/', type: 'env' }, { label: 'Mail', domains: ['www.mail.com'], type: 'login' }])
      expect(web.vaultItemPhrase(item), JSON.stringify(item)).toBe(vaultItemPhrase(item));
  });
});

describe('a request carrying only its item id', () => {
  async function fixture() {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-vault-ask-'));
    const store = await Store.create(':memory:');
    cleanup.push(() => store.close(), () => fs.rmSync(home, { recursive: true, force: true }));
    const vault = new VaultItems(store, new CredentialBroker(new Vault(path.join(home, 'vault'))), home);
    await store.setOrganizationMembership('org_personal', 'owner', 'member');
    const project = await store.createProject('Names');
    const task = await store.createTask({ projectId: project.id, title: 'Pay', workflow: 'just-do', workflowVersion: '1', params: { prompt: '' },
      createdBy: { kind: 'user', userId: 'owner' } });
    return { store, vault, project, task };
  }
  const ask = { use: 'ask', reveal: 'ask' } as const;

  it('is titled with the item’s name on the Status card (and every lean reader), never its id', async () => {
    const { store, vault, project, task } = await fixture();
    const synced = await vault.save({ type: 'login', label: 'finances/banks/wise.com/alice@example.com', domains: ['wise.com'], username: 'alice@example.com',
      policy: ask, secrets: { password: 'pw' } });
    const plain = await vault.save({ type: 'api-key', label: 'finances/banks/WISE', policy: ask, secrets: { secret: 'sk' } });
    // get_credential / fill on a known item: the request records only its itemId.
    await vault.request({ taskId: task.id, projectId: project.id, caps: [], itemId: synced.id, mode: 'reveal' });
    await vault.request({ taskId: task.id, projectId: project.id, caps: [], itemId: plain.id, mode: 'use' });
    expect((await vault.requests({ taskId: task.id })).every((request) => request.itemId && !request.name && !request.domain && !request.wants)).toBe(true);

    for (const lean of [false, true]) {
      const titles = (await taskRequests(store, 'org_personal', task.id, undefined, {}, { lean })).filter((r) => r.kind === 'credential').map((r) => r.title);
      expect(titles).toEqual(['Show “wise.com” to the agent?', 'Use “WISE” without seeing it?']);
      for (const title of titles) expect(title).not.toMatch(ID);
    }
  });

  it('keeps no id once its item is gone: an open request is re-titled on read', async () => {
    const { store, vault, project, task } = await fixture();
    const item = await vault.save({ type: 'login', label: 'Wise', domains: ['wise.com'], username: 'a', policy: ask, secrets: { password: 'pw' } });
    await vault.request({ taskId: task.id, projectId: project.id, caps: [], itemId: item.id, mode: 'reveal' });
    const title = async () => (await taskRequests(store, 'org_personal', task.id)).find((r) => r.kind === 'credential')!.title;
    expect(await title()).toBe('Show “Wise” (wise.com) to the agent?');
    await vault.delete(item.id);
    expect(await title()).toBe('Show a saved credential to the agent?');
  });
});

describe('no person-facing vault request text interpolates an item id (source guard)', () => {
  it('the request titles and console cards never fall back to the id', () => {
    const read = (file: string) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    const asks = read('src/platform/task-asks.ts');
    const web = read('web/app.js');
    // The two shapes of the bug: an id as the last resort of a name, or an id interpolated into text.
    const fallback = /\|\|\s*(?:request\.itemId|id)\b(?!\s*[=!.(])/;
    const interpolated = /\$\{\s*(?:esc\()?\s*(?:request|raised|resolved|r)\.itemId\s*\)?\s*\}/;
    const credentialCode = [asks.slice(asks.indexOf('vault.requests({ taskId })'), asks.indexOf('AuthorizationRequests(store, organizationId).requests')),
      ...['rowRequestsHtml', 'credentialRequestRows', 'authorizerDecidedRows'].map((name) => web.slice(web.indexOf(`function ${name}(`), web.indexOf('\nfunction ', web.indexOf(`function ${name}(`) + 10)))];
    for (const code of credentialCode) {
      expect(code.length).toBeGreaterThan(200);
      expect(code).not.toMatch(fallback);
      expect(code.replace(/data-[a-z-]+="\$\{[^}]*\}"/g, '')).not.toMatch(interpolated);
    }
  });
});
