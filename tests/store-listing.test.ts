// The store texts in mobile/store/ (wiki features/phone-apps § Publishing) and the Microsoft
// Store's in desktop/store/microsoft-store.md (wiki planned/files-drive): every field
// that is pasted into a store is a fenced block under a heading that ends in its limit,
// "(80)", and must fit it as the stores count (Unicode characters). Also the rules the
// listing states for itself: keywords as Apple wants them, no prices or buying (App
// Store 3.1.1, Play payments), and no feature the apps don't have.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const STORE = path.resolve('mobile/store');

/** Each heading that ends in "(limit)" and the fenced block under it. */
function fields(file: string, dir = STORE): Array<{ heading: string; limit: number; text: string }> {
  const lines = fs.readFileSync(path.join(dir, file), 'utf8').split('\n');
  const out: Array<{ heading: string; limit: number; text: string }> = [];
  for (let index = 0; index < lines.length; index++) {
    const heading = /^#+ (.*)\((\d+)\)\s*$/.exec(lines[index]!);
    if (!heading) continue;
    const open = lines.findIndex((line, at) => at > index && line.startsWith('```'));
    const close = lines.findIndex((line, at) => at > open && line.startsWith('```'));
    expect(open, `a block under "${heading[1]}"`).toBeGreaterThan(index);
    out.push({ heading: heading[1]!.trim(), limit: Number(heading[2]), text: lines.slice(open + 1, close).join('\n') });
  }
  return out;
}
const length = (text: string) => [...text].length;

describe('store texts', () => {
  for (const file of ['listing.md', 'review-notes.md']) {
    it(`${file}: every pasted field fits its store's limit`, () => {
      const found = fields(file);
      expect(found.length).toBeGreaterThan(1);
      for (const field of found) {
        expect(field.text.trim().length, field.heading).toBeGreaterThan(0);
        expect(length(field.text), `${field.heading}: ${length(field.text)} of ${field.limit}`).toBeLessThanOrEqual(field.limit);
      }
    });
  }

  it('says only what the apps do, and sells nothing', () => {
    const listing = fields('listing.md');
    const keywords = listing.find((field) => field.heading === 'Keywords')!.text;
    expect(keywords).not.toMatch(/\s/);
    expect(keywords.toLowerCase()).not.toContain('tavya');
    for (const brand of ['claude', 'codex', 'openai', 'siri', 'google', 'github', 'chatgpt']) expect(keywords.toLowerCase()).not.toContain(brand);
    const words = [...listing, ...fields('review-notes.md')].map((field) => field.text).join('\n');
    expect(words).not.toMatch(/[$€£]\s?\d|\bper month\b|\bsubscribe\b|\bupgrade\b/i);
    expect(words).not.toMatch(/hey tavya|wake word/i);
    // Offline edits landed with sub-task F: the listing says text can be edited offline.
    expect(words).toMatch(/offline[^.\n]*edit text/i);
  });
});

describe('store screenshots', () => {
  // Each slot's size in pixels, as the stores require it (screenshots/README.md). The
  // pictures are laid out in CSS pixels; painted without the device's ratio they come
  // out a third of the size, and the stores refuse them.
  const SLOTS: Record<string, [number, number]> = {
    'ios/iphone-6.9': [1290, 2796], 'ios/iphone-6.5': [1242, 2688], 'ios/ipad-13': [2064, 2752],
    'android/phone': [1080, 1920], 'android/tablet-7': [1080, 1920], 'android/tablet-10': [1440, 2560],
  };
  const size = (file: string) => { const head = fs.readFileSync(file).subarray(16, 24); return [head.readUInt32BE(0), head.readUInt32BE(4)]; };
  it('are each slot\'s exact size, six to a slot, with the 1024×500 feature graphic', () => {
    for (const [slot, expected] of Object.entries(SLOTS)) {
      const dir = path.join(STORE, 'screenshots', slot);
      const files = fs.readdirSync(dir).filter((name) => name.endsWith('.png'));
      expect(files, slot).toHaveLength(6);
      for (const name of files) expect(size(path.join(dir, name)), `${slot}/${name}`).toEqual(expected);
    }
    expect(size(path.join(STORE, 'screenshots/android/feature-graphic.png'))).toEqual([1024, 500]);
  });
});

describe('Microsoft Store submission (desktop/store/microsoft-store.md)', () => {
  const DESKTOP = path.resolve('desktop/store');
  const text = fs.readFileSync(path.join(DESKTOP, 'microsoft-store.md'), 'utf8');
  /** The fenced block under the heading that starts with `title`. */
  const block = (title: string) => {
    const lines = text.split('\n');
    const at = lines.findIndex((line) => /^#+ /.test(line) && line.replace(/^#+ /, '').startsWith(title));
    const open = lines.findIndex((line, index) => index > at && line.startsWith('```'));
    const close = lines.findIndex((line, index) => index > open && line.startsWith('```'));
    expect(at, title).toBeGreaterThan(0);
    return lines.slice(open + 1, close);
  };

  it('every pasted field fits Partner Center\'s limit', () => {
    const found = fields('microsoft-store.md', DESKTOP);
    expect(found.map((field) => field.heading)).toEqual(expect.arrayContaining(['Description', 'Short description', 'What\'s new in this version',
      'Notes for certification']));
    for (const field of found) {
      expect(field.text.trim().length, field.heading).toBeGreaterThan(0);
      expect(length(field.text), `${field.heading}: ${length(field.text)} of ${field.limit}`).toBeLessThanOrEqual(field.limit);
    }
  });

  it('search terms and features as Partner Center takes them, selling nothing', () => {
    const terms = block('Search terms');
    expect(terms.length).toBeLessThanOrEqual(7);
    for (const term of terms) expect(length(term), term).toBeLessThanOrEqual(30);
    expect(terms.join(' ').split(/\s+/).length).toBeLessThanOrEqual(21);
    for (const brand of ['tavya', 'claude', 'codex', 'openai', 'microsoft', 'windows', 'onedrive', 'github', 'chatgpt']) expect(terms.join(' ').toLowerCase()).not.toContain(brand);
    const features = block('Product features');
    expect(features.length).toBeLessThanOrEqual(20);
    for (const feature of features) expect(length(feature), feature).toBeLessThanOrEqual(200);
    expect(text).not.toMatch(/[$€£]\s?\d|\bper month\b/i);
    // The demo account's credentials go in Partner Center's Credentials list, never in the notes or here.
    const notes = block('Notes for certification').join('\n');
    expect(notes).toContain('under Credentials');
    expect(notes).not.toMatch(/password:|@agentmail|<PASSWORD>/i);
  });

  it('lists only capabilities and extensions the package declares', () => {
    const manifest = fs.readFileSync(path.resolve('desktop/build/appx-extensions.xml'), 'utf8');
    expect([...manifest.matchAll(/TaskId="(\w+)" Enabled="(\w+)"/g)].map((m) => `${m[1]}=${m[2]}`).sort()).toEqual(['tavyaFiles=true']);
    for (const declared of ['`runFullTrust`', '`tavyaFiles` (enabled', '`windows.protocol` `io.tavya.app`']) expect(text).toContain(declared);
  });

  it('screenshots are Store-sized (16:9, at least 1366×768) and the logos their slots\' sizes', () => {
    const size = (file: string): [number, number] => { const head = fs.readFileSync(file).subarray(16, 24); return [head.readUInt32BE(0), head.readUInt32BE(4)]; };
    const listed = [...text.matchAll(/`(screenshots\/[\w-]+\.png)`/g)].map((m) => m[1]!);
    expect(new Set(listed).size).toBeGreaterThanOrEqual(5);
    for (const file of new Set(listed)) {
      const [width, height] = size(path.join(DESKTOP, file));
      expect(width >= 1366 && height >= 768 && Math.abs(width / height - 16 / 9) < 0.01, `${file}: ${width}×${height}`).toBe(true);
    }
    expect(size(path.join(DESKTOP, 'logos/box-art-2160.png'))).toEqual([2160, 2160]);
    expect(size(path.join(DESKTOP, 'logos/poster-art-1440x2160.png'))).toEqual([1440, 2160]);
  });
});
