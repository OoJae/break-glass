// Types for store.js.
import type {
  AccessRow,
  AirlockCrossing,
  Bill,
  ComputerRow,
  DecisionRecord,
  EventType,
  GlassStatus,
  IncidentSummary,
  IncidentView,
  LessonsStored,
  LogisticsAnswer,
  ModelId,
  ModelState,
  PageView,
  PhoneRow,
  PhoneState,
  PostmortemReady,
  ProofCheck,
  ProofResult,
  RoleId,
  Side,
  StepId,
  Tier,
  TimelineEvent,
  UiEvent,
} from "../../../shared/contracts.ts";

export type Answer = IncidentView["answers"][number];
export interface ShelfProgress {
  chunks_done: number;
  chunks_total: number;
  bytes: number;
  model_id: ModelId;
}
export interface State {
  incidents: Map<string, IncidentSummary>;
  computers: Map<string, ComputerRow>;
  phones: Map<string, PhoneRow>;
  pages: Map<string, PageView>;
  decisions: Map<string, { incident_id: string; decision: DecisionRecord }>;
  answered: Map<string, "yes" | "no" | "answered">;
  timeline: Map<string, Map<number, { event: TimelineEvent; text: string }>>;
  access: AccessRow[];
  airlock: Map<string, AirlockCrossing[]>;
  glass: Map<string, GlassStatus>;
  shelf: Map<string, ShelfProgress>;
  proofs: Map<string, ProofResult[]>;
  answers: Map<string, Map<string, Answer>>;
  logistics: Map<string, LogisticsAnswer>;
  bill: Bill | null;
  postmortem: Map<string, PostmortemReady>;
  lessons: Map<string, LessonsStored>;
  banner: { text: string; level: "info" | "warn" } | null;
  refusals: string[];
}
export type Panel = "controls" | "access" | "computers" | "phones" | "timeline" | "decisions" | "airlock" | "proof" | "bill" | "logistics" | "ask" | "resolve" | "banner";
export declare const PANELS: readonly Panel[];

export interface AccessModel {
  rows: Array<{ name: string; role: Side; status: number | null; body: string | null; phase: AccessRow["phase"] | null; at: string | null; deleted: boolean }>;
  window: { from: string; to: string | null; seconds: number } | null;
}
export interface PhoneMessage {
  page_id: string;
  text: string;
  sent_at: string;
  acked_at: string | null;
  /** The viewer may ack this page now. */
  ack: boolean;
  /** The decision this Yes/No page answers, still waiting for an answer the viewer may give. */
  ask: { decision_id: string } | null;
}
export interface PhoneModel {
  phone_id: string;
  role: RoleId;
  display_name: string;
  state: PhoneState;
  joined: PhoneRow["joined"];
  rank: number | null;
  /** Newest first: every page waiting for an Ack or a Yes/No, plus the two newest others. */
  messages: PhoneMessage[];
}
export interface Allowed {
  open: boolean;
  phones: boolean;
  join: boolean;
  resolve: boolean;
  ask: boolean;
  proof: boolean;
  logistics: boolean;
}
export interface DecisionRow {
  decision_id: string;
  step: StepId;
  label: string;
  tier: Tier;
  p: number | null;
  tau: number;
  lb95: number | null;
  n: { k: number; n: number } | null;
  drills: { k: number; n: number } | null;
  lessons: string[];
  decision: DecisionRecord["decision"];
  reason: DecisionRecord["reason"];
  graduation: "graduated" | "not_graduated" | null;
  /** An ASK with Yes/No links (ask_yes_no); a money ask only informs. */
  yes_no: boolean;
  /** Who answered (their on-page phone's name when known) and what. */
  answer: { role: RoleId | null; name: string | null; verdict: string } | null;
}
export interface AirlockModel {
  rows: AirlockCrossing[];
  total: number;
  bytes: number;
  rejected: number;
}
export interface ProofModel {
  checks: Array<{ check: ProofCheck; where: "door" | "glass" | "desk"; expect: string; last: ProofResult | null }>;
  results: ProofResult[];
}
export interface AskModel {
  /** The incident is over: its glass and everything in it are deleted. */
  closed: boolean;
  model: ModelState | null;
  model_id: ModelId | null;
  shelf: ShelfProgress | null;
  answers: Answer[];
}
export interface ResolveModel {
  state: IncidentSummary["state"] | null;
  phase: GlassStatus["phase"] | null;
  window: AccessModel["window"];
  postmortem: PostmortemReady | null;
  lessons: LessonsStored | null;
  provider_bytes_out: number | null;
}

export declare function createState(): State;
export declare function isOpen(inc: IncidentSummary | null | undefined): boolean;
export declare function applyEvent(state: State, ev: UiEvent): Panel[];
export declare function markAnswered(state: State, decisionId: string, verdict?: "yes" | "no" | "answered"): void;
export declare function loadSnapshot(
  state: State,
  snap?: { computers?: ComputerRow[]; phones?: PhoneRow[]; incidents?: IncidentSummary[]; view?: IncidentView; bill?: Bill },
): void;
export declare function focusIncident(state: State, preferred?: string | null): string | null;
export declare function allowed(state: State, incidentId: string | null, token: string | null): Allowed;
export declare function accessModel(state: State, incidentId: string | null, nowMs: number): AccessModel;
export declare function computersModel(state: State, incidentId: string | null): ComputerRow[];
export declare function phonesModel(state: State, incidentId: string | null, canAct: boolean): PhoneModel[];
export declare function phonesNeedRefetch(state: State): boolean;
export declare function asksAbout(text: string, step: StepId): boolean;
export declare function familyOffset(state: State, incidentId: string | null): number | null;
export declare function familyTz(state: State, incidentId: string | null): string | number | undefined;
export declare function timelineModel(state: State, incidentId: string | null): Array<{ n: number; type: EventType; text: string }>;
export declare function graduated(stats: DecisionRecord["stats"]): boolean;
export declare function decisionsModel(state: State, incidentId: string | null): DecisionRow[];
export declare function airlockModel(state: State, incidentId: string | null): AirlockModel;
export declare function proofModel(state: State, incidentId: string | null): ProofModel;
export declare function askModel(state: State, incidentId: string | null): AskModel;
export declare function logisticsModel(state: State, incidentId: string | null, ownQueries?: readonly string[]): LogisticsAnswer[];
export declare function resolveModel(state: State, incidentId: string | null, nowMs: number): ResolveModel;
