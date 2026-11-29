// Types for store.js.
import type {
  AccessRow,
  ComputerRow,
  DecisionRecord,
  EventType,
  IncidentSummary,
  IncidentView,
  PageView,
  PhoneRow,
  PhoneState,
  RoleId,
  Side,
  StepId,
  TimelineEvent,
  UiEvent,
} from "../../../shared/contracts.ts";

export interface State {
  incidents: Map<string, IncidentSummary>;
  computers: Map<string, ComputerRow>;
  phones: Map<string, PhoneRow>;
  pages: Map<string, PageView>;
  decisions: Map<string, { incident_id: string; decision: DecisionRecord }>;
  timeline: Map<string, Map<number, { event: TimelineEvent; text: string }>>;
  access: AccessRow[];
  banner: { text: string; level: "info" | "warn" } | null;
  refusals: string[];
}
export type Panel = "controls" | "access" | "computers" | "phones" | "timeline" | "banner";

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
  /** The ASK this page asks, still waiting for an answer the viewer may give. */
  ask: { decision_id: string; step: StepId } | null;
}
export interface PhoneModel {
  phone_id: string;
  role: RoleId;
  display_name: string;
  state: PhoneState;
  joined: PhoneRow["joined"];
  /** Newest first: every page waiting for an Ack or a Yes/No, plus the two newest others. */
  messages: PhoneMessage[];
}

export declare function createState(): State;
export declare function applyEvent(state: State, ev: UiEvent): Panel[];
export declare function loadSnapshot(
  state: State,
  snap?: { computers?: ComputerRow[]; phones?: PhoneRow[]; incidents?: IncidentSummary[]; view?: IncidentView },
): void;
export declare function focusIncident(state: State, preferred?: string | null): string | null;
export declare function accessModel(state: State, incidentId: string | null, nowMs: number): AccessModel;
export declare function computersModel(state: State, incidentId: string | null): ComputerRow[];
export declare function phonesModel(state: State, incidentId: string | null, canAct: boolean): PhoneModel[];
export declare function asksAbout(text: string, step: StepId): boolean;
export declare function familyOffset(state: State, incidentId: string | null): number | null;
export declare function timelineModel(state: State, incidentId: string | null): Array<{ n: number; type: EventType; text: string }>;
