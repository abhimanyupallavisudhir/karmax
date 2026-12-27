// Source-level regressions for a batch of console bugs: invisible toasts, a
// reconnect backfill that never ran, a duplicated keyframe that froze every
// "working" indicator, silent form failures, an unescaped widget branch, a
// listener leak, and the copy/affordance fixes that went with them.
//
// These are deliberately DOM-free — they assert on the shipped source, like the
// other web/* regressions, because the console has no build step to hook into.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { scanWikiRefs } from '../src/wiki/wiki.js';

const webDir = path.resolve('web');
const app = fs.readFileSync(path.join(webDir, 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(webDir, 'styles.css'), 'utf8');
const html = fs.readFileSync(path.join(webDir, 'index.html'), 'utf8');

/** The source of one event handler: from its anchor to the end of its callback. */
function handlerAfter(anchor: string): string {
  const at = app.indexOf(anchor);
  expect(at, `anchor not found: ${anchor}`).toBeGreaterThan(-1);
  return app.slice(at, at + 2000);
}

describe('toasts are reachable', () => {
  it('stacks above every scrim, so modal validation errors are visible', () => {
    const toasts = /\.toasts \{[^}]*z-index: (\d+)/.exec(css);
    expect(toasts).not.toBeNull();
    const toastZ = Number(toasts![1]);
    // Every other stacking context that can cover the viewport must sit below it.
    for (const [, z] of css.matchAll(/z-index: ?(\d+)/g)) {
      expect(Number(z)).toBeLessThanOrEqual(toastZ);
    }
  });

  it('gives every toast a dismiss button, and errors the longest dwell', () => {
    // The whole function, however long its comments grow (a fixed window once cut it short).
    const start = app.indexOf('function toast(msg, err = false, action)');
    expect(start).toBeGreaterThan(-1);
    const toastFn = app.slice(start, app.indexOf('\n}\n', start) + 2);
    // × on every toast, not only errors (#1660): it is no longer inside an `if (err)`.
    expect(toastFn).toContain('toast-dismiss');
    expect(toastFn).not.toMatch(/\n  if \(err\) \{[\s\S]*?toast-dismiss/);
    // Twice the old 3.2 s / 6.5 s / 9 s (#1660). An error the user may need to read lingers longest,
    // even with an action (Reload on a page a deploy left behind, Report): the dwell asks about the
    // error first (pramana#292). Behaviour: tests/toasts.browser.test.ts.
    expect(app).toContain('const TOAST_MS = { info: 6400, action: 13000, error: 18000 };');
    expect(toastFn).toContain('dwell(t, err ? TOAST_MS.error : action ? TOAST_MS.action : TOAST_MS.info)');
    expect(toastFn).not.toMatch(/setTimeout\(\(\) => t\.remove\(\), \d/);
    expect(css).toContain('.toast-dismiss');
  });

  it('announces itself to assistive tech', () => {
    expect(html).toMatch(/<div class="toasts" id="toasts"[^>]*aria-live="polite"/);
    expect(html).toMatch(/<div class="toasts" id="toasts"[^>]*role="status"/);
  });
});

describe('websocket reconnect', () => {
  // A reconnect resumes from the page's cursor, or reads the page again on
  // resync (#1111): web/change-notices.test.cjs, tests/live-catch-up.browser.test.ts.
  it('never guards on a state key that does not exist', () => {
    // S.taskId never existed — the old guard was permanently false.
    expect(app).not.toMatch(/\bS\.taskId\b/);
  });
});

describe('profile account controls', () => {
  it('offers a plain-language export of all data linked to the signed-in user', () => {
    expect(app).toContain('id="export-user-data"');
    expect(app).toContain('Your data');
    expect(app).toContain('/api/user/export');
  });

  it('lets an unverified user resend their confirmation email from the email row', () => {
    expect(app).toContain('id="profile-resend-confirmation"');
    expect(app).toContain('>Resend confirmation<');
    expect(app).not.toContain('confirmation pending');
    const handler = handlerAfter("$('#profile-resend-confirmation')?.addEventListener");
    expect(handler).toContain('resendConfirmationEmail');
  });

  it('edits the existing email row instead of rendering a second email card', () => {
    expect(app).toContain('data-profile-edit="email"');
    expect(app).toContain('id="profile-email-panel"');
    expect(app).toContain('id="profile-email"');
    expect(app).toContain("fetch('/api/auth/change-email'");
    expect(app).toContain('Confirmation link sent to');
    expect(app).not.toContain("row('Account'");
    expect(css).toContain('.profile-edit-panel');
    expect(css).not.toContain('.profile-email-form');
  });

  it('offers a masked password row and a complete change-password panel', () => {
    expect(app).toContain('aria-label="Password is set">••••••••<');
    expect(app).toContain('data-profile-edit="password"');
    expect(app).toContain('id="profile-password-panel"');
    expect(app).toContain('id="profile-current-password"');
    expect(app).toContain('id="profile-new-password"');
    expect(app).toContain('id="profile-confirm-password"');
    expect(app).toContain("fetch('/api/auth/change-password'");
  });

  it('does not expose delivery settings before external channels are implemented', () => {
    const notifications = app.slice(app.indexOf('function notificationsCard()'), app.indexOf('function wireNotificationsCard()'));
    expect(notifications).not.toContain('>Delivery<');
    expect(notifications).not.toContain('data-delivery=');
    expect(notifications).not.toContain('Outcome updates for tasks I follow');
    expect(app).not.toContain("$('#save-delivery')");
  });
});

describe('organization data controls', () => {
  it('puts a clearly described full-data export in Advanced settings', () => {
    const start = app.indexOf('id="settings-advanced"');
    const end = app.indexOf('function pendingInvitationRow', start);
    expect(start).toBeGreaterThan(-1);
    const advanced = app.slice(start, end);
    expect(advanced).toContain('readable JSON archive');
    expect(advanced).toContain('Passwords, tokens and stored credentials are never included.');
    expect(advanced).toContain('id="export-organization"');
  });
});

describe('animations', () => {
  it('defines @keyframes pulse exactly once', () => {
    expect([...css.matchAll(/@keyframes pulse(?![-\w])/g)]).toHaveLength(1);
  });

  it('keeps the breathing status dots on the alternating keyframe', () => {
    // A second `@keyframes pulse` silently overrode this one and made the four
    // "agent is working" dots fade-and-snap instead of breathe.
    expect(css).toContain('@keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.4; } }');
    expect([...css.matchAll(/animation: pulse 1\.4s ease-in-out infinite;/g)].length).toBeGreaterThanOrEqual(4);
    expect(css).toContain('@keyframes pulse-dot');
    expect(css).toContain('animation: pulse-dot 1s ease-in-out infinite alternate');
  });
});

describe('forms report their failures', () => {
  // Each of these used to await bare, with the success toast after the await:
  // on failure the button looked dead and the rejection went unhandled.
  const anchors = [
    "row.querySelector('.resource-toggle').addEventListener",
    "row.querySelector('.resource-delete').addEventListener",
    "box.querySelectorAll('.service-delete')",
    "box.querySelector('#environment-save')?.addEventListener",
  ];
  for (const anchor of anchors) {
    it(`${anchor} surfaces the error`, () => {
      expect(handlerAfter(anchor)).toMatch(/catch \((error|e)\) \{ toast\(/);
    });
  }

  it('replaces dead-end pane errors with a retry', () => {
    expect(app).not.toContain('box.textContent = error.message');
    expect(app).toContain('function paneError(box, error, retry)');
    expect(app).toContain('Couldn’t load this section.');
  });
});

describe('workflow choice', () => {
  // Goal is retired (an agent Reviewer covers it), leaving one workflow to
  // start: no picker in the task form and no workflow named on the task page.
  it('offers no workflow picker and names no workflow on the task page', () => {
    const workflows = new Function(`${app.slice(app.indexOf('const WORKFLOWS ='), app.indexOf('const workflowLabel ='))}; return WORKFLOWS;`)() as { id: string }[];
    expect(workflows.map((w) => w.id)).toEqual(['software-dev']);
    for (const gone of ['id="tf-wf"', "$('#tf-wf')", 'tp-workflow-mode', 'function workflowSection(', 'function wireWorkflowMode(', 'Goal (auto-run)', 'Goal mode enabled'])
      expect(app).not.toContain(gone);
  });
});

describe('destructive actions confirm first', () => {
  it('confirms before removing a project member', () => {
    expect(handlerAfter("row.querySelector('.project-member-remove')")).toContain('confirm(');
  });

  it('confirms before deleting a project service', () => {
    expect(handlerAfter("box.querySelectorAll('.service-delete')")).toContain('confirm(');
  });
});

describe('manual PR opening', () => {
  it('distinguishes opening a new PR from returning an existing PR to Review', () => {
    const start = app.indexOf('function hasOpenPullRequest(');
    const end = app.indexOf('// the generic auto-render floor', start);
    const helpers = new Function(`${app.slice(start, end)}; return { hasOpenPullRequest, taskActionLabel };`)() as {
      hasOpenPullRequest: (view: any) => boolean;
      taskActionLabel: (view: any, action: any) => string;
    };
    const action = { name: 'openPr', label: 'Open PR' };

    expect(helpers.taskActionLabel({ stage: 'escalated' }, { ...action, label: 'Commit changes, open & confirm PR' }))
      .toBe('Commit changes, open & confirm PR');
    expect(helpers.taskActionLabel({}, action)).toBe('Manually send to review');
    expect(helpers.taskActionLabel({ pr: { state: 'open', merged: false } }, action)).toBe('Back to review');
    expect(helpers.taskActionLabel({ prs: [{ state: 'closed', merged: false }] }, action)).toBe('Manually send to review');
    expect(helpers.hasOpenPullRequest({ prs: [{ state: 'open', merged: true }] })).toBe(false);
  });

  it('confirms the context-specific action before signaling it', () => {
    expect(app).toContain('Open and confirm this proposal if you are authorized? Make sure the agent’s work is complete.');
    expect(app).toContain('Commit all preserved changes, open the PR, and confirm it if you are authorized?');
    expect(app).toContain('Return this pull request to Review and confirm it if you are authorized? ${siteName()} will first verify that the current proposal is clean and committed.');
    expect(handlerAfter('function wireActions(v)')).toContain('if (btn.disabled || !confirmTaskAction(act, v)) return;');
    expect(handlerAfter('async function runDeclaredAction(a)')).toContain('if (!confirmTaskAction(a.name, S.view)) return;');
  });
});

describe('widget rendering', () => {
  it('escapes gauge data like every other branch', () => {
    const gauge = app.slice(app.indexOf("case 'gauge': {"), app.indexOf("case 'gauge': {") + 900);
    // Widget data comes from installed workflow packages (external git repos).
    expect(gauge).toContain('esc(g.value)');
    expect(gauge).toContain('esc(g.max)');
    expect(gauge).toContain('Number(g.pct)');
    expect(gauge).not.toContain('${g.pct}%');
    expect(gauge).not.toContain('title="${g.value}');
  });
});

describe('wiki-mention wiring', () => {
  it('uses the canonical bracket grammar and exactly mirrors Markdown code escaping', () => {
    const start = app.indexOf('function wikiMarkdownCodeRanges(');
    const end = app.indexOf('function wikiRefHref(', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const helpers = new Function(`${app.slice(start, end)}; return { wikiRefMatches };`)() as {
      wikiRefMatches: (text: string) => Array<{ raw: string; value: string; start: number; end: number }>;
    };
    const text = '[[proj:live]] `[[proj:inline]]`\n```ts\n[[org:fenced]]\n```\n\\[[proj:escaped]] [[org:tag:ok]]';
    expect(helpers.wikiRefMatches(text).map((ref) => ref.raw)).toEqual(['[[proj:live]]', '[[org:tag:ok]]']);
    for (const ref of helpers.wikiRefMatches(text)) expect(text.slice(ref.start, ref.end)).toBe(ref.raw);
    const corpus = [
      text,
      '`` code ` [[proj:long]] `` [[org:plain]]',
      '    [[proj:indented]]\n[[proj:active]]',
      '~~~\n[[org:tilde]]\n~~~\n[[org:after]]',
      '` unmatched [[proj:before]]\n```\n[[proj:block]]\n```\n[[proj:after]] `',
      '\\\\[[PROJ:case/kept]] \\[[org:escaped]] [[proj:folder/*]]',
    ];
    for (const sample of corpus) expect(helpers.wikiRefMatches(sample)).toEqual(scanWikiRefs(sample));
  });

  it('decorates and links every editor surface through the shared wiring', () => {
    expect(app).toContain('wireWikiRefDecoration(ta, projectOf, signal)');
    expect(app).toContain("window.open(wikiRefHref(ref, typeof projectId === 'string' ? projectId : S.projectId), '_blank', 'noopener')");
    // The task's prompt, its message box and Ask are the composer, which wires [[ once for all three.
    expect(app).toContain('if (wiki) wireWikiMention(field, project);');
    expect(app).toContain("querySelector('textarea[data-field=\"prompt\"]')");
    // Responder/Reviewer instructions are wired by the shared Agent block.
    expect(app).toContain("wireWikiMention(instructions, ctx.projectId || S.projectId)");
    expect(app).toContain("querySelector('.followup-input')");
    expect(css).toContain('.wiki-ref-backdrop .wiki-ref');
  });

  it('scopes its listeners so re-rendered textareas do not leak', () => {
    const fn = app.slice(app.indexOf('function wireWikiMention('), app.indexOf('// ── the path-as-title control'));
    expect(fn).toContain('new AbortController()');
    // The window-level listener is the one that retained detached textareas.
    expect(fn).not.toContain("window.addEventListener('resize', close)");
    expect(fn).toMatch(/window\.addEventListener\('resize', follow, \{ signal \}\);/);
    expect(fn).toMatch(/document\.addEventListener\('scroll', follow, \{ capture: true, signal \}\);/);
    // Every textarea listener rides the signal too, so aborting unwires it fully.
    expect([...fn.matchAll(/ta\.addEventListener\(/g)].length)
      .toBe([...fn.matchAll(/, \{ signal \}\);/g)].length - 1);
    expect(app).toContain('function sweepWikiMentionWirings()');
  });
});

describe('focus is always visible', () => {
  it('rings the task search and the view chips', () => {
    expect(css).toMatch(/\.task-search:focus-visible \{[^}]*outline: 2px solid var\(--accent\)/);
    expect(css).toMatch(/\.view-chip:focus-visible \{[^}]*outline: 2px solid var\(--accent\)/);
  });
});

describe('mobile viewport', () => {
  it('sizes the login card with dvh so it does not jump under the address bar', () => {
    expect(css).toMatch(/\.login-wrap \{[^}]*height: 100dvh/);
  });
});

describe('verification banner', () => {
  it('stays at its intrinsic height while the app body fills the remaining viewport', () => {
    expect(css).toMatch(/#app \{[^}]*display: flex;[^}]*flex-direction: column/);
    expect(css).toMatch(/\.body \{[^}]*flex: 1;[^}]*min-height: 0/);
  });
});

describe('copy', () => {
  /**
   * The checked-in shell uses the lowercase default; the gateway and SPA replace
   * it with the installation's exact chosen casing everywhere a human sees it.
   * This test prevents an old capitalized fallback from leaking into prose.
   */
  it('spells the product name one way in prose', () => {
    const proseFiles = fs.readdirSync(webDir)
      .filter((name) => /\.(js|cjs|css)$/.test(name));
    for (const name of proseFiles) {
      const body = fs.readFileSync(path.join(webDir, name), 'utf8');
      expect(body, `${name} capitalizes the product name in prose`).not.toMatch(/Krmax/);
    }
    expect(html).toContain('<title>tavya</title>');
  });

  it('does not leak internal codenames or internal concept names', () => {
    expect(app).not.toContain('jayadratha');
    // Attempt navigation names the outcome directly instead of exposing the
    // internal "committed" state as a badge with an explanatory tooltip.
    expect(app).toContain('<span class="attempt-note">Selected to merge</span>');
    expect(app).not.toContain('>committed<');
    // "layer" is the internal name for the confirmer stack.
    expect(app).not.toContain('Add layer');
    expect(app).not.toContain('No layers');
    expect(app).toContain('>Auto-confirms</div>');
    expect(app).not.toContain('No account coordinator running');
  });

  it('points empty states at their next action', () => {
    expect(app).toContain('No agent to fork yet. Choose another attempt or task.');
    expect(app).toContain('No vault items yet. Add one in ');
    expect(app).toContain('No tags yet. Add one with Manage tags.');
  });

  /**
   * An empty state that names a destination is only helpful if the destination
   * exists. "No vault items yet. Add one in Settings → Vault." pointed at a
   * section that has never existed — the vault lives under "Passwords &
   * payments" — which is strictly worse than the vague text it replaced, because
   * it sends the reader somewhere and they find nothing.
   *
   * Assert the invariant rather than the copy: every `Settings → X` the console
   * prints must name a real entry in the settings nav.
   */
  it('only sends people to settings sections that exist', () => {
    // Both the organization (`#settings-*`) and project (`#project-*`) navs —
    // a "Settings → X" pointer may legitimately name either.
    const navLabels = new Set(
      [...app.matchAll(/<a href="#(?:settings|project)-[\w-]+">([^<]+)<\/a>/g)]
        .map((m) => m[1]!.replace(/&amp;/g, '&').trim()),
    );
    expect(navLabels.size).toBeGreaterThan(5); // the parse itself must not silently yield nothing

    // Only karmax's own settings: drop `//` comment lines, and ignore a chained
    // path into some other product's settings (e.g. "Tailscale → Settings → …").
    const source = app.split('\n').filter((line) => !/^\s*\/\//.test(line)).join('\n');
    const pointers = [...source.matchAll(/(.{0,24})Settings → (.{0,60})/g)]
      .filter((m) => !/(Tailscale|Android|iOS|Chrome|macOS|Windows)\s*→?\s*$/.test(m[1]!))
      .map((m) => m[2]!.replace(/&amp;/g, '&'));
    expect(pointers.length).toBeGreaterThan(0);
    for (const rest of pointers) {
      // The destination is whichever real section name the text begins with —
      // the sentence usually continues ("… to spread turns across accounts").
      const hit = [...navLabels].some((label) => rest.startsWith(label));
      expect(hit, `"Settings → ${rest.slice(0, 40)}…" does not name a settings section`).toBe(true);
    }
  });

  it('offers a retry instead of raw server text on the resources pane', () => {
    expect(app).not.toContain('Could not inspect task resources');
    expect(app).toContain('Couldn’t load this task’s resources.');
    expect(app).toContain('resource-review-retry');
  });

  it('states each failure once and briefly', () => {
    expect(app).toContain("const EMAIL_SEND_FAILED = 'Couldn’t send the email — outbound email is misconfigured, or the provider rejected it.';");
    expect(app).not.toContain('Could not send confirmation email');
    expect(app).not.toContain('Precedence + enable/disable');
    expect(app).toContain('Drag to reorder; switch one off to skip it, for this task only.');
  });
});
