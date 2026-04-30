const { Notice, Plugin, PluginSettingTab, Setting, TFile, requestUrl } = require("obsidian");

const DEFAULT_SETTINGS = {
  serviceUrl: "",
  syncToken: "",
  autoSync: false,
  syncOnStartup: true,
  autoPushOnModify: true,
  intervalMinutes: 10,
  remoteShas: {},
  localHashes: {}
};

const PULL_CONCURRENCY = 6;
const MODIFY_DEBOUNCE_MS = 3000;
const DIRECT_UPLOAD_MAX_BYTES = 3 * 1024 * 1024;
const CHUNK_UPLOAD_BYTES = 768 * 1024;

function normalizeServiceUrl(value) {
  return (value || "").trim().replace(/\/+$/, "");
}

async function hashBuffer(buffer) {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  const bytes = new Uint8Array(digest);
  let out = "";
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;

  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, chunk);
  }

  return btoa(binary);
}

function base64ToArrayBuffer(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

function conflictPath(path) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dot = path.lastIndexOf(".");
  if (dot > path.lastIndexOf("/")) {
    return `${path.slice(0, dot)}.conflict-${stamp}${path.slice(dot)}`;
  }
  return `${path}.conflict-${stamp}`;
}

function shouldSyncPath(path) {
  return path.split("/").every((part) => part && !part.startsWith("."));
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = new Array(Math.min(limit, items.length)).fill(0).map(async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

class TelegramVaultBridgePlugin extends Plugin {
  async onload() {
    await this.loadSettings();
    this.modifyTimers = new Map();

    this.addRibbonIcon("refresh-cw", "Sync Telegram Vault Bridge", () => {
      this.syncNow();
    });

    this.addCommand({
      id: "sync-now",
      name: "Sync now",
      callback: () => this.syncNow()
    });

    this.addCommand({
      id: "pull-remote",
      name: "Pull remote files",
      callback: () => this.pullRemote()
    });

    this.addCommand({
      id: "push-local",
      name: "Push local files",
      callback: () => this.pushLocal()
    });

    this.addSettingTab(new TelegramVaultBridgeSettingTab(this.app, this));

    this.registerEvent(
      this.app.vault.on("create", (file) => {
        if (!this.settings.autoPushOnModify || !(file instanceof TFile) || !shouldSyncPath(file.path)) {
          return;
        }
        this.scheduleModifyPush(file);
      })
    );

    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        if (!this.settings.autoPushOnModify || !(file instanceof TFile) || !shouldSyncPath(file.path)) {
          return;
        }
        this.scheduleModifyPush(file);
      })
    );

    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        if (!this.settings.autoPushOnModify || !(file instanceof TFile) || !shouldSyncPath(file.path)) {
          return;
        }
        this.scheduleDeletePush();
      })
    );

    this.configureInterval();

    if (this.settings.syncOnStartup) {
      this.startupSyncTimer = setTimeout(() => {
        this.syncNow().catch(console.error);
      }, 5000);
    }
  }

  onunload() {
    for (const timer of this.modifyTimers?.values() || []) {
      clearTimeout(timer);
    }
    this.modifyTimers?.clear();
    clearTimeout(this.deleteTimer);
    clearTimeout(this.startupSyncTimer);
  }

  scheduleModifyPush(file) {
    const existing = this.modifyTimers.get(file.path);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.modifyTimers.delete(file.path);
      this.pushFile(file).catch(console.error);
    }, MODIFY_DEBOUNCE_MS);
    this.modifyTimers.set(file.path, timer);
  }

  scheduleDeletePush() {
    clearTimeout(this.deleteTimer);
    this.deleteTimer = setTimeout(() => this.pushLocal().catch(console.error), MODIFY_DEBOUNCE_MS);
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
    this.configureInterval();
  }

  configureInterval() {
    if (this.intervalId) {
      window.clearInterval(this.intervalId);
      this.intervalId = null;
    }

    if (!this.settings.autoSync) return;

    const minutes = Math.max(1, Number(this.settings.intervalMinutes) || 10);
    this.intervalId = window.setInterval(() => {
      this.syncNow().catch(console.error);
    }, minutes * 60 * 1000);
    this.registerInterval(this.intervalId);
  }

  ensureConfigured() {
    if (!normalizeServiceUrl(this.settings.serviceUrl) || !this.settings.syncToken) {
      new Notice("Telegram Vault Bridge is not configured.");
      return false;
    }
    return true;
  }

  async request(path, options = {}) {
    const url = `${normalizeServiceUrl(this.settings.serviceUrl)}${path}`;
    const response = await requestUrl({
      url,
      method: options.method || "GET",
      headers: {
        authorization: `Bearer ${this.settings.syncToken}`,
        "content-type": "application/json"
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
      throw: false
    });

    let payload = response.json;
    if (!payload && response.text) {
      try {
        payload = JSON.parse(response.text);
      } catch (_error) {
        payload = { ok: false, error: response.text };
      }
    }

    if (response.status < 200 || response.status >= 300 || payload?.ok === false) {
      throw new Error(payload?.error || `Request failed with status ${response.status}`);
    }

    return payload;
  }

  async ensureFolderForPath(path) {
    const parts = path.split("/");
    parts.pop();

    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPath(current)) {
        await this.app.vault.createFolder(current);
      }
    }
  }

  getLocalFile(path) {
    const file = this.app.vault.getAbstractFileByPath(path);
    return file instanceof TFile ? file : null;
  }

  getSyncableFiles() {
    return this.app.vault.getFiles().filter((file) => shouldSyncPath(file.path));
  }

  async readLocalFile(path) {
    const file = this.getLocalFile(path);
    if (!file) return null;
    const buffer = await this.app.vault.readBinary(file);
    return {
      buffer,
      contentBase64: arrayBufferToBase64(buffer),
      hash: await hashBuffer(buffer)
    };
  }

  async writeLocalFile(path, contentBase64) {
    await this.ensureFolderForPath(path);
    const buffer = base64ToArrayBuffer(contentBase64);
    const file = this.getLocalFile(path);
    if (file) {
      await this.app.vault.modifyBinary(file, buffer);
      return file;
    }
    return this.app.vault.createBinary(path, buffer);
  }

  async deleteLocalFile(path) {
    const file = this.getLocalFile(path);
    if (file) {
      await this.app.vault.delete(file);
      return true;
    }
    return false;
  }

  async deleteRemoteFile(path, sha) {
    await this.request(`/api/sync/file?path=${encodeURIComponent(path)}`, {
      method: "DELETE",
      body: {
        message: `Delete ${path}`,
        sha
      }
    });
  }

  async putRemoteFile(path, local, message, sha) {
    const byteLength = local.buffer.byteLength || 0;

    if (byteLength <= DIRECT_UPLOAD_MAX_BYTES) {
      return this.request(`/api/sync/file?path=${encodeURIComponent(path)}`, {
        method: "PUT",
        body: {
          contentBase64: local.contentBase64,
          message,
          sha
        }
      });
    }

    const uploadId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
    const totalChunks = Math.ceil(byteLength / CHUNK_UPLOAD_BYTES);

    for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
      const start = chunkIndex * CHUNK_UPLOAD_BYTES;
      const end = Math.min(start + CHUNK_UPLOAD_BYTES, byteLength);
      await this.request(`/api/sync/file?path=${encodeURIComponent(path)}`, {
        method: "PUT",
        body: {
          uploadId,
          chunkIndex,
          totalChunks,
          chunkBase64: arrayBufferToBase64(local.buffer.slice(start, end))
        }
      });
    }

    return this.request(`/api/sync/file?path=${encodeURIComponent(path)}`, {
      method: "PUT",
      body: {
        uploadId,
        totalChunks,
        finalize: true,
        message,
        sha
      }
    });
  }

  async reconcileDeletes(remoteFiles) {
    const remoteByPath = new Map(remoteFiles.map((file) => [file.path, file]));
    const knownPaths = new Set([
      ...Object.keys(this.settings.remoteShas || {}),
      ...Object.keys(this.settings.localHashes || {})
    ]);

    let localDeletes = 0;
    let remoteDeletes = 0;

    for (const path of knownPaths) {
      if (!shouldSyncPath(path)) continue;

      const local = await this.readLocalFile(path);
      const remote = remoteByPath.get(path);

      if (!local && !remote) {
        delete this.settings.remoteShas[path];
        delete this.settings.localHashes[path];
        continue;
      }

      if (!local && remote) {
        if (remote.sha === this.settings.remoteShas[path]) {
          await this.deleteRemoteFile(path, remote.sha);
          delete this.settings.remoteShas[path];
          delete this.settings.localHashes[path];
          remoteByPath.delete(path);
          localDeletes += 1;
        } else {
          delete this.settings.remoteShas[path];
          delete this.settings.localHashes[path];
        }
        continue;
      }

      if (local && !remote && this.settings.remoteShas[path]) {
        if (this.settings.localHashes[path] === local.hash) {
          await this.deleteLocalFile(path);
          delete this.settings.remoteShas[path];
          delete this.settings.localHashes[path];
          remoteDeletes += 1;
        } else {
          delete this.settings.remoteShas[path];
        }
      }
    }

    return {
      files: [...remoteByPath.values()],
      localDeletes,
      remoteDeletes
    };
  }

  async pullRemote() {
    if (!this.ensureConfigured()) return;

    const list = await this.request("/api/sync/files");
    const reconciled = await this.reconcileDeletes(list.files || []);

    const pending = reconciled.files.filter((meta) => {
      if (!shouldSyncPath(meta.path)) return false;
      const local = this.getLocalFile(meta.path);
      return this.settings.remoteShas[meta.path] !== meta.sha || !local || local.stat.size !== meta.size;
    });

    const fetched = await mapWithConcurrency(pending, PULL_CONCURRENCY, async (meta) => {
      const remote = await this.request(`/api/sync/file?path=${encodeURIComponent(meta.path)}`);
      return { meta, file: remote.file };
    });

    let changed = 0;
    let conflicts = 0;

    for (const { meta, file: remoteFile } of fetched) {
      const local = await this.readLocalFile(meta.path);
      const remoteBuffer = base64ToArrayBuffer(remoteFile.contentBase64);
      const remoteHash = await hashBuffer(remoteBuffer);

      if (local) {
        const lastLocalHash = this.settings.localHashes[meta.path];
        const localChanged = lastLocalHash && lastLocalHash !== local.hash;

        if (localChanged && local.hash !== remoteHash) {
          const path = conflictPath(meta.path);
          await this.writeLocalFile(path, remoteFile.contentBase64);
          this.settings.remoteShas[path] = remoteFile.sha;
          this.settings.localHashes[path] = remoteHash;
          conflicts += 1;
          continue;
        }
      }

      await this.writeLocalFile(meta.path, remoteFile.contentBase64);
      this.settings.remoteShas[meta.path] = remoteFile.sha;
      this.settings.localHashes[meta.path] = remoteHash;
      changed += 1;
    }

    await this.saveSettings();
    new Notice(
      `Pull complete: ${changed} updated, ${conflicts} conflicts, ${reconciled.remoteDeletes} remote deletes, ${reconciled.localDeletes} local deletes.`
    );
  }

  async pushFile(file) {
    if (!this.ensureConfigured() || !(file instanceof TFile) || !shouldSyncPath(file.path)) return false;

    const local = await this.readLocalFile(file.path);
    if (!local || this.settings.localHashes[file.path] === local.hash) return false;

    let result;
    try {
      result = await this.putRemoteFile(file.path, local, `Sync ${file.path}`, this.settings.remoteShas[file.path]);
    } catch (error) {
      if (!["github_conflict", "github_validation_failed"].includes(error.message)) {
        throw error;
      }

      const remote = await this.request(`/api/sync/file?path=${encodeURIComponent(file.path)}`);
      const remoteFile = remote.file;
      const remoteBuffer = base64ToArrayBuffer(remoteFile.contentBase64);
      const remoteHash = await hashBuffer(remoteBuffer);

      if (remoteHash !== local.hash) {
        const path = conflictPath(file.path);
        await this.writeLocalFile(path, remoteFile.contentBase64);
        this.settings.remoteShas[path] = remoteFile.sha;
        this.settings.localHashes[path] = remoteHash;
      }

      result = await this.putRemoteFile(file.path, local, `Sync ${file.path} after conflict`, remoteFile.sha);
    }

    this.settings.remoteShas[file.path] = result.file.sha;
    this.settings.localHashes[file.path] = local.hash;
    await this.saveSettings();
    return true;
  }

  async pushLocal() {
    if (!this.ensureConfigured()) return;

    let uploaded = 0;
    let deleted = 0;
    const files = this.getSyncableFiles();
    const localPaths = new Set(files.map((file) => file.path));

    for (const path of Object.keys(this.settings.remoteShas || {})) {
      if (!shouldSyncPath(path) || localPaths.has(path)) continue;
      await this.deleteRemoteFile(path, this.settings.remoteShas[path]);
      delete this.settings.remoteShas[path];
      delete this.settings.localHashes[path];
      deleted += 1;
    }

    for (const file of files) {
      if (await this.pushFile(file)) {
        uploaded += 1;
      }
    }

    await this.saveSettings();
    new Notice(`Push complete: ${uploaded} uploaded, ${deleted} deleted.`);
  }

  async syncNow() {
    if (!this.ensureConfigured()) return;

    try {
      await this.pullRemote();
      await this.pushLocal();
    } catch (error) {
      console.error(error);
      new Notice(`Sync failed: ${error.message}`);
    }
  }
}

class TelegramVaultBridgeSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "Telegram Vault Bridge" });

    new Setting(containerEl)
      .setName("Service URL")
      .setDesc("Your deployed Vercel URL, for example https://your-app.vercel.app")
      .addText((text) =>
        text
          .setPlaceholder("https://your-app.vercel.app")
          .setValue(this.plugin.settings.serviceUrl)
          .onChange(async (value) => {
            this.plugin.settings.serviceUrl = normalizeServiceUrl(value);
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Sync token")
      .setDesc("Same value as SYNC_TOKEN in Vercel.")
      .addText((text) =>
        text
          .setPlaceholder("long random token")
          .setValue(this.plugin.settings.syncToken)
          .onChange(async (value) => {
            this.plugin.settings.syncToken = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Auto sync")
      .setDesc("Pull and push files on a timer.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.autoSync).onChange(async (value) => {
          this.plugin.settings.autoSync = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Interval minutes")
      .setDesc("Used when auto sync is enabled.")
      .addText((text) =>
        text.setValue(String(this.plugin.settings.intervalMinutes)).onChange(async (value) => {
          this.plugin.settings.intervalMinutes = Math.max(1, Number(value) || 10);
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Sync on startup")
      .setDesc("Run a full sync shortly after Obsidian opens.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.syncOnStartup).onChange(async (value) => {
          this.plugin.settings.syncOnStartup = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Push on file modify")
      .setDesc("Upload changed files shortly after Obsidian saves them.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.autoPushOnModify).onChange(async (value) => {
          this.plugin.settings.autoPushOnModify = value;
          await this.plugin.saveSettings();
        })
      );

    const status = containerEl.createDiv({ cls: "telegram-vault-bridge-status" });
    status.setText("Commands: Sync now, Pull remote files, Push local files.");
  }
}

module.exports = TelegramVaultBridgePlugin;
