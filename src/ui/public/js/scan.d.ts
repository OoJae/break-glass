// Types for scan.js.
export interface ScanAnswer {
  status: number;
  body: unknown;
}
/** after(ms, fn) runs fn once after ms and returns its cancel function. */
export interface ScanClock {
  sleep(ms: number): Promise<void>;
  after(ms: number, fn: () => void): () => void;
}
export type ScanFetch = (url: string, init: RequestInit) => Promise<Response>;
/** The part of a document the scan page uses. Every element but #scan may be missing (an index.html from another release). */
export interface ScanElement {
  hidden: boolean;
  textContent: string | null;
  setAttribute(name: string, value: string): void;
}
export interface ScanForm {
  elements?: { namedItem(name: string): unknown };
  querySelector(sel: string): unknown;
  addEventListener(type: "submit", fn: (e: { preventDefault(): void }) => void): void;
}
export interface ScanDocument {
  body: { dataset?: Record<string, string | undefined> } | null;
  querySelector(sel: string): unknown;
}
export interface ScanEnv {
  document: ScanDocument;
  hash: string;
  fetch: ScanFetch;
  assign(url: string): void;
  clock: ScanClock;
}
export declare const RETRY_DELAYS_MS: readonly number[];
export declare const TREE_AFTER_MS: number;
export declare const CONFIG_TIMEOUT_MS: number;
export declare const SCAN_TIMEOUT_MS: number;
export declare function scanError(status: number, body: unknown): string;
export declare function retryable(status: number): boolean;
export declare function attempt(send: (signal: AbortSignal) => Promise<ScanAnswer>, ms: number, clock?: ScanClock): Promise<ScanAnswer>;
export declare function withRetries(once: () => Promise<ScanAnswer>, sleep?: (ms: number) => Promise<void>): Promise<ScanAnswer>;
export declare function doorOrigin(pagesCopy: boolean, config: unknown): string | null;
export declare function tap(io: {
  door: () => Promise<string | null>;
  post: (origin: string) => Promise<ScanAnswer>;
  showTree: () => void;
  clock?: ScanClock;
}): Promise<ScanAnswer & { origin: string | null; sent: boolean }>;
export declare function loadConfig(file: string, fetchFn: ScanFetch, clock?: ScanClock): Promise<Record<string, unknown> | null>;
export declare function postScan(fetchFn: ScanFetch, origin: string, scan: { cap: string; pin: string; drill: boolean }, clock?: ScanClock): Promise<ScanAnswer>;
export declare function boot(env?: ScanEnv): void;
