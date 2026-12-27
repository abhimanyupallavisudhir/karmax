// The files an agent gives person_browser (upload_file) and the files a page hands back (downloads), on the agent's side:
// read from its world by path, never base64 in its tool call; written into its world, never into its context (#1786).
import { describe, expect, it } from 'vitest';
import { PERSON_BROWSER_DOWNLOADS, keepDownloads, uploadFiles, uploadPaths } from '../src/domain/person-browser-tool.js';

describe('upload_file’s files', () => {
  it('file_path and file_paths are one list, at most 20', () => {
    expect(uploadPaths({ file_path: 'dist/a.zip', file_paths: ['b.png', ' ', 'c.pdf'] })).toEqual(['dist/a.zip', 'b.png', 'c.pdf']);
    expect(uploadPaths({ file_paths: Array.from({ length: 30 }, (_, i) => `f${i}`) })).toHaveLength(20);
  });

  it('reads each file with its type, and refuses more than 10 MB in all', async () => {
    const read = async (path: string) => Buffer.from(path === 'big.mp4' ? 'x'.repeat(10 * 1024 * 1024 + 1) : `bytes of ${path}`);
    expect(await uploadFiles(['dist/extension.zip', 'shot.PNG'], read)).toEqual({ files: [
      { name: 'extension.zip', type: 'application/zip', data: Buffer.from('bytes of dist/extension.zip').toString('base64') },
      { name: 'shot.PNG', type: 'image/png', data: Buffer.from('bytes of shot.PNG').toString('base64') },
    ] });
    expect(await uploadFiles(['big.mp4'], read)).toEqual({ refused: 'Files up to 10 MB in all can be sent with the command itself.' });
    expect(await uploadFiles([], read)).toEqual({ refused: expect.stringMatching(/needs file_path/) });
  });
});

describe('downloads', () => {
  it('each file goes into the world, and the answer says where instead of carrying it', async () => {
    const written = new Map<string, Buffer>();
    const answer = await keepDownloads({ url: 'https://billing.example/', downloads: [
      { name: 'invoice 12.pdf', type: 'application/pdf', data: Buffer.from('%PDF').toString('base64') },
      { name: '../../etc/passwd', type: 'text/plain', data: Buffer.from('no').toString('base64') },
    ] }, async (path, bytes) => { written.set(path, bytes); return path; }, 1000);
    expect(answer).toEqual({ url: 'https://billing.example/', downloads: [
      { name: 'invoice 12.pdf', type: 'application/pdf', bytes: 4, saved: `${PERSON_BROWSER_DOWNLOADS}/1000-0-invoice 12.pdf` },
      { name: '.._.._etc_passwd', type: 'text/plain', bytes: 2, saved: `${PERSON_BROWSER_DOWNLOADS}/1000-1-.._.._etc_passwd` },
    ] });
    expect(written.get(`${PERSON_BROWSER_DOWNLOADS}/1000-0-invoice 12.pdf`)?.toString()).toBe('%PDF');
    // Every file stays inside the downloads folder: a name never climbs out of it.
    for (const path of written.keys()) expect(path.startsWith(`${PERSON_BROWSER_DOWNLOADS}/`) && !path.slice(PERSON_BROWSER_DOWNLOADS.length).includes('/', 1)).toBe(true);
  });

  it('a task without a computer is told the file was not kept; an answer without downloads is untouched', async () => {
    const answer = await keepDownloads({ downloads: [{ name: 'a.csv', type: 'text/csv', data: 'YQ==' }] }, undefined);
    expect(answer.downloads).toEqual([{ name: 'a.csv', type: 'text/csv', bytes: 1, saved: expect.stringMatching(/not saved/) }]);
    const plain = { url: 'x' };
    expect(await keepDownloads(plain, async () => 'never')).toBe(plain);
  });
});
