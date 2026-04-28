# Telegram Vault Bridge

English | [中文](README.zh-CN.md)

Save Telegram bot messages and attachments into an Obsidian-compatible vault backed by GitHub, then keep that vault in sync with a lightweight Obsidian plugin.

Telegram Vault Bridge is built around a server-side webhook instead of a desktop Telegram polling process. Telegram sends updates to the hosted service, the service writes Markdown and attachments to a GitHub repository, and the Obsidian plugin syncs local vault files with that repository-backed service.

## Features

- Save Telegram text messages, captions, photos, documents, videos, audio, voice notes, video notes, animations, and stickers.
- Store notes and attachments in a private GitHub repository.
- Sync Markdown notes and binary attachments between Obsidian and the service.
- Route Telegram messages with configurable rules.
- Customize note paths, attachment paths, headers, entries, and grouped entries with template variables.
- Convert Telegram bold, italic, strikethrough, underline, code, preformatted text, and text links to Markdown or HTML.
- Restrict accepted Telegram messages by chat id, user id, or username.
- Group close messages into the previous entry with a configurable time window.
- Preserve local or remote conflicts as `.conflict-<timestamp>` files.

## Architecture

```text
Telegram Bot
  -> Telegram webhook
  -> Vercel API service
  -> GitHub repository as vault storage
  -> Obsidian plugin syncs files locally
```

The service is stateless. Durable content lives in GitHub. This keeps Telegram capture working even when Obsidian is closed.

## Project Layout

```text
service/           Vercel API service
obsidian-plugin/   Obsidian plugin files
install-plugin.mjs Local helper for copying plugin files into a vault
```

## Quick Start

### 1. Create Telegram Bot

Create a bot with [@BotFather](https://t.me/botfather), then keep the bot token for `BOT_TOKEN`.

### 2. Create GitHub Storage

Create a private GitHub repository for vault storage, for example `telegram-vault-storage`.

Create a fine-grained GitHub token with read and write access to repository contents.

You can also create a storage repository with the helper script:

```bash
cd service
GITHUB_TOKEN="..." GITHUB_REPO="telegram-vault-storage" npm run create-github-vault
```

### 3. Configure Service Environment

Required Vercel environment variables:

```text
GITHUB_TOKEN=github_pat_or_fine_grained_token
GITHUB_OWNER=your_github_user_or_org
GITHUB_REPO=your_private_vault_repo
GITHUB_BRANCH=main
SYNC_TOKEN=replace_with_a_long_random_token
BOT_TOKEN=123456789:replace_with_your_telegram_bot_token
TELEGRAM_SECRET_TOKEN=replace_with_a_random_secret
```

Optional:

```text
GITHUB_VAULT_PATH=
ALLOWED_TELEGRAM_CHAT_IDS=42,-1001234567890
ALLOWED_TELEGRAM_USER_IDS=123456789
ALLOWED_TELEGRAM_USERNAMES=your_username,another_user
TELEGRAM_GROUP_WINDOW_MINUTES=5
TELEGRAM_RULES_JSON=[{"name":"fallback"}]
```

`SYNC_TOKEN` is shared with the Obsidian plugin. `TELEGRAM_SECRET_TOKEN` is sent by Telegram when calling your webhook.

### 4. Deploy Service

```bash
cd service
npm exec vercel -- --prod
```

Register the Telegram webhook:

```bash
BOT_TOKEN="..." TELEGRAM_SECRET_TOKEN="..." WEBHOOK_URL="https://your-app.vercel.app/api/webhook" npm run set-webhook
```

### 5. Install Obsidian Plugin

Copy these files into your vault:

```text
<vault>/.obsidian/plugins/telegram-vault-bridge/
  main.js
  manifest.json
  styles.css
```

Or run:

```bash
node install-plugin.mjs /path/to/ObsidianVault
```

Restart Obsidian, enable Community plugins, then enable `Telegram Vault Bridge`.

Plugin settings:

- `Service URL`: your deployed service URL.
- `Sync token`: same value as `SYNC_TOKEN`.
- `Sync on startup`: pull and push shortly after Obsidian opens.
- `Auto sync`: run periodic sync.
- `Push on file modify`: upload changed local files shortly after Obsidian saves them.

## Default Telegram Output

Messages append to:

```text
inbox/telegram/YYYY-MM-DD.md
```

Attachments are stored under:

```text
attachments/telegram/YYYY-MM-DD/
```

By default, messages within `TELEGRAM_GROUP_WINDOW_MINUTES` are appended to the previous Telegram entry when they target the same note and have the same rule, chat id, and user id.

## Routing Rules

Set `TELEGRAM_RULES_JSON` to a JSON array. Rules are checked in order; the first matching rule is used.

Example:

```json
[
  {
    "name": "ideas",
    "filter": "{{content~#idea}}",
    "notePath": "Ideas/{{messageDate:YYYY-MM-DD}}.md",
    "attachmentPath": "attachments/telegram/{{messageDate:YYYY-MM-DD}}/{{messageTime:HH-mm-ss}}-{{messageId}}-{{file:type}}-{{file:name}}.{{file:extension}}",
    "groupWindowMinutes": 5,
    "headerTemplate": "# Ideas {{messageDate:YYYY-MM-DD}}\n",
    "entryTemplate": "## {{messageTime:HH:mm:ss}}\n\n{{content}}\n{{attachments}}\n",
    "groupedEntryTemplate": "{{content}}\n{{attachments}}\n"
  },
  {
    "name": "fallback"
  }
]
```

Filter variables:

- `{{all}}`
- `{{chat=VALUE}}`, `{{chatId=VALUE}}`
- `{{user=VALUE}}`, `{{userId=VALUE}}`
- `{{topic=VALUE}}`
- `{{forwardFrom=VALUE}}`
- `{{content~VALUE}}`

Supported operators are `=`, `!=`, `~`, and `!~`. Multiple conditions in one filter are treated as `AND`; multiple rules are treated as `OR`.

Template variables:

- `{{content}}`, `{{content:30}}`, `{{content:[1]}}`, `{{content:[2-]}}`
- `{{attachments}}`, `{{attachments:links}}`
- `{{messageDate:YYYY-MM-DD}}`, `{{messageTime:HH:mm:ss}}`
- `{{chatId}}`, `{{chat:name}}`
- `{{user:name}}`, `{{user:fullName}}`, `{{userId}}`
- `{{forwardFrom:name}}`, `{{messageId}}`, `{{replyMessageId}}`
- `{{hashtag:[1]}}`
- Attachment paths also support `{{file:type}}`, `{{file:name}}`, and `{{file:extension}}`.

## API

- `GET /api/health`
- `GET /api/config`
- `POST /api/webhook`
- `GET /api/sync/files`
- `GET /api/sync/file?path=Notes/example.md`
- `PUT /api/sync/file?path=Notes/example.md`
- `DELETE /api/sync/file?path=Notes/example.md`

Sync endpoints require:

```text
Authorization: Bearer <SYNC_TOKEN>
```

`PUT /api/sync/file` supports text and binary files:

```json
{
  "contentBase64": "...",
  "message": "Sync image.png",
  "sha": "optional-existing-sha"
}
```

Single-file uploads through the sync API are capped at 20 MB.

## Development

Run service tests:

```bash
cd service
npm test
```

Install the plugin into a local test vault:

```bash
node install-plugin.mjs /path/to/ObsidianVault
```

## Privacy And Security

- Telegram bot tokens, GitHub tokens, and sync tokens must be stored as environment variables.
- The service writes message content and downloaded attachments to your configured GitHub repository.
- Use a private storage repository unless the vault content is intended to be public.
- Set `ALLOWED_TELEGRAM_CHAT_IDS`, `ALLOWED_TELEGRAM_USER_IDS`, or `ALLOWED_TELEGRAM_USERNAMES` before exposing a bot in shared chats.

## Limitations

- GitHub is the storage backend, so large binary files and high-frequency updates are constrained by GitHub API limits.
- Conflicts are preserved as `.conflict-<timestamp>` files instead of being merged.
- Telegram media groups arrive as separate webhook updates. Time-window grouping can place them under one entry, but it does not wait for all media before writing.
- The Obsidian plugin is a lightweight sync client, not a full Git client.

## Related Projects

This project is not affiliated with `soberhacker/obsidian-telegram-sync`. That project is a desktop-only Obsidian plugin that polls Telegram directly. Telegram Vault Bridge uses a hosted webhook service and GitHub-backed vault storage.

## Support

If Telegram Vault Bridge is useful to you, you can support the project:

<img src="assets/zanshang.jpg" alt="Support Telegram Vault Bridge" width="320">

## License

Apache-2.0. See [LICENSE](LICENSE).
