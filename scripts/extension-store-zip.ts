// The tavya browser extension as the Chrome Web Store and Edge Add-ons take it
// (wiki ops/chrome-web-store § Publishing an update): its files at the zip's
// root, the manifest without its `key`.
//   npx tsx scripts/extension-store-zip.ts [out.zip]   (default tavya-extension-<version>.zip)
import fs from 'node:fs';
import { storeFiles, zip } from '../src/gateway/extension-download.js';

const files = storeFiles();
const { version } = JSON.parse(files.find((file) => file.name === 'manifest.json')!.data.toString('utf8')) as { version: string };
const out = process.argv[2] ?? `tavya-extension-${version}.zip`;
fs.writeFileSync(out, zip(files));
console.log(`${out}: version ${version}, ${files.length} files`);
