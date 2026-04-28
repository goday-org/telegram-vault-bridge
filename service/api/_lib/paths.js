const MAX_PATH_LENGTH = 1024;
const MAX_DEPTH = 32;

export function normalizePath(path) {
  if (typeof path !== "string" || !path.trim()) {
    throw new Error("path_required");
  }

  if (path.length > MAX_PATH_LENGTH) {
    throw new Error("invalid_path");
  }

  if (/^[a-zA-Z]:[\\/]/.test(path)) {
    throw new Error("invalid_path");
  }

  const normalized = path.replaceAll("\\", "/").replace(/^\/+/, "");
  const parts = normalized.split("/").filter(Boolean);

  if (parts.length === 0 || parts.length > MAX_DEPTH) {
    throw new Error("invalid_path");
  }

  if (parts.some((part) => part === "." || part === ".." || part.includes("\0") || part.length > 255)) {
    throw new Error("invalid_path");
  }

  return parts.join("/");
}

export function normalizePrefix(prefix) {
  if (!prefix) return "";
  return normalizePath(prefix).replace(/\/+$/, "");
}

export function joinVaultPath(prefix, filePath) {
  const safeFilePath = normalizePath(filePath);
  const safePrefix = normalizePrefix(prefix);
  return safePrefix ? `${safePrefix}/${safeFilePath}` : safeFilePath;
}

export function toRelativeVaultPath(prefix, fullPath) {
  const safePrefix = normalizePrefix(prefix);
  if (!safePrefix) return fullPath;
  return fullPath.startsWith(`${safePrefix}/`) ? fullPath.slice(safePrefix.length + 1) : fullPath;
}

export function encodeRepoPath(path) {
  return path.split("/").map(encodeURIComponent).join("/");
}
