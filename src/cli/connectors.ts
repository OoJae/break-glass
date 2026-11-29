/**
 * Connector access policies (BUILD_SPEC §2.7), for the user to apply after adding a connector:
 *   BG_MODE=prod BG_APPROVED_ADMIN=1 ./break-glass connectors --patch box --id <connection id>
 * Agents never run the PATCH (§0 rule 6); without --patch the command only prints the table.
 *
 * MEASURED (docs/facts/spike-fleet.md §3): PATCH /v1/oauth/connections/{id} REPLACES the stored policy. So a PATCH
 * always carries the connector's whole policy from this table, never one changed field, and no allow_all.
 */
import { TEXT_PATTERNS, TOKEN_PREFIX } from "../shared/contracts.ts";
import { flagValue, UsageError } from "./args.ts";
import type { Command } from "./io.ts";

export interface AccessPolicy {
  name_prefix?: string;
  sprite_labels?: readonly string[];
}

/** As applied at 06:35 UTC for the cloud connectors, and as planned for the rest (prod-setup.md). */
export const CONNECTOR_POLICIES = {
  anthropic: { sprite_labels: ["bg-desk"] },
  pinecone: { sprite_labels: ["bg-desk"] },
  apify: { sprite_labels: ["bg-desk"] },
  ollama: { sprite_labels: ["bg-desk"] },
  typesafe: { sprite_labels: ["bg-desk"] },
  /** One Box connection for every glass (both -r- and -d-), as long as there is only one (§2.7, §11 Q2). */
  box: { name_prefix: "bgx-glass-" },
  /** With two Box connections: the family's binder for real and drill glasses, the Demo Family for demo glasses. */
  "box-binder": { name_prefix: "bgx-glass-r-" },
  "box-demo": { name_prefix: "bgx-glass-d-" },
  pushover: { name_prefix: "bg-door" },
} as const satisfies Record<string, AccessPolicy>;
export type ConnectorKey = keyof typeof CONNECTOR_POLICIES;
export const CONNECTOR_KEYS = Object.keys(CONNECTOR_POLICIES) as ConnectorKey[];

const CONNECTION_ID_RE = new RegExp(TEXT_PATTERNS.connectionId);

/** The one request that sets a connector's policy: the whole policy, as the table has it. */
export function connectorPatch(key: ConnectorKey, connectionId: string): { method: "PATCH"; path: string; json: { access_policy: AccessPolicy } } {
  if (!CONNECTION_ID_RE.test(connectionId)) throw new UsageError(`--id ${connectionId} is not a connection id`);
  const p: AccessPolicy = CONNECTOR_POLICIES[key];
  const policy: AccessPolicy = { ...(p.name_prefix ? { name_prefix: p.name_prefix } : {}), ...(p.sprite_labels ? { sprite_labels: [...p.sprite_labels] } : {}) };
  return { method: "PATCH", path: `/v1/oauth/connections/${connectionId}`, json: { access_policy: policy } };
}

const policyText = (p: AccessPolicy) => JSON.stringify(p);

export const connectorsCommand: Command = {
  summary: "the connector access policies (§2.7); with --patch, the user applies one (BG_MODE=prod, BG_APPROVED_ADMIN=1)",
  usage: "connectors [--patch <provider> --id <connection id>]",
  async run(args, io) {
    const key = flagValue(args, "patch");
    if (!key) {
      for (const k of CONNECTOR_KEYS) io.out(`  ${k.padEnd(11)} ${policyText(CONNECTOR_POLICIES[k])}`);
      io.out(`(names under ${TOKEN_PREFIX} are the door's; labels are set on Sprites, never by these policies)`);
      return 0;
    }
    if (!(CONNECTOR_KEYS as readonly string[]).includes(key)) throw new UsageError(`--patch must be one of ${CONNECTOR_KEYS.join(", ")}`);
    const id = flagValue(args, "id");
    if (!id) throw new UsageError("--patch needs --id <connection id>");
    const req = connectorPatch(key as ConnectorKey, id);
    const res = await io.transport().request(req);
    const body = new TextDecoder().decode(res.body).trim();
    if (res.status !== 200) {
      io.err(`PATCH ${req.path}: ${res.status} ${body.slice(0, 200)}`);
      return 1;
    }
    io.out(`PATCH ${req.path}: 200; sent the whole policy ${policyText(req.json.access_policy)}`);
    return 0;
  },
};
