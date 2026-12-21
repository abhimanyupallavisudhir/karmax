// Finder / File Explorer with several accounts (wiki features/apps-multi-account § Phones): a project's folder
// belongs to the account that added it. Each account's console lists and removes only its own; signing out of
// one takes only its own projects out (revoking their Files-only tokens), and the others stay.
// Wraps finderPlugin / explorerPlugin's methods; `slot` is the calling page's account slot.
'use strict';

/**
 * @param {{methods: Record<string, Function>} | null} plugin
 * @param {{owner: (projectId: string) => string, setOwner: (projectId: string, slot: string | null) => void,
 *   held: () => string[]}} accounts `held`: the slots that hold an account
 */
function ownedSync(plugin, accounts) {
  if (!plugin) return null;
  const { methods } = plugin;
  const mine = (projectId, slot) => accounts.owner(projectId) === slot;
  const notYours = () => { throw { code: 'invalid', message: 'Another account on this computer added it.' }; };
  const wrapped = {
      status: async (options, slot) => {
        const status = await methods.status(options);
        return { ...status, domains: (status.domains || []).filter((domain) => mine(domain.projectId, slot)) };
      },
      add: async (options, slot) => {
        const owner = accounts.owner(options?.projectId);
        // Another account here has it (both belong to the project): theirs stays theirs.
        if (owner !== slot && accounts.held().includes(owner) && (await methods.status({})).domains?.some((domain) => domain.projectId === options.projectId)) notYours();
        const added = await methods.add(options);
        accounts.setOwner(options.projectId, slot);
        return added;
      },
      remove: async (options, slot) => {
        if (!mine(options?.projectId, slot)) notYours();
        const removed = await methods.remove(options);
        accounts.setOwner(options.projectId, null);
        return removed;
      },
      show: async (options, slot) => (mine(options?.projectId, slot) ? methods.show(options) : notYours()),
      signal: async (options) => methods.signal(options),
      reveal: async (options) => methods.reveal(options),
      /** Signing out of `slot`: its projects go; the last account's sign-out also clears anything left over. */
      removeAll: async (_options, slot) => {
        const others = accounts.held().filter((held) => held !== slot);
        if (!others.length) return methods.removeAll();
        const kept = [];
        for (const domain of (await methods.status({})).domains || []) {
          if (!mine(domain.projectId, slot)) continue;
          const removed = await methods.remove({ projectId: domain.projectId }).catch(() => null);
          accounts.setOwner(domain.projectId, null);
          if (removed?.kept) kept.push(removed.kept);
        }
        return { kept };
      },
  };
  return { methods: Object.fromEntries(Object.entries(wrapped).filter(([name]) => typeof methods[name] === 'function')) };
}

module.exports = { ownedSync };
