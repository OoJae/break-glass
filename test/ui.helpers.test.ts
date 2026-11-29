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

/** Poll until `cond()` holds, or throw after `ms`. */
export async function waitFor(cond: () => boolean, ms = 3000, what = "condition"): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await Bun.sleep(10);
  }
}
