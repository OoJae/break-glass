// Types for render.js.
import type { ComputerRow, IncidentSummary } from "../../../shared/contracts.ts";
import type { AccessModel, PhoneModel } from "./store.js";

export type AttrValue = string | number | boolean | null | undefined;
export interface VNode {
  tag: string;
  ns: string | null;
  attrs: Readonly<Record<string, AttrValue>>;
  children: Array<VNode | string>;
}
export type Child = VNode | string | number | null | undefined | boolean | Child[];

export declare function h(tag: string, attrs?: Record<string, AttrValue> | null, ...children: Child[]): VNode;
export declare function s(tag: string, attrs?: Record<string, AttrValue> | null, ...children: Child[]): VNode;
export declare function safeHref(href: string): string | null;
export declare function mount(n: VNode | string, doc?: Document): Node;
export declare function sync(container: Element, nodes: Array<VNode | string>, doc?: Document): void;
export declare function clock(iso: string, tz?: string | number): string;
export declare function duration(seconds: number): string;
/** tz: a fixed UTC offset in minutes (the family's), an IANA zone, or undefined for the viewer's zone. */
export type Tz = string | number | undefined;
export declare function renderAccess(model: AccessModel, opts?: { tz?: Tz }): VNode[];
export declare function renderComputers(rows: ComputerRow[], opts?: { tz?: Tz; now?: number }): VNode[];
export interface JoinModel {
  state: "idle" | "busy" | "ready" | "error";
  url?: string;
  qr?: boolean[][];
  error?: string | null;
}
export declare function renderPhones(model: { phones: PhoneModel[]; join: JoinModel | null }, opts?: { tz?: Tz; busy?: ReadonlySet<string> }): VNode[];
export declare function renderQr(matrix: boolean[][], label: string): VNode;
export declare function statusText(incident: IncidentSummary | null): string;
export declare function errorText(status: number, body: unknown): string;
export declare function renderTimeline(lines: Array<{ n: number; type: string; text: string }>): VNode[];
