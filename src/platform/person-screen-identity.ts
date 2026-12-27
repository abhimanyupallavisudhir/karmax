/**
 * How the person-screen service borrows an app that holds a person's identity (wiki features/simple-permissions):
 * #1796's one identity request, a site `app:<key>` with reason `app`. Until that request is in this build, no app
 * can be lent: such apps are refused, saying so (every other app works).
 */
import type { ScreenIdentity } from './person-screen.js';

export function screenIdentity(): ScreenIdentity {
  return {
    lent: async () => [],
    borrow: async ({ app }) => ({ status: 'unavailable', reason: `${app.name} holds the person’s signed-in identity, and lending apps to agents is not available yet. Do it another way.` }),
  };
}
