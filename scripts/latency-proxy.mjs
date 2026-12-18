#!/usr/bin/env node
// A TCP proxy that adds a round trip's delay to everything it carries (half
// each way, order kept): a local S3-compatible store then answers as a far one
// does (Cloudflare R2 seen from tavya.io's host). Used by
// scripts/bench-files-save.ts (task #1579).
//
//   node scripts/latency-proxy.mjs <listen port> <target host:port> <rtt ms> [jitter ms] [r2]
//
// Each direction's delay is rtt/2 plus up to `jitter`/2 at random, never
// reordering bytes of one connection. With `r2`, each request also waits as
// long as Cloudflare R2 took to answer it from tavya.io's host (task #1580,
// 2026-12-18, 40 requests of each kind from the app container): its whole
// time drawn log-normally around the measured median, with the measured p95.
// Prints "ready" once listening.
import net from 'node:net';

const [listen, target, rttArg, jitterArg] = process.argv.slice(2);
const [host, port] = target.split(':');
const half = Number(rttArg) / 2, jitter = Number(jitterArg ?? 0) / 2;
const r2 = process.argv[6] === 'r2';
/** R2 from tavya.io (ms): median and p95 of a whole request, by kind. */
const R2 = { PUT: [750, 890], DELETE: [540, 670], GET: [187, 280], RANGE: [111, 160], HEAD: [155, 217] };
function gaussian() { return Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random()); }
/** The extra wait for a request starting with `chunk`, beyond the round trip the proxy adds anyway. */
function serviceTime(chunk) {
  if (!r2) return 0;
  const head = chunk.subarray(0, 4096).toString('latin1');
  const method = /^(PUT|DELETE|GET|HEAD|POST) \//.exec(head)?.[1];
  if (!method) return 0;
  const kind = method === 'GET' && /\r\nrange:/i.test(head) ? 'RANGE' : method === 'POST' ? 'PUT' : method;
  const [p50, p95] = R2[kind];
  const sigma = Math.log(p95 / p50) / 1.645;
  return Math.max(0, p50 * Math.exp(sigma * gaussian()) - half * 2);
}

/** Forward `from`'s bytes to `to` after the delay, in order. */
function delayed(from, to, requests = false) {
  let last = 0;
  from.on('data', (chunk) => {
    const due = Math.max(last, Date.now() + half + Math.random() * jitter + (requests ? serviceTime(chunk) : 0));
    last = due;
    setTimeout(() => { if (!to.destroyed) to.write(chunk); }, due - Date.now());
  });
  from.on('end', () => setTimeout(() => to.end(), Math.max(0, last - Date.now()) + 1));
  from.on('error', () => to.destroy());
}

net.createServer((client) => {
  const upstream = net.connect(Number(port), host);
  client.setNoDelay(true); upstream.setNoDelay(true);
  // Connecting costs one round trip too (TCP's handshake; TLS adds more on R2, not counted).
  upstream.on('connect', () => {});
  delayed(client, upstream, true);
  delayed(upstream, client);
  upstream.on('error', () => client.destroy());
  client.on('close', () => upstream.destroy());
}).listen(Number(listen), '127.0.0.1', () => console.log('ready'));
