// Types for net.js.
export interface ApiResult {
  ok: boolean;
  status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
}
export declare function api(method: "GET" | "POST", path: string, payload?: unknown): Promise<ApiResult>;
export declare function pathToken(pathname: string): string | null;
