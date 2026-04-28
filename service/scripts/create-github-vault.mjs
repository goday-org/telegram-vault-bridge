const token = process.env.GITHUB_TOKEN;
const repo = process.env.GITHUB_REPO || "obsidian-vault-sync";
const owner = process.env.GITHUB_OWNER;

if (!token) {
  throw new Error("GITHUB_TOKEN is required.");
}

async function github(path, options = {}) {
  const response = await fetch(`https://api.github.com${path}`, {
    ...options,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-github-api-version": "2022-11-28",
      ...(options.headers || {})
    }
  });

  const text = await response.text();
  const payload = text ? JSON.parse(text) : {};

  if (!response.ok && response.status !== 404) {
    throw new Error(`GitHub API failed: ${response.status} ${payload.message || response.statusText}`);
  }

  return { response, payload };
}

const userResult = await github("/user");
const login = userResult.payload.login;
const targetOwner = owner || login;

let repoResult = await github(`/repos/${targetOwner}/${repo}`);
if (repoResult.response.status === 404) {
  const endpoint = targetOwner === login ? "/user/repos" : `/orgs/${targetOwner}/repos`;
  repoResult = await github(endpoint, {
    method: "POST",
    body: JSON.stringify({
      name: repo,
      private: true,
      auto_init: true,
      description: "Private Obsidian vault sync storage"
    })
  });
}

const branch = repoResult.payload.default_branch || "main";
console.log(JSON.stringify({
  ok: true,
  owner: targetOwner,
  repo,
  branch,
  url: repoResult.payload.html_url
}, null, 2));
