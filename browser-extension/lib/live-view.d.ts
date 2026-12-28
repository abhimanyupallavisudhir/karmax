/** One input event of the person's (src/domain/tab-input.ts) as the CDP commands it takes: [[method, params]]. */
export function inputCommands(event: unknown): Array<[string, Record<string, unknown>]>;

export interface LiveViews {
  /** Stream that page to tavya: {page_id, width, height}; refuses as `pages.get` does (code `no_page`). */
  start(message: { view: string; task: unknown; page_id?: number; max_width?: number; max_height?: number; quality?: number }): Promise<{ page_id: number; width: number; height: number }>;
  input(view: string, events: unknown[]): Promise<void>;
  ack(view: string, seq: number): void;
  stop(view: string): Promise<void>;
  /** tavya's socket is gone: every view ends. */
  stopAll(): Promise<void>;
  /** A tab closed: its view says so. */
  tabGone(tabId: unknown): void;
  readonly size: number;
  /** Every CDP event of the tabs it drives. */
  onEvent(tabId: unknown, method: string, params: any, session?: unknown): void;
}

export function liveViews(host: {
  cdp: { send(tabId: any, method: string, params?: Record<string, unknown>): Promise<any>; viewing?(tabId: any, on: boolean): void };
  pages: { get(task: any, pageId?: number): any; show(tabId: any): unknown; unhide?(tabId: any): unknown };
  post: (message: Record<string, unknown>) => void;
  setTimer?: (fn: () => void, ms: number) => any;
  clearTimer?: (timer: any) => void;
}): LiveViews;
