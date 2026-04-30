import { getBody, methodNotAllowed, requireSyncToken, sendJson } from "../_lib/http.js";
import { deleteVaultFile, GitHubApiError, readVaultFile, writeVaultFile, writeVaultFileBase64 } from "../_lib/github.js";
import { normalizePath } from "../_lib/paths.js";

const MAX_CONTENT_BYTES = 20 * 1024 * 1024;
const MAX_CHUNK_BYTES = 2 * 1024 * 1024;
const MAX_CHUNKS = 128;
const UPLOAD_ID_PATTERN = /^[a-zA-Z0-9_-]{8,96}$/;

function approxBase64Bytes(value) {
  return Math.floor(String(value || "").length * 0.75);
}

function getChunkPath(uploadId, chunkIndex) {
  return `.telegram-vault-bridge/uploads/${uploadId}/${String(chunkIndex).padStart(6, "0")}.chunk`;
}

function validateChunkUpload(body) {
  if (!UPLOAD_ID_PATTERN.test(body.uploadId || "")) {
    throw new Error("invalid_upload_id");
  }

  const totalChunks = Number(body.totalChunks);
  if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_CHUNKS) {
    throw new Error("invalid_total_chunks");
  }

  if (!body.finalize) {
    const chunkIndex = Number(body.chunkIndex);
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= totalChunks) {
      throw new Error("invalid_chunk_index");
    }
    if (typeof body.chunkBase64 !== "string") {
      throw new Error("chunk_required");
    }
    if (approxBase64Bytes(body.chunkBase64) > MAX_CHUNK_BYTES) {
      throw new Error("chunk_too_large");
    }
  }
}

async function cleanupChunks(uploadId, totalChunks) {
  await Promise.allSettled(
    Array.from({ length: totalChunks }, (_value, index) =>
      deleteVaultFile(getChunkPath(uploadId, index), `Delete upload chunk ${uploadId}/${index}`)
    )
  );
}

async function handleChunkUpload(path, body) {
  validateChunkUpload(body);

  const totalChunks = Number(body.totalChunks);
  if (!body.finalize) {
    const chunkIndex = Number(body.chunkIndex);
    const result = await writeVaultFileBase64(
      getChunkPath(body.uploadId, chunkIndex),
      body.chunkBase64,
      `Upload chunk ${chunkIndex + 1}/${totalChunks} for ${path}`
    );
    return { chunk: chunkIndex, totalChunks, sha: result.sha };
  }

  const chunks = [];
  let totalBytes = 0;
  try {
    for (let index = 0; index < totalChunks; index += 1) {
      const chunk = await readVaultFile(getChunkPath(body.uploadId, index));
      if (!chunk?.contentBase64) {
        throw new Error("missing_upload_chunk");
      }
      const bytes = Buffer.from(chunk.contentBase64, "base64");
      chunks.push(bytes);
      totalBytes += bytes.length;
    }

    if (totalBytes > MAX_CONTENT_BYTES) {
      throw new Error("content_too_large");
    }

    const contentBase64 = Buffer.concat(chunks, totalBytes).toString("base64");
    return await writeVaultFileBase64(path, contentBase64, body.message || `Update ${path}`, body.sha);
  } finally {
    await cleanupChunks(body.uploadId, totalChunks);
  }
}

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
  if (
    [
      "path_required",
      "invalid_path",
      "invalid_upload_id",
      "invalid_total_chunks",
      "invalid_chunk_index",
      "chunk_required",
      "missing_upload_chunk"
    ].includes(error?.message)
  ) {
    sendJson(res, 400, { ok: false, error: error.message });
    return;
  }
  if (error?.message === "content_too_large" || error?.message === "chunk_too_large") {
    sendJson(res, 413, { ok: false, error: error.message });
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
    if (typeof body.uploadId === "string") {
      const result = await handleChunkUpload(path, body);
      sendJson(res, 200, { ok: true, file: result });
      return;
    }

    if (typeof body.contentBase64 !== "string" && typeof body.content !== "string") {
      sendJson(res, 400, { ok: false, error: "content_required" });
      return;
    }

    const approxBytes =
      typeof body.contentBase64 === "string"
        ? approxBase64Bytes(body.contentBase64)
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
