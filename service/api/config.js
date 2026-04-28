function hasValue(name) {
  return Boolean(process.env[name]);
}

export default function handler(req, res) {
  res.status(200).json({
    ok: true,
    configured: {
      githubToken: hasValue("GITHUB_TOKEN"),
      githubOwner: hasValue("GITHUB_OWNER"),
      githubRepo: hasValue("GITHUB_REPO"),
      githubBranch: process.env.GITHUB_BRANCH || "main",
      syncToken: hasValue("SYNC_TOKEN"),
      botToken: hasValue("BOT_TOKEN"),
      telegramSecretToken: hasValue("TELEGRAM_SECRET_TOKEN")
    }
  });
}
