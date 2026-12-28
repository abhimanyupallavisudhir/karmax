// The title a task gets when nobody names it (wiki features/task-titles). One
// file for the console, whose title field shows it live as the prompt is
// typed, and the server (src/domain/task-title.ts imports it), which names the
// task by it. A plain script that sets `globalThis.TavyaTaskTitle`, without
// dependencies, as web/markdown.js: the console loads it from its shell (one
// release per page) and needs no build step.
(function (root) {
  const UNTITLED_TASK = 'Task';
  /** A CEO (permanent co-ordinator) whose prompt is its role text (wiki features/coordinator § Role prompt). */
  const COORDINATOR_TITLE = 'CEO';
  const MAX_TITLE = 80;

  /** The task whose agent this task's main agent continues (a fork), if any. */
  function forkSourceId(params) {
    const spec = params?.['agent:do'] ?? params?.['agent:unified'];
    const id = spec && typeof spec === 'object' ? spec.resumeFrom?.taskId : undefined;
    return typeof id === 'string' && id ? id : undefined;
  }

  /**
   * The title of a task nobody named:
   * - a co-ordinator whose prompt is its untouched role text (`rolePrompt`): "CEO";
   * - the first non-blank line of its prompt (else its command), whitespace
   *   collapsed, at most 80 characters cut at a word — what a person asked,
   *   a fork's (a Continue's) message too; a dictated prompt's `[narrated:] `
   *   mark (for its agents, web/app.js narrated) is not part of it;
   * - with nothing asked yet, a fork of another task's agent (`forkOf`, that
   *   task's `{num, title}`): "Fork of #3: Its title";
   * - else "Task".
   */
  function derivedTitle(params, context = {}) {
    if (context.rolePrompt) return COORDINATOR_TITLE;
    for (const text of [params?.prompt, params?.command]) {
      if (typeof text !== 'string') continue;
      const line = text.replace(/^\s*\[narrated:\]/, '').split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).find(Boolean);
      if (line) return clipped(line);
    }
    return context.forkOf ? forkTitle(context.forkOf) : UNTITLED_TASK;
  }

  /** "Fork of #3: Dark mode" — a fork of a fork names the work, not the chain. */
  function forkTitle(source) {
    const name = String(source.title ?? '').replace(/^(?:Fork of #\d+(?::| \S+$) ?)+/, '').trim();
    const of = source.num != null ? `#${source.num}` : '';
    return clipped(of && name ? `Fork of ${of}: ${name}` : `Fork of ${of || name || 'a task'}`);
  }

  /** At most MAX_TITLE characters ending in "…", cut after a whole word — unless
   *  the last space falls in the first half (a very long word): then mid-word. */
  function clipped(line) {
    if (line.length <= MAX_TITLE) return line;
    const room = line.slice(0, MAX_TITLE);
    const space = room.lastIndexOf(' ');
    return `${(space >= MAX_TITLE / 2 ? room.slice(0, space) : room.slice(0, MAX_TITLE - 1)).trimEnd()}…`;
  }

  root.TavyaTaskTitle = Object.freeze({ UNTITLED_TASK, COORDINATOR_TITLE, MAX_TITLE, forkSourceId, derivedTitle });
})(globalThis);
