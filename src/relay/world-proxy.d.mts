import type { Server } from 'node:net';
import type { Socket } from 'node:net';

export const DEFAULT_PROXY_PORT: number;
export const HOLD_MS: number;
export const HOLD_RECENT_MS: number;
export const TUNNEL_PING_MS: number;
export const TUNNEL_DEAD_MS: number;
export function siteOf(host: string): string;
export interface ProxyStatus {
  mode: 'off' | 'blocked' | 'always';
  relay: { state: string; message: string; label?: string; owner?: string; others?: Array<{ userId: string; name: string }> };
  sites: Array<{ site: string; why?: string; at?: number }>;
  counts: { relayed: number; direct: number; fellBack: number };
  lastNote: number;
}
export function createProxy(options?: { port?: number; sessionFile?: string; stateFile?: string;
  WebSocket?: typeof globalThis.WebSocket; connect?: (host: string, port: number) => Socket; random?: () => number;
  holdMs?: number; pingMs?: number; deadMs?: number }): {
  server: Server;
  status(): ProxyStatus;
  route(site: string, through: 'relay' | 'direct', why?: string): { ok: boolean; site?: string; relay?: string; message: string };
  listen(): Promise<number>;
  close(): void;
};
