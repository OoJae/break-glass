/**
 * SYNTHETIC: fictional people. Shared inputs for the desk tests: the Demo Family's desk config (exactly what
 * deskConfigFromFamily() makes of W6's family.demo.json; desk.runner.test.ts checks that it has not drifted), a session
 * and a needs body for 02:07 on a Sunday.
 */
import type { DeskConfig, NeedsBody, SessionBody } from "../../../src/shared/contracts.ts";

export const AT = "2026-11-29T08:07:16.000Z"; // Sunday 02:07:16 in America/Chicago

export const DEMO_CONFIG: DeskConfig = {
  v: 1,
  family_id: "demo",
  namespace: "demo",
  tz: "America/Chicago",
  owner: "child_b",
  roles: [
    { role: "child_b", can: ["pets"], on_call: true },
    { role: "child_a", can: ["overnight_bag", "pets"], on_call: true },
    { role: "spouse", can: ["overnight_bag"], on_call: true },
    { role: "aunt", can: [], on_call: false },
  ],
  places: [
    { id: "hosp_02", kind: "hosp", name: "Northwestern Memorial ER", lat: 41.8955, lon: -87.6208 },
    { id: "home", kind: "home", name: "Home", lat: null, lon: null },
  ],
  allow_auto: ["notify_relative", "pharmacy_lookup"],
};

export const SESSION: SessionBody = { mode: "demo", situation: "er_visit", opened_at: AT, namespace: "demo", on_call: ["child_b", "child_a", "spouse"] };

export const NEEDS: NeedsBody = {
  playbook_hint: "er_visit",
  local_time: "02:07",
  weekday: "Sun",
  on_call: ["child_b", "child_a", "spouse"],
  notify: ["aunt"],
  place: "hosp_02",
  needs: { pet_care_by: "07:00", school_pickup_by: null, overnight_bag: true, pharmacy_tonight: true, parking: true, hotel_for: "aunt" },
  allow_auto: ["notify_relative", "pharmacy_lookup"],
  plan_version: 6,
};
