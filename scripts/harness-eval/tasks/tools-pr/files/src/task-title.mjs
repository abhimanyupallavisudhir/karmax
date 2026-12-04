/**
 * A task given no title is named by the first words of what it asks: the first
 * non-blank line of its prompt (else its command), whitespace collapsed, at
 * most 80 characters. An unstarted task's derived title follows every edit of
 * its prompt; a title given at creation is the task's own and stays.
 */
export const UNTITLED_TASK = 'Task';
const MAX_TITLE = 80;

export function derivedTaskTitle(params) {
  for (const text of [params?.prompt, params?.command]) {
    if (typeof text !== 'string') continue;
    const line = text.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).find(Boolean);
    if (line) return line.slice(0, MAX_TITLE).trimEnd();
  }
  return UNTITLED_TASK;
}
