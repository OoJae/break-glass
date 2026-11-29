/**
 * Box through the Sprites connector gateway. Box folders are the agent's memory and its UI:
 *   Agent/Inbox     a human drops requests here (Box app on the phone, or the web)
 *   Agent/Outbox    the agent writes drafts here; every rewrite becomes a new Box version
 *   Agent/Approved  a human approves a draft by moving it here
 *   Agent/Memory    durable Markdown/JSON a human can read, edit, diff and revert
 *
 * Gateway routes. Source: the Fly forum (2026-11-25/26) and the research notes. Box is not connected
 * to hg-dev yet, so check these against the connector's usage_snippet once it is.
 *   {base}/2.0/...                       Box API v2
 *   {base}/upload/files/content          new file     (multipart: the `attributes` part BEFORE `file`)
 *   {base}/upload/files/{id}/content     new version
 * Not forwarded: deletes, shared-link changes, account admin. Box AI answers 403.
 * Limits: uploads 50 MiB including multipart overhead (no chunked uploads); downloads 64 MiB per response.
 * The free Box plan keeps one version, so version history needs a paid plan.
 *
 * The agent acts as the Box user who connected the connector. If that is the human's own account,
 * `modified_by` cannot tell the two apart, so changedSince() also compares content hashes against the
 * versions the agent recorded writing (ledger rows of kind "memory").
 */
import { createHash } from "node:crypto";
import { call, callUrl, GATEWAY_ROOT, GatewayError, sleep, type CallOptions, type CallResult } from "../core/gateway.ts";
import { ledger } from "../core/ledger.ts";
import { BoxConflictError, BoxStaleWriteError, TEXT_PATTERNS } from "../shared/contracts.ts";

const PROVIDER = "box";
const DEFAULT_ACTOR = "agent";
export const ROOT_FOLDER_ID = "0";
export const UPLOAD_LIMIT_BYTES = 50 * 1024 * 1024;
export const DOWNLOAD_LIMIT_BYTES = 64 * 1024 * 1024;
/** Upper bound on the multipart boundaries plus the attributes part, counted against the upload limit. */
const MULTIPART_OVERHEAD_BYTES = 4 * 1024;
const PAGE = 1000; // Box's maximum page size for folder items
const ITEM_FIELDS = "type,id,name,etag,sha1,size,file_version,version_number,modified_at,modified_by";
const FILE_FIELDS = `${ITEM_FIELDS},parent`;
/**
 * Statuses worth retrying for Box writes: core's defaults minus 409, because Box uses 409 for
 * item_name_in_use. A retried upload whose first try landed resolves through that 409 to a new version.
 */
const TRANSIENT = [408, 425, 429, 500, 502, 503, 504, 529];

export interface BoxUserRef {
  id: string;
  name: string;
}

export interface BoxUser extends BoxUserRef {
  login: string;
  spaceUsed: number;
  spaceAmount: number;
  maxUploadSize: number;
}

export interface BoxItem {
  type: "file" | "folder" | "web_link";
  id: string;
  name: string;
  etag: string | null;
  /** SHA-1 of the current content (files only). */
  sha1: string | null;
  size: number | null;
  /** Id of the current file version (files only). */
  versionId: string | null;
  /** Box's version counter as a string, e.g. "7" (files only). */
  versionNumber: string | null;
  modifiedAt: string | null;
  modifiedBy: BoxUserRef | null;
}

export interface BoxFile extends BoxItem {
  type: "file";
  parentId: string | null;
}

export interface UploadResult {
  file: BoxFile;
  /** true: a new file. false: a new version of a file that already had this name. */
  created: boolean;
}

export interface UploadOptions {
  contentType?: string;
  /** Only overwrite if the file's etag is still this one, so a human's newer edit is never clobbered. */
  ifMatch?: string;
  actor?: string;
}

export interface BoxVersion {
  id: string;
  sha1: string | null;
  size: number | null;
  modifiedAt: string | null;
  modifiedBy: BoxUserRef | null;
  current: boolean;
}

export interface VersionHistory {
  /** Newest first; the current version is always first. */
  versions: BoxVersion[];
  /** false when Box refused to list previous versions (for example on the free plan). */
  historyAvailable: boolean;
}

export interface BoxChange {
  file: BoxItem;
  by: "human" | "agent";
  reason: string;
}

export interface MarkdownDoc {
  title?: string;
  /** Front-matter fields, e.g. { status: "draft" }. A human can flip them in the Box app. */
  fields?: Record<string, string | number | boolean>;
  body: string;
}

export interface ParsedMarkdown {
  fields: Record<string, string>;
  title: string | null;
  body: string;
}

/** The content is over a connector limit. Nothing was sent. */
export class BoxLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BoxLimitError";
  }
}

/**
 * Bounds on each Box call, for a caller on a deadline (the glass; D10 does the same for Sprites calls). Without them a
 * call has core's defaults: 110 s per attempt to the headers, 3 retries, and no bound on a download's body.
 */
export interface BoxLimits {
  /** Time to the response headers, per attempt of a read (GET). */
  readTimeoutMs: number;
  /** Retries of a read after a timeout, a network error or a transient status. */
  readRetries: number;
  /** Time to the response headers, per attempt of a write. */
  writeTimeoutMs: number;
  /** Time for a download's body to arrive in full once its headers have; past it the body is cancelled. */
  bodyTimeoutMs: number;
}

const BOX_USER_ID = new RegExp(TEXT_PATTERNS.boxUserId);

/**
 * BoxConflictError (409: the name is taken by an item of another type, or by a same-named file) and BoxStaleWriteError
 * (412: `ifMatch` was given and the file changed since, most likely a human edit; nothing was written) are the shared
 * classes of contracts §11, so `instanceof` works whichever BoxPort backend threw them (BUILD_SPEC §4.3, D42).
 */
export { BoxConflictError, BoxStaleWriteError };

/** The connector does not forward this route (its allowlist), as opposed to Box saying no. */
export class BoxRouteRefusedError extends Error {
  constructor(
    readonly route: string,
    readonly refusal: GatewayError,
  ) {
    super(`The Box connector does not forward ${route}: ${refusal.message}`);
    this.name = "BoxRouteRefusedError";
  }
}

// ---------------------------------------------------------------------------------------------
// Raw Box shapes (only the fields we read)
// ---------------------------------------------------------------------------------------------

interface RawUserRef {
  id?: string;
  name?: string;
  login?: string;
}
interface RawUser extends RawUserRef {
  space_amount?: number;
  space_used?: number;
  max_upload_size?: number;
}
interface RawItem {
  type?: string;
  id?: string;
  name?: string;
  etag?: string | null;
  sha1?: string | null;
  size?: number;
  file_version?: { id?: string; sha1?: string } | null;
  modified_at?: string | null;
  modified_by?: RawUserRef | null;
  parent?: { id?: string } | null;
  version_number?: string | null;
  trashed_at?: string | null;
}
interface RawCollection {
  total_count?: number;
  entries?: RawItem[];
}
interface RawError {
  type?: string;
  code?: string;
  message?: string;
  context_info?: { conflicts?: RawItem | RawItem[] };
}

// ---------------------------------------------------------------------------------------------
// The client
// ---------------------------------------------------------------------------------------------

/** One request to the connector: `path` under the connection's gateway base (e.g. "/2.0/users/me"). */
export type BoxCall = <T>(path: string, opts: CallOptions) => Promise<CallResult<T>>;

/** Every Box operation, bound to one way of reaching the connector. */
export type BoxClient = ReturnType<typeof boxClient>;

/** A Box client over `call`, within `limits` if given. Each client keeps its own account and folder-id caches. */
export function boxClient(call: BoxCall, limits?: BoxLimits) {
  const callBox: BoxCall = limits ? (path, opts) => call(path, withLimits(opts, limits)) : call;
  // Account and folders

  let meCache: Promise<BoxUser> | null = null;
  const folderIds = new Map<string, string>(); // "0/Agent/Inbox" → folder id

  /** Forget cached folder ids and the account, e.g. after a human renames or deletes folders. */
  function resetCache(): void {
    folderIds.clear();
    meCache = null;
  }

  /** The Box user the connector acts as. Cached for the process lifetime. An answer with no user id is an error. */
  function me(opts: { actor?: string } = {}): Promise<BoxUser> {
    meCache ??= callBox<RawUser>("/2.0/users/me", {
      query: { fields: "id,name,login,space_amount,space_used,max_upload_size" },
      actor: opts.actor ?? DEFAULT_ACTOR,
      label: "box whoami",
      summarize: (p) => {
        const u = p as RawUser;
        return `Box account ok (user ${u.id}, ${bytes(u.space_used ?? 0)} of ${bytes(u.space_amount ?? 0)} used)`;
      },
    })
      .then((r) => ({
        id: userId(r.data.id),
        name: String(r.data.name ?? ""),
        login: String(r.data.login ?? ""),
        spaceUsed: Number(r.data.space_used ?? 0),
        spaceAmount: Number(r.data.space_amount ?? 0),
        maxUploadSize: Number(r.data.max_upload_size ?? 0),
      }))
      .catch((err: unknown) => {
        meCache = null;
        throw err;
      });
    return meCache;
  }

  /** Every item in a folder (pages through Box's 1000-item pages, up to `maxItems`). */
  async function listFolder(
    folderId: string,
    opts: { maxItems?: number; actor?: string } = {},
  ): Promise<BoxItem[]> {
    const max = opts.maxItems ?? 5000;
    const items: BoxItem[] = [];
    while (items.length < max) {
      const r = await callBox<RawCollection>(`/2.0/folders/${boxId(folderId)}/items`, {
        query: { fields: ITEM_FIELDS, limit: PAGE, offset: items.length },
        actor: opts.actor ?? DEFAULT_ACTOR,
        label: `list folder ${folderId}`,
        summarize: (p) => {
          const c = p as RawCollection;
          return `Listed ${c.entries?.length ?? 0} of ${c.total_count ?? 0} item(s) in Box folder ${folderId}`;
        },
      });
      const entries = r.data.entries ?? [];
      items.push(...entries.map(toItem));
      if (entries.length === 0 || items.length >= (r.data.total_count ?? 0)) break;
    }
    return items.slice(0, max);
  }

  /**
   * Make sure a folder path exists under `root` (default: the account root "0") and return its id.
   * Each missing segment is created. A creation race (409 item_name_in_use) resolves to the existing folder.
   */
  async function ensureFolderPath(path: string, opts: { root?: string; actor?: string } = {}): Promise<string> {
    const actor = opts.actor ?? DEFAULT_ACTOR;
    let parent = boxId(opts.root ?? ROOT_FOLDER_ID);
    let key = parent;
    for (const name of path.split("/").map((s) => s.trim()).filter(Boolean)) {
      checkName(name);
      key = `${key}/${name}`;
      const cached = folderIds.get(key);
      if (cached) {
        parent = cached;
        continue;
      }
      const existing = await findItem(parent, name, "folder", actor);
      parent = existing?.id ?? (await createFolder(parent, name, actor)).id;
      folderIds.set(key, parent);
    }
    return parent;
  }

  async function createFolder(parentId: string, name: string, actor: string): Promise<BoxItem> {
    const r = await callBox<RawItem | RawError>("/2.0/folders", {
      method: "POST",
      json: { name, parent: { id: parentId } },
      query: { fields: ITEM_FIELDS },
      allowStatus: [409],
      retryOn: TRANSIENT, // never retry a 409: for Box it is a name conflict
      actor,
      label: `create folder ${name}`,
      summarize: (p, status) =>
        status === 409
          ? `Box folder "${name}" already exists in ${parentId}`
          : `Created Box folder "${name}" (${(p as RawItem).id}) in ${parentId}`,
    });
    if (r.status === 409) {
      const c = conflictOf(r.data as RawError);
      if (c?.type === "folder" && c.id) return toItem(c);
      throw new BoxConflictError(`"${name}" in Box folder ${parentId} is a ${c?.type ?? "non-folder item"}, not a folder`);
    }
    return toItem(r.data as RawItem);
  }

  async function findItem(
    folderId: string,
    name: string,
    type: "file" | "folder",
    actor: string,
  ): Promise<BoxItem | undefined> {
    const items = (await listFolder(folderId, { actor })).filter((i) => i.type === type);
    return items.find((i) => i.name === name) ?? items.find((i) => i.name.toLowerCase() === name.toLowerCase());
  }

  // Files

  /**
   * Write a text file. If the folder already has a file with this name, this uploads a NEW VERSION
   * of it rather than a second file, so Box keeps the history. That is found by a folder lookup first,
   * then by Box's 409 conflict if another writer raced us.
   */
  async function uploadText(
    folderId: string,
    name: string,
    content: string,
    opts: UploadOptions = {},
  ): Promise<UploadResult> {
    checkName(name);
    const actor = opts.actor ?? DEFAULT_ACTOR;
    const data = new TextEncoder().encode(content);
    const size = data.byteLength + MULTIPART_OVERHEAD_BYTES;
    if (size > UPLOAD_LIMIT_BYTES) {
      throw new BoxLimitError(`"${name}" is ${bytes(data.byteLength)}; Box uploads through the connector are capped at 50 MiB`);
    }
    const digest = createHash("sha1").update(data).digest("hex");
    const type = opts.contentType ?? contentTypeFor(name);

    const existing = await findItem(folderId, name, "file", actor);
    if (existing) return written(await putVersion(existing.id, name, data, digest, type, opts, actor), folderId, false, digest, actor);

    const r = await callBox<RawCollection | RawError>("/upload/files/content", {
      method: "POST",
      body: multipart({ name, parent: { id: folderId } }, data, name, type),
      headers: { "content-md5": digest }, // Box checks the SHA-1 and rejects a corrupted upload
      query: { fields: FILE_FIELDS },
      allowStatus: [409],
      retryOn: TRANSIENT,
      actor,
      label: `upload ${name}`,
      summarize: (_p, status) =>
        status === 409 ? `"${name}" already exists in Box folder ${folderId}; uploading a new version` : `Uploaded new Box file "${name}" (${bytes(data.byteLength)})`,
    });
    if (r.status === 409) {
      const c = conflictOf(r.data as RawError);
      if (c?.type !== "file" || !c.id) throw new BoxConflictError(`"${name}" in Box folder ${folderId} is not a file`);
      return written(await putVersion(c.id, name, data, digest, type, opts, actor), folderId, false, digest, actor);
    }
    return written(firstEntry(r.data as RawCollection), folderId, true, digest, actor);
  }

  async function putVersion(
    fileId: string,
    name: string,
    data: Uint8Array<ArrayBuffer>,
    digest: string,
    type: string,
    opts: UploadOptions,
    actor: string,
  ): Promise<RawItem> {
    const r = await callBox<RawCollection | RawError>(`/upload/files/${boxId(fileId)}/content`, {
      method: "POST",
      body: multipart({ name }, data, name, type),
      headers: { "content-md5": digest, ...(opts.ifMatch ? { "if-match": opts.ifMatch } : {}) },
      query: { fields: FILE_FIELDS },
      allowStatus: [412],
      retryOn: TRANSIENT,
      actor,
      label: `upload new version of ${name}`,
      summarize: (p, status) => {
        if (status === 412) return `Did not overwrite "${name}": it changed since etag ${opts.ifMatch}`;
        const v = (p as RawCollection).entries?.[0]?.version_number;
        return `Uploaded a new version of Box file "${name}"${v ? ` (v${v})` : ""} (${bytes(data.byteLength)})`;
      },
    });
    if (r.status === 412) throw new BoxStaleWriteError(fileId, opts.ifMatch ?? "", null);
    return firstEntry(r.data as RawCollection);
  }

  /** Record what the agent wrote, so changedSince() can tell the agent's versions from a human's. */
  function written(raw: RawItem, folderId: string, created: boolean, digest: string, actor: string): UploadResult {
    const file = toFile(raw);
    const sha1 = file.sha1 ?? digest;
    ledger().record({
      kind: "memory",
      actor,
      provider: PROVIDER,
      summary: `${created ? "Created" : "Saved a new version of"} "${file.name}" in Box folder ${folderId}${file.versionNumber ? ` (v${file.versionNumber})` : ""}`,
      data: { fileId: file.id, folderId, name: file.name, sha1, versionId: file.versionId, created },
    });
    return { file: { ...file, sha1 }, created };
  }

  /** A file's metadata (current version, sha1, who changed it last). */
  async function getFile(fileId: string, opts: { actor?: string } = {}): Promise<BoxFile> {
    const r = await callBox<RawItem>(`/2.0/files/${boxId(fileId)}`, {
      query: { fields: FILE_FIELDS },
      actor: opts.actor ?? DEFAULT_ACTOR,
      label: `file ${fileId} info`,
      summarize: (p) => `Box file ${fileId} "${(p as RawItem).name ?? ""}" info`,
    });
    return toFile(r.data);
  }

  /** Download a file as text, exactly as stored (JSON is not parsed). */
  async function downloadText(fileId: string, opts: { actor?: string } = {}): Promise<string> {
    const path = `/2.0/files/${boxId(fileId)}/content`;
    const get = () =>
      callBox<Response>(path, { raw: true, actor: opts.actor ?? DEFAULT_ACTOR, label: `download Box file ${fileId}` });
    let res = (await get()).data;
    if (res.status === 202) {
      // Box answers 202 + Retry-After while a just-uploaded file is still being processed.
      await res.body?.cancel();
      const wait = Number(res.headers.get("retry-after") ?? 1);
      await sleep(Math.min(Number.isFinite(wait) && wait > 0 ? wait : 1, 10) * 1000);
      res = (await get()).data;
    }
    if (!res.ok) {
      const text = await res.text();
      throw new GatewayError(`box GET ${path} → ${res.status}: ${text.slice(0, 200)}`, res.status, PROVIDER, text.slice(0, 2000));
    }
    const len = Number(res.headers.get("content-length") ?? 0);
    if (len > DOWNLOAD_LIMIT_BYTES) {
      await res.body?.cancel();
      throw new BoxLimitError(`Box file ${fileId} is ${bytes(len)}; the connector caps a response at 64 MiB (use Range)`);
    }
    return limits ? textWithin(res, limits.bodyTimeoutMs, `Box file ${fileId}`) : res.text();
  }

  /** The current version plus every previous one Box still keeps, newest first. */
  async function listVersions(fileId: string, opts: { actor?: string } = {}): Promise<VersionHistory> {
    const actor = opts.actor ?? DEFAULT_ACTOR;
    const file = await getFile(fileId, { actor });
    const current: BoxVersion = {
      id: file.versionId ?? "",
      sha1: file.sha1,
      size: file.size,
      modifiedAt: file.modifiedAt,
      modifiedBy: file.modifiedBy,
      current: true,
    };
    try {
      const r = await callBox<RawCollection>(`/2.0/files/${boxId(fileId)}/versions`, {
        query: { fields: "id,sha1,size,modified_at,modified_by,trashed_at", limit: PAGE },
        actor,
        label: `versions of Box file ${fileId}`,
        summarize: (p) => `Box file ${fileId} has ${(p as RawCollection).total_count ?? 0} previous version(s)`,
      });
      const previous = (r.data.entries ?? [])
        .map((v): BoxVersion => ({
          id: String(v.id ?? ""),
          sha1: v.sha1 ?? null,
          size: typeof v.size === "number" ? v.size : null,
          modifiedAt: v.modified_at ?? null,
          modifiedBy: userRef(v.modified_by),
          current: false,
        }))
        .sort((a, b) => time(b.modifiedAt) - time(a.modifiedAt));
      return { versions: [current, ...previous], historyAvailable: true };
    } catch (err) {
      // Box itself (not the connector) refuses version history on plans without it.
      if (err instanceof GatewayError && err.status === 403 && !isRouteRefused(err)) {
        return { versions: [current], historyAvailable: false };
      }
      throw err;
    }
  }

  /** Move a file into another folder (the human-facing "approve" gesture, done by the agent). */
  async function moveFile(fileId: string, folderId: string, opts: { actor?: string } = {}): Promise<BoxFile> {
    try {
      const r = await callBox<RawItem | RawError>(`/2.0/files/${boxId(fileId)}`, {
        method: "PUT",
        json: { parent: { id: boxId(folderId) } },
        query: { fields: FILE_FIELDS },
        allowStatus: [409],
        retryOn: TRANSIENT,
        actor: opts.actor ?? DEFAULT_ACTOR,
        label: `move Box file ${fileId}`,
        summarize: (p, status) =>
          status === 409
            ? `Could not move Box file ${fileId}: folder ${folderId} has a file with the same name`
            : `Moved Box file "${(p as RawItem).name ?? fileId}" to folder ${folderId}`,
      });
      if (r.status === 409) throw new BoxConflictError(`Box folder ${folderId} already has a file with that name`);
      return toFile(r.data as RawItem);
    } catch (err) {
      if (isRouteRefused(err)) throw new BoxRouteRefusedError("PUT /2.0/files/{id}", err as GatewayError);
      throw err;
    }
  }

  /**
   * Try to delete a file and report the status. The connector is expected to refuse (the proof "box_delete_refused"),
   * so no status throws, and a DELETE is never retried.
   */
  async function tryDeleteFile(fileId: string, opts: { actor?: string } = {}): Promise<{ status: number }> {
    const r = await callBox<unknown>(`/2.0/files/${boxId(fileId)}`, {
      method: "DELETE",
      allowStatus: [400, 401, 403, 404, 405, 409, 412, 429, 500, 502, 503],
      retries: 0,
      retryNetwork: false,
      actor: opts.actor ?? DEFAULT_ACTOR,
      label: `try to delete Box file ${fileId}`,
      summarize: (_p, status) => (status >= 200 && status < 300 ? `Box DELETED file ${fileId} (${status})` : `Box refused to delete file ${fileId} (${status})`),
    });
    return { status: r.status };
  }

  /**
   * Files in a folder modified after `sinceIso`, each marked as changed by a human or by the agent.
   * "human": modified_by is a different Box user, or the content matches no version the agent
   * recorded writing (the same account editing from the phone, or a file the agent never wrote).
   * "agent": modified_by is the agent's user AND the content is a version the agent wrote.
   */
  async function changedSince(
    folderId: string,
    sinceIso: string,
    opts: { agentUserId?: string; actor?: string } = {},
  ): Promise<BoxChange[]> {
    const since = Date.parse(sinceIso);
    if (Number.isNaN(since)) throw new Error(`changedSince: "${sinceIso}" is not an ISO timestamp`);
    const items = await listFolder(folderId, { actor: opts.actor });
    const agentId = opts.agentUserId ?? (await me({ actor: opts.actor })).id;
    const writes = agentWrites();
    return items
      .filter((i) => i.type === "file" && time(i.modifiedAt) > since)
      .sort((a, b) => time(a.modifiedAt) - time(b.modifiedAt))
      .map((file): BoxChange => {
        if (file.modifiedBy && file.modifiedBy.id !== agentId) {
          return { file, by: "human", reason: `modified by ${file.modifiedBy.name || file.modifiedBy.id}, not the agent's Box user` };
        }
        const known = writes.get(file.id);
        if (known && file.sha1 && known.has(file.sha1)) {
          return { file, by: "agent", reason: "content matches a version the agent wrote" };
        }
        return {
          file,
          by: "human",
          reason: known ? "content differs from every version the agent wrote" : "the agent never wrote this file",
        };
      });
  }

  /** fileId → SHA-1s of every version the agent uploaded, from the ledger (survives restarts). */
  function agentWrites(): Map<string, Set<string>> {
    const out = new Map<string, Set<string>>();
    for (const row of ledger().recent(10_000, "memory")) {
      if (row.provider !== PROVIDER) continue;
      const d = row.data as { fileId?: unknown; sha1?: unknown } | null;
      if (typeof d?.fileId !== "string" || typeof d.sha1 !== "string") continue;
      const set = out.get(d.fileId) ?? new Set<string>();
      set.add(d.sha1);
      out.set(d.fileId, set);
    }
    return out;
  }

  // Markdown and JSON files

  /** Write Markdown to a folder path (created if missing). Rewrites become new versions. */
  async function writeMarkdown(
    folderPath: string,
    name: string,
    doc: MarkdownDoc | string,
    opts: Omit<UploadOptions, "contentType"> = {},
  ): Promise<UploadResult> {
    const file = name.endsWith(".md") ? name : `${name}.md`;
    const text = typeof doc === "string" ? doc : toMarkdown(doc);
    return writeAt(folderPath, file, text, { ...opts, contentType: "text/markdown; charset=utf-8" });
  }

  async function readMarkdown(fileId: string, opts: { actor?: string } = {}): Promise<ParsedMarkdown> {
    return parseMarkdown(await downloadText(fileId, opts));
  }

  /** Write pretty-printed JSON to a folder path (created if missing). Rewrites become new versions. */
  async function writeJson(
    folderPath: string,
    name: string,
    value: unknown,
    opts: Omit<UploadOptions, "contentType"> = {},
  ): Promise<UploadResult> {
    const file = name.endsWith(".json") ? name : `${name}.json`;
    return writeAt(folderPath, file, `${JSON.stringify(value, null, 2)}\n`, { ...opts, contentType: "application/json" });
  }

  async function readJson<T = unknown>(fileId: string, opts: { actor?: string } = {}): Promise<T> {
    const text = await downloadText(fileId, opts);
    try {
      return JSON.parse(text) as T;
    } catch (err) {
      throw new Error(`Box file ${fileId} is not valid JSON: ${(err as Error).message}`);
    }
  }

  async function writeAt(folderPath: string, name: string, text: string, opts: UploadOptions): Promise<UploadResult> {
    const folderId = await ensureFolderPath(folderPath, { actor: opts.actor });
    try {
      return await uploadText(folderId, name, text, opts);
    } catch (err) {
      // A cached folder id goes stale if a human deletes or moves the folder. Re-resolve once.
      if (!(err instanceof GatewayError && err.status === 404)) throw err;
      resetCache();
      return uploadText(await ensureFolderPath(folderPath, { actor: opts.actor }), name, text, opts);
    }
  }

  return { me, listFolder, ensureFolderPath, uploadText, getFile, downloadText, listVersions, moveFile, tryDeleteFile, changedSince, writeMarkdown, readMarkdown, writeJson, readJson, resetCache };
}

/** Box through the connection this Sprite discovers (GET /v1/gateway/list), or GATEWAY_BOX_BASE. */
const discovered = boxClient((path, opts) => call(PROVIDER, path, opts));

/**
 * Box through one known connection, called directly at <GATEWAY_ROOT>/box/<connection_id>/…, never through discovery:
 * a Sprite outside the grant's prefix does not even see the connector in /v1/gateway/list (MEASURED), and the glass is
 * told its connection id in incident.json.
 */
export function boxConnection(connectionId: string, limits?: BoxLimits): BoxClient {
  if (!/^[A-Za-z0-9_-]{8,40}$/.test(connectionId)) throw new Error(`Not a connection id: "${connectionId}"`);
  const base = `${GATEWAY_ROOT}/box/${connectionId}`;
  return boxClient((path, opts) => callUrl(PROVIDER, `${base}${path}`, opts), limits);
}

export const { me, listFolder, ensureFolderPath, uploadText, getFile, downloadText, listVersions, moveFile, changedSince, writeMarkdown, readMarkdown, writeJson, readJson } = discovered;

/** Forget the discovered client's cached folder ids and account, e.g. after a human renames or deletes folders. */
export function resetBoxCache(): void {
  discovered.resetCache();
}

// ---------------------------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------------------------

/** Render Markdown with optional front matter (`key: value` lines) and a "# title" heading. */
export function toMarkdown(doc: MarkdownDoc): string {
  const fields = Object.entries(doc.fields ?? {});
  for (const [k] of fields) if (!/^[A-Za-z0-9_-]+$/.test(k)) throw new Error(`Front-matter key "${k}" must be [A-Za-z0-9_-]`);
  const head = fields.length
    ? `---\n${fields.map(([k, v]) => `${k}: ${String(v).replace(/\r?\n/g, " ")}`).join("\n")}\n---\n\n`
    : "";
  const title = doc.title ? `# ${doc.title}\n\n` : "";
  return `${head}${title}${doc.body.trimEnd()}\n`;
}

/** Parse what toMarkdown() writes, tolerating edits from a phone (CRLF, BOM, extra spaces). */
export function parseMarkdown(markdown: string): ParsedMarkdown {
  const text = markdown.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const fields: Record<string, string> = {};
  let body = text;
  const fm = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text);
  if (fm) {
    for (const line of (fm[1] ?? "").split("\n")) {
      const i = line.indexOf(":");
      if (i > 0) fields[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
    body = text.slice(fm[0].length);
  }
  const heading = /^#[ \t]+(.+)$/m.exec(body);
  return { fields, title: heading?.[1]?.trim() ?? null, body: body.replace(/^\n+/, "") };
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

/** A read gets the read timeout and retries, a write the write timeout; what the call itself sets wins. */
function withLimits(opts: CallOptions, limits: BoxLimits): CallOptions {
  if ((opts.method ?? "GET") === "GET") return { timeoutMs: limits.readTimeoutMs, retries: limits.readRetries, ...opts };
  return { timeoutMs: limits.writeTimeoutMs, ...opts };
}

/** users/me's id, which must be a Box user id: with none, nothing could ever be told apart from the agent's own writes. */
function userId(id: unknown): string {
  if (typeof id !== "string" || !BOX_USER_ID.test(id)) throw new Error("Box users/me answered without a usable user id");
  return id;
}

/** A response body as text, read within `ms`. Past it the body is cancelled and the read throws (a stalled body never ends). */
async function textWithin(res: Response, ms: number, what: string): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    reader.cancel().catch(() => {});
  }, ms);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (late) throw new GatewayError(`${what}: the download did not finish within ${ms / 1000} s`, 0, PROVIDER);
      if (done) break;
      size += value.byteLength;
      if (size > DOWNLOAD_LIMIT_BYTES) {
        await reader.cancel();
        throw new BoxLimitError(`${what} is over 64 MiB; the connector caps a response there (use Range)`);
      }
      chunks.push(value);
    }
  } finally {
    clearTimeout(timer);
  }
  return new TextDecoder().decode(Buffer.concat(chunks)); // as Response.text() decodes: UTF-8, a leading BOM dropped
}

function toItem(raw: RawItem): BoxItem {
  const type = raw.type === "folder" || raw.type === "web_link" ? raw.type : "file";
  return {
    type,
    id: String(raw.id ?? ""),
    name: String(raw.name ?? ""),
    etag: raw.etag ?? null,
    sha1: raw.sha1 ?? raw.file_version?.sha1 ?? null,
    size: typeof raw.size === "number" ? raw.size : null,
    versionId: raw.file_version?.id ?? null,
    versionNumber: raw.version_number ?? null,
    modifiedAt: raw.modified_at ?? null,
    modifiedBy: userRef(raw.modified_by),
  };
}

function toFile(raw: RawItem): BoxFile {
  return { ...toItem(raw), type: "file", parentId: raw.parent?.id ?? null };
}

function userRef(raw: RawUserRef | null | undefined): BoxUserRef | null {
  return raw?.id ? { id: String(raw.id), name: String(raw.name ?? "") } : null;
}

function firstEntry(c: RawCollection): RawItem {
  const e = c.entries?.[0];
  if (!e) throw new Error("Box upload returned no file entry");
  return e;
}

/** Box reports a folder-create conflict as an array and an upload conflict as an object. */
function conflictOf(e: RawError): RawItem | undefined {
  const c = e.context_info?.conflicts;
  return Array.isArray(c) ? c[0] : c;
}

function multipart(attributes: object, data: Uint8Array<ArrayBuffer>, name: string, type: string): FormData {
  const form = new FormData();
  form.append("attributes", JSON.stringify(attributes)); // Box requires this part BEFORE the file
  form.append("file", new Blob([data], { type }), name);
  return form;
}

function contentTypeFor(name: string): string {
  if (name.endsWith(".md")) return "text/markdown; charset=utf-8";
  if (name.endsWith(".json")) return "application/json";
  if (name.endsWith(".csv")) return "text/csv; charset=utf-8";
  if (name.endsWith(".html")) return "text/html; charset=utf-8";
  return "text/plain; charset=utf-8";
}

function checkName(name: string): void {
  if (!name || name.length > 255 || name !== name.trim() || /[/\\]/.test(name) || name === "." || name === "..") {
    throw new Error(`Not a valid Box item name: "${name}"`);
  }
}

function boxId(id: string): string {
  if (!/^\d+$/.test(id)) throw new Error(`Not a Box id: "${id}"`);
  return id;
}

const time = (iso: string | null): number => (iso ? Date.parse(iso) : Number.NaN) || 0;

function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KiB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MiB`;
  return `${(n / 1024 ** 3).toFixed(1)} GiB`;
}

function isRouteRefused(err: unknown): boolean {
  return (
    err instanceof GatewayError &&
    err.status === 403 &&
    /not supported by the \w+ connector|endpoint not allowed/i.test(err.message)
  );
}
