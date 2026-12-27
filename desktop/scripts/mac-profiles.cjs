#!/usr/bin/env node
// The Mac app's two Developer ID provisioning profiles, through the App Store
// Connect API (Node built-ins only), so desktop.yml needs no profile secrets:
// it downloads the active ones by name with the key it already notarizes with.
//
//   tavya Developer ID          App ID io.tavya.app         (app groups, associated domains)
//   tavya Finder Developer ID   App ID io.tavya.app.finder  (app group group.io.tavya.sync)
//
// Every command reads the API key from the environment:
//   ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_PATH (the AuthKey_<id>.p8 file)
//
//   install <dir>               write tavya.provisionprofile and tavya-finder.provisionprofile
//                               into dir (a missing profile is skipped with a message)
//   create <certificate id>     both profiles for that Developer ID Application certificate,
//                               replacing profiles of the same name (renewal: they expire with it)
//
// A capability or app group change on an App ID invalidates its profiles: run
// create again (desktop/README.md § tavya in Finder).
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const API = 'https://api.appstoreconnect.apple.com/v1';
const PROFILES = [
  { bundleId: 'io.tavya.app', name: 'tavya Developer ID', file: 'tavya.provisionprofile' },
  { bundleId: 'io.tavya.app.finder', name: 'tavya Finder Developer ID', file: 'tavya-finder.provisionprofile' },
];

function token() {
  const { ASC_KEY_ID: kid, ASC_ISSUER_ID: iss, ASC_KEY_PATH: keyPath } = process.env;
  if (!kid || !iss || !keyPath) throw new Error('Set ASC_KEY_ID, ASC_ISSUER_ID and ASC_KEY_PATH.');
  const b64 = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: 'ES256', kid, typ: 'JWT' })}.${b64({ iss, iat: now, exp: now + 15 * 60, aud: 'appstoreconnect-v1' })}`;
  const sig = crypto.sign('sha256', Buffer.from(body), { key: fs.readFileSync(keyPath), dsaEncoding: 'ieee-p1363' });
  return `${body}.${sig.toString('base64url')}`;
}

async function api(method, url, body) {
  const headers = { authorization: `Bearer ${token()}` };
  const init = body
    ? { method, headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) }
    : { method, headers };
  const res = await fetch(url.startsWith('http') ? url : API + url, init);
  const text = await res.text();
  if (!res.ok) {
    let detail = text;
    try { detail = JSON.parse(text).errors.map((e) => `${e.title}: ${e.detail}`).join('; '); } catch { /* raw text */ }
    throw new Error(`${method} ${url}: ${res.status} ${detail}`);
  }
  return text ? JSON.parse(text) : {};
}

async function profilesNamed(name) {
  const q = new URLSearchParams({ 'filter[name]': name, 'filter[profileType]': 'MAC_APP_DIRECT', limit: '200' });
  const { data } = await api('GET', `/profiles?${q}`);
  return data.filter((p) => p.attributes.name === name);
}

async function install(dir) {
  if (!dir) throw new Error('install: name a directory.');
  fs.mkdirSync(dir, { recursive: true });
  for (const { name, file } of PROFILES) {
    const active = (await profilesNamed(name)).filter((p) => p.attributes.profileState === 'ACTIVE');
    if (!active.length) { console.log(`${name}: none active (run create)`); continue; }
    const p = active.sort((a, b) => b.attributes.expirationDate.localeCompare(a.attributes.expirationDate))[0];
    fs.writeFileSync(path.join(dir, file), Buffer.from(p.attributes.profileContent, 'base64'));
    console.log(`${name}: ${p.attributes.uuid}, expires ${p.attributes.expirationDate} → ${file}`);
  }
}

async function create(certificateId) {
  if (!certificateId) throw new Error('create: give the Developer ID Application certificate id.');
  for (const { bundleId, name } of PROFILES) {
    const q = new URLSearchParams({ 'filter[identifier]': bundleId });
    const bundle = (await api('GET', `/bundleIds?${q}`)).data.find((b) => b.attributes.identifier === bundleId);
    if (!bundle) throw new Error(`Bundle ID ${bundleId} is not registered (Apple Developer → Identifiers).`);
    for (const old of await profilesNamed(name)) await api('DELETE', `/profiles/${old.id}`);
    const { data } = await api('POST', '/profiles', {
      data: {
        type: 'profiles',
        attributes: { name, profileType: 'MAC_APP_DIRECT' },
        relationships: {
          bundleId: { data: { type: 'bundleIds', id: bundle.id } },
          certificates: { data: [{ type: 'certificates', id: certificateId }] },
        },
      },
    });
    console.log(`${name}: ${data.attributes.uuid}, expires ${data.attributes.expirationDate}`);
  }
}

const [command, ...args] = process.argv.slice(2);
const commands = { install: () => install(args[0]), create: () => create(args[0]) };
if (!commands[command]) {
  console.error('usage: mac-profiles.cjs install <dir> | create <certificate id>');
  process.exit(2);
}
commands[command]().catch((err) => { console.error(err.message); process.exit(1); });
