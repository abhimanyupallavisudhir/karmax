// A stand-in for a screen helper of the app's (tavya-screen on the Mac and Windows): the pipe's protocol, for the
// tests of mac.cjs and windows.cjs on every OS.
'use strict';
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

/** A stand-in tavya-screen: answers each request with `answer(message)`, its output split into awkward chunks. */
function fakeHelper(answer) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.kill = () => { child.killed = true; };
  child.requests = [];
  let pending = '';
  child.stdin.on('data', (chunk) => {
    pending += chunk;
    for (let at; (at = pending.indexOf('\n')) >= 0;) {
      const message = JSON.parse(pending.slice(0, at));
      pending = pending.slice(at + 1);
      child.requests.push(message);
      const reply = answer(message) ?? {};
      const { bytes, ...rest } = reply;
      const line = Buffer.from(`${JSON.stringify({ id: message.id, ok: reply.error ? false : true, ...rest, ...(bytes ? { bytes: bytes.length } : {}) })}\n`);
      const all = bytes ? Buffer.concat([line, bytes]) : line;
      // In pieces of 7 bytes: a line and its pixels never arrive whole.
      for (let i = 0; i < all.length; i += 7) child.stdout.write(all.subarray(i, i + 7));
    }
  });
  child.event = (event) => child.stdout.write(`${JSON.stringify({ event })}\n`);
  return child;
}

module.exports = { fakeHelper };
