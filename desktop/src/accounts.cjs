// The accounts this app holds (wiki features/apps-multi-account): each in its own
// slot, a browser partition with its own cookies, drafts, caches and offline
// files, and its own device token. The list says who is in which slot, never a
// secret: <userData>/accounts.json = {active, adding, accounts: {userId: {slot,
// name, email, image?, signedOut?}}, sync: {projectId: slot}}.
//
// Slot `default` is the storage the one-account app always used (Electron's
// default session, <userData>/device-token.bin): an update learns whose it is
// when its console says (here), so nobody signs in again, and an older app run
// after this one opens as that account. Other slots are random ids whose
// partition is `persist:tavya-<slot>` and whose files live in
// <userData>/accounts/<slot>/.
//
// This module decides; main.cjs makes the views, sessions and tokens follow.
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT = 'default';
const SLOT = /^(default|[A-Za-z0-9_-]{8,32})$/;
const USER = /^[\w-]{1,128}$/;

class Accounts {
  /** @param {{dir: string, random?: () => string}} options */
  constructor({ dir, random = () => crypto.randomBytes(9).toString('base64url') }) {
    this.dir = dir;
    this.random = random;
    this.file = path.join(dir, 'accounts.json');
    this.forMe = new Map(); // slot → the For-me count its console last reported
    this.state = this.read();
  }

  read() {
    const empty = { active: null, adding: null, accounts: {}, sync: {} };
    let raw;
    try { raw = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { return empty; }
    const accounts = {};
    for (const [id, entry] of Object.entries(raw?.accounts || {})) {
      if (!USER.test(id) || !SLOT.test(String(entry?.slot))) continue;
      accounts[id] = { slot: entry.slot, name: String(entry.name || ''), email: String(entry.email || ''),
        ...(entry.image ? { image: String(entry.image) } : {}), ...(entry.signedOut ? { signedOut: true } : {}) };
    }
    const sync = {};
    for (const [project, slot] of Object.entries(raw?.sync || {})) if (SLOT.test(String(slot))) sync[project] = slot;
    return { active: accounts[raw?.active] ? raw.active : Object.keys(accounts)[0] ?? null,
      adding: SLOT.test(String(raw?.adding)) && !Object.values(accounts).some((entry) => entry.slot === raw.adding) ? raw.adding : null, accounts, sync };
  }

  save() {
    fs.mkdirSync(this.dir, { recursive: true });
    const temporary = `${this.file}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(this.state, null, 2), { mode: 0o600 });
    fs.renameSync(temporary, this.file);
  }

  /** Where a slot's own files live (its device token, offline files). */
  slotDir(slot) { return slot === DEFAULT ? this.dir : path.join(this.dir, 'accounts', slot); }
  /** Its browser partition; null for the default session. */
  partition(slot) { return slot === DEFAULT ? null : `persist:tavya-${slot}`; }

  accountOf(slot) { return Object.keys(this.state.accounts).find((id) => this.state.accounts[id].slot === slot) ?? null; }
  slotOf(id) { return this.state.accounts[id]?.slot ?? null; }
  signedIn() { return Object.keys(this.state.accounts).filter((id) => !this.state.accounts[id].signedOut); }

  /** The slots that have a view: every account's, the one being added; the default one when there is nothing else. */
  slots() {
    const slots = [...new Set([...Object.values(this.state.accounts).map((entry) => entry.slot), ...(this.state.adding ? [this.state.adding] : [])])];
    return slots.length ? slots : [DEFAULT];
  }

  /** The slot in front: the one being added, else the active account's. */
  shown() { return this.state.adding ?? this.slotOf(this.state.active) ?? this.slots()[0]; }

  /** What TavyaAccounts.list() answers to the page in `slot`. */
  list(slot) {
    return { here: this.accountOf(slot), active: this.state.active, adding: !!this.state.adding && this.state.adding === slot, canAdd: true,
      accounts: Object.entries(this.state.accounts).map(([id, entry]) => ({ id, name: entry.name, email: entry.email,
        ...(entry.image ? { image: entry.image } : {}), ...(entry.signedOut ? { signedOut: true } : {}),
        forMe: entry.signedOut ? 0 : this.forMe.get(entry.slot) ?? 0 })) };
  }

  /** For me across the pages that report it, but for an account signed out (the dock badge and tray). */
  total() {
    let sum = 0;
    for (const [slot, count] of this.forMe) if (!this.state.accounts[this.accountOf(slot)]?.signedOut) sum += count;
    return sum;
  }

  /** Add account: a new slot showing the sign-in (the default one when no account holds it: what an older app opens). */
  add() {
    if (!this.state.adding) {
      const taken = new Set(Object.values(this.state.accounts).map((entry) => entry.slot));
      let slot = taken.has(DEFAULT) ? this.random() : DEFAULT;
      while (taken.has(slot) || !SLOT.test(slot)) slot = this.random();
      this.state.adding = slot;
      this.save();
    }
    return this.state.adding;
  }

  /** Cancel adding: the slot to drop (nothing was signed in there). */
  cancelAdd() {
    const slot = this.state.adding;
    this.state.adding = null;
    this.save();
    return slot;
  }

  /**
   * The page in `slot` says who it is signed in as (`{id, name, email, image?}`), or that it is signed out (`{}`).
   * Returns `{use?: id, drop: [slots]}`: the same person added again goes back to their slot (the new one is
   * dropped); a slot whose session now says someone another slot also holds keeps them (the other is dropped).
   */
  here(slot, info = {}) {
    if (!SLOT.test(String(slot))) return { drop: [] };
    if (!info.id) {
      const id = this.accountOf(slot);
      if (id && !this.state.accounts[id].signedOut) { this.state.accounts[id].signedOut = true; this.save(); }
      return { drop: [] };
    }
    if (!USER.test(String(info.id))) throw { code: 'invalid', message: 'Not an account.' };
    const id = String(info.id);
    const drop = [];
    const elsewhere = this.slotOf(id);
    // Whoever this slot held before is not here any more: the projects they put in Finder / File Explorer are
    // not this person's (`orphans`: the caller takes them out). A slot only ever changes hands this way.
    const before = this.accountOf(slot);
    const orphans = before && before !== id ? this.syncedBy(slot) : [];
    if (elsewhere && elsewhere !== slot) {
      if (slot === this.state.adding) {
        this.state.adding = null;
        this.state.active = id;
        // Anything the new slot set up belongs to the same person: it moves with them.
        this.moveSync(slot, elsewhere);
        this.save();
        return { use: id, drop: [slot] };
      }
      // The other slot goes; its projects are this person's, and stay theirs here.
      drop.push(elsewhere);
      for (const project of orphans) delete this.state.sync[project];
      this.moveSync(elsewhere, slot);
    }
    for (const [other, entry] of Object.entries(this.state.accounts)) if (entry.slot === slot && other !== id) delete this.state.accounts[other];
    this.state.accounts[id] = { slot, name: String(info.name || '').slice(0, 200), email: String(info.email || '').slice(0, 320),
      ...(typeof info.image === 'string' && /^(https:|data:image\/)/.test(info.image) && info.image.length < 200_000 ? { image: info.image } : {}) };
    if (slot === this.state.adding) { this.state.adding = null; this.state.active = id; }
    if (!this.state.active || !this.state.accounts[this.state.active]) this.state.active = id;
    this.save();
    return orphans.length ? { drop, orphans } : { drop };
  }

  /** Show an account. */
  use(id) {
    if (!this.state.accounts[id]) throw { code: 'invalid', message: 'That account isn’t signed in here.' };
    this.state.active = id;
    if (this.state.adding) this.state.adding = null; // its slot is dropped by the caller (cancelAdd first)
    this.save();
  }

  /** Forget an account here; the slot to drop. The next account signed in is shown. */
  remove(id) {
    const entry = this.state.accounts[id];
    if (!entry) return null;
    delete this.state.accounts[id];
    for (const [project, slot] of Object.entries(this.state.sync)) if (slot === entry.slot) delete this.state.sync[project];
    this.forMe.delete(entry.slot);
    if (this.state.active === id) this.state.active = this.signedIn()[0] ?? Object.keys(this.state.accounts)[0] ?? null;
    this.save();
    return entry.slot;
  }

  /** Mark an account's sign-in as ended (its device token was refused). */
  signedOut(slot) { return this.here(slot, {}); }

  /** The projects a slot put in Finder / File Explorer. */
  syncedBy(slot) { return Object.entries(this.state.sync).filter(([, owner]) => owner === slot).map(([project]) => project); }
  moveSync(from, to) { for (const project of this.syncedBy(from)) this.state.sync[project] = to; }

  /** Which slot added a project to Finder / File Explorer (unknown: the default one, as before several accounts). */
  syncOwner(projectId) { return this.state.sync[projectId] ?? DEFAULT; }
  setSyncOwner(projectId, slot) {
    if (slot) this.state.sync[projectId] = slot; else delete this.state.sync[projectId];
    this.save();
  }
}

module.exports = { Accounts, DEFAULT };
