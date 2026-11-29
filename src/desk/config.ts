/**
 * Desk configs: one DeskConfig per namespace at PATHS.desk.config/<namespace>.json (deskConfigPath()). W5's deploy
 * writes them with deskConfigFromFamily(), so roles and places cannot drift from family.json. The desk never writes them.
 *
 * A config that fails V.deskConfig or the rules below is treated as missing (null): the desk then decides nothing for
 * that namespace, rather than paging roles it cannot check.
 */
import { readFileSync, statSync } from "node:fs";
import { PATTERNS, STEPS, V, deskConfigPath, namespaceOf, type DeskConfig, type Domain } from "../shared/contracts.ts";

export interface ConfigIssue {
  namespace: string;
  issues: string[];
}

/** Rules beyond the schema: the file is for this namespace, owner and on-call roles exist, ids are unique. */
export function deskConfigIssues(c: DeskConfig, namespace: string): string[] {
  const issues: string[] = [];
  if (c.namespace !== namespace) issues.push(`namespace ${c.namespace} in a file for ${namespace}`);
  if (namespaceOf(c.family_id) !== c.namespace) issues.push(`family ${c.family_id} belongs to namespace ${namespaceOf(c.family_id)}`);
  const roles = c.roles.map((r) => r.role);
  if (new Set(roles).size !== roles.length) issues.push("roles: a role is listed twice");
  if (!roles.includes(c.owner)) issues.push(`owner ${c.owner} is not in roles`);
  if (!c.roles.some((r) => r.on_call)) issues.push("roles: nobody is on call");
  const places = c.places.map((p) => p.id);
  if (new Set(places).size !== places.length) issues.push("places: an id is listed twice");
  for (const s of c.allow_auto) if (STEPS[s].tier !== "T1" && STEPS[s].tier !== "T2") issues.push(`allow_auto: ${s} is ${STEPS[s].tier}`);
  return issues;
}

/** Read and check one namespace's config. Never throws. */
export function loadDeskConfig(root: string, namespace: string): { config: DeskConfig | null; issues: string[] } {
  if (!new RegExp(PATTERNS.namespace).test(namespace)) return { config: null, issues: [`namespace "${namespace}" does not match ${PATTERNS.namespace}`] };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(deskConfigPath(namespace, root), "utf8"));
  } catch (err) {
    return { config: null, issues: [`cannot read the config: ${(err as Error).message.slice(0, 160)}`] };
  }
  const checked = V.deskConfig.check(raw);
  if (!checked.ok) return { config: null, issues: checked.issues };
  const issues = deskConfigIssues(checked.value, namespace);
  return issues.length ? { config: null, issues } : { config: checked.value, issues: [] };
}

/**
 * The `configs` lookup runDeskOnce takes. Re-reads a file when its mtime changes (a redeploy rewrites it while the
 * service runs). Each bad or missing config is reported once per file version through onIssue.
 */
export function deskConfigs(root: string, onIssue: (i: ConfigIssue) => void = () => {}): (namespace: string) => DeskConfig | null {
  const cache = new Map<string, { mtimeMs: number; config: DeskConfig | null }>();
  return (namespace) => {
    let mtimeMs = -1;
    try {
      if (new RegExp(PATTERNS.namespace).test(namespace)) mtimeMs = statSync(deskConfigPath(namespace, root)).mtimeMs;
    } catch {
      mtimeMs = -1;
    }
    const hit = cache.get(namespace);
    if (hit && hit.mtimeMs === mtimeMs) return hit.config;
    const { config, issues } = loadDeskConfig(root, namespace);
    if (issues.length) onIssue({ namespace, issues });
    cache.set(namespace, { mtimeMs, config });
    return config;
  };
}

/** The family's roles and places, for domainIssues() on everything the desk receives for this namespace. */
export function domainsOf(c: DeskConfig): Record<Domain, ReadonlySet<string>> {
  return { role: new Set(c.roles.map((r) => r.role)), place: new Set(c.places.map((p) => p.id)) };
}
