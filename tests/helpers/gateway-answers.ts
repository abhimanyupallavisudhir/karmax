/**
 * The requests a test's gateway is still answering. Closing a gateway drops its
 * connections, not the handlers still running: a Files listing holding its Git
 * mirror, a video stream holding its saved file. In a test that then removes
 * their directory, they hold deleted files (tests/helpers/held-files.ts), so
 * the test waits for them after closing: `await answers.settled()`.
 * Call it before `listen`.
 */
export function trackAnswers(gateway: object): { settled(): Promise<void> } {
  const answering = new Set<Promise<unknown>>();
  const handled = gateway as { handle(req: unknown, res: unknown): Promise<unknown> };
  const handle = handled.handle.bind(gateway);
  handled.handle = (req, res) => {
    const answer = handle(req, res);
    answering.add(answer);
    answer.finally(() => answering.delete(answer)).catch(() => undefined);
    return answer;
  };
  return { async settled() { while (answering.size) await Promise.allSettled(answering); } };
}
