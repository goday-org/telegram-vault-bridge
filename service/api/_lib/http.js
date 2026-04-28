import { Buffer } from "node:buffer";
import { timingSafeEqual } from "node:crypto";

export function sendJson(res, status, payload) {
  res.status(status).json(payload);
}

export function methodNotAllowed(res, methods) {
  res.setHeader("allow", methods.join(", "));
  sendJson(res, 405, { ok: false, error: "method_not_allowed" });
}

export function getHeader(req, name) {
  const value = req.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

export function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const aBuf = Buffer.from(a);
  const bBuf = Buffer.from(b);
  if (aBuf.length !== bBuf.length) return false;
  return timingSafeEqual(aBuf, bBuf);
}

export function requireSyncToken(req, res) {
  const expected = process.env.SYNC_TOKEN;
  if (!expected) {
    sendJson(res, 500, { ok: false, error: "missing_sync_token" });
    return false;
  }

  const auth = getHeader(req, "authorization") || "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length) : "";
  const headerToken = getHeader(req, "x-sync-token") || "";

  if (!safeEqual(bearer, expected) && !safeEqual(headerToken, expected)) {
    sendJson(res, 401, { ok: false, error: "invalid_sync_token" });
    return false;
  }

  return true;
}

export function getBody(req) {
  if (!req.body) return {};
  if (typeof req.body === "string") return JSON.parse(req.body);
  return req.body;
}
