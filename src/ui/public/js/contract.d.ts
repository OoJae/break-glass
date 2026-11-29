// Types for contract.js (the browser copy of contract values; test/ui.contract.test.ts checks them against the contract).
import type { ComputerState, EgressProfile, IncidentMode, IncidentState, PhoneState, StepId, TemplateId, UiEventType } from "../../../shared/contracts.ts";

export declare const MODE_LABELS: Readonly<Record<IncidentMode, string>>;
export declare const STEP_LABELS: Readonly<Record<StepId, string>>;

export declare const UI_EVENT_TYPES: readonly UiEventType[];
export declare const INCIDENT_TRANSITIONS: Readonly<Record<IncidentState, readonly IncidentState[]>>;
export declare const COMPUTER_TRANSITIONS: Readonly<Record<ComputerState, readonly ComputerState[]>>;
export declare const PHONE_TRANSITIONS: Readonly<Record<PhoneState, readonly PhoneState[]>>;
export declare function canTransition<S extends string>(table: Readonly<Record<S, readonly S[]>>, from: S, to: S): boolean;
export declare const EGRESS_LABELS: Readonly<Record<EgressProfile, string>>;
export declare const ACK_TEMPLATES: readonly TemplateId[];
export declare const TOKEN_RE: RegExp;
