import { sendJson, methodNotAllowed, requireSyncToken } from "../_lib/http.js";
import { listVaultFiles } from "../_lib/github.js";

export default async function handler(req, res) {
  if (req.method !== "GET") {
    methodNotAllowed(res, ["GET"]);
    return;
  }

  if (!requireSyncToken(req, res)) return;

  try {
    const files = await listVaultFiles();
    sendJson(res, 200, { ok: true, files });
  } catch (error) {
    console.error(error);
    sendJson(res, 500, { ok: false, error: "list_failed" });
  }
}
