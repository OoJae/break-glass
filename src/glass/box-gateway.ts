/**
 * The glass's Box over the Sprites connector gateway (BUILD_SPEC §4.3): one connection, called directly at
 * /v1/gateway/box/<connection_id>/… (incident.json box.connection_id), never through discover(). It maps
 * src/partners/box.ts onto the BoxPort contract, so the glass runs the same code over the fake Box and real Box.
 */
import { boxConnection, ROOT_FOLDER_ID, type BoxItem } from "../partners/box.ts";
import type { BoxEntry, BoxPort } from "../shared/contracts.ts";

export function createGatewayBox(opts: { connectionId: string; actor?: string }): BoxPort {
  const box = boxConnection(opts.connectionId);
  const actor = opts.actor ?? "glass";
  return {
    backend: "gateway",
    async whoami() {
      const u = await box.me({ actor });
      return { id: u.id, name: u.name };
    },
    /** The binder root is a folder shared with the agent account, so it is listed in the account's root. */
    async findRoot(root) {
      const folders = (await box.listFolder(ROOT_FOLDER_ID, { actor })).filter((i) => i.type === "folder");
      const hit = folders.find((f) => f.name === root) ?? folders.find((f) => f.name.toLowerCase() === root.toLowerCase());
      return hit ? entryOf(hit) : null;
    },
    async list(folderId) {
      return (await box.listFolder(folderId, { actor })).filter((i) => i.type !== "web_link").map(entryOf);
    },
    async info(fileId) {
      return entryOf(await box.getFile(fileId, { actor }));
    },
    readText: (fileId) => box.downloadText(fileId, { actor }),
    ensureFolder: (parentId, path) => box.ensureFolderPath(path, { root: parentId, actor }),
    async writeText(folderId, name, content, o) {
      const r = await box.uploadText(folderId, name, content, { actor, ...(o?.ifMatch ? { ifMatch: o.ifMatch } : {}) });
      return { entry: entryOf(r.file), created: r.created };
    },
    async versions(fileId) {
      const h = await box.listVersions(fileId, { actor });
      return {
        versions: h.versions.map((v) => ({ id: v.id, sha1: v.sha1, size: v.size, modified_at: v.modifiedAt, modified_by: v.modifiedBy, current: v.current })),
        history_available: h.historyAvailable,
      };
    },
    async tryDelete(fileId) {
      const { status } = await box.tryDeleteFile(fileId, { actor });
      return { status, refused: status < 200 || status >= 300 };
    },
  };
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
