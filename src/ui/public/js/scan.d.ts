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
export declare const RETRY_DELAYS_MS: readonly number[];
export declare const TREE_AFTER_MS: number;
export declare const ATTEMPT_TIMEOUT_MS: number;
export declare function scanError(status: number, body: unknown): string;
export declare function retryable(status: number): boolean;
export declare function attempt(send: (signal: AbortSignal) => Promise<ScanAnswer>, ms?: number, clock?: ScanClock): Promise<ScanAnswer>;
export declare function withRetries(once: () => Promise<ScanAnswer>, sleep?: (ms: number) => Promise<void>): Promise<ScanAnswer>;
export declare function doorOrigin(pagesCopy: boolean, config: unknown): string | null;
export declare function tap(io: {
  door: () => Promise<string | null>;
  post: (origin: string) => Promise<ScanAnswer>;
  showTree: () => void;
  clock?: ScanClock;
}): Promise<ScanAnswer & { origin: string | null; sent: boolean }>;
