/**
 * The two things the Sprites REST API cannot do for us, through the `sprite` CLI on the laptop: read a Sprite's URL
 * auth and labels (`sprite info`), and create a Sprite with labels (`sprite create --label`; CreateSpriteRequest has
 * only name and url_settings, VERIFIED_FACTS). The org token stays inside the CLI. Callers run the fleet guard first.
 */
export interface SpriteFacts {
  url: string | null;
  /** "sprite" (private: org members and org tokens) or "public". */
  auth: string | null;
  labels: string[];
}

export interface SpriteCli {
  /** null when the Sprite does not exist. */
  info(name: string): Promise<SpriteFacts | null>;
  /** Create `name` with `labels`, without opening a console. Its URL keeps the default auth, sprite (private). */
  create(name: string, labels: readonly string[]): Promise<void>;
}

/** `sprite info` prints "Key: value" lines (URL, Auth, Labels). MEASURED 2026-11-29 on bg-door and hg-dev. */
export function parseSpriteInfo(text: string): SpriteFacts {
  const field = (key: string) => new RegExp(`^${key}:\\s*(.*)$`, "m").exec(text)?.[1]?.trim() || null;
  const labels = field("Labels");
  return {
    url: field("URL"),
    auth: field("Auth"),
    labels: labels && !/^\(?none\)?$/i.test(labels) ? labels.split(/[,\s]+/).filter(Boolean) : [],
  };
}

async function run(bin: string, argv: readonly string[]): Promise<{ code: number; out: string; err: string }> {
  const p = Bun.spawn([bin, ...argv], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}

export function spriteCli(bin = "sprite"): SpriteCli {
  return {
    async info(name) {
      const r = await run(bin, ["info", name]);
      if (r.code !== 0 || !/^Name:/m.test(r.out)) {
        if (/not found/i.test(r.out + r.err)) return null;
        throw new Error(`sprite info ${name}: ${(r.err || r.out).trim().slice(0, 200)}`);
      }
      return parseSpriteInfo(r.out);
    },
    async create(name, labels) {
      const r = await run(bin, ["create", "--skip-console", ...labels.flatMap((l) => ["--label", l]), name]);
      if (r.code !== 0) throw new Error(`sprite create ${name}: ${(r.err || r.out).trim().slice(0, 200)}`);
    },
  };
}
