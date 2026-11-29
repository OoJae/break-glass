// Types for render.js.
import type { Bill, ComputerRow, DeckView, IncidentSummary, LogisticsAnswer, NeedKind, PageView, ProofCheck, StepId } from "../../../shared/contracts.ts";
import type { AccessModel, AirlockModel, AskModel, DecisionRow, PhoneModel, ProofModel, ResolveModel } from "./store.js";

export type AttrValue = string | number | boolean | null | undefined;
export interface VNode {
  tag: string;
  ns: string | null;
  attrs: Readonly<Record<string, AttrValue>>;
  children: Array<VNode | string>;
}
export type Child = VNode | string | number | null | undefined | boolean | Child[];
/** tz: the family's IANA zone, a fixed UTC offset in minutes, or undefined for the viewer's zone. */
export type Tz = string | number | undefined;
export type Place = { readonly id: string; readonly name: string };

export declare function nodes(...items: Child[]): VNode[];
export declare function h(tag: string, attrs?: Record<string, AttrValue> | null, ...children: Child[]): VNode;
export declare function s(tag: string, attrs?: Record<string, AttrValue> | null, ...children: Child[]): VNode;
export declare function safeHref(href: string): string | null;
export declare function mount(n: VNode | string, doc?: Document): Node;
export declare function sync(container: Element, nodes: Array<VNode | string>, doc?: Document): void;
export declare function clock(iso: string, tz?: Tz): string;
export declare function duration(seconds: number): string;
export declare function bytes(n: number): string;
export declare function usd(x: number): string;
export declare function prob(x: number | null | undefined): string;
export declare function age(iso: string, nowMs: number): string;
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
export declare function renderDecisions(rows: DecisionRow[]): VNode[];
export declare function renderAirlock(model: AirlockModel, opts?: { tz?: Tz }): VNode[];
export declare function isSimulated(check: ProofCheck, box: string | null | undefined): boolean;
export declare function renderProof(model: ProofModel, opts?: { enabled?: boolean; busy?: ReadonlySet<string>; box?: string | null; tz?: Tz }): VNode[];
export declare function renderBill(bill: Bill | null): VNode[];
export declare function renderAnswerCard(a: LogisticsAnswer, opts: { places: readonly Place[]; nowMs: number }): VNode;
export declare function renderSommelierCard(a: LogisticsAnswer): VNode;
export interface LogisticsForm {
  need: NeedKind;
  place: string | null;
  live: boolean;
  pending: boolean;
}
export declare function renderLogistics(answers: LogisticsAnswer[], opts: { places: readonly Place[]; form: LogisticsForm; enabled: boolean; nowMs: number }): VNode[];
export declare function renderAsk(model: AskModel, opts: { enabled: boolean; box: string | null | undefined; pending?: readonly string[] }): VNode[];
export declare function auditPasses(audit: { canaries: number; max_similarity: number; exact_hits: number; positive_min: number | null; baseline_max: number | null }): boolean;
export declare function renderResolve(model: ResolveModel, opts: { enabled: boolean; busy: boolean; tz?: Tz }): VNode[];
export declare function renderInbox(pages: PageView[], opts?: { busy?: ReadonlySet<string>; tz?: Tz }): VNode[];
export declare function labelQuestion(step: StepId): string;
export declare function renderLabelItem(item: DeckView["items"][number], opts: { index: number; total: number; busy: boolean }): VNode[];
