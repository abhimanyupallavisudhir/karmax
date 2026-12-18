// Another app instance on the same host (tests/restic-lock-instances.test.ts):
// holds a native restic lock of the repository at argv[2] (password argv[3])
// until its stdin closes. Its pid is argv[4]: what a holder in another pid
// namespace looks like from the test's, a pid that is not running there.
import { DirectoryBackend, NativeRepository, lockRepository } from '../../src/world/restic-native/index.js';

const [repo, password, pid] = process.argv.slice(2) as [string, string, string];
const repository = await NativeRepository.open(new DirectoryBackend(repo), password);
Object.defineProperty(process, 'pid', { value: Number(pid), configurable: true });
const lock = await lockRepository(repository, {});
process.stdout.write(`locked ${lock.name}\n`);
process.stdin.resume();
await new Promise((resolve) => process.stdin.once('end', resolve));
await lock.release();
process.stdout.write('released\n');
