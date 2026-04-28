# Telegram Vault Bridge

[English](README.md) | 中文

把 Telegram Bot 收到的消息和附件保存到一个由 GitHub 托管的 Obsidian 兼容 vault 中，并通过轻量 Obsidian 插件把本地 vault 与服务端同步。

Telegram Vault Bridge 使用服务端 webhook，而不是在桌面端插件里轮询 Telegram。Telegram 将更新推送到托管服务，服务把 Markdown 笔记和附件写入 GitHub 仓库，Obsidian 插件再与这个仓库后端服务同步本地文件。

## 功能

- 保存 Telegram 文本消息、caption、照片、文档、视频、音频、语音、圆形视频、动图和贴纸。
- 将笔记和附件存储到私有 GitHub 仓库。
- 在 Obsidian 和服务端之间同步 Markdown 笔记与二进制附件。
- 使用规则路由 Telegram 消息。
- 使用模板变量自定义笔记路径、附件路径、标题、正文条目和聚合条目。
- 将 Telegram 粗体、斜体、删除线、下划线、代码、代码块和文字链接转换为 Markdown 或 HTML。
- 按 chat id、user id 或 username 限制允许写入的 Telegram 来源。
- 用可配置时间窗口把相近消息聚合到上一条记录中。
- 冲突文件会保存为 `.conflict-<timestamp>`，避免直接覆盖。

## 架构

```text
Telegram Bot
  -> Telegram webhook
  -> Vercel API service
  -> GitHub repository as vault storage
  -> Obsidian plugin syncs files locally
```

服务端是无状态的，持久化内容都保存在 GitHub。即使 Obsidian 没有打开，Telegram 消息也可以继续被捕获。

## 项目结构

```text
service/           Vercel API 服务
obsidian-plugin/   Obsidian 插件文件
install-plugin.mjs 将插件文件复制到本地 vault 的辅助脚本
```

## 快速开始

### 1. 创建 Telegram Bot

通过 [@BotFather](https://t.me/botfather) 创建 bot，并保存 bot token，用作 `BOT_TOKEN`。

### 2. 创建 GitHub 存储仓库

创建一个私有 GitHub 仓库作为 vault 存储，例如 `telegram-vault-storage`。

创建一个 fine-grained GitHub token，并授予该仓库 contents 读写权限。

也可以使用脚本创建存储仓库：

```bash
cd service
GITHUB_TOKEN="..." GITHUB_REPO="telegram-vault-storage" npm run create-github-vault
```

### 3. 配置服务端环境变量

Vercel 必填环境变量：

```text
GITHUB_TOKEN=github_pat_or_fine_grained_token
GITHUB_OWNER=your_github_user_or_org
GITHUB_REPO=your_private_vault_repo
GITHUB_BRANCH=main
SYNC_TOKEN=replace_with_a_long_random_token
BOT_TOKEN=123456789:replace_with_your_telegram_bot_token
TELEGRAM_SECRET_TOKEN=replace_with_a_random_secret
```

可选环境变量：

```text
GITHUB_VAULT_PATH=
ALLOWED_TELEGRAM_CHAT_IDS=42,-1001234567890
ALLOWED_TELEGRAM_USER_IDS=123456789
ALLOWED_TELEGRAM_USERNAMES=your_username,another_user
TELEGRAM_GROUP_WINDOW_MINUTES=5
TELEGRAM_RULES_JSON=[{"name":"fallback"}]
```

`SYNC_TOKEN` 会和 Obsidian 插件共享。`TELEGRAM_SECRET_TOKEN` 是 Telegram 调用 webhook 时携带的 secret token。

### 4. 部署服务

```bash
cd service
npm exec vercel -- --prod
```

注册 Telegram webhook：

```bash
BOT_TOKEN="..." TELEGRAM_SECRET_TOKEN="..." WEBHOOK_URL="https://your-app.vercel.app/api/webhook" npm run set-webhook
```

### 5. 安装 Obsidian 插件

将这些文件复制到 vault：

```text
<vault>/.obsidian/plugins/telegram-vault-bridge/
  main.js
  manifest.json
  styles.css
```

或者运行：

```bash
node install-plugin.mjs /path/to/ObsidianVault
```

重启 Obsidian，启用 Community plugins，然后启用 `Telegram Vault Bridge`。

插件设置：

- `Service URL`：部署后的服务地址。
- `Sync token`：与 `SYNC_TOKEN` 相同。
- `Sync on startup`：Obsidian 打开后自动拉取和推送一次。
- `Auto sync`：定时同步。
- `Push on file modify`：本地文件保存后自动上传。

## 默认 Telegram 输出

消息默认追加到：

```text
inbox/telegram/YYYY-MM-DD.md
```

附件默认保存到：

```text
attachments/telegram/YYYY-MM-DD/
```

如果设置了 `TELEGRAM_GROUP_WINDOW_MINUTES`，并且新消息与上一条 Telegram 记录写入同一个 note、使用同一个规则、来自同一个 chat 和同一个用户，则会在时间窗口内聚合到上一条记录下。

## 路由规则

将 `TELEGRAM_RULES_JSON` 设置为 JSON 数组。规则按顺序匹配，第一条命中的规则会被使用。

示例：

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

过滤变量：

- `{{all}}`
- `{{chat=VALUE}}`, `{{chatId=VALUE}}`
- `{{user=VALUE}}`, `{{userId=VALUE}}`
- `{{topic=VALUE}}`
- `{{forwardFrom=VALUE}}`
- `{{content~VALUE}}`

支持的操作符：`=`、`!=`、`~`、`!~`。同一条 filter 中的多个条件按 `AND` 处理，多条规则按 `OR` 处理。

模板变量：

- `{{content}}`, `{{content:30}}`, `{{content:[1]}}`, `{{content:[2-]}}`
- `{{attachments}}`, `{{attachments:links}}`
- `{{messageDate:YYYY-MM-DD}}`, `{{messageTime:HH:mm:ss}}`
- `{{chatId}}`, `{{chat:name}}`
- `{{user:name}}`, `{{user:fullName}}`, `{{userId}}`
- `{{forwardFrom:name}}`, `{{messageId}}`, `{{replyMessageId}}`
- `{{hashtag:[1]}}`
- 附件路径还支持 `{{file:type}}`、`{{file:name}}`、`{{file:extension}}`。

## API

- `GET /api/health`
- `GET /api/config`
- `POST /api/webhook`
- `GET /api/sync/files`
- `GET /api/sync/file?path=Notes/example.md`
- `PUT /api/sync/file?path=Notes/example.md`
- `DELETE /api/sync/file?path=Notes/example.md`

同步接口需要：

```text
Authorization: Bearer <SYNC_TOKEN>
```

`PUT /api/sync/file` 支持文本和二进制文件：

```json
{
  "contentBase64": "...",
  "message": "Sync image.png",
  "sha": "optional-existing-sha"
}
```

通过同步 API 上传单个文件时，大小上限为 20 MB。

## 开发

运行服务端测试：

```bash
cd service
npm test
```

把插件安装到本地测试 vault：

```bash
node install-plugin.mjs /path/to/ObsidianVault
```

## 隐私与安全

- Telegram bot token、GitHub token 和 sync token 都应该放在环境变量里。
- 服务会把消息内容和下载的附件写入你配置的 GitHub 仓库。
- 除非 vault 内容本来就要公开，否则请使用私有 GitHub 仓库。
- 如果 bot 会出现在群组或共享聊天里，请设置 `ALLOWED_TELEGRAM_CHAT_IDS`、`ALLOWED_TELEGRAM_USER_IDS` 或 `ALLOWED_TELEGRAM_USERNAMES`。

## 当前限制

- GitHub 是存储后端，因此大文件和高频写入会受到 GitHub API 限制。
- 冲突会保存为 `.conflict-<timestamp>` 文件，而不是自动合并。
- Telegram media group 会作为多条 webhook update 到达。时间窗口聚合可以把它们放在同一个条目下，但不会等待所有媒体到齐后再写入。
- Obsidian 插件是轻量同步客户端，不是完整 Git 客户端。

## 相关项目

本项目与 `soberhacker/obsidian-telegram-sync` 没有关联。对方项目是桌面端 Obsidian 插件，直接轮询 Telegram；Telegram Vault Bridge 使用托管 webhook 服务和 GitHub-backed vault 存储。

## 赞赏支持

如果 Telegram Vault Bridge 对你有帮助，可以扫码支持：

<img src="assets/zanshang.jpg" alt="赞赏支持 Telegram Vault Bridge" width="320">

## 许可证

Apache-2.0。见 [LICENSE](LICENSE)。
