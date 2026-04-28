# Privacy Policy

Telegram Vault Bridge is self-hosted. The deployed service processes data according to the environment variables and storage repository you configure.

## Data Processed

The service may process:

- Telegram message text and captions.
- Telegram metadata such as chat id, user id, username, message id, and timestamps.
- Telegram attachments downloaded through the bot API.
- Vault files uploaded by the Obsidian plugin.

## Data Storage

The service stores vault content in the configured GitHub repository. Telegram messages are saved as Markdown. Attachments are saved as files in the same repository-backed vault.

The service does not include a separate database by default.

## Data Sharing

The project code does not intentionally send vault content to third-party services other than:

- Telegram, for webhook delivery, file download, and optional confirmation messages.
- GitHub, for repository-backed storage.
- The hosting provider, for running the API service.

## User Responsibilities

- Keep tokens private.
- Use private repositories for private vaults.
- Review hosting provider logs and retention settings.
- Configure Telegram source allowlists if the bot is available in shared chats.
