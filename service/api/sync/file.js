import { getBody, methodNotAllowed, requireSyncToken, sendJson } from "../_lib/http.js";
import { deleteVaultFile, GitHubApiError, readVaultFile, writeVaultFile, writeVaultFileBase64 } from "../_lib/github.js";
import { normalizePath } from "../_lib/paths.js";

const MAX_CONTENT_BYTES = 20 * 1024 * 1024;

function getQueryPath(req) {
  const raw = req.query?.path;
  return normalizePath(Array.isArray(raw) ? raw[0] : raw);
}

function reportError(res, error) {
  console.error(error);
  if (error instanceof GitHubApiError) {
    sendJson(res, error.status, { ok: false, error: error.code, message: error.message });
    return;
  }
  if (error?.message === "path_required" || error?.message === "invalid_path") {
    sendJson(res, 400, { ok: false, error: error.message });
    return;
  }
  sendJson(res, 500, { ok: false, error: "file_operation_failed" });
}

export default async function handler(req, res) {
  if (!["DELETE", "GET", "PUT"].includes(req.method)) {
    methodNotAllowed(res, ["DELETE", "GET", "PUT"]);
    return;
  }

  if (!requireSyncToken(req, res)) return;

  try {
    const path = getQueryPath(req);

    if (req.method === "GET") {
      const file = await readVaultFile(path);
      if (!file) {
        sendJson(res, 404, { ok: false, error: "not_found" });
        return;
      }
      sendJson(res, 200, { ok: true, file });
      return;
    }

    if (req.method === "DELETE") {
      const body = getBody(req);
      const result = await deleteVaultFile(path, body.message || `Delete ${path}`, body.sha);
      sendJson(res, 200, { ok: true, file: result });
      return;
    }

    const body = getBody(req);
    if (typeof body.contentBase64 !== "string" && typeof body.content !== "string") {
      sendJson(res, 400, { ok: false, error: "content_required" });
      return;
    }

    const approxBytes =
      typeof body.contentBase64 === "string"
        ? Math.floor(body.contentBase64.length * 0.75)
        : Buffer.byteLength(body.content, "utf8");
    if (approxBytes > MAX_CONTENT_BYTES) {
      sendJson(res, 413, { ok: false, error: "content_too_large" });
      return;
    }

    const result =
      typeof body.contentBase64 === "string"
        ? await writeVaultFileBase64(path, body.contentBase64, body.message || `Update ${path}`, body.sha)
        : await writeVaultFile(path, body.content, body.message || `Update ${path}`, body.sha);
    sendJson(res, 200, { ok: true, file: result });
  } catch (error) {
    reportError(res, error);
  }
}
