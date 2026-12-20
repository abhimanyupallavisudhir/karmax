// Before/after screenshots for "New task never assumes the CEO project" (task
// #1661, wiki features/coordinator § Not the default project) and the project
// name placeholder, against the fake console (no server): the CEO task page on a
// computer, the CEO project and task on a phone, and New project on a phone (it
// also prints whether the placeholder fits its field).
// Usage: node design/ceo-new-task/shoot.cjs <outDir> <prefix>; for "before",
// copy it into a worktree of the base commit and run it there.
const path = require('node:path');
const root = path.join(__dirname, '..', '..');
const [out = path.join(__dirname, 'after'), label = 'after'] = process.argv.slice(2);
const { fakeConsole, launch, taskView } = require(`${root}/tests/helpers/fake-console.cjs`);
// The placeholder's width against the field's room for text, in CSS pixels.
const placeholderFit = (page) => page.locator('#new-project-name').evaluate((el) => {
  const c = document.createElement('canvas').getContext('2d'); const st = getComputedStyle(el);
  c.font = `${st.fontWeight} ${st.fontSize} ${st.fontFamily}`;
  return { text: Math.round(c.measureText(el.placeholder).width), room: el.clientWidth - parseFloat(st.paddingLeft) - parseFloat(st.paddingRight) };
});
(async () => {
  const browser = await launch();
  const ceo = { id: 'c', organizationId: 'o', name: 'CEO', coordinator: true, config: {} };
  const web = { id: 'p', organizationId: 'o', name: 'Website', config: {} };
  const mobile = { id: 'q', organizationId: 'o', name: 'Mobile App', config: {} };
  const pvnp = { id: 'r', organizationId: 'o', name: 'p_v_np', folder: 'research/math', config: {} };
  const schema = [{ name: 'software-dev', params: [{ name: 'prompt', type: 'text', label: 'Prompt', scopes: ['task'], bind: 'prompt' }], stages: [{ key: 'do', label: 'Do' }] }];
  const ceoTask = { id: 'task_ceo', projectId: 'c', num: 1, title: 'CEO (Organization Co-ordinator)', workflow: 'software-dev', params: { coordinator: { wakeHours: 6 } }, lastView: { stage: 'do', status: 'running' }, createdAt: 1 };
  const tasks = [ceoTask];
  const empty = { tasks: [], total: 0, offset: 0, limit: 200, projects: [], tags: [] };
  const open = async (viewport) => {
    const context = await browser.newContext({ serviceWorkers: 'block', viewport, ...(viewport.width < 600 ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}) });
    await fakeConsole(context, { project: web, schema, tasks, async api(p) {
      if (p === '/api/projects') return [ceo, web, mobile, pvnp];
      for (const x of [ceo, mobile, pvnp]) if (p === `/api/projects/${x.id}`) return x;
      if (p === '/api/organizations/o/search') return empty;
      const s = p.match(/^\/api\/projects\/([cpqr])\/search$/)?.[1];
      if (s) { const own = tasks.filter((t) => t.projectId === s); return { ...empty, tasks: own, total: own.length }; }
      const own = p.match(/^\/api\/projects\/([cpqr])\/tasks$/)?.[1];
      if (own) return tasks.filter((t) => t.projectId === own);
      const n = p.match(/^\/api\/projects\/([cpqr])\/tasks\/by-num\/(\d+)$/);
      if (n) return tasks.find((t) => t.projectId === n[1] && t.num === Number(n[2]));
      if (p === '/api/tasks/task_ceo') return taskView(ceoTask, { stage: 'do', status: 'running', messages: [{ role: 'agent', text: 'Checked in: all projects on track.', at: Date.now() - 60000 }] });
      if (p.endsWith('/templates')) return [];
    } });
    context.setDefaultTimeout(8000);
    return { context, page: await context.newPage() };
  };
  // Desktop: the CEO's task page, the sidebar's + (New task).
  let { context, page } = await open({ width: 1280, height: 800 });
  await page.goto('http://console.test/org/ceo/tasks/1');
  await page.locator('#rail-new-task').click();
  await page.locator('#pp-in, #tf-page').first().waitFor();
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${out}/${label}-desktop-ceo-task-new-task.png` });
  await page.keyboard.press('Escape');
  await page.goto('http://console.test/org');
  await page.locator('#expand-task').waitFor();
  await page.evaluate(() => document.activeElement?.blur());
  await page.keyboard.press('p'); await page.keyboard.press('n');
  await page.locator('#new-project-name').waitFor();
  console.log(label, 'desktop placeholder', JSON.stringify(await placeholderFit(page)));
  await context.close();
  // Phone: the CEO task page (← only), then the CEO project's list, New task….
  ({ context, page } = await open({ width: 390, height: 844 }));
  await page.goto('http://console.test/org/ceo');
  await page.locator('#expand-task').click();
  await page.locator('#pp-in, #tf-page').first().waitFor();
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${out}/${label}-phone-ceo-project-new-task.png` });
  await page.goto('http://console.test/org/ceo/tasks/1');
  await page.waitForTimeout(800);
  await page.keyboard.press('Shift+N');
  await page.locator('#pp-in, #tf-page').first().waitFor();
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${out}/${label}-phone-ceo-task-N.png` });
  // Phone: the New project form's name field.
  await page.goto('http://console.test/org');
  await page.locator('#expand-task').waitFor();
  await page.keyboard.press('Escape');
  await page.keyboard.press('p'); await page.keyboard.press('n');
  await page.locator('#new-project-name').waitFor();
  await page.evaluate(() => document.activeElement?.blur());
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${out}/${label}-phone-new-project.png` });
  console.log(label, 'phone placeholder', JSON.stringify(await placeholderFit(page)));
  await context.close();
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
