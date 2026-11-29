/**
 * The glass's Box over the Sprites connector gateway (BUILD_SPEC §4.3): one connection, called directly at
 * /v1/gateway/box/<connection_id>/… (incident.json box.connection_id), never through discover(). It maps
 * src/partners/box.ts onto the BoxPort contract, so the glass runs the same code over the fake Box and real Box.
 * A 404 from Box surfaces as the shared BoxNotFoundError, as it does from the fake Box (D42).
 *
 * Every call is bounded (GLASS_BOX_LIMITS): a stalled Box fails the mount as box_unreachable inside its budget, or
 * fails one write, instead of holding the glass. Each BoxPort call also has an overall deadline, because core's
 * JSON body read has no timer of its own once the headers are in.
 */
import { GatewayError } from "../core/gateway.ts";
import { boxConnection, ROOT_FOLDER_ID, type BoxItem, type BoxLimits } from "../partners/box.ts";
import { BoxNotFoundError, type BoxEntry, type BoxPort } from "../shared/contracts.ts";

export interface GatewayBoxLimits {
  /** Per request (src/partners/box.ts). */
  call: BoxLimits;
  /** Overall bound on one BoxPort read (whoami, findRoot, list, info, readText, versions), retries included. */
  readDeadlineMs: number;
  /** Overall bound on one BoxPort write (ensureFolder, writeText). */
  writeDeadlineMs: number;
}

/**
 * The glass's bounds. The mount is budgeted at 15 s p50 and alerts at 30 s (BUILD_SPEC §6): a read gets 2 tries of
 * 5 s to the headers and 10 s for a body, and gives up by 20 s in all. Writes carry a few KiB, so 20 s per try is wide.
 */
export const GLASS_BOX_LIMITS: GatewayBoxLimits = {
  call: { readTimeoutMs: 5_000, readRetries: 1, writeTimeoutMs: 20_000, bodyTimeoutMs: 10_000 },
  readDeadlineMs: 20_000,
  writeDeadlineMs: 45_000,
};

/**
 * Statuses that mean the connector or Box said no to a DELETE (a policy refusal). Anything else that is not 2xx (404,
 * 408, 429, 5xx) means the delete could not be tried, so it throws and the proof reports "untried", never "refused".
 * S0.9 records the connector's real refusal status on the first Box day.
 */
export const DELETE_REFUSAL_STATUSES: readonly number[] = [401, 403, 405];

export function createGatewayBox(opts: { connectionId: string; actor?: string; limits?: GatewayBoxLimits }): BoxPort {
  const limits = opts.limits ?? GLASS_BOX_LIMITS;
  const box = boxConnection(opts.connectionId, limits.call);
  const actor = opts.actor ?? "glass";
  const read = <T>(what: string, f: () => Promise<T>) => bounded(what, limits.readDeadlineMs, f);
  const write = <T>(what: string, f: () => Promise<T>) => bounded(what, limits.writeDeadlineMs, f);
  return {
    backend: "gateway",
    whoami: () =>
      read("Box users/me", async () => {
        const u = await box.me({ actor });
        return { id: u.id, name: u.name };
      }),
    /** The binder root is a folder shared with the agent account, so it is listed in the account's root. */
    findRoot: (root) =>
      read("the Box account's root folder", async () => {
        const folders = (await box.listFolder(ROOT_FOLDER_ID, { actor })).filter((i) => i.type === "folder");
        const hit = folders.find((f) => f.name === root) ?? folders.find((f) => f.name.toLowerCase() === root.toLowerCase());
        return hit ? entryOf(hit) : null;
      }),
    list: (folderId) => read(`Box folder ${folderId}`, async () => (await box.listFolder(folderId, { actor })).filter((i) => i.type !== "web_link").map(entryOf)),
    info: (fileId) => read(`Box file ${fileId}`, async () => entryOf(await box.getFile(fileId, { actor }))),
    readText: (fileId) => read(`Box file ${fileId}`, () => box.downloadText(fileId, { actor })),
    ensureFolder: (parentId, path) => write(`Box folder ${parentId}`, () => box.ensureFolderPath(path, { root: parentId, actor })),
    writeText: (folderId, name, content, o) =>
      write(`Box folder ${folderId}`, async () => {
        const r = await box.uploadText(folderId, name, content, { actor, ...(o?.ifMatch ? { ifMatch: o.ifMatch } : {}) });
        return { entry: entryOf(r.file), created: r.created };
      }),
    versions: (fileId) =>
      read(`Box file ${fileId}`, async () => {
        const h = await box.listVersions(fileId, { actor });
        return {
          versions: h.versions.map((v) => ({ id: v.id, sha1: v.sha1, size: v.size, modified_at: v.modifiedAt, modified_by: v.modifiedBy, current: v.current })),
          history_available: h.historyAvailable,
        };
      }),
    async tryDelete(fileId) {
      const { status } = await box.tryDeleteFile(fileId, { actor });
      if (status >= 200 && status < 300) return { status, refused: false };
      if (DELETE_REFUSAL_STATUSES.includes(status)) return { status, refused: true };
      throw new Error(`the DELETE of Box file ${fileId} could not be tried (${status}), so it proves nothing`);
    },
  };
}

/**
 * Run a Box call within `ms`; past it the call is abandoned and a GatewayError (status 0) is thrown. A 404 becomes
 * BoxNotFoundError.
 */
async function bounded<T>(what: string, ms: number, f: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new GatewayError(`${what}: no answer from Box within ${ms / 1000} s`, 0, "box")), ms);
  });
  try {
    return await Promise.race([f(), late]);
  } catch (err) {
    if (err instanceof GatewayError && err.status === 404) throw new BoxNotFoundError(what);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function entryOf(item: BoxItem): BoxEntry {
  const n = item.versionNumber === null ? Number.NaN : Number(item.versionNumber);
  return {
    type: item.type === "folder" ? "folder" : "file",
    id: item.id,
    name: item.name,
    etag: item.etag,
    sha1: item.sha1,
    size: item.size,
    version_number: Number.isInteger(n) ? n : null,
    modified_at: item.modifiedAt,
    modified_by: item.modifiedBy,
  };
}
