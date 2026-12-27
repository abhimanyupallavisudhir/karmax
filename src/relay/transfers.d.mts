export const KEEP_MS: number;
export const DISK_RESERVE_BYTES: number;
export function keptName(name: unknown): string;
export interface AnnouncedFile { upload: string; name: string; size: number; sha256: string; chunkBytes: number; chunks: string[] }
export function announced(file: unknown): AnnouncedFile | { error: string };
export function hashFile(file: string): Promise<string>;
export interface TransferView { sha256: string; name: string; state: 'queued' | 'receiving' | 'ready' | 'failed'; received: number; size: number; error?: string }
export interface TransferEvent { type: 'transfer'; name: string; state: TransferView['state']; received: number; size: number; error?: string }
export interface TransfersOptions {
  dir: string;
  server: string;
  token(options: { renew?: boolean }): Promise<string>;
  onEvent?(event: TransferEvent): void;
  onReceived?(file: { upload: string; sha256: string; name: string; size: number; tasks: string[] }): void;
  fetch?: typeof fetch;
  freeBytes?(dir: string): Promise<number>;
  answerWithinMs?: number;
  retryMaxMs?: number;
  stallMs?: number;
}
export class Transfers {
  constructor(options: TransfersOptions);
  files: Map<string, unknown>;
  clear(): Promise<void>;
  stop(): Promise<void>;
  nudge(): void;
  receive(files: unknown[], options?: { taskId?: string }): Promise<{ files: TransferView[] }>;
  path(file: { sha256: string; name?: string }, options?: { taskId?: string; tabId?: number }): Promise<string>;
  released(tabId: number): void;
  busy(now?: number): boolean;
  sweep(now?: number): Promise<void>;
}
