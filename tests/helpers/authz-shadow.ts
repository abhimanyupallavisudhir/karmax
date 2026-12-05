/**
 * The whole suite runs the permission engine in shadow mode
 * (KARMAX_AUTHZ_SHADOW=1, vitest.config.ts): wherever a call site still keeps
 * the code the engine replaces, both decide, and a test whose run made them
 * disagree fails here, naming the site. A disagreement is resolved
 * deliberately (wiki features/permission-engine § Migration): an old bug the
 * engine fixes is listed there and registered beside its comparator with
 * `intendedDisagreement` and a predicate matching exactly it (any other
 * disagreement at that site still fails here); an engine bug is fixed.
 */
import { afterEach } from 'vitest';
import { takeDisagreements } from '../../src/platform/authz/shadow.js';

afterEach(() => {
  const found = takeDisagreements();
  if (found.length) throw new Error(`The permission engine disagreed with the code it replaces:\n${JSON.stringify(found, null, 2)}`);
});
