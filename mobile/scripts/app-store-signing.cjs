#!/usr/bin/env node
// App Store signing without a registered device, through the App Store Connect
// API (Node built-ins only). Automatic signing makes a development profile when
// it archives, which needs at least one device on the team; an App Store
// profile needs none. So the release job (.github/workflows/mobile.yml) signs
// manually with an Apple Distribution certificate (secret
// IOS_DIST_CERT_P12_BASE64) and the two App Store profiles named below.
//
// Every command reads the API key from the environment:
//   ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_PATH (the AuthKey_<id>.p8 file)
//
//   install <dir>...            write the active App Store profiles into each dir
//                               (named <uuid>.mobileprovision, as Xcode expects)
//   create-certificate <csr> <out.cer>
//                               an Apple Distribution certificate from a CSR (PEM)
//   create-profiles <certificate id>
//                               both App Store profiles for that certificate,
//                               replacing profiles of the same name
//
// Renewal (the certificate and the profiles expire after a year): make a new
// key and CSR, create-certificate, create-profiles with its id, update the
// IOS_DIST_CERT_* secrets (mobile/README.md).
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const API = 'https://api.appstoreconnect.apple.com/v1';
const PROFILES = [
  { bundleId: 'io.tavya.app', name: 'tavya App Store' },
  { bundleId: 'io.tavya.app.share', name: 'tavya Share App Store' },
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
  const q = new URLSearchParams({ 'filter[name]': name, 'filter[profileType]': 'IOS_APP_STORE', limit: '200' });
  const { data } = await api('GET', `/profiles?${q}`);
  return data.filter((p) => p.attributes.name === name);
}

async function install(dirs) {
  if (!dirs.length) throw new Error('install: name at least one directory.');
  for (const { name } of PROFILES) {
    const active = (await profilesNamed(name)).filter((p) => p.attributes.profileState === 'ACTIVE');
    if (!active.length) throw new Error(`No active App Store profile named "${name}". Run create-profiles (mobile/scripts/app-store-signing.cjs).`);
    const p = active.sort((a, b) => b.attributes.expirationDate.localeCompare(a.attributes.expirationDate))[0];
    for (const dir of dirs) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${p.attributes.uuid}.mobileprovision`), Buffer.from(p.attributes.profileContent, 'base64'));
    }
    console.log(`${name}: ${p.attributes.uuid}, expires ${p.attributes.expirationDate}`);
  }
}

async function createCertificate(csrPath, outPath) {
  const csrContent = fs.readFileSync(csrPath, 'utf8');
  const { data } = await api('POST', '/certificates', {
    data: { type: 'certificates', attributes: { certificateType: 'DISTRIBUTION', csrContent } },
  });
  fs.writeFileSync(outPath, Buffer.from(data.attributes.certificateContent, 'base64'));
  console.log(`certificate ${data.id}: ${data.attributes.name}, serial ${data.attributes.serialNumber}, expires ${data.attributes.expirationDate}`);
}

async function createProfiles(certificateId) {
  if (!certificateId) throw new Error('create-profiles: give the certificate id.');
  for (const { bundleId, name } of PROFILES) {
    const q = new URLSearchParams({ 'filter[identifier]': bundleId, 'filter[platform]': 'IOS' });
    const bundle = (await api('GET', `/bundleIds?${q}`)).data.find((b) => b.attributes.identifier === bundleId);
    if (!bundle) throw new Error(`Bundle ID ${bundleId} is not registered (Apple Developer → Identifiers).`);
    for (const old of await profilesNamed(name)) await api('DELETE', `/profiles/${old.id}`);
    const { data } = await api('POST', '/profiles', {
      data: {
        type: 'profiles',
        attributes: { name, profileType: 'IOS_APP_STORE' },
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
const commands = {
  install: () => install(args),
  'create-certificate': () => createCertificate(args[0], args[1]),
  'create-profiles': () => createProfiles(args[0]),
};
if (!commands[command]) {
  console.error('usage: app-store-signing.cjs install <dir>... | create-certificate <csr> <out.cer> | create-profiles <certificate id>');
  process.exit(2);
}
commands[command]().catch((err) => { console.error(err.message); process.exit(1); });
