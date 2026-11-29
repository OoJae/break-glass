// Types for contract.js (the browser copy of contract values; test/ui.contract.test.ts checks them against the contract).
import type { SignedLinkPayload, ComputerState, EgressProfile, IncidentMode, IncidentState, NeedKind, PhoneState, ProofCheck, StepId, TemplateId, UiEventType } from "../../../shared/contracts.ts";

export declare const MODE_LABELS: Readonly<Record<IncidentMode, string>>;
export declare const STEP_LABELS: Readonly<Record<StepId, string>>;

export declare const UI_EVENT_TYPES: readonly UiEventType[];
export declare const INCIDENT_TRANSITIONS: Readonly<Record<IncidentState, readonly IncidentState[]>>;
export declare const COMPUTER_TRANSITIONS: Readonly<Record<ComputerState, readonly ComputerState[]>>;
export declare const PHONE_TRANSITIONS: Readonly<Record<PhoneState, readonly PhoneState[]>>;
export declare function canTransition<S extends string>(table: Readonly<Record<S, readonly S[]>>, from: S, to: S): boolean;
export declare const EGRESS_LABELS: Readonly<Record<EgressProfile, string>>;
export declare const ACK_TEMPLATES: readonly TemplateId[];
export declare const YES_NO_TEMPLATES: readonly TemplateId[];
export declare const TOKEN_RE: RegExp;
export declare function tokenClaims(token: string | null | undefined): SignedLinkPayload | null;
export declare const DIAL: { readonly tau: number; readonly target: number; readonly minN: number };
export declare const PROOFS: Readonly<Record<ProofCheck, { readonly where: "door" | "glass" | "desk"; readonly expect: string }>>;
export declare const NEED_LABELS: Readonly<Record<NeedKind, string>>;
export declare const DEMO_PLACES: ReadonlyArray<{ readonly id: string; readonly name: string }>;
