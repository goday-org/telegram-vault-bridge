import { normalizePath } from "./paths.js";

const DEFAULT_ATTACHMENT_PATH =
  "attachments/telegram/{{messageDate:YYYY-MM-DD}}/{{messageTime:HH-mm-ss}}-{{messageId}}-{{file:type}}-{{file:name}}.{{file:extension}}";

const DEFAULT_RULE = {
  name: "default",
  filter: "{{all}}",
  notePath: "inbox/telegram/{{messageDate:YYYY-MM-DD}}.md",
  attachmentPath: DEFAULT_ATTACHMENT_PATH,
  groupedEntryTemplate: "{{content}}\n\n{{attachments}}\n",
  headerTemplate:
    "---\nsource: telegram\ndate: {{messageDate:YYYY-MM-DD}}\n---\n\n# Telegram {{messageDate:YYYY-MM-DD}}\n",
  entryTemplate:
    "## {{messageTime:HH:mm:ss}}\n\n- telegram_chat_id: {{chatId:json}}\n- telegram_message_id: {{messageId:json}}\n- telegram_from: {{user:fullName:json}}\n\n{{content}}\n\n{{attachments}}\n"
};

const IMAGE_EXTENSIONS = new Set(["avif", "gif", "jpg", "jpeg", "png", "svg", "webp"]);
const MARKER_PREFIX = "<!-- telegram-sync:";
const MARKER_SUFFIX = "-->";

function pad(value, length = 2) {
  return String(value).padStart(length, "0");
}

function splitList(value) {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function fullName(user = {}) {
  return [user.first_name, user.last_name].filter(Boolean).join(" ") || user.username || "";
}

function chatName(chat = {}) {
  return chat.title || chat.username || [chat.first_name, chat.last_name].filter(Boolean).join(" ") || "";
}

function getText(message) {
  return message.text || message.caption || "";
}

function getEntities(message) {
  return message.entities || message.caption_entities || [];
}

function getForwardFromName(message) {
  const from = message.forward_from;
  const chat = message.forward_from_chat;
  return fullName(from) || chatName(chat);
}

function getReplyMessageId(message) {
  return message.reply_to_message?.message_id ? String(message.reply_to_message.message_id) : "";
}

function getHashtag(message, index) {
  const hashtags = getText(message).match(/#[\p{L}\p{N}_]+/gu) || [];
  const selected = hashtags[Math.max(0, Number(index) - 1)];
  return selected ? selected.slice(1) : "";
}

function formatDateTime(date, format) {
  return String(format || "")
    .replace(/YYYY/g, String(date.getUTCFullYear()))
    .replace(/SSS/g, pad(date.getUTCMilliseconds(), 3))
    .replace(/MM/g, pad(date.getUTCMonth() + 1))
    .replace(/DD/g, pad(date.getUTCDate()))
    .replace(/HH/g, pad(date.getUTCHours()))
    .replace(/mm/g, pad(date.getUTCMinutes()))
    .replace(/ss/g, pad(date.getUTCSeconds()));
}

function safePathText(value) {
  return (
    String(value || "file")
      .replace(/[\\/:*?"<>|\n\r]+/g, "-")
      .replace(/\s+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 96) || "file"
  );
}

function jsonValue(value) {
  return JSON.stringify(String(value ?? ""));
}

function applyMarkdownEntity(text, entity) {
  const value = text.slice(entity.offset, entity.offset + entity.length);
  switch (entity.type) {
    case "bold":
      return `**${value}**`;
    case "italic":
      return `_${value}_`;
    case "strikethrough":
      return `~~${value}~~`;
    case "underline":
      return `<u>${value}</u>`;
    case "code":
      return `\`${value.replaceAll("`", "\\`")}\``;
    case "pre":
      return `\`\`\`\n${value}\n\`\`\``;
    case "text_link":
      return `[${value}](${entity.url})`;
    default:
      return value;
  }
}

export function messageTextToMarkdown(message) {
  const text = getText(message);
  const entities = getEntities(message).filter((entity) => Number.isInteger(entity.offset) && Number.isInteger(entity.length));
  return [...entities]
    .sort((a, b) => b.offset - a.offset)
    .reduce((current, entity) => {
      const before = current.slice(0, entity.offset);
      const after = current.slice(entity.offset + entity.length);
      return `${before}${applyMarkdownEntity(current, entity)}${after}`;
    }, text);
}

export function resolveMessageId(message) {
  return message.message_id ?? Date.now();
}

export function isTelegramSourceAllowed(message) {
  const allowedChatIds = splitList(process.env.ALLOWED_TELEGRAM_CHAT_IDS);
  const allowedUsernames = splitList(process.env.ALLOWED_TELEGRAM_USERNAMES).map((value) => value.replace(/^@/, ""));
  const allowedUserIds = splitList(process.env.ALLOWED_TELEGRAM_USER_IDS);

  if (!allowedChatIds.length && !allowedUsernames.length && !allowedUserIds.length) return true;

  const chatId = String(message.chat?.id ?? "");
  const userId = String(message.from?.id ?? "");
  const username = message.from?.username || "";

  return allowedChatIds.includes(chatId) || allowedUserIds.includes(userId) || allowedUsernames.includes(username);
}

function parseRules() {
  const raw = process.env.TELEGRAM_RULES_JSON;
  if (!raw) return [DEFAULT_RULE];

  const parsed = JSON.parse(raw);
  const rules = Array.isArray(parsed) ? parsed : parsed.rules;
  if (!Array.isArray(rules) || rules.length === 0) {
    throw new Error("invalid_telegram_rules");
  }

  return rules.map((rule, index) => ({
    ...DEFAULT_RULE,
    ...rule,
    name: rule.name || `rule-${index + 1}`,
    filter: rule.filter || rule.messageFilterQuery || DEFAULT_RULE.filter
  }));
}

function compareCondition(actualValues, operation, expected) {
  const values = Array.isArray(actualValues) ? actualValues : [actualValues];
  const matches = values.some((value) => String(value).includes(expected));
  const equals = values.some((value) => String(value) === expected);
  if (operation === "=") return equals;
  if (operation === "!=") return !equals;
  if (operation === "~") return matches;
  if (operation === "!~") return !matches;
  return false;
}

function conditionValue(message, type) {
  const normalized = String(type || "").trim();
  if (normalized === "all") return ["all"];
  if (normalized === "user") return [message.from?.username || "", String(message.from?.id ?? ""), fullName(message.from)];
  if (normalized === "userId") return String(message.from?.id ?? "");
  if (normalized === "chat") return [String(message.chat?.id ?? ""), chatName(message.chat), message.chat?.username || ""];
  if (normalized === "chatId") return String(message.chat?.id ?? "");
  if (normalized === "topic") return String(message.message_thread_id ?? "");
  if (normalized === "forwardFrom") return getForwardFromName(message);
  if (normalized === "content" || normalized === "text") return getText(message);
  return "";
}

function matchesFilter(message, filter) {
  if (!filter || filter === "{{all}}") return true;

  const pattern = /\{\{([^{}=!~]+)(=|!=|~|!~)([^{}]*)\}\}/g;
  const matches = [...String(filter).matchAll(pattern)];
  if (!matches.length) return false;

  return matches.every(([, type, operation, expected]) =>
    compareCondition(conditionValue(message, type), operation, expected)
  );
}

export function getTelegramRule(message) {
  return parseRules().find((rule) => matchesFilter(message, rule.filter)) || null;
}

export function getTelegramGroupWindowMinutes(rule) {
  const value = rule.groupWindowMinutes ?? process.env.TELEGRAM_GROUP_WINDOW_MINUTES ?? 0;
  const minutes = Number(value);
  return Number.isFinite(minutes) && minutes > 0 ? minutes : 0;
}

function processContentVariable(markdown, property) {
  if (!property || property === "text") return markdown;
  if (/^\d+$/.test(property)) return markdown.slice(0, Number(property));

  const lines = markdown.split("\n");
  const single = property.match(/^\[(\d+)\]$/);
  if (single) return lines[Number(single[1]) - 1] || "";

  const range = property.match(/^\[(\d+)-(\d+)\]$/);
  if (range) return lines.slice(Number(range[1]) - 1, Number(range[2])).join("\n");

  const fromLine = property.match(/^\[(\d+)-\]$/);
  if (fromLine) return lines.slice(Number(fromLine[1]) - 1).join("\n");

  const lastLine = property.match(/^\[-(\d+)\]$/);
  if (lastLine) return lines.slice(-Number(lastLine[1]))[0] || "";

  return "";
}

function variableValue(message, created, markdown, attachments, variable, isPath) {
  const [name, ...rest] = variable.split(":");
  const modifier = rest.at(-1) === "json" ? "json" : "";
  const property = modifier ? rest.slice(0, -1).join(":") : rest.join(":");
  const file = message.__telegramFile || {};

  let value = "";
  if (name === "content") value = processContentVariable(markdown, property);
  else if (name === "attachments") value = property === "links" ? attachments.map(attachmentTextLink).join("\n") : attachments.map(attachmentEmbedLink).join("\n");
  else if (name === "messageDate" || name === "date") value = formatDateTime(created, property);
  else if (name === "messageTime" || name === "time") value = formatDateTime(created, property);
  else if (name === "messageId") value = String(resolveMessageId(message));
  else if (name === "replyMessageId") value = getReplyMessageId(message);
  else if (name === "chatId") value = String(message.chat?.id ?? "");
  else if (name === "chat" && property === "name") value = chatName(message.chat);
  else if (name === "user" && property === "name") value = message.from?.username || "";
  else if (name === "user" && property === "fullName") value = fullName(message.from);
  else if (name === "userId") value = String(message.from?.id ?? "");
  else if (name === "forwardFrom" && property === "name") value = getForwardFromName(message);
  else if (name === "hashtag") {
    const match = property.match(/^\[(\d+)\]$/);
    value = match ? getHashtag(message, match[1]) : "";
  } else if (name === "file" && property === "type") value = file.type || "";
  else if (name === "file" && property === "name") value = file.name || "";
  else if (name === "file" && property === "extension") value = file.extension || "";

  if (modifier === "json") return jsonValue(value);
  return isPath ? safePathText(value) : value;
}

export function renderTelegramTemplate(template, message, created, attachments = [], options = {}) {
  const markdown = messageTextToMarkdown(message);
  return String(template || "").replace(/\{\{([^{}]+)\}\}/g, (_match, variable) =>
    variableValue(message, created, markdown, attachments, variable, options.isPath)
  );
}

export function renderNotePath(rule, message, created) {
  const rendered = renderTelegramTemplate(rule.notePath, message, created, [], { isPath: true });
  return normalizePath(rendered.endsWith(".md") ? rendered : `${rendered}.md`);
}

export function renderHeader(rule, message, created) {
  return renderTelegramTemplate(rule.headerTemplate, message, created).replace(/\s*$/u, "\n");
}

export function renderEntry(rule, message, created, attachments) {
  return `${renderTelegramMarker(rule, message, created)}\n${renderTelegramTemplate(rule.entryTemplate, message, created, attachments).replace(/\s*$/u, "\n")}`;
}

export function renderGroupedEntry(rule, message, created, attachments) {
  return `${renderTelegramMarker(rule, message, created)}\n${renderTelegramTemplate(rule.groupedEntryTemplate, message, created, attachments).replace(/\s*$/u, "\n")}`;
}

export function renderTelegramMarker(rule, message, created) {
  const marker = {
    created: created.toISOString(),
    rule: rule.name,
    chatId: String(message.chat?.id ?? ""),
    userId: String(message.from?.id ?? ""),
    username: message.from?.username || "",
    messageId: String(resolveMessageId(message))
  };
  return `${MARKER_PREFIX} ${JSON.stringify(marker)} ${MARKER_SUFFIX}`;
}

export function getLastTelegramMarker(content) {
  const lines = String(content || "").split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (!line.startsWith(MARKER_PREFIX) || !line.endsWith(MARKER_SUFFIX)) continue;

    const json = line.slice(MARKER_PREFIX.length, -MARKER_SUFFIX.length).trim();
    try {
      return JSON.parse(json);
    } catch (_error) {
      return null;
    }
  }
  return null;
}

export function shouldGroupWithLastMessage(content, rule, message, created) {
  const windowMinutes = getTelegramGroupWindowMinutes(rule);
  if (!windowMinutes) return false;

  const marker = getLastTelegramMarker(content);
  if (!marker?.created) return false;

  const previousTime = new Date(marker.created).getTime();
  const currentTime = created.getTime();
  if (!Number.isFinite(previousTime) || currentTime < previousTime) return false;

  const sameRule = marker.rule === rule.name;
  const sameChat = String(marker.chatId || "") === String(message.chat?.id ?? "");
  const sameUser = String(marker.userId || "") === String(message.from?.id ?? "");
  const withinWindow = currentTime - previousTime <= windowMinutes * 60 * 1000;

  return sameRule && sameChat && sameUser && withinWindow;
}

export function renderAttachmentPath(rule, message, created, attachment, file) {
  const baseExt = attachment.name.includes(".") ? attachment.name.split(".").pop() : "bin";
  const extension = getExtension(file.file_path, baseExt);
  const fileName = safePathText(attachment.name).replace(/\.[a-z0-9]{1,8}$/i, "");
  const messageWithFile = {
    ...message,
    __telegramFile: {
      type: attachment.type,
      name: fileName,
      extension
    }
  };
  return normalizePath(renderTelegramTemplate(rule.attachmentPath || DEFAULT_ATTACHMENT_PATH, messageWithFile, created, [], { isPath: true }));
}

export function getExtension(filePath, fallback) {
  const match = String(filePath || "").match(/\.([a-z0-9]{1,8})(?:\?|$)/i);
  return match ? match[1].toLowerCase() : fallback;
}

export function attachmentEmbedLink(path) {
  if (IMAGE_EXTENSIONS.has(String(path).split(".").pop()?.toLowerCase())) {
    return `![[${path}]]`;
  }

  return attachmentTextLink(path);
}

export function attachmentTextLink(path) {
  const filename = path.split("/").pop();
  return `[[${path}|${filename}]]`;
}
