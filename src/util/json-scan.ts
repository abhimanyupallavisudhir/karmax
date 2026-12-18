/**
 * A streaming JSON checker: bytes in, any size, memory bounded by nesting
 * depth and the few strings a caller asks for. It accepts exactly what
 * `JSON.parse` accepts (RFC 8259: no control characters in strings, strict
 * numbers, one top-level value) and tells a visitor about the values near
 * the root, so a session export of hundreds of MB is checked without ever
 * being held whole (remote-acp.ts, session-store.ts).
 */

export type JsonPath = ReadonlyArray<string | number>;
export type JsonKind = 'object' | 'array' | 'string' | 'number' | 'true' | 'false' | 'null';

export interface JsonScanVisitor {
  /** Values at most this deep are reported (the root is depth 0). Keys of
   * objects at most this deep are decoded; deeper ones only checked. */
  maxDepth: number;
  /** Whether to decode the string at this path (it is then passed as `text`,
   * or `undefined` when longer than `maxString`). */
  capture?(path: JsonPath): boolean;
  /** A value began (object, array) or was read whole (the rest). */
  value?(path: JsonPath, kind: JsonKind, text?: string): void;
}

export class JsonScanError extends Error {
  constructor(message: string, readonly offset: number) { super(`not JSON at byte ${offset}: ${message}`); }
}

const enum State { Value, ValueOrEnd, AfterValue, KeyOrEnd, Key, Colon, String, Number, Literal, Done }
interface Frame { object: boolean; key: string | undefined; index: number }

const NUMBER = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/;
const LITERALS: Record<number, 'true' | 'false' | 'null'> = { 0x74: 'true', 0x66: 'false', 0x6e: 'null' };
const ESCAPES = new Set([0x22, 0x5c, 0x2f, 0x62, 0x66, 0x6e, 0x72, 0x74, 0x75]);
const isHex = (c: number) => (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);
const isSpace = (c: number) => c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09;

export class JsonScanner {
  private state = State.Value;
  private readonly stack: Frame[] = [];
  private offset = 0;
  // The string being read: a key or a value, decoded only when wanted.
  private stringIsKey = false;
  private stringParts: Buffer[] | undefined;
  private stringBytes = 0;
  private escape = 0; // 0: none, 1: after `\`, 2..5: reading \uXXXX's digits
  private number = '';
  private literal = '';
  private literalAt = 0;

  constructor(private readonly visitor: JsonScanVisitor = { maxDepth: -1 },
    private readonly limits: { maxDepth?: number; maxString?: number } = {}) {}

  private get maxNesting() { return this.limits.maxDepth ?? 4096; }
  private get maxString() { return this.limits.maxString ?? 64 * 1024; }

  write(chunk: Uint8Array): void {
    const n = chunk.length;
    let i = 0;
    while (i < n) {
      const c = chunk[i]!;
      switch (this.state) {
        case State.String: {
          if (this.escape === 0) {
            let j = i;
            while (j < n) { const b = chunk[j]!; if (b === 0x22 || b === 0x5c || b < 0x20) break; j++; }
            this.keep(chunk, i, j);
            if (j >= n) { i = j; continue; }
            const b = chunk[j]!;
            if (b < 0x20) this.fail('a control character in a string', j);
            if (b === 0x5c) { this.escape = 1; this.keep(chunk, j, j + 1); i = j + 1; continue; }
            i = j + 1;
            this.endString();
            continue;
          }
          if (this.escape === 1) {
            if (!ESCAPES.has(c)) this.fail('an invalid escape', i);
            this.escape = c === 0x75 ? 2 : 0;
          } else {
            if (!isHex(c)) this.fail('an invalid \\u escape', i);
            this.escape = this.escape === 5 ? 0 : this.escape + 1;
          }
          this.keep(chunk, i, i + 1);
          i++;
          continue;
        }
        case State.Number: {
          if ((c >= 0x30 && c <= 0x39) || c === 0x2d || c === 0x2b || c === 0x2e || c === 0x45 || c === 0x65) {
            if (this.number.length > 1024) this.fail('a number too long', i);
            this.number += String.fromCharCode(c);
            i++;
            continue;
          }
          this.endNumber(i);
          continue; // the delimiter is read in AfterValue
        }
        case State.Literal: {
          if (c !== this.literal.charCodeAt(this.literalAt)) this.fail(`expected ${this.literal}`, i);
          i++;
          if (++this.literalAt === this.literal.length) this.endValue(this.literal as JsonKind);
          continue;
        }
        default:
          break;
      }
      if (isSpace(c)) { i++; continue; }
      switch (this.state) {
        case State.Value:
        case State.ValueOrEnd:
          if (c === 0x5d && this.state === State.ValueOrEnd) { this.pop(); break; }
          this.beginValue(c, i);
          break;
        case State.AfterValue: {
          const top = this.stack.at(-1);
          if (!top) this.fail('more after the value', i);
          if (c === 0x2c) {
            if (top!.object) this.state = State.Key;
            else { top!.index++; this.state = State.Value; }
          } else if (c === 0x5d && !top!.object) this.pop();
          else if (c === 0x7d && top!.object) this.pop();
          else this.fail('expected , or the end of the container', i);
          break;
        }
        case State.KeyOrEnd:
          if (c === 0x7d) { this.pop(); break; }
          if (c !== 0x22) this.fail('expected a key', i);
          this.beginString(true);
          break;
        case State.Key:
          if (c !== 0x22) this.fail('expected a key', i);
          this.beginString(true);
          break;
        case State.Colon:
          if (c !== 0x3a) this.fail('expected :', i);
          this.state = State.Value;
          break;
        case State.Done:
          this.fail('more after the value', i);
          break;
        default:
          break;
      }
      i++;
    }
    this.offset += n;
  }

  /** The input ended: throws unless it was one whole JSON value. */
  end(): void {
    if (this.state === State.Number && this.stack.length === 0) this.endNumber(0);
    if (this.state !== State.Done) throw new JsonScanError(this.offset === 0 && this.state === State.Value ? 'empty' : 'it ends early', this.offset);
  }

  private fail(message: string, at: number): never { throw new JsonScanError(message, this.offset + at); }

  private path(): Array<string | number> { return this.stack.map((frame) => frame.object ? frame.key as string : frame.index); }
  private get reported() { return this.stack.length <= this.visitor.maxDepth; }

  private beginValue(c: number, at: number): void {
    if (c === 0x7b || c === 0x5b) {
      const object = c === 0x7b;
      if (this.reported) this.visitor.value?.(this.path(), object ? 'object' : 'array');
      if (this.stack.length >= this.maxNesting) this.fail('nested too deep', at);
      this.stack.push({ object, key: undefined, index: 0 });
      this.state = object ? State.KeyOrEnd : State.ValueOrEnd;
    } else if (c === 0x22) {
      this.beginString(false);
    } else if (c === 0x2d || (c >= 0x30 && c <= 0x39)) {
      this.number = String.fromCharCode(c);
      this.state = State.Number;
    } else if (LITERALS[c]) {
      this.literal = LITERALS[c]!;
      this.literalAt = 1;
      this.state = State.Literal;
    } else this.fail('expected a value', at);
  }

  private beginString(key: boolean): void {
    this.stringIsKey = key;
    // A key is decoded where its object's values are reported; a value where asked.
    const wanted = key ? this.stack.length <= this.visitor.maxDepth
      : this.reported && !!this.visitor.capture?.(this.path());
    this.stringParts = wanted ? [] : undefined;
    this.stringBytes = 0;
    this.escape = 0;
    this.state = State.String;
  }

  private keep(chunk: Uint8Array, from: number, to: number): void {
    if (!this.stringParts || to <= from) return;
    this.stringBytes += to - from;
    if (this.stringBytes > this.maxString) { this.stringParts.length = 0; return; }
    this.stringParts.push(Buffer.from(chunk.subarray(from, to)));
  }

  private endString(): void {
    let text: string | undefined;
    if (this.stringParts && this.stringBytes <= this.maxString)
      text = JSON.parse(`"${Buffer.concat(this.stringParts).toString('utf8')}"`) as string;
    this.stringParts = undefined;
    if (this.stringIsKey) {
      this.stack.at(-1)!.key = text;
      this.state = State.Colon;
    } else this.endValue('string', text);
  }

  private endNumber(at: number): void {
    if (!NUMBER.test(this.number)) this.fail('an invalid number', at);
    this.endValue('number');
  }

  private endValue(kind: JsonKind, text?: string): void {
    if (this.reported) this.visitor.value?.(this.path(), kind, text);
    this.state = this.stack.length ? State.AfterValue : State.Done;
  }

  private pop(): void {
    this.stack.pop();
    this.state = this.stack.length ? State.AfterValue : State.Done;
  }
}
