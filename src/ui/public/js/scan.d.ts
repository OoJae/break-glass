// Types for scan.js.
export declare const RETRY_DELAYS_MS: readonly number[];
export declare const TREE_AFTER_MS: number;
export declare function scanError(status: number, body: unknown): string;
export declare function retryable(status: number): boolean;
export declare function scanWithRetries(post: () => Promise<{ status: number; body: unknown }>, sleep?: (ms: number) => Promise<void>): Promise<{ status: number; body: unknown }>;
