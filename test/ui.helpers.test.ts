/**
 * Shared helpers for the W4 UI tests (no tests of its own; the name keeps it inside W4's test/ui.*.test.ts files).
 * openStream() reads a Server-Sent Events response frame by frame, the way EventSource does.
 */

export interface SseFrame {
  event: string;
  data: unknown;
}
export interface Stream {
  status: number;
  events: SseFrame[];
  raw(): string;
  close(): void;
}

/** Parse complete SSE frames out of `buf`; returns the frames and the unparsed rest. Comments and retry lines are skipped. */
export function parseSse(buf: string): { frames: SseFrame[]; rest: string } {
  const frames: SseFrame[] = [];
  let rest = buf;
  for (let i = rest.indexOf("\n\n"); i >= 0; i = rest.indexOf("\n\n")) {
    const block = rest.slice(0, i);
    rest = rest.slice(i + 2);
    let event = "message";
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event: ")) event = line.slice(7);
      else if (line.startsWith("data: ")) data.push(line.slice(6));
    }
    if (data.length) frames.push({ event, data: JSON.parse(data.join("\n")) });
  }
  return { frames, rest };
}

export async function openStream(url: string): Promise<Stream> {
  const ctrl = new AbortController();
  const res = await fetch(url, { signal: ctrl.signal });
  const events: SseFrame[] = [];
  let raw = "";
  let buf = "";
  if (res.body && res.status === 200) {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    void (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          const text = dec.decode(value, { stream: true });
          raw += text;
          const parsed = parseSse(buf + text);
          buf = parsed.rest;
          events.push(...parsed.frames);
        }
      } catch {
        /* aborted */
      }
    })();
  }
  return { status: res.status, events, raw: () => raw, close: () => ctrl.abort() };
}

/**
 * A minimal DOM for render.js: elements, text nodes, attributes, classList, replaceChildren. Setting innerHTML (or
 * outerHTML) throws, so a test fails if any code path tries to parse markup.
 */
export class FakeText {
  readonly nodeType = 3;
  parent: FakeElement | null = null;
  constructor(public data: string) {}
  get nextSibling(): FakeElement | FakeText | null {
    return siblingAfter(this);
  }
}
function siblingAfter(n: FakeElement | FakeText): FakeElement | FakeText | null {
  if (!n.parent) return null;
  return n.parent.childNodes[n.parent.childNodes.indexOf(n) + 1] ?? null;
}
export class FakeElement {
  readonly nodeType = 1;
  parent: FakeElement | null = null;
  childNodes: Array<FakeElement | FakeText> = [];
  /** How many times a node was inserted into this element (sync must not re-insert children that stay in place). */
  inserts = 0;
  get firstChild(): FakeElement | FakeText | null {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): FakeElement | FakeText | null {
    return siblingAfter(this);
  }
  readonly attrs = new Map<string, string>();
  constructor(
    readonly localName: string,
    readonly namespaceURI: string | null,
  ) {}
  get children(): FakeElement[] {
    return this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement);
  }
  get attributes(): Array<{ name: string; value: string }> {
    return [...this.attrs].map(([name, value]) => ({ name, value }));
  }
  setAttribute(name: string, value: string) {
    this.attrs.set(name, String(value));
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }
  removeAttribute(name: string) {
    this.attrs.delete(name);
  }
  get classList() {
    const names = () => (this.attrs.get("class") ?? "").split(/\s+/).filter(Boolean);
    return {
      add: (c: string) => this.setAttribute("class", [...new Set([...names(), c])].join(" ")),
      contains: (c: string) => names().includes(c),
    };
  }
  appendChild<T extends FakeElement | FakeText>(c: T): T {
    return this.insertBefore(c, null);
  }
  insertBefore<T extends FakeElement | FakeText>(c: T, ref: FakeElement | FakeText | null): T {
    c.parent?.childNodes.splice(c.parent.childNodes.indexOf(c), 1);
    c.parent = this;
    const at = ref ? this.childNodes.indexOf(ref) : -1;
    if (at < 0) this.childNodes.push(c);
    else this.childNodes.splice(at, 0, c);
    this.inserts++;
    return c;
  }
  removeChild<T extends FakeElement | FakeText>(c: T): T {
    this.childNodes.splice(this.childNodes.indexOf(c), 1);
    c.parent = null;
    return c;
  }
  replaceChildren(...nodes: Array<FakeElement | FakeText>) {
    for (const n of this.childNodes) n.parent = null;
    this.childNodes = [];
    for (const n of nodes) this.appendChild(n);
  }
  get textContent(): string {
    return this.childNodes.map((n) => (n instanceof FakeText ? n.data : n.textContent)).join("");
  }
  set innerHTML(_v: string) {
    throw new Error("innerHTML is not allowed");
  }
  set outerHTML(_v: string) {
    throw new Error("outerHTML is not allowed");
  }
}
export const fakeDocument = {
  createElement: (tag: string) => new FakeElement(tag, null),
  createElementNS: (ns: string, tag: string) => new FakeElement(tag, ns),
  createTextNode: (data: string) => new FakeText(data),
};
/** The fake DOM typed as a Document for render.js's signatures. */
export const doc = fakeDocument as unknown as Document;

const escapeText = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
/** Serialize like a browser would, escaping text and attribute values. */
export function toHtml(n: FakeElement | FakeText): string {
  if (n instanceof FakeText) return escapeText(n.data);
  const attrs = n.attributes.map((a) => ` ${a.name}="${escapeText(a.value).replaceAll('"', "&quot;")}"`).join("");
  return `<${n.localName}${attrs}>${n.childNodes.map(toHtml).join("")}</${n.localName}>`;
}
/** Every element in a fake tree, depth first. */
export function allElements(n: FakeElement): FakeElement[] {
  return [n, ...n.children.flatMap(allElements)];
}

/** Poll until `cond()` holds, or throw after `ms`. */
export async function waitFor(cond: () => boolean, ms = 3000, what = "condition"): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await Bun.sleep(10);
  }
}
