export declare const MIN_SECRET_CHARS: number;
export declare const MIN_BROWSER_SECRET_CHARS: number;
export declare const REDACTED: string;
export declare function secretForms(value: string, min?: number): string[];
export declare function redactionDir(port: number | string, root?: string): string;
export declare class BrowserSecrets {
  constructor(min?: number);
  readonly size: number;
  add(values: unknown[]): void;
  scrub<T>(text: T): T;
  scrubMessage<T>(value: T): T;
  listen(port: number | string, root?: string): Promise<(() => void) | undefined>;
}
export declare function registerBrowserSecrets(port: number | string, values: string[],
  options?: { root?: string; timeoutMs?: number }): Promise<number>;
