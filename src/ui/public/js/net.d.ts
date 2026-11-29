// Types for net.js.
import type { LinkAction, RoleId, SignedLinkPayload } from "../../../shared/contracts.ts";
export interface ApiResult {
  ok: boolean;
  status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
}
export declare function api(method: "GET" | "POST", path: string, payload?: unknown): Promise<ApiResult>;
export declare function pathToken(pathname: string): string | null;
export declare const ROLE_IDS: readonly RoleId[];
export declare const CLAIM_PATTERNS: Readonly<Record<"i" | "p" | "d" | "q" | "k" | "h", RegExp>>;
export declare const LINK_IDS: Readonly<Record<LinkAction, readonly ("i" | "p" | "d" | "q" | "k" | "h" | "r")[]>>;
export declare function linkClaims(token: string | null | undefined): SignedLinkPayload | null;
export declare function linkVerdict(v: string | null | undefined): "yes" | "no" | null;
