// The pipe to a screen helper of the app's (the Mac's tavya-screen, desktop/macos/Screen/main.swift; Windows',
// desktop/sync/screen): JSON lines on its stdin and stdout, requests answered in order, a frame's pixels after its
// line (`bytes` raw bytes), events (`{event}`) between.
'use strict';

/** The helper's side of the pipe: requests answered in order, a frame's pixels after its line, events between. */
class Helper {
  constructor(child) {
    this.child = child;
    this.next = 1;
    this.pending = new Map();
    this.listeners = new Set();
    this.buffer = Buffer.alloc(0);
    this.waiting = undefined; // a line whose `bytes` have not all come yet
    this.closed = false;
    child.stdout.on('data', (chunk) => this.read(chunk));
    const gone = (why) => {
      if (this.closed) return;
      this.closed = true;
      for (const { reject } of this.pending.values()) reject(new Error(why));
      this.pending.clear();
    };
    child.on('exit', (code, signal) => gone(`the screen helper stopped (${signal ?? code})`));
    child.on('error', (error) => gone(`the screen helper did not start: ${error.message}`));
    child.stdin.on('error', () => {});
  }

  read(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    for (;;) {
      if (this.waiting) {
        if (this.buffer.length < this.waiting.bytes) return;
        const data = this.buffer.subarray(0, this.waiting.bytes);
        this.buffer = this.buffer.subarray(this.waiting.bytes);
        const message = { ...this.waiting, data: Buffer.from(data) };
        this.waiting = undefined;
        this.deliver(message);
        continue;
      }
      const end = this.buffer.indexOf(0x0a);
      if (end < 0) return;
      const line = this.buffer.subarray(0, end).toString('utf8');
      this.buffer = this.buffer.subarray(end + 1);
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (message.bytes > 0) { this.waiting = message; continue; }
      this.deliver(message);
    }
  }

  deliver(message) {
    if (message.event) { for (const listener of this.listeners) listener(message.event, message); return; }
    const call = this.pending.get(message.id);
    if (!call) return;
    this.pending.delete(message.id);
    clearTimeout(call.timer);
    if (message.ok) call.resolve(message); else call.reject(new Error(message.error || 'the screen helper refused'));
  }

  call(op, args = {}, timeoutMs = 15_000) {
    if (this.closed) return Promise.reject(new Error('the screen helper stopped'));
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`the screen helper did not answer ${op}`)); }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify({ id, op, ...args })}\n`);
    });
  }

  close() { this.closed = true; try { this.child.stdin.end(); } catch {} try { this.child.kill(); } catch {} }
}

module.exports = { Helper };
