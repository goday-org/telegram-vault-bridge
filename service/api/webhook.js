import { updateVaultTextFile, writeVaultFileBase64 } from "./_lib/github.js";
import { getBody, getHeader, methodNotAllowed, safeEqual, sendJson } from "./_lib/http.js";
import {
  getTelegramRule,
  isTelegramSourceAllowed,
  renderAttachmentPath,
  renderEntry,
  renderGroupedEntry,
  renderHeader,
  renderNotePath,
  resolveMessageId,
  shouldGroupWithLastMessage
} from "./_lib/telegram.js";

const TELEGRAM_API = "https://api.telegram.org";

function getMessage(update) {
  return update.message || update.edited_message || update.channel_post || null;
}

function getPhotoAttachment(message) {
  if (!Array.isArray(message.photo) || message.photo.length === 0) return null;
  const photo = [...message.photo].sort((a, b) => (b.file_size || 0) - (a.file_size || 0))[0];
  return {
    fileId: photo.file_id,
    name: "photo.jpg",
    type: "photo"
  };
}

function getDocumentAttachment(message) {
  const document = message.document;
  if (!document?.file_id) return null;
  return {
    fileId: document.file_id,
    name: document.file_name || "document",
    type: "document"
  };
}

function getVideoAttachment(message) {
  const video = message.video;
  if (!video?.file_id) return null;
  return {
    fileId: video.file_id,
    name: video.file_name || "video.mp4",
    type: "video"
  };
}

function getAnimationAttachment(message) {
  const animation = message.animation;
  if (!animation?.file_id) return null;
  return {
    fileId: animation.file_id,
    name: animation.file_name || "animation.mp4",
    type: "animation"
  };
}

function getAudioAttachment(message) {
  const audio = message.audio;
  if (!audio?.file_id) return null;
  return {
    fileId: audio.file_id,
    name: audio.file_name || "audio.mp3",
    type: "audio"
  };
}

function getVoiceAttachment(message) {
  const voice = message.voice;
  if (!voice?.file_id) return null;
  return {
    fileId: voice.file_id,
    name: "voice.ogg",
    type: "voice"
  };
}

function getVideoNoteAttachment(message) {
  const videoNote = message.video_note;
  if (!videoNote?.file_id) return null;
  return {
    fileId: videoNote.file_id,
    name: "video-note.mp4",
    type: "video-note"
  };
}

function getStickerAttachment(message) {
  const sticker = message.sticker;
  if (!sticker?.file_id) return null;
  return {
    fileId: sticker.file_id,
    name: sticker.emoji ? `sticker-${sticker.emoji}.webp` : "sticker.webp",
    type: "sticker"
  };
}

function getTelegramAttachments(message) {
  return [
    getPhotoAttachment(message),
    getDocumentAttachment(message),
    getStickerAttachment(message),
    getVideoAttachment(message),
    getAnimationAttachment(message),
    getAudioAttachment(message),
    getVoiceAttachment(message),
    getVideoNoteAttachment(message)
  ].filter(Boolean);
}

async function getTelegramFile(botToken, fileId) {
  const response = await fetch(`${TELEGRAM_API}/bot${botToken}/getFile?file_id=${encodeURIComponent(fileId)}`);
  const payload = await response.json();
  if (!response.ok || !payload.ok || !payload.result?.file_path) {
    throw new Error(`Telegram getFile failed: ${response.status} ${JSON.stringify(payload)}`);
  }
  return payload.result;
}

async function downloadTelegramFile(botToken, filePath) {
  const response = await fetch(`${TELEGRAM_API}/file/bot${botToken}/${filePath}`);
  if (!response.ok) {
    throw new Error(`Telegram file download failed: ${response.status}`);
  }
  const arrayBuffer = await response.arrayBuffer();
  return Buffer.from(arrayBuffer).toString("base64");
}

async function saveTelegramAttachments(message, created, rule) {
  const botToken = process.env.BOT_TOKEN;
  if (!botToken) return [];

  const saved = [];
  for (const attachment of getTelegramAttachments(message)) {
    const file = await getTelegramFile(botToken, attachment.fileId);
    const path = renderAttachmentPath(rule, message, created, attachment, file);
    const contentBase64 = await downloadTelegramFile(botToken, file.file_path);
    await writeVaultFileBase64(path, contentBase64, `Save Telegram attachment ${resolveMessageId(message)}`);
    saved.push(path);
  }

  return saved;
}

async function appendTelegramNote(message, created, attachments, rule) {
  const path = renderNotePath(rule, message, created);
  let grouped = false;
  const note = await updateVaultTextFile(
    path,
    renderHeader(rule, message, created),
    (content) => {
      grouped = shouldGroupWithLastMessage(content, rule, message, created);
      const entry = grouped
        ? renderGroupedEntry(rule, message, created, attachments)
        : renderEntry(rule, message, created, attachments);
      return `${content.replace(/\s*$/u, "\n\n")}${entry}`;
    },
    `Append Telegram message ${resolveMessageId(message)}`
  );
  return { ...note, grouped };
}

async function sendTelegramMessage(chatId, text) {
  const botToken = process.env.BOT_TOKEN;
  if (!botToken) return;

  const response = await fetch(`${TELEGRAM_API}/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text })
  });

  if (!response.ok) {
    console.error(`Telegram sendMessage failed: ${response.status} ${await response.text()}`);
  }
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    sendJson(res, 200, { ok: true, endpoint: "telegram webhook" });
    return;
  }

  if (req.method !== "POST") {
    methodNotAllowed(res, ["GET", "POST"]);
    return;
  }

  const expectedSecret = process.env.TELEGRAM_SECRET_TOKEN;
  if (!expectedSecret) {
    console.error("TELEGRAM_SECRET_TOKEN is not configured");
    sendJson(res, 503, { ok: false, error: "webhook_not_configured" });
    return;
  }

  const actualSecret = getHeader(req, "x-telegram-bot-api-secret-token") || "";
  if (!safeEqual(actualSecret, expectedSecret)) {
    sendJson(res, 401, { ok: false, error: "invalid_secret_token" });
    return;
  }

  try {
    const update = getBody(req);
    const message = getMessage(update);
    if (!message?.chat?.id) {
      sendJson(res, 200, { ok: true, ignored: true });
      return;
    }

    if (message.text === "/start") {
      sendJson(res, 200, { ok: true, ignored: true, reason: "start_command" });
      return;
    }

    if (!isTelegramSourceAllowed(message)) {
      sendJson(res, 200, { ok: true, ignored: true, reason: "source_not_allowed" });
      return;
    }

    const created = message.date ? new Date(message.date * 1000) : new Date();
    const rule = getTelegramRule(message);
    if (!rule) {
      sendJson(res, 200, { ok: true, ignored: true, reason: "no_matching_rule" });
      return;
    }

    const attachments = await saveTelegramAttachments(message, created, rule);
    const note = await appendTelegramNote(message, created, attachments, rule);
    await sendTelegramMessage(message.chat.id, `Saved to Obsidian: ${note.path}`);
    sendJson(res, 200, { ok: true, path: note.path, attachments, rule: rule.name, grouped: note.grouped });
  } catch (error) {
    console.error(error);
    sendJson(res, 500, { ok: false, error: "telegram_save_failed" });
  }
}
