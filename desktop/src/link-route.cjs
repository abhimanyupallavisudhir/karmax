// Which account a link opens in (wiki features/apps-multi-account § Deep/share
// links), read first as the CLI does: the account the link names (`as`, a
// push's person) → the person the task acts for, if signed in here → the
// account asking, if it can see it → the others, each asked once. One that
// can see it: open there; several: the page asks "Open as"; none: the page
// says so. Every question is a read (GET /api/user/link-access) with that
// account's own sign-in; nothing is ever written as another account.
'use strict';

/**
 * @param {{path: string, as?: string, current: string | null, accounts: string[],
 *   check: (id: string, path: string) => Promise<{actsFor?: string} | null>}} input
 *   `check` answers what the account can see ({…} it can, null it can't) and throws when it couldn't ask (offline).
 * @returns {Promise<{id: string} | {choose: string[]} | {none: true}>}
 */
async function routeLink({ path, as, current, accounts, check }) {
  const asked = new Map();
  const ask = (id) => {
    if (!asked.has(id)) asked.set(id, check(id, path).then((answer) => ({ answer }), (error) => ({ error })));
    return asked.get(id);
  };
  const sees = async (id) => !!(await ask(id)).answer;
  const here = new Set(accounts);
  if (as && here.has(as) && await sees(as)) return { id: as };
  if (current && here.has(current)) {
    const mine = await ask(current);
    if (mine.answer) {
      const actsFor = mine.answer.actsFor;
      // A task acting for another account here opens as that account, where it is that person's own.
      if (actsFor && actsFor !== current && here.has(actsFor) && await sees(actsFor)) return { id: actsFor };
      return { id: current };
    }
  }
  const others = accounts.filter((id) => id !== current);
  const answers = await Promise.all(others.map(async (id) => ({ id, ...(await ask(id)) })));
  const seeing = answers.filter((entry) => entry.answer).map((entry) => entry.id);
  const actsFor = answers.map((entry) => entry.answer?.actsFor).find((id) => id && seeing.includes(id));
  if (actsFor) return { id: actsFor };
  if (seeing.length === 1) return { id: seeing[0] };
  if (seeing.length > 1) return { choose: seeing };
  // An account that could not be asked (offline) might see it: open where the person is; the page says what it can.
  const unknown = (await Promise.all([...asked.values()])).some((entry) => entry.error);
  if (unknown && current) return { id: current };
  return { none: true };
}

module.exports = { routeLink };
