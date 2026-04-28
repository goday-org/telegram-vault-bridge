# Security Policy

## Supported Versions

This project is pre-1.0. Security fixes target the latest version on the main branch.

## Reporting A Vulnerability

Do not open a public issue for secrets, token leakage, or access-control bypasses.

Report security issues privately to the repository owner. Include:

- A short description of the issue.
- Steps to reproduce.
- The affected endpoint or file.
- Whether any real token, repository, or vault data was exposed.

## Operational Guidance

- Use a private GitHub repository for vault storage.
- Use fine-grained GitHub tokens with repository contents access only.
- Rotate `GITHUB_TOKEN`, `BOT_TOKEN`, `SYNC_TOKEN`, and `TELEGRAM_SECRET_TOKEN` if they are ever exposed.
- Set `ALLOWED_TELEGRAM_CHAT_IDS`, `ALLOWED_TELEGRAM_USER_IDS`, or `ALLOWED_TELEGRAM_USERNAMES` when using the bot outside a private chat.
