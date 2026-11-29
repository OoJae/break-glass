/**
 * What the pager shows on a UI stream, and the priority rule (BUILD_SPEC §3.5, I-26).
 *
 * A page arrives fully rendered (renderPage(), with signed links). Its UI copy is the same text with every link the
 * template placed replaced by LINK_STANDIN: exactly what renderPageCopy() gives for the same slots. The template's own
 * shape locates the links (a link is one run of non-space characters where a {…_url} placeholder sits), so the pager
 * needs no slots, and a text that does not fit its template is refused rather than shown.
 */
import { LINK_STANDIN, PAGE_TEMPLATES, URL_KEYS, type TemplateId } from "../../shared/contracts.ts";

const PLACEHOLDER = /^\{([a-z_]+)\}$/;
const shapes = new Map<TemplateId, { parts: string[]; re: RegExp; links: boolean[] }>();

function shapeOf(templateId: TemplateId): { parts: string[]; re: RegExp; links: boolean[] } {
  const hit = shapes.get(templateId);
  if (hit) return hit;
  const parts = PAGE_TEMPLATES[templateId].text.split(/(\{[a-z_]+\})/).filter((p) => p !== "");
  const links: boolean[] = [];
  let re = "^";
  for (const part of parts) {
    const m = PLACEHOLDER.exec(part);
    if (!m) re += part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    else {
      const link = (URL_KEYS as readonly string[]).includes(m[1]!);
      links.push(link);
      re += link ? "(\\S+)" : "([^]*?)";
    }
  }
  const shape = { parts, re: new RegExp(`${re}$`), links };
  shapes.set(templateId, shape);
  return shape;
}

/** The UI copy of a rendered page: its links become LINK_STANDIN. Throws if the text does not fit its template. */
export function pageCopyOf(templateId: TemplateId, text: string): string {
  const { parts, re, links } = shapeOf(templateId);
  const m = re.exec(text);
  if (!m) throw new RangeError(`page text does not fit template ${templateId}; refusing to show it`);
  let g = 0;
  return parts
    .map((part) => {
      if (!PLACEHOLDER.test(part)) return part;
      g++;
      return links[g - 1] ? LINK_STANDIN : m[g]!;
    })
    .join("");
}

/** Pushover priority of a page: 2 only for an emergency template in a real incident (drill false), else 0. */
export function pagePriority(templateId: TemplateId, drill: boolean): 0 | 2 {
  return !drill && PAGE_TEMPLATES[templateId].priority === "emergency" ? 2 : 0;
}
