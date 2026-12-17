// A task's setup in its conversation (wiki features/setup-steps): one folded
// line once its computer is ready; while it runs, the phase under way is the
// conversation's live line; when it fails, the group opens by itself and says
// what failed and why, with the command's last lines and the buttons that fix
// it, instead of an error card that says only that something went wrong.
// Full console shell, Chromium, deterministic local API fakes.
// Run: node web/setup-steps.browser.test.cjs   (SETUP_STEPS_SHOTS=<dir> also saves screenshots)
const assert = require('node:assert/strict');
const path = require('node:path');
const { fakeConsole, launch, taskView } = require('../tests/helpers/fake-console.cjs');

const T0 = Date.now() - 3600_000;
const at = (seconds) => T0 + seconds * 1000;
let seq = 0;
/** One setup step's event, as src/world/setup-log.ts writes it. */
const step = (taskId, turnId, ts, id, kind, phase, title, detail) => ({ seq: ++seq, type: 'agent.activity', taskId, projectId: 'p', ts,
  payload: { role: 'setup', turnId, attempt: 1, id, kind, phase, title, ...(detail ? { detail } : {}) } });
/** A whole run: its head and each phase, started and ended. */
function run(taskId, turnId, start, phases, end) {
  const events = [step(taskId, turnId, at(start), 'setup', 'setup', 'started', end?.restore ? 'Restoring computer' : 'Setting up computer')];
  let t = start;
  phases.forEach(([title, took, outcome, detail, kind = 'status'], index) => {
    const id = `${index + 1}-p`;
    events.push(step(taskId, turnId, at(t), id, kind, 'started', title, outcome === 'started' ? detail : undefined));
    t += took;
    if (outcome !== 'started') events.push(step(taskId, turnId, at(t), id, kind, outcome, title, detail));
  });
  if (end) events.push(step(taskId, turnId, at(t), 'setup', 'setup', end.phase, end.restore ? 'Restoring computer' : 'Setting up computer', end.detail));
  return events;
}

// pramana #231 (2026-12-13): "Any" found nothing within its max price with room.
const ROUTED = "Every computer this task can use at up to $0.357/h is full (Hetzner (tavya's): 872 of its 1024 GB of disk taken). "
  + "Waiting for one to free up, or run on Google Cloud (tavya's) at $0.547/h.";
const WAIT_LINE = "Waiting for a machine: Every computer this task can use at up to $0.357/h is full (Hetzner (tavya's): 872 of its 1024 GB of disk taken).";

const PIP = Array.from({ length: 20 }, (_, i) => i === 19
  ? 'ERROR: Could not install packages due to an OSError: [Errno 28] No space left on device' : `  Downloading part-${i}.whl (120 MB)`).join('\n');

(async () => {
  const browser = await launch();
  const shots = process.env.SETUP_STEPS_SHOTS;
  try {
    const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: {} };
    const task = (id, num, title, lastView) => ({ id, projectId: 'p', num, title, workflow: 'software-dev', params: {}, tags: [], lastView });
    const ready = task('ok', 1, 'Fine-tune the classifier', { stage: 'do', status: 'active' });
    const broken = task('bad', 2, 'Train on the full corpus', { stage: 'setup', status: 'waiting' });
    const live = task('live', 3, 'Rerun the evaluation', { stage: 'setup', status: 'active' });
    const waiting = task('wait', 4, 'Xia-Shang-Zhou chronology', { stage: 'setup', status: 'waiting' });
    const ask = (id, ts) => ({ id: `${id}-m0`, role: 'user', text: 'Train the model on the full corpus.', ts });

    const events = {
      ok: [
        ...run('ok', 'setup-a', 1, [
          ['Picking a computer', 1, 'completed', 'Hetzner · 8 CPU · 32 GB · 217 GB disk · $0.12/h'],
          ['Starting the computer', 50, 'completed'],
          ['Checking out repositories', 9, 'completed', 'pramana, pramana-wiki'],
          ['Restoring project data', 160, 'completed', '12 GB of 12 GB'],
          ['pip install -r requirements.txt', 20, 'completed', undefined, 'command'],
        ], { phase: 'completed' }),
        { seq: ++seq, type: 'agent.activity', taskId: 'ok', projectId: 'p', ts: at(300),
          payload: { role: 'do', turnId: 'turn-1', attempt: 1, id: 'c1', kind: 'command', phase: 'completed', title: 'python train.py --epochs 1' } },
      ],
      bad: [
        // The first attempt died while copying the data; the retry got further and failed in pip.
        ...run('bad', 'setup-1', 1, [
          ['Picking a computer', 1, 'completed', 'Hetzner · 8 CPU · 32 GB · 217 GB disk · $0.12/h'],
          ['Starting the computer', 40, 'completed'],
          ['Restoring project data', 1062, 'failed', 'the machine was lost'],
        ], { phase: 'failed', detail: 'Restoring project data — the machine was lost' }),
        ...run('bad', 'setup-2', 1200, [
          ['Picking a computer', 1, 'completed', 'Hetzner · 8 CPU · 32 GB · 217 GB disk · $0.12/h'],
          ['Starting the computer', 45, 'completed'],
          ['Restoring project data', 1060, 'completed', '207 GB of 207 GB'],
          ['pip install -r requirements.txt', 30, 'failed', `no space left on device\n\n${PIP}`, 'command'],
        ], { phase: 'failed', detail: 'pip install -r requirements.txt — no space left on device' }),
      ],
      // Picking a computer, then waiting for room: said with its reason, marked waiting.
      wait: [
        ...run('wait', 'setup-w', 1, [['Picking a computer', 1, 'started']]),
        { ...step('wait', 'setup-w', at(3), '1-p', 'status', 'updated', 'Picking a computer', WAIT_LINE), payload: {
          ...step('wait', 'setup-w', at(3), '1-p', 'status', 'updated', 'Picking a computer', WAIT_LINE).payload, waiting: true } },
      ],
      live: run('live', 'setup-l', 1, [
        ['Picking a computer', 1, 'completed', 'E2B · 8 CPU · 8 GB · 29 GB disk'],
        ['Starting the computer', 12, 'completed'],
        ['Restoring project data', 30, 'started', '120 GB of 207 GB'],
      ]),
    };
    const views = {
      ok: taskView(ready, { messages: [ask('ok', at(0))], agentTurn: { role: 'do', state: 'running' }, actions: [{ name: 'followUp', enabled: true }] }),
      bad: taskView(broken, { messages: [ask('bad', at(0))], status: 'waiting', stage: 'setup',
        waitingFor: { kind: 'human', reason: 'error', audience: ['@creator'] },
        error: 'Setup failed: the disk filled while setting up. Bigger disk (up to 1024 GB) fixes it.',
        outOfDisk: true, usage: { provider: 'hetzner', disk: { usedMb: 217 * 1024, totalMb: 217 * 1024 }, maxDiskGb: 1024 },
        actions: [{ name: 'retry', enabled: true }, { name: 'cancel', enabled: true, danger: true }] }),
      live: taskView(live, { messages: [ask('live', at(0))], status: 'active', stage: 'setup', actions: [] }),
      wait: taskView(waiting, { messages: [ask('wait', at(0))], status: 'waiting', stage: 'setup',
        waitingFor: { kind: 'retry', summary: 'Waiting for a machine', detail: ROUTED, until: Date.now() + 30_000 }, actions: [] }),
    };
    const posted = [];

    for (const scheme of ['light', 'dark']) for (const phone of [false, true]) {
      const context = await browser.newContext({ serviceWorkers: 'block', colorScheme: scheme,
        viewport: phone ? { width: 390, height: 780 } : { width: 1280, height: 820 }, ...(phone ? { isMobile: true, hasTouch: true } : {}) });
      context.setDefaultTimeout(8000);
      await fakeConsole(context, { project, tasks: [ready, broken, live, waiting], api(p, request) {
        const id = /^\/api\/tasks\/([^/]+)/.exec(p)?.[1];
        if (request.method() === 'POST') { posted.push(`${p} ${request.postData()}`); return { ok: true }; }
        if (id && p === `/api/tasks/${id}`) return views[id];
        if (id && p === `/api/tasks/${id}/events`) return events[id];
        return undefined;
      } });
      const errors = [];
      const page = await context.newPage();
      page.on('pageerror', (error) => { errors.push(error.message); console.error('page:', error.message); });
      const open = async (num) => {
        await page.goto(`http://console.test/org/workspace/tasks/${num}`);
        await page.locator('#ck-thread').waitFor();
      };
      const label = `${scheme}${phone ? ' phone' : ''}`;

      // Done: one folded line, its time; nothing else is said.
      await open(1);
      const done = page.locator('#ck-thread details.setup-fold');
      await done.waitFor();
      assert.equal(await done.count(), 1, `${label}: one group for the one setup`);
      assert.equal(await done.evaluate((d) => d.open), false, `${label}: a setup that went well is folded`);
      assert.match(await done.locator(':scope > summary').innerText(), /Computer set up\s*4 min/, `${label}: it says it is set up, and how long it took`);
      assert.equal(await page.getByText('python train.py --epochs 1').count() >= 1, true, 'the agent\'s work follows it');
      if (shots) await page.screenshot({ path: path.join(shots, `setup-done-${scheme}${phone ? '-phone' : ''}.png`) });
      await done.locator(':scope > summary').click();
      assert.equal(await done.locator('.setup-phase').count(), 5, `${label}: opened, it lists each phase`);
      assert.match(await done.locator('.setup-phase').first().innerText(), /Picking a computer\s*Hetzner · 8 CPU · 32 GB · 217 GB disk · \$0\.12\/h/);

      // Running: the live line is the phase under way, and the group is open.
      await open(3);
      const running = page.locator('#ck-thread details.setup-fold');
      await running.waitFor();
      assert.equal(await running.evaluate((d) => d.open), true, `${label}: a setup under way is open`);
      assert.match(await running.locator(':scope > summary').innerText(), /Setting up computer\s*Restoring project data · 120 GB of 207 GB/);
      const presence = page.locator('.conversation-presence');
      // A phone's bar is a dot whose tip says it; the open group's line says it in the thread.
      assert.match(phone ? await presence.first().getAttribute('title') : await presence.first().innerText(),
        /Restoring project data · 120 GB of 207 GB/, `${label}: the live line says the phase, not "Starting agent"`);

      if (shots) await page.screenshot({ path: path.join(shots, `setup-running-${scheme}${phone ? '-phone' : ''}.png`) });
      assert.equal(await running.locator('.presence-dot').first().evaluate((dot) => getComputedStyle(dot).animationName), 'pulse',
        `${label}: work under way pulses`);

      // Waiting for room: the phase says why, as a wait for a runner does, and nothing pulses as if it worked.
      await open(4);
      const held = page.locator('#ck-thread details.setup-fold');
      await held.waitFor();
      assert.equal(await held.evaluate((d) => d.open), true, `${label}: a setup waiting for room stays open`);
      assert.match(await held.locator(':scope > summary').innerText(), /Setting up computer\s*Picking a computer · Waiting for a machine: Every computer this task can use at up to \$0\.357\/h is full/,
        `${label}: it says it waits, and why`);
      const dots = held.locator('.presence-dot');
      assert.ok(await dots.count() >= 2, `${label}: the group and its phase each have a mark`);
      assert.deepEqual(await dots.evaluateAll((all) => all.map((dot) => getComputedStyle(dot).animationName)), Array(await dots.count()).fill('none'),
        `${label}: no spinner while it waits`);
      assert.equal(await page.locator('.conversation-presence.waiting').count() >= 1, true, `${label}: the live line is a wait, not work`);
      assert.equal(await page.getByRole('button', { name: /Run on Google Cloud/ }).count() >= 1, true, `${label}: and offers the computer it could run on now`);
      if (shots) await page.screenshot({ path: path.join(shots, `setup-waiting-${scheme}${phone ? '-phone' : ''}.png`) });

      // Failed: the latest attempt opens by itself, says what and why, with the output and the fixes.
      await open(2);
      const groups = page.locator('#ck-thread details.setup-fold');
      await groups.first().waitFor();
      assert.equal(await groups.count(), 2, `${label}: each attempt is a group of its own`);
      const [first, latest] = [groups.nth(0), groups.nth(1)];
      assert.equal(await first.evaluate((d) => d.open), false, `${label}: an earlier failed attempt stays folded`);
      assert.match(await first.locator(':scope > summary').innerText(), /Failed while setting up:\s*Restoring project data — the machine was lost/);
      assert.equal(await latest.evaluate((d) => d.open), true, `${label}: the failure that stopped the task opens by itself`);
      assert.match(await latest.locator(':scope > summary').innerText(), /Failed while setting up:\s*pip install -r requirements\.txt — no space left on device/);
      if (shots) await page.screenshot({ path: path.join(shots, `setup-failed-${scheme}${phone ? '-phone' : ''}.png`), fullPage: false });
      const output = latest.locator('details.setup-output');
      assert.equal(await output.count(), 1, 'the failed command has its output');
      await output.locator('summary').click();
      const lines = (await output.locator('pre').innerText()).split('\n');
      assert.equal(lines.length, 20, 'its last 20 lines');
      assert.match(lines.at(-1), /\[Errno 28\] No space left on device/);
      assert.equal(await latest.getByRole('button', { name: 'Bigger disk' }).count(), 1, `${label}: Bigger disk is under the failure`);
      assert.equal(await latest.getByRole('button', { name: 'Retry' }).count(), 1, `${label}: so is Retry`);
      assert.equal(await page.locator('#ck-thread .msg.system.error').count(), 0, `${label}: no second card says something went wrong`);
      if (!phone && scheme === 'light') {
        await latest.getByRole('button', { name: 'Retry' }).click();
        await page.waitForFunction(() => true);
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.ok(posted.some((entry) => entry.startsWith('/api/tasks/bad/signal') && entry.includes('"retry"')), 'Retry retries the task');
        await page.evaluate(() => document.querySelector('#ck-thread details.setup-fold:last-of-type [data-setup-act="bigger-disk"]')?.click());
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.ok(posted.some((entry) => entry.startsWith('/api/tasks/bad/bigger-disk')), 'Bigger disk grows the disk');
      }
      assert.deepEqual(errors, []);
      await context.close();
    }
    console.log('setup-steps: ok');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exit(1); });
