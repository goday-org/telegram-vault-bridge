# Contributing

Thanks for considering a contribution to Telegram Vault Bridge.

## Development Setup

Run service tests before opening a pull request:

```bash
cd service
npm test
```

Install the plugin into a local test vault:

```bash
node install-plugin.mjs /path/to/ObsidianVault
```

## Pull Request Guidelines

- Keep changes focused on one behavior or bug fix.
- Add or update tests for service behavior.
- Avoid committing real tokens, vault contents, generated `.env.local` files, or Obsidian private data.
- Document new environment variables or user-visible behavior in `README.md`.

## Project Boundaries

The hosted service is the source of truth for Telegram capture. The Obsidian plugin is intentionally lightweight and should remain focused on local file sync.
