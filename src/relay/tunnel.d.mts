import type { Duplex, Transform } from 'node:stream';
import type { Socket } from 'node:net';

export const PROTOCOL_VERSION: number;
export const FRAME: Readonly<{ OPEN: 1; OPENED: 2; DATA: 3; ACK: 4; END: 5; CLOSE: 6; CONTROL: 7 }>;
export const WINDOW: number;
export const MAX_DATA: number;
export const WEB_PORTS: readonly number[];
export interface RelayCaps { maxConnections: number; mbps: number; dailyGb: number }
export const DEFAULT_CAPS: Readonly<RelayCaps>;

export class RelayError extends Error {
  code: string;
  constructor(code: string, message: string);
}

export function encodeFrame(type: number, id: number, payload?: Buffer | Uint8Array | string | object): Buffer;
export function decodeFrame(data: Buffer | ArrayBuffer | Uint8Array): { type: number; id: number; payload: Buffer };
export function frameJson(payload: Buffer): Record<string, any>;
export function ackPayload(bytes: number): Buffer;

export interface TunnelStream extends Duplex {
  id: number;
  bytesIn: number;
  bytesOut: number;
  accept(info?: Record<string, unknown>): void;
  refuse(code: string, message: string): void;
}

export class Mux {
  constructor(options: { send: (frame: Buffer) => void; odd?: boolean; window?: number;
    onOpen?: (stream: TunnelStream, meta: Record<string, any>) => void; onControl?: (message: Record<string, any>) => void });
  streams: Map<number, TunnelStream>;
  open(meta: Record<string, unknown>): TunnelStream;
  receive(data: Buffer | ArrayBuffer | Uint8Array): void;
  control(message: Record<string, unknown>): void;
  destroy(code?: string, message?: string): void;
}

export function isPublicAddress(address: string): boolean;
export type LanRule = { entry: string; port?: number; matches: (host: string, address?: string) => boolean };
export function parseLanAllow(entries: string[] | undefined): LanRule[];
export function destinationAddresses(host: string, port: number, options?: {
  allow?: LanRule[]; lookup?: (host: string) => Promise<Array<{ address: string; family: number }>>; ports?: readonly number[];
}): Promise<string[]>;

export class Throttle {
  constructor(bytesPerSecond: number, now?: () => number);
  take(bytes: number): number;
  stage(count?: (bytes: number) => void): Transform;
}

export function normalizeCaps(raw?: Partial<RelayCaps> | Record<string, unknown>): RelayCaps;

export interface RelayEvent { type: 'status' | 'open' | 'close' | 'took'; [key: string]: any }
/** A computer's limits, shared by every account it relays for. */
export interface RelayBudget {
  caps: RelayCaps;
  throttle: Throttle;
  open: number;
  day: string;
  bytesToday: number;
  count(bytes: number): void;
  spent(): boolean;
}
export function createBudget(caps?: Partial<RelayCaps>, now?: () => number): RelayBudget;
export interface RelayStatus {
  status: 'connecting' | 'online' | 'offline' | 'replaced' | 'refused' | 'stopped';
  detail: string;
  since: number;
  owner?: string;
  caps: RelayCaps;
  lan: string[];
  active: number;
  tasks: Array<{ id: string; num: number | null; title: string; person: string }>;
  bytesToday: number;
  recent: RelayEvent[];
}
export interface RelayHandle { stop(): void; reconnect(): void; status(): RelayStatus }
export function startRelay(options: {
  url: string;
  /** The sign-in's headers; `renew`: tavya refused the last ones, so fetch fresh ones (renew the access token).
   * Throw an error with `refused: true` (and a `reason`) when the sign-in itself is gone: the relay then stops. */
  headers: (opts?: { renew?: boolean }) => Promise<Record<string, string> | null | undefined>;
  label: string;
  version?: string;
  caps?: Partial<RelayCaps>;
  lan?: string[];
  onEvent?: (event: RelayEvent) => void;
  lookup?: (host: string) => Promise<Array<{ address: string; family: number }>>;
  connect?: (address: string, port: number) => Socket;
  WebSocket?: typeof globalThis.WebSocket;
  now?: () => number;
  /** This relay process's id (default: a new one); tavya keeps a task's browsing on one computer by it. */
  instance?: string;
  /** Installed as a service (`tavya relay --install`): tavya prefers it over an interactive relay on the same network. */
  service?: boolean;
  /** Tests: how often it pings tavya, how long a silence means a dead connection, how long a connection may take to be welcomed. */
  heartbeatMs?: number;
  deadAfterMs?: number;
  connectTimeoutMs?: number;
  random?: () => number;
  /** Limits shared with other relays of this computer (other accounts); default its own from `caps`. */
  budget?: RelayBudget;
}): RelayHandle;
export const HEARTBEAT_MS: number;
export const DEAD_AFTER_MS: number;
export const CONNECT_TIMEOUT_MS: number;
export const BUSY_RETRY: number;
export function retryDelay(n: number, random?: () => number): number;
