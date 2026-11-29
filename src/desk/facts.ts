/**
 * What plan.md and the clock already settle. Code decides these; Jev is never asked about them (BUILD_SPEC §3.3):
 * a step whose need is absent from plan.md, or that cannot happen tonight (school on a weekend), is "not_needed".
 */
import type { DeskConfig, NeedsBody, StepId, Weekday } from "../shared/contracts.ts";

const WEEKEND: ReadonlySet<Weekday> = new Set(["Sat", "Sun"]);

/** The place a notify, bag or logistics page names: plan.md's hospital, else the family's first hospital. */
export function placeOf(needs: NeedsBody, config: DeskConfig): string | null {
  return needs.place ?? config.places.find((p) => p.kind === "hosp")?.id ?? null;
}

/** True when the step cannot be needed tonight, from plan facts alone. */
export function notNeeded(step: StepId, needs: NeedsBody, place: string | null): boolean {
  const n = needs.needs;
  const noSchool = n.school_pickup_by === null || WEEKEND.has(needs.weekday);
  switch (step) {
    case "page_on_call":
      return true;
    case "notify_relative":
      return needs.notify.length === 0 || place === null;
    case "pharmacy_lookup":
      return !n.pharmacy_tonight || place === null;
    case "parking_info":
      return !n.parking || place === null;
    case "pet_care":
      return n.pet_care_by === null;
    case "school_pickup":
    case "tell_school":
      return noSchool;
    case "overnight_bag":
      return !n.overnight_bag || place === null;
    case "tell_employer":
      return false;
    case "hotel_for_relative":
      return n.hotel_for === null;
  }
}
