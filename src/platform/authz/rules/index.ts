/** Every rule the engine judges by, keyed by its action's `kind`. */
import type { AuthorizationEngine } from '../engine.js';
import { callAvatarRule } from './avatars.js';
import { decidePersonalRule } from './personal.js';
import { fileShareRule } from './file-shares.js';
import { decideRequestRule } from './requests.js';
import { taskCanRule } from './task.js';

export function registerRules(engine: AuthorizationEngine): AuthorizationEngine {
  return engine
    .register('call-avatar', callAvatarRule)
    .register('decide-personal', decidePersonalRule)
    .register('decide-request', decideRequestRule)
    .register('file-share', fileShareRule)
    .register('task-can', taskCanRule);
}
