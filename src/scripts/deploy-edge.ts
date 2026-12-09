import fs from 'node:fs';
import { hydrateEnvFile, hydrateSecretFiles } from '../config/deployment.js';
import { agentMailIngestKey } from '../autonomy/agent-mail.js';
import { artifactEdgeKey } from '../gateway/artifact-urls.js';
import { cloudflareAccount } from '../ops/repository-edge-deploy.js';
import { describeSync, installedEdgeWorkers, syncEdgeWorker } from '../ops/edge-sync.js';

// npm run deploy-edge — deploy/karmax deploy-edge runs it in a one-off app
// container of the release that just went up, with CLOUDFLARE_API_TOKEN, after
// every production update (wiki features/edge-worker-deploy). Each Worker this
// installation runs is uploaded only when its build differs from the live one;
// one line per Worker, and a failure of any fails the run after trying all.
const read = (filename: string) => fs.readFileSync(filename, 'utf8');
hydrateEnvFile(process.env, read);
hydrateSecretFiles(process.env, read, ['KARMAX_AUTH_SECRET']);
let failed = false;
try {
  const workers = await installedEdgeWorkers(process.env, { artifact: artifactEdgeKey, mail: agentMailIngestKey });
  if (!workers.length) console.log('deploy-edge: this installation runs no edge Workers');
  else {
    const apiToken = process.env.CLOUDFLARE_API_TOKEN?.trim();
    if (!apiToken) throw new Error('CLOUDFLARE_API_TOKEN is not set');
    const accountId = cloudflareAccount(process.env);
    for (const worker of workers) {
      try {
        console.log(describeSync(await syncEdgeWorker(worker, { apiToken, accountId })));
      } catch (error) {
        failed = true;
        console.error(`${worker.script}: FAILED: ${(error as Error).message}`);
      }
    }
  }
} catch (error) {
  failed = true;
  console.error(`deploy-edge: ${(error as Error).message}`);
}
process.exit(failed ? 1 : 0);
