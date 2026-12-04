/** Every rule the engine judges by, keyed by its action's `kind`. */
import type { AuthorizationEngine } from '../engine.js';
import { callAvatarRule } from './avatars.js';
import { decidePersonalRule } from './personal.js';
import { decideRequestRule } from './requests.js';
import { taskCanRule } from './task.js';

export function registerRules(engine: AuthorizationEngine): AuthorizationEngine {
  return engine
    .register('call-avatar', callAvatarRule)
    .register('decide-personal', decidePersonalRule)
    .register('decide-request', decideRequestRule)
    .register('task-can', taskCanRule);
}
