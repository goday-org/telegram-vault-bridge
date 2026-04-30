import { encodeRepoPath, joinVaultPath, normalizePrefix, toRelativeVaultPath } from "./paths.js";

const GITHUB_API = "https://api.github.com";
const WRITE_RETRIES = 3;
const INTERNAL_PREFIX = ".telegram-vault-bridge/";

export class GitHubApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "GitHubApiError";
    this.status = status;
    this.code = code;
  }
}

function getConfig() {
  const token = process.env.GITHUB_TOKEN;
  const owner = process.env.GITHUB_OWNER;
  const repo = process.env.GITHUB_REPO;
  const branch = process.env.GITHUB_BRANCH || "main";
  const vaultPath = normalizePrefix(process.env.GITHUB_VAULT_PATH || "");

  if (!token || !owner || !repo) {
    throw new GitHubApiError(500, "missing_github_config", "missing_github_config");
  }

  return { token, owner, repo, branch, vaultPath };
}

async function githubRequest(path, options = {}) {
  const config = getConfig();
  const response = await fetch(`${GITHUB_API}${path}`, {
    ...options,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${config.token}`,
      "content-type": "application/json",
      "x-github-api-version": "2022-11-28",
      ...(options.headers || {})
    }
  });

  if (response.status === 404) return null;

  const text = await response.text();
  const payload = text ? JSON.parse(text) : {};

  if (!response.ok) {
    const message = payload.message || response.statusText;
    let code = "github_api_error";
    if (response.status === 401 || response.status === 403) code = "github_auth_failed";
    else if (response.status === 409) code = "github_conflict";
    else if (response.status === 422) code = "github_validation_failed";
    throw new GitHubApiError(response.status, code, message);
  }

  return payload;
}

async function downloadRawFile(downloadUrl) {
  const config = getConfig();
  const response = await fetch(downloadUrl, {
    headers: {
      authorization: `Bearer ${config.token}`
    }
  });

  if (!response.ok) {
    throw new GitHubApiError(response.status, "github_download_failed", response.statusText);
  }

  const arrayBuffer = await response.arrayBuffer();
  return Buffer.from(arrayBuffer).toString("base64");
}

function isTextPath(path) {
  return /\.(md|markdown|txt|json|yaml|yml|csv|tsv|html|css|js|mjs|ts|tsx|jsx|xml|svg)$/i.test(path);
}

export async function listVaultFiles() {
  const config = getConfig();
  const tree = await githubRequest(
    `/repos/${config.owner}/${config.repo}/git/trees/${encodeURIComponent(config.branch)}?recursive=1`
  );

  const prefix = config.vaultPath ? `${config.vaultPath}/` : "";
  return (tree?.tree || [])
    .filter((entry) => entry.type === "blob")
    .filter((entry) => entry.path.startsWith(prefix))
    .filter((entry) => !toRelativeVaultPath(config.vaultPath, entry.path).startsWith(INTERNAL_PREFIX))
    .map((entry) => ({
      path: toRelativeVaultPath(config.vaultPath, entry.path),
      sha: entry.sha,
      size: entry.size || 0
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

export async function readVaultFile(path) {
  const config = getConfig();
  const repoPath = joinVaultPath(config.vaultPath, path);
  const payload = await githubRequest(
    `/repos/${config.owner}/${config.repo}/contents/${encodeRepoPath(repoPath)}?ref=${encodeURIComponent(config.branch)}`
  );

  if (!payload) return null;
  if (payload.type !== "file") {
    throw new GitHubApiError(400, "not_a_file", "not_a_file");
  }

  const cleaned =
    typeof payload.content === "string" && payload.content.length > 0
      ? payload.content.replace(/\n/g, "")
      : await downloadRawFile(payload.download_url);
  return {
    path,
    sha: payload.sha,
    size: payload.size || 0,
    encoding: "base64",
    contentBase64: cleaned,
    ...(isTextPath(path) ? { content: Buffer.from(cleaned, "base64").toString("utf8") } : {})
  };
}

export async function writeVaultFileBase64(path, contentBase64, message, sha) {
  const config = getConfig();
  const repoPath = joinVaultPath(config.vaultPath, path);
  let targetSha = sha || (await readVaultFile(path))?.sha;
  let payload;

  for (let attempt = 0; attempt < WRITE_RETRIES; attempt += 1) {
    try {
      payload = await githubRequest(
        `/repos/${config.owner}/${config.repo}/contents/${encodeRepoPath(repoPath)}`,
        {
          method: "PUT",
          body: JSON.stringify({
            message: message || `Update ${path}`,
            content: contentBase64,
            branch: config.branch,
            sha: targetSha
          })
        }
      );
      break;
    } catch (error) {
      if (
        !(error instanceof GitHubApiError) ||
        !["github_conflict", "github_validation_failed"].includes(error.code) ||
        attempt === WRITE_RETRIES - 1
      ) {
        throw error;
      }
      targetSha = (await readVaultFile(path))?.sha;
    }
  }

  return {
    path,
    sha: payload.content?.sha,
    commit: payload.commit?.sha
  };
}

export async function writeVaultFile(path, content, message, sha) {
  return writeVaultFileBase64(path, Buffer.from(content, "utf8").toString("base64"), message, sha);
}

export async function appendVaultTextFile(path, createContent, appendContent, message) {
  let current = await readVaultFile(path);

  for (let attempt = 0; attempt < WRITE_RETRIES; attempt += 1) {
    const base = current?.content || createContent;
    const content = `${base.replace(/\s*$/u, "\n\n")}${appendContent}`;

    try {
      return await writeVaultFileBase64(
        path,
        Buffer.from(content, "utf8").toString("base64"),
        message || `Append ${path}`,
        current?.sha
      );
    } catch (error) {
      if (
        !(error instanceof GitHubApiError) ||
        !["github_conflict", "github_validation_failed"].includes(error.code) ||
        attempt === WRITE_RETRIES - 1
      ) {
        throw error;
      }
      current = await readVaultFile(path);
    }
  }
}

export async function updateVaultTextFile(path, createContent, updateContent, message) {
  let current = await readVaultFile(path);

  for (let attempt = 0; attempt < WRITE_RETRIES; attempt += 1) {
    const base = current?.content || createContent;
    const content = updateContent(base, Boolean(current));

    try {
      return await writeVaultFileBase64(
        path,
        Buffer.from(content, "utf8").toString("base64"),
        message || `Update ${path}`,
        current?.sha
      );
    } catch (error) {
      if (
        !(error instanceof GitHubApiError) ||
        !["github_conflict", "github_validation_failed"].includes(error.code) ||
        attempt === WRITE_RETRIES - 1
      ) {
        throw error;
      }
      current = await readVaultFile(path);
    }
  }
}

export async function deleteVaultFile(path, message, sha) {
  const config = getConfig();
  const repoPath = joinVaultPath(config.vaultPath, path);
  const current = sha ? null : await readVaultFile(path);
  const targetSha = sha || current?.sha;

  if (!targetSha) {
    return { path, deleted: false };
  }

  const payload = await githubRequest(
    `/repos/${config.owner}/${config.repo}/contents/${encodeRepoPath(repoPath)}`,
    {
      method: "DELETE",
      body: JSON.stringify({
        message: message || `Delete ${path}`,
        branch: config.branch,
        sha: targetSha
      })
    }
  );

  if (!payload) {
    return { path, deleted: false };
  }

  return {
    path,
    deleted: true,
    commit: payload.commit?.sha
  };
}
