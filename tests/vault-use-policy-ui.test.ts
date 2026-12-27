import fs from 'node:fs';
import vm from 'node:vm';
import { expect, it } from 'vitest';

it('states the browser and environment trust boundary for blind use (AU-14)', () => {
  const source = fs.readFileSync('web/app.js', 'utf8');
  const declaration = source.match(/^const POL_USE_TIP = .+;$/m)![0];
  const tip = vm.runInNewContext(`${declaration}\nPOL_USE_TIP`);
  expect(tip).toMatch(/without showing it to the agent/i);
  // Per use, what is true (task #1764): a login is site-locked, a key is in the agent's computer.
  expect(tip).toMatch(/login is typed only on its own sites/i);
  expect(tip).toMatch(/key or \.env is set in the agent’s computer/i);
  expect(tip).toMatch(/codes, never the 2FA secret/i);
  expect(tip).toMatch(/copy it from the page or the computer/i);
  expect(tip).not.toMatch(/never sees/);
});

it('warns that blind use can still be copied and agent sees reaches the model provider', () => {
  const source = fs.readFileSync('web/app.js', 'utf8');
  const tip = (name: string) => vm.runInNewContext(`${source.match(new RegExp(`^const ${name} = .+;$`, 'm'))![0]}\n${name}`);
  expect(tip('POL_USE_TIP')).toMatch(/gone wrong could still copy it.*send it anywhere/i);
  // The fill refuses any page off the item's sites, so no tip may say it types it on a malicious one.
  for (const name of ['POL_USE_TIP', 'VAULT_RISK_TIP']) expect(tip(name)).not.toMatch(/malicious site/i);
  expect(tip('POL_REVEAL_TIP')).toMatch(/model provider.*training data/i);
});
