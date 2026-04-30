import fileHandler from "../api/sync/file.js";
import webhookHandler from "../api/webhook.js";

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: undefined,
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    }
  };
}

const previousEnv = { ...process.env };
process.env.SYNC_TOKEN = "sync-test-token";
process.env.GITHUB_TOKEN = "github-test-token";
process.env.GITHUB_OWNER = "owner";
process.env.GITHUB_REPO = "repo";
process.env.GITHUB_BRANCH = "main";
process.env.BOT_TOKEN = "telegram-test-token";
process.env.TELEGRAM_SECRET_TOKEN = "telegram-secret-test-token";
process.env.ALLOWED_TELEGRAM_CHAT_IDS = "42";

const calls = [];
let telegramDailyContent = null;
let routedContent = null;
let groupedContent = null;
let conflictPutAttempts = 0;
const uploadChunks = new Map();
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, options = {}) => {
  calls.push({ url: String(url), options });

  if (String(url).includes("/contents/.telegram-vault-bridge/uploads/")) {
    const chunkKey = decodeURIComponent(String(url).split("/contents/")[1].split("?")[0]);

    if (options.method === "PUT") {
      const payload = JSON.parse(options.body);
      uploadChunks.set(chunkKey, payload.content);
      return Response.json({
        content: { sha: `chunk-sha-${uploadChunks.size}` },
        commit: { sha: `chunk-commit-${uploadChunks.size}` }
      });
    }

    if (options.method === "DELETE") {
      uploadChunks.delete(chunkKey);
      return Response.json({
        commit: { sha: "delete-chunk-commit-sha" }
      });
    }

    const content = uploadChunks.get(chunkKey);
    if (content) {
      return Response.json({
        type: "file",
        sha: `read-${chunkKey}`,
        size: Math.floor(content.length * 0.75),
        content
      });
    }

    return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
  }

  if (String(url).includes("/contents/Notes/test.md")) {
    if (options.method === "PUT") {
      return Response.json({
        content: { sha: "new-sha" },
        commit: { sha: "commit-sha" }
      });
    }

    if (options.method === "DELETE") {
      return Response.json({
        commit: { sha: "delete-commit-sha" }
      });
    }

    return Response.json({
      type: "file",
      sha: "old-sha",
      size: 5,
      content: Buffer.from("hello", "utf8").toString("base64")
    });
  }

  if (String(url).includes("/contents/Attachments/image.png")) {
    if (options.method === "PUT") {
      const payload = JSON.parse(options.body);
      if (payload.content !== Buffer.from([1, 2, 3, 4]).toString("base64")) {
        throw new Error("binary content was not sent as base64");
      }

      return Response.json({
        content: { sha: "image-sha" },
        commit: { sha: "image-commit-sha" }
      });
    }

    return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
  }

  if (String(url).includes("/contents/Attachments/chunked.pdf")) {
    if (options.method === "PUT") {
      const payload = JSON.parse(options.body);
      if (payload.content !== Buffer.from([1, 2, 3, 4, 5, 6]).toString("base64")) {
        throw new Error("chunked binary content was not reassembled correctly");
      }

      return Response.json({
        content: { sha: "chunked-pdf-sha" },
        commit: { sha: "chunked-pdf-commit-sha" }
      });
    }

    return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
  }

  if (String(url).includes("/contents/Attachments/large.png")) {
    return Response.json({
      type: "file",
      sha: "large-image-sha",
      size: 4,
      encoding: "none",
      content: "",
      download_url: "https://raw.test/large.png"
    });
  }

  if (String(url).includes("/contents/Notes/conflict.md")) {
    if (options.method === "PUT") {
      conflictPutAttempts += 1;
      if (conflictPutAttempts === 1) {
        return new Response(JSON.stringify({ message: "sha does not match" }), { status: 409 });
      }
      return Response.json({
        content: { sha: "conflict-new-sha" },
        commit: { sha: "conflict-commit-sha" }
      });
    }

    return Response.json({
      type: "file",
      sha: "conflict-current-sha",
      size: 7,
      content: Buffer.from("current", "utf8").toString("base64")
    });
  }

  if (String(url).includes("/contents/Notes/missing-delete.md")) {
    return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
  }

  if (String(url) === "https://raw.test/large.png") {
    return new Response(Buffer.from([9, 8, 7, 6]));
  }

  if (String(url).includes("/contents/inbox/telegram/")) {
    if (options.method === "PUT") {
      const payload = JSON.parse(options.body);
      telegramDailyContent = Buffer.from(payload.content, "base64").toString("utf8");
      return Response.json({
        content: { sha: "telegram-sha" },
        commit: { sha: "telegram-commit" }
      });
    }

    if (telegramDailyContent) {
      return Response.json({
        type: "file",
        sha: "telegram-sha",
        size: Buffer.byteLength(telegramDailyContent, "utf8"),
        content: Buffer.from(telegramDailyContent, "utf8").toString("base64")
      });
    }

    return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
  }

  if (String(url).includes("/contents/Ideas/")) {
    if (options.method === "PUT") {
      const payload = JSON.parse(options.body);
      routedContent = Buffer.from(payload.content, "base64").toString("utf8");
      return Response.json({
        content: { sha: "routed-sha" },
        commit: { sha: "routed-commit" }
      });
    }

    if (routedContent) {
      return Response.json({
        type: "file",
        sha: "routed-sha",
        size: Buffer.byteLength(routedContent, "utf8"),
        content: Buffer.from(routedContent, "utf8").toString("base64")
      });
    }

    return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
  }

  if (String(url).includes("/contents/Grouped/")) {
    if (options.method === "PUT") {
      const payload = JSON.parse(options.body);
      groupedContent = Buffer.from(payload.content, "base64").toString("utf8");
      return Response.json({
        content: { sha: "grouped-sha" },
        commit: { sha: "grouped-commit" }
      });
    }

    if (groupedContent) {
      return Response.json({
        type: "file",
        sha: "grouped-sha",
        size: Buffer.byteLength(groupedContent, "utf8"),
        content: Buffer.from(groupedContent, "utf8").toString("base64")
      });
    }

    return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
  }

  if (String(url).includes("/contents/attachments/telegram/")) {
    if (options.method === "PUT") {
      return Response.json({
        content: { sha: "telegram-attachment-sha" },
        commit: { sha: "telegram-attachment-commit" }
      });
    }

    return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
  }

  if (String(url).includes("/bottelegram-test-token/getFile")) {
    if (String(url).includes("document-file-id")) {
      return Response.json({
        ok: true,
        result: { file_path: "documents/report.pdf" }
      });
    }

    return Response.json({
      ok: true,
      result: { file_path: "photos/file_1.jpg" }
    });
  }

  if (String(url).includes("/file/bottelegram-test-token/documents/report.pdf")) {
    return new Response(Buffer.from("%PDF-1.4\n"));
  }

  if (String(url).includes("/file/bottelegram-test-token/photos/file_1.jpg")) {
    return new Response(Buffer.from([255, 216, 255, 217]));
  }

  return Response.json({ ok: true });
};

const fileReq = {
  method: "PUT",
  headers: { "x-sync-token": "sync-test-token" },
  query: { path: "Notes/test.md" },
  body: { content: "hello world" }
};
const fileRes = makeRes();
await fileHandler(fileReq, fileRes);

if (fileRes.statusCode !== 200 || fileRes.body?.file?.sha !== "new-sha") {
  throw new Error(`file handler failed: ${JSON.stringify(fileRes.body)}`);
}

const binaryReq = {
  method: "PUT",
  headers: { "x-sync-token": "sync-test-token" },
  query: { path: "Attachments/image.png" },
  body: { contentBase64: Buffer.from([1, 2, 3, 4]).toString("base64") }
};
const binaryRes = makeRes();
await fileHandler(binaryReq, binaryRes);

if (binaryRes.statusCode !== 200 || binaryRes.body?.file?.sha !== "image-sha") {
  throw new Error(`binary file handler failed: ${JSON.stringify(binaryRes.body)}`);
}

for (const [chunkIndex, bytes] of [
  [0, [1, 2, 3]],
  [1, [4, 5, 6]]
]) {
  const chunkReq = {
    method: "PUT",
    headers: { "x-sync-token": "sync-test-token" },
    query: { path: "Attachments/chunked.pdf" },
    body: {
      uploadId: "chunked-test-upload",
      chunkIndex,
      totalChunks: 2,
      chunkBase64: Buffer.from(bytes).toString("base64")
    }
  };
  const chunkRes = makeRes();
  await fileHandler(chunkReq, chunkRes);
  if (chunkRes.statusCode !== 200 || chunkRes.body?.file?.chunk !== chunkIndex) {
    throw new Error(`chunk upload failed: ${JSON.stringify(chunkRes.body)}`);
  }
}

const chunkFinalizeReq = {
  method: "PUT",
  headers: { "x-sync-token": "sync-test-token" },
  query: { path: "Attachments/chunked.pdf" },
  body: {
    uploadId: "chunked-test-upload",
    totalChunks: 2,
    finalize: true
  }
};
const chunkFinalizeRes = makeRes();
await fileHandler(chunkFinalizeReq, chunkFinalizeRes);

if (
  chunkFinalizeRes.statusCode !== 200 ||
  chunkFinalizeRes.body?.file?.sha !== "chunked-pdf-sha" ||
  uploadChunks.size !== 0
) {
  throw new Error(`chunk finalize failed: ${JSON.stringify(chunkFinalizeRes.body)}`);
}

const largeReadReq = {
  method: "GET",
  headers: { "x-sync-token": "sync-test-token" },
  query: { path: "Attachments/large.png" }
};
const largeReadRes = makeRes();
await fileHandler(largeReadReq, largeReadRes);

if (
  largeReadRes.statusCode !== 200 ||
  largeReadRes.body?.file?.contentBase64 !== Buffer.from([9, 8, 7, 6]).toString("base64")
) {
  throw new Error(`large file read failed: ${JSON.stringify(largeReadRes.body)}`);
}

const deleteReq = {
  method: "DELETE",
  headers: { "x-sync-token": "sync-test-token" },
  query: { path: "Notes/test.md" },
  body: { sha: "old-sha" }
};
const deleteRes = makeRes();
await fileHandler(deleteReq, deleteRes);

if (deleteRes.statusCode !== 200 || deleteRes.body?.file?.deleted !== true) {
  throw new Error(`delete handler failed: ${JSON.stringify(deleteRes.body)}`);
}

const missingDeleteReq = {
  method: "DELETE",
  headers: { "x-sync-token": "sync-test-token" },
  query: { path: "Notes/missing-delete.md" },
  body: { sha: "stale-delete-sha" }
};
const missingDeleteRes = makeRes();
await fileHandler(missingDeleteReq, missingDeleteRes);

if (missingDeleteRes.statusCode !== 200 || missingDeleteRes.body?.file?.deleted !== false) {
  throw new Error(`missing delete handler failed: ${JSON.stringify(missingDeleteRes.body)}`);
}

const conflictReq = {
  method: "PUT",
  headers: { "x-sync-token": "sync-test-token" },
  query: { path: "Notes/conflict.md" },
  body: { content: "resolved", sha: "stale-sha" }
};
const conflictRes = makeRes();
await fileHandler(conflictReq, conflictRes);

if (
  conflictRes.statusCode !== 200 ||
  conflictRes.body?.file?.sha !== "conflict-new-sha" ||
  conflictPutAttempts !== 2
) {
  throw new Error(`conflict retry failed: ${JSON.stringify(conflictRes.body)}`);
}

const webhookReq = {
  method: "POST",
  headers: { "x-telegram-bot-api-secret-token": "telegram-secret-test-token" },
  body: {
    update_id: 1,
    message: {
      message_id: 7,
      date: 1700000000,
      text: "Save this idea",
      photo: [{ file_id: "photo-file-id", file_size: 4 }],
      chat: { id: 42 },
      from: { first_name: "Test" }
    }
  }
};
const webhookRes = makeRes();
await webhookHandler(webhookReq, webhookRes);

if (
  webhookRes.statusCode !== 200 ||
  webhookRes.body?.path !== "inbox/telegram/2023-11-14.md" ||
  webhookRes.body.attachments?.length !== 1
) {
  throw new Error(`webhook handler failed: ${JSON.stringify(webhookRes.body)}`);
}

const secondWebhookReq = {
  method: "POST",
  headers: { "x-telegram-bot-api-secret-token": "telegram-secret-test-token" },
  body: {
    update_id: 2,
    message: {
      message_id: 8,
      date: 1700001000,
      text: "Second daily message",
      chat: { id: 42 },
      from: { first_name: "Test" }
    }
  }
};
const secondWebhookRes = makeRes();
await webhookHandler(secondWebhookReq, secondWebhookRes);

if (
  secondWebhookRes.statusCode !== 200 ||
  secondWebhookRes.body?.path !== "inbox/telegram/2023-11-14.md" ||
  !telegramDailyContent.includes("Save this idea") ||
  !telegramDailyContent.includes("Second daily message")
) {
  throw new Error(`daily append failed: ${JSON.stringify(secondWebhookRes.body)}`);
}

const documentWebhookReq = {
  method: "POST",
  headers: { "x-telegram-bot-api-secret-token": "telegram-secret-test-token" },
  body: {
    update_id: 3,
    message: {
      message_id: 9,
      date: 1700002000,
      caption: "PDF from Telegram",
      document: {
        file_id: "document-file-id",
        file_name: "report.pdf",
        mime_type: "application/pdf"
      },
      chat: { id: 42 },
      from: { first_name: "Test" }
    }
  }
};
const documentWebhookRes = makeRes();
await webhookHandler(documentWebhookReq, documentWebhookRes);

if (
  documentWebhookRes.statusCode !== 200 ||
  documentWebhookRes.body.attachments?.length !== 1 ||
  !documentWebhookRes.body.attachments[0].endsWith("document-report.pdf") ||
  !telegramDailyContent.includes("[[attachments/telegram/2023-11-14/22-46-40-9-document-report.pdf|22-46-40-9-document-report.pdf]]")
) {
  throw new Error(`document webhook failed: ${JSON.stringify(documentWebhookRes.body)}`);
}

const unauthorizedWebhookReq = {
  method: "POST",
  headers: { "x-telegram-bot-api-secret-token": "telegram-secret-test-token" },
  body: {
    update_id: 4,
    message: {
      message_id: 10,
      date: 1700003000,
      text: "Do not save",
      chat: { id: 99 },
      from: { first_name: "Other" }
    }
  }
};
const unauthorizedWebhookRes = makeRes();
await webhookHandler(unauthorizedWebhookReq, unauthorizedWebhookRes);

if (
  unauthorizedWebhookRes.statusCode !== 200 ||
  unauthorizedWebhookRes.body?.ignored !== true ||
  unauthorizedWebhookRes.body?.reason !== "source_not_allowed"
) {
  throw new Error(`unauthorized webhook failed: ${JSON.stringify(unauthorizedWebhookRes.body)}`);
}

process.env.TELEGRAM_RULES_JSON = JSON.stringify([
  {
    name: "ideas",
    filter: "{{content~#idea}}",
    notePath: "Ideas/{{messageDate:YYYY-MM-DD}}.md",
    headerTemplate: "# Ideas {{messageDate:YYYY-MM-DD}}\n",
    entryTemplate: "- {{messageTime:HH:mm:ss}} {{user:fullName}}: {{content}}\n{{attachments}}\n"
  },
  {
    name: "fallback"
  }
]);

const routedWebhookReq = {
  method: "POST",
  headers: { "x-telegram-bot-api-secret-token": "telegram-secret-test-token" },
  body: {
    update_id: 5,
    message: {
      message_id: 11,
      date: 1700004000,
      text: "Read this #idea link",
      entities: [
        { offset: 0, length: 4, type: "bold" },
        { offset: 16, length: 4, type: "text_link", url: "https://example.com" }
      ],
      chat: { id: 42, title: "Notes" },
      from: { first_name: "Test", last_name: "User", id: 100 }
    }
  }
};
const routedWebhookRes = makeRes();
await webhookHandler(routedWebhookReq, routedWebhookRes);

if (
  routedWebhookRes.statusCode !== 200 ||
  routedWebhookRes.body?.path !== "Ideas/2023-11-14.md" ||
  routedWebhookRes.body?.rule !== "ideas" ||
  !routedContent.includes("Test User") ||
  !routedContent.includes("**Read** this #idea [link](https://example.com)")
) {
  throw new Error(`routed webhook failed: ${JSON.stringify(routedWebhookRes.body)} ${routedContent}`);
}

process.env.TELEGRAM_GROUP_WINDOW_MINUTES = "5";
process.env.TELEGRAM_RULES_JSON = JSON.stringify([
  {
    name: "grouped",
    filter: "{{content~#group}}",
    notePath: "Grouped/{{messageDate:YYYY-MM-DD}}.md",
    headerTemplate: "# Grouped {{messageDate:YYYY-MM-DD}}\n",
    entryTemplate: "## {{messageTime:HH:mm:ss}}\n\n{{content}}\n",
    groupedEntryTemplate: "{{content}}\n"
  }
]);

const firstGroupedWebhookReq = {
  method: "POST",
  headers: { "x-telegram-bot-api-secret-token": "telegram-secret-test-token" },
  body: {
    update_id: 6,
    message: {
      message_id: 12,
      date: 1700010000,
      text: "First #group",
      chat: { id: 42 },
      from: { first_name: "Test", id: 100 }
    }
  }
};
const firstGroupedWebhookRes = makeRes();
await webhookHandler(firstGroupedWebhookReq, firstGroupedWebhookRes);

const secondGroupedWebhookReq = {
  method: "POST",
  headers: { "x-telegram-bot-api-secret-token": "telegram-secret-test-token" },
  body: {
    update_id: 7,
    message: {
      message_id: 13,
      date: 1700010240,
      text: "Second #group",
      chat: { id: 42 },
      from: { first_name: "Test", id: 100 }
    }
  }
};
const secondGroupedWebhookRes = makeRes();
await webhookHandler(secondGroupedWebhookReq, secondGroupedWebhookRes);

if (
  firstGroupedWebhookRes.body?.grouped !== false ||
  secondGroupedWebhookRes.body?.grouped !== true ||
  !groupedContent.includes("First #group") ||
  !groupedContent.includes("Second #group") ||
  (groupedContent.match(/^## /gm) || []).length !== 1
) {
  throw new Error(`grouped webhook failed: ${JSON.stringify(secondGroupedWebhookRes.body)} ${groupedContent}`);
}

const outsideWindowWebhookReq = {
  method: "POST",
  headers: { "x-telegram-bot-api-secret-token": "telegram-secret-test-token" },
  body: {
    update_id: 8,
    message: {
      message_id: 14,
      date: 1700010601,
      text: "Third #group",
      chat: { id: 42 },
      from: { first_name: "Test", id: 100 }
    }
  }
};
const outsideWindowWebhookRes = makeRes();
await webhookHandler(outsideWindowWebhookReq, outsideWindowWebhookRes);

if (outsideWindowWebhookRes.body?.grouped !== false || (groupedContent.match(/^## /gm) || []).length !== 2) {
  throw new Error(`outside window grouping failed: ${JSON.stringify(outsideWindowWebhookRes.body)} ${groupedContent}`);
}

globalThis.fetch = originalFetch;
process.env = previousEnv;

console.log("service tests passed");
