const { Notice, Plugin, PluginSettingTab, Setting, TFile, TFolder, requestUrl } = require("obsidian");

const DEFAULT_SETTINGS = {
  serviceUrl: "",
  syncToken: "",
  autoSync: false,
  syncOnStartup: true,
  autoPushOnModify: true,
  intervalMinutes: 10,
  remoteShas: {},
  localHashes: {},
  localFileStates: {},
  emptyFolders: []
};

const PULL_CONCURRENCY = 6;
const MODIFY_DEBOUNCE_MS = 3000;
const DIRECT_UPLOAD_MAX_BYTES = 3 * 1024 * 1024;
const CHUNK_UPLOAD_BYTES = 768 * 1024;
const REMOTE_EMPTY_FOLDERS_PATH = ".telegram-vault-bridge/folders.json";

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

function createFileState(file) {
  return file ? { mtime: file.stat.mtime, size: file.stat.size } : null;
}

function countPendingChanges(changes) {
  const counts = { new: 0, modified: 0, deleted: 0 };
  for (const change of changes) {
    counts[change.type] += 1;
  }
  return counts;
}

function summarizePendingChanges(changes) {
  if (!changes.length) {
    return "没有待提交的本地改动";
  }

  const counts = countPendingChanges(changes);
  const parts = [];
  if (counts.new) parts.push(`新增 ${counts.new}`);
  if (counts.modified) parts.push(`修改 ${counts.modified}`);
  if (counts.deleted) parts.push(`删除 ${counts.deleted}`);
  return `${changes.length} 个待提交改动：${parts.join("，")}`;
}

function changeTypeLabel(type) {
  if (type === "new") return "新增";
  if (type === "deleted") return "删除";
  return "修改";
}

function changeTypeClass(type) {
  if (type === "new") return "is-new";
  if (type === "deleted") return "is-deleted";
  return "is-modified";
}

function uniqueSortedPaths(paths) {
  return [...new Set((paths || []).filter((path) => typeof path === "string" && shouldSyncPath(path)))].sort((a, b) =>
    a.localeCompare(b)
  );
}

function byDepthAsc(left, right) {
  return left.split("/").length - right.split("/").length || left.localeCompare(right);
}

function byDepthDesc(left, right) {
  return right.split("/").length - left.split("/").length || right.localeCompare(left);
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
    this.syncQueue = null;
    this.syncState = {
      visible: false,
      tone: "idle",
      detail: "等待同步",
      pendingChanges: [],
      pendingLoaded: false,
      logs: []
    };

    this.createStatusBar();
    this.createSyncPanel();
    this.createMobileLauncher();
    this.renderSyncState();
    this.schedulePendingRefresh();

    this.ribbonIconEl = this.addRibbonIcon("refresh-cw", "Sync Telegram Vault Bridge", () => {
      this.syncNow();
    });
    this.ribbonIconEl.addClass("telegram-vault-bridge-ribbon");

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

    this.addCommand({
      id: "show-sync-panel",
      name: "Show sync status panel",
      callback: () => {
        this.showSyncPanel();
        this.schedulePendingRefresh(true);
      }
    });

    this.addSettingTab(new TelegramVaultBridgeSettingTab(this.app, this));

    this.registerEvent(
      this.app.vault.on("create", (entry) => {
        if (!this.settings.autoPushOnModify || !shouldSyncPath(entry.path)) {
          this.schedulePendingRefresh();
          return;
        }
        this.schedulePendingRefresh();
        if (entry instanceof TFile) {
          this.scheduleModifyPush(entry);
          return;
        }
        if (entry instanceof TFolder) {
          this.scheduleFullPush();
        }
      })
    );

    this.registerEvent(
      this.app.vault.on("modify", (entry) => {
        if (!this.settings.autoPushOnModify || !(entry instanceof TFile) || !shouldSyncPath(entry.path)) {
          this.schedulePendingRefresh();
          return;
        }
        this.schedulePendingRefresh();
        this.scheduleModifyPush(entry);
      })
    );

    this.registerEvent(
      this.app.vault.on("delete", (entry) => {
        if (!this.settings.autoPushOnModify || !shouldSyncPath(entry.path)) {
          this.schedulePendingRefresh();
          return;
        }
        this.schedulePendingRefresh();
        this.scheduleFullPush();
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
    clearTimeout(this.pendingRefreshTimer);
    clearTimeout(this.startupSyncTimer);
    this.syncOverlayEl?.remove();
    this.syncPanelEl?.remove();
    this.syncMobileLauncherEl?.remove();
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

  scheduleFullPush() {
    clearTimeout(this.deleteTimer);
    this.deleteTimer = setTimeout(() => this.pushLocal().catch(console.error), MODIFY_DEBOUNCE_MS);
  }

  createStatusBar() {
    this.statusBarEl = this.addStatusBarItem();
    this.statusBarEl.addClass("telegram-vault-bridge-statusbar");
    this.registerDomEvent(this.statusBarEl, "click", () => this.toggleSyncPanel(true));
  }

  createSyncPanel() {
    const overlay = document.createElement("div");
    overlay.className = "telegram-vault-bridge-overlay is-hidden";

    const backdrop = document.createElement("button");
    backdrop.className = "telegram-vault-bridge-overlay__backdrop";
    backdrop.type = "button";
    backdrop.setAttribute("aria-label", "Close sync panel");
    this.registerDomEvent(backdrop, "click", () => this.hideSyncPanel());

    const panel = document.createElement("div");
    panel.className = "telegram-vault-bridge-panel";

    const grabber = document.createElement("div");
    grabber.className = "telegram-vault-bridge-panel__grabber";
    panel.appendChild(grabber);

    const header = document.createElement("div");
    header.className = "telegram-vault-bridge-panel__header";

    const titleWrap = document.createElement("div");
    titleWrap.className = "telegram-vault-bridge-panel__title-wrap";

    const title = document.createElement("div");
    title.className = "telegram-vault-bridge-panel__title";
    titleWrap.appendChild(title);

    const detail = document.createElement("div");
    detail.className = "telegram-vault-bridge-panel__detail";
    titleWrap.appendChild(detail);

    const closeButton = document.createElement("button");
    closeButton.className = "telegram-vault-bridge-panel__close";
    closeButton.type = "button";
    closeButton.setText("关闭");
    this.registerDomEvent(closeButton, "click", () => this.hideSyncPanel());

    header.appendChild(titleWrap);
    header.appendChild(closeButton);

    const summary = document.createElement("div");
    summary.className = "telegram-vault-bridge-panel__summary";

    const changesSection = document.createElement("div");
    changesSection.className = "telegram-vault-bridge-panel__section";

    const changesLabel = document.createElement("div");
    changesLabel.className = "telegram-vault-bridge-panel__label";
    changesLabel.setText("待提交改动");
    changesSection.appendChild(changesLabel);

    const changes = document.createElement("div");
    changes.className = "telegram-vault-bridge-panel__changes";
    changesSection.appendChild(changes);

    const logsSection = document.createElement("div");
    logsSection.className = "telegram-vault-bridge-panel__section";

    const logsLabel = document.createElement("div");
    logsLabel.className = "telegram-vault-bridge-panel__label";
    logsLabel.setText("同步日志");
    logsSection.appendChild(logsLabel);

    const logs = document.createElement("div");
    logs.className = "telegram-vault-bridge-panel__logs";
    logsSection.appendChild(logs);

    panel.appendChild(header);
    panel.appendChild(summary);
    panel.appendChild(changesSection);
    panel.appendChild(logsSection);

    overlay.appendChild(backdrop);
    overlay.appendChild(panel);
    document.body.appendChild(overlay);

    this.syncOverlayEl = overlay;
    this.syncPanelEl = panel;
    this.syncPanelTitleEl = title;
    this.syncPanelDetailEl = detail;
    this.syncPanelSummaryEl = summary;
    this.syncPanelChangesEl = changes;
    this.syncPanelLogsEl = logs;
  }

  createMobileLauncher() {
    const button = document.createElement("button");
    button.className = "telegram-vault-bridge-mobile-launcher";
    button.type = "button";

    const label = document.createElement("span");
    label.className = "telegram-vault-bridge-mobile-launcher__label";
    button.appendChild(label);

    this.registerDomEvent(button, "click", () => {
      this.showSyncPanel();
      this.schedulePendingRefresh(true);
    });

    document.body.appendChild(button);
    this.syncMobileLauncherEl = button;
    this.syncMobileLauncherLabelEl = label;
  }

  getStatusText() {
    const pendingCount = this.syncState.pendingChanges.length;
    if (this.syncState.tone === "syncing") return "同步中";
    if (this.syncState.tone === "error") return "同步失败";
    if (pendingCount) return `${pendingCount} 个待提交`;
    return "已同步";
  }

  showSyncPanel() {
    this.syncState.visible = true;
    this.renderSyncState();
  }

  hideSyncPanel() {
    this.syncState.visible = false;
    this.renderSyncState();
  }

  toggleSyncPanel(refreshPending = false) {
    if (this.syncState.visible) {
      this.hideSyncPanel();
      return;
    }
    this.showSyncPanel();
    if (refreshPending) {
      this.schedulePendingRefresh(true);
    }
  }

  renderSyncState() {
    const statusText = this.getStatusText();

    if (this.statusBarEl) {
      this.statusBarEl.setText(`Vault Sync: ${statusText}`);
    }

    if (this.ribbonIconEl) {
      const pendingCount = this.syncState.pendingChanges.length;
      this.ribbonIconEl.classList.toggle("is-syncing", this.syncState.tone === "syncing");
      this.ribbonIconEl.classList.toggle("is-error", this.syncState.tone === "error");
      this.ribbonIconEl.classList.toggle("has-pending", this.syncState.tone !== "syncing" && pendingCount > 0);
      this.ribbonIconEl.setAttribute("aria-label", `Telegram Vault Bridge: ${statusText}`);
      this.ribbonIconEl.setAttribute("title", `Telegram Vault Bridge: ${statusText}`);
    }

    if (this.syncMobileLauncherEl) {
      this.syncMobileLauncherEl.classList.toggle("is-hidden", this.syncState.visible);
      this.syncMobileLauncherEl.classList.toggle("is-syncing", this.syncState.tone === "syncing");
      this.syncMobileLauncherEl.classList.toggle("is-error", this.syncState.tone === "error");
      this.syncMobileLauncherLabelEl.setText(statusText);
    }

    if (!this.syncOverlayEl || !this.syncPanelEl) return;

    const titleMap = {
      idle: "同步状态",
      syncing: "正在同步",
      success: "同步完成",
      error: "同步失败"
    };

    this.syncOverlayEl.classList.toggle("is-hidden", !this.syncState.visible);
    this.syncPanelEl.classList.toggle("is-syncing", this.syncState.tone === "syncing");
    this.syncPanelEl.classList.toggle("is-success", this.syncState.tone === "success");
    this.syncPanelEl.classList.toggle("is-error", this.syncState.tone === "error");

    this.syncPanelTitleEl.setText(titleMap[this.syncState.tone] || titleMap.idle);
    this.syncPanelDetailEl.setText(this.syncState.detail || "等待同步");
    this.syncPanelSummaryEl.setText(
      this.syncState.pendingLoaded ? summarizePendingChanges(this.syncState.pendingChanges) : "正在检查本地改动…"
    );

    this.syncPanelChangesEl.empty();
    if (!this.syncState.pendingLoaded) {
      const empty = document.createElement("div");
      empty.className = "telegram-vault-bridge-panel__empty";
      empty.setText("正在检查本地改动…");
      this.syncPanelChangesEl.appendChild(empty);
    } else if (!this.syncState.pendingChanges.length) {
      const empty = document.createElement("div");
      empty.className = "telegram-vault-bridge-panel__empty";
      empty.setText("没有待提交的本地改动。");
      this.syncPanelChangesEl.appendChild(empty);
    } else {
      for (const change of this.syncState.pendingChanges) {
        const item = document.createElement("div");
        item.className = "telegram-vault-bridge-panel__change";

        const badge = document.createElement("span");
        badge.className = `telegram-vault-bridge-panel__badge ${changeTypeClass(change.type)}`;
        badge.setText(changeTypeLabel(change.type));

        const path = document.createElement("span");
        path.className = "telegram-vault-bridge-panel__path";
        path.setText(change.path);

        item.appendChild(badge);
        item.appendChild(path);
        this.syncPanelChangesEl.appendChild(item);
      }
    }

    this.syncPanelLogsEl.empty();
    if (!this.syncState.logs.length) {
      const empty = document.createElement("div");
      empty.className = "telegram-vault-bridge-panel__empty";
      empty.setText("还没有同步记录。");
      this.syncPanelLogsEl.appendChild(empty);
      return;
    }

    for (const log of this.syncState.logs) {
      const row = document.createElement("div");
      row.className = "telegram-vault-bridge-panel__log";
      row.setText(`[${log.time}] ${log.message}`);
      this.syncPanelLogsEl.appendChild(row);
    }
  }

  setSyncState(patch) {
    Object.assign(this.syncState, patch);
    this.renderSyncState();
  }

  pushSyncLog(message) {
    const time = new Date().toLocaleTimeString("zh-CN", { hour12: false });
    this.syncState.logs = [...this.syncState.logs.slice(-7), { time, message }];
    this.renderSyncState();
  }

  schedulePendingRefresh(showPanel = false) {
    clearTimeout(this.pendingRefreshTimer);
    this.pendingRefreshTimer = setTimeout(() => {
      this.refreshPendingChanges(showPanel).catch(console.error);
    }, 600);
  }

  async refreshPendingChanges(showPanel = false) {
    if (showPanel) {
      this.showSyncPanel();
    }
    this.setSyncState({ pendingLoaded: false });
    const pendingChanges = await this.collectPendingChanges();
    this.setSyncState({ pendingChanges, pendingLoaded: true });
    return pendingChanges;
  }

  async collectPendingChanges() {
    const changes = [];
    const files = this.getSyncableFiles().sort((left, right) => left.path.localeCompare(right.path));
    const localPaths = new Set();

    for (const file of files) {
      localPaths.add(file.path);
      const previousHash = this.settings.localHashes[file.path];

      if (!previousHash) {
        changes.push({ type: "new", path: file.path });
        continue;
      }

      const previousState = this.settings.localFileStates[file.path];
      const statChanged =
        !previousState || previousState.mtime !== file.stat.mtime || previousState.size !== file.stat.size;

      if (!statChanged) continue;

      const local = await this.readLocalFile(file.path);
      if (local && local.hash !== previousHash) {
        changes.push({ type: "modified", path: file.path });
      } else if (local) {
        this.settings.localFileStates[file.path] = createFileState(local.file);
      }
    }

    for (const path of Object.keys(this.settings.remoteShas || {}).sort((left, right) => left.localeCompare(right))) {
      if (!shouldSyncPath(path) || localPaths.has(path)) continue;
      changes.push({ type: "deleted", path });
    }

    const localFolderPaths = new Set(this.getFolderMetadataPaths());
    const trackedFolderPaths = new Set(this.getTrackedEmptyFolders());

    for (const path of [...localFolderPaths].sort((left, right) => left.localeCompare(right))) {
      if (!trackedFolderPaths.has(path)) {
        changes.push({ type: "new", path: `${path}/` });
      }
    }

    for (const path of [...trackedFolderPaths].sort((left, right) => left.localeCompare(right))) {
      if (!localFolderPaths.has(path)) {
        changes.push({ type: "deleted", path: `${path}/` });
      }
    }

    return changes;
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

  getSyncableFolders() {
    return this.app.vault
      .getAllLoadedFiles()
      .filter((entry) => entry instanceof TFolder && shouldSyncPath(entry.path));
  }

  getFolderMetadataPaths() {
    const files = this.getSyncableFiles();
    const filePaths = files.map((file) => file.path);
    return this.getSyncableFolders()
      .map((folder) => folder.path)
      .filter((folderPath) => !filePaths.some((filePath) => filePath.startsWith(`${folderPath}/`)))
      .sort((a, b) => a.localeCompare(b));
  }

  getTrackedEmptyFolders() {
    return uniqueSortedPaths(this.settings.emptyFolders || []);
  }

  async readLocalFile(path) {
    const file = this.getLocalFile(path);
    if (!file) return null;
    const buffer = await this.app.vault.readBinary(file);
    return {
      file,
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
      return this.getLocalFile(path);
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

  getLocalFolder(path) {
    const folder = this.app.vault.getAbstractFileByPath(path);
    return folder instanceof TFolder ? folder : null;
  }

  async ensureLocalFolder(path) {
    const existing = this.app.vault.getAbstractFileByPath(path);
    if (existing instanceof TFolder) {
      return existing;
    }
    if (existing) {
      return null;
    }

    await this.ensureFolderForPath(`${path}/__folder__`);
    return this.getLocalFolder(path);
  }

  async deleteLocalFolderIfEmpty(path) {
    const folder = this.getLocalFolder(path);
    if (!folder || folder.children.length > 0) {
      return false;
    }
    await this.app.vault.delete(folder);
    return true;
  }

  async pruneEmptyAncestorFolders(path, protectedPaths = new Set()) {
    const parts = path.split("/");
    let deletedCount = 0;
    while (parts.length > 1) {
      parts.pop();
      const parentPath = parts.join("/");
      if (!parentPath || protectedPaths.has(parentPath)) {
        continue;
      }
      const deleted = await this.deleteLocalFolderIfEmpty(parentPath);
      if (!deleted) {
        break;
      }
      deletedCount += 1;
    }
    return deletedCount;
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

  rememberSyncedFile(path, sha, hash, file) {
    this.settings.remoteShas[path] = sha;
    this.settings.localHashes[path] = hash;
    this.settings.localFileStates[path] = createFileState(file);
  }

  forgetTrackedFile(path) {
    delete this.settings.remoteShas[path];
    delete this.settings.localHashes[path];
    delete this.settings.localFileStates[path];
  }

  async readRemoteEmptyFolders() {
    try {
      const remote = await this.request(`/api/sync/file?path=${encodeURIComponent(REMOTE_EMPTY_FOLDERS_PATH)}`);
      const parsed = JSON.parse(remote.file.content || "{}");
      return uniqueSortedPaths(Array.isArray(parsed) ? parsed : parsed.folders || []);
    } catch (error) {
      if (error.message === "not_found") {
        return [];
      }
      throw error;
    }
  }

  async writeRemoteEmptyFolders(paths) {
    const folders = uniqueSortedPaths(paths);
    if (!folders.length) {
      try {
        await this.request(`/api/sync/file?path=${encodeURIComponent(REMOTE_EMPTY_FOLDERS_PATH)}`, {
          method: "DELETE",
          body: {
            message: "Delete empty folder manifest"
          }
        });
      } catch (error) {
        if (error.message !== "not_found") {
          throw error;
        }
      }
      return;
    }

    await this.request(`/api/sync/file?path=${encodeURIComponent(REMOTE_EMPTY_FOLDERS_PATH)}`, {
      method: "PUT",
      body: {
        content: `${JSON.stringify({ version: 1, folders }, null, 2)}\n`,
        message: "Update empty folder manifest"
      }
    });
  }

  async reconcileEmptyFolders(remoteFolders) {
    const trackedFolders = new Set(this.getTrackedEmptyFolders());
    const localFolders = new Set(this.getFolderMetadataPaths());
    const remoteFolderSet = new Set(uniqueSortedPaths(remoteFolders));

    const remoteDeletes = [];
    const localCreates = [];
    const localDeletes = [];

    for (const path of remoteFolderSet) {
      if (!localFolders.has(path) && trackedFolders.has(path)) {
        remoteDeletes.push(path);
      } else if (!localFolders.has(path)) {
        localCreates.push(path);
      }
    }

    for (const path of trackedFolders) {
      if (localFolders.has(path) && !remoteFolderSet.has(path)) {
        localDeletes.push(path);
      }
    }

    const nextRemoteFolders = uniqueSortedPaths(
      [...remoteFolderSet].filter((path) => !remoteDeletes.includes(path))
    );
    const protectedFolders = new Set(nextRemoteFolders);

    for (const path of localCreates.sort(byDepthAsc)) {
      await this.ensureLocalFolder(path);
    }

    let deletedLocally = 0;
    for (const path of localDeletes.sort(byDepthDesc)) {
      const deleted = await this.deleteLocalFolderIfEmpty(path);
      if (deleted) {
        deletedLocally += 1;
        deletedLocally += await this.pruneEmptyAncestorFolders(path, protectedFolders);
      }
    }

    if (remoteDeletes.length) {
      await this.writeRemoteEmptyFolders(nextRemoteFolders);
    }

    this.settings.emptyFolders = nextRemoteFolders;
    return {
      localCreates: localCreates.length,
      localDeletes: deletedLocally,
      remoteDeletes: remoteDeletes.length,
      folders: nextRemoteFolders
    };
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
        this.forgetTrackedFile(path);
        continue;
      }

      if (!local && remote) {
        if (remote.sha === this.settings.remoteShas[path]) {
          await this.deleteRemoteFile(path, remote.sha);
          this.forgetTrackedFile(path);
          remoteByPath.delete(path);
          localDeletes += 1;
        } else {
          this.forgetTrackedFile(path);
        }
        continue;
      }

      if (local && !remote && this.settings.remoteShas[path]) {
        if (this.settings.localHashes[path] === local.hash) {
          await this.deleteLocalFile(path);
          this.forgetTrackedFile(path);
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

  async pullRemoteInternal() {
    const remoteEmptyFolders = await this.readRemoteEmptyFolders();
    const reconciledFolders = await this.reconcileEmptyFolders(remoteEmptyFolders);
    const list = await this.request("/api/sync/files");
    const reconciled = await this.reconcileDeletes(list.files || []);

    const pending = reconciled.files.filter((meta) => {
      if (!shouldSyncPath(meta.path)) return false;
      const local = this.getLocalFile(meta.path);
      return this.settings.remoteShas[meta.path] !== meta.sha || !local || local.stat.size !== meta.size;
    });

    this.pushSyncLog(`检测到 ${pending.length} 个远端候选变更。`);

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
          const conflictFile = await this.writeLocalFile(path, remoteFile.contentBase64);
          this.rememberSyncedFile(path, remoteFile.sha, remoteHash, conflictFile);
          conflicts += 1;
          continue;
        }
      }

      const writtenFile = await this.writeLocalFile(meta.path, remoteFile.contentBase64);
      this.rememberSyncedFile(meta.path, remoteFile.sha, remoteHash, writtenFile);
      changed += 1;
    }

    await this.saveSettings();
    return {
      changed,
      conflicts,
      folderCreates: reconciledFolders.localCreates,
      folderLocalDeletes: reconciledFolders.localDeletes,
      folderRemoteDeletes: reconciledFolders.remoteDeletes,
      remoteDeletes: reconciled.remoteDeletes,
      localDeletes: reconciled.localDeletes
    };
  }

  async pullRemote() {
    return this.runSyncAction("正在拉取远端变更…", async () => {
      const result = await this.pullRemoteInternal();
      const pending = await this.refreshPendingChanges();
      const message = `拉取完成：更新 ${result.changed}，冲突 ${result.conflicts}，远端删除 ${result.remoteDeletes}，本地删除 ${result.localDeletes}，新建空文件夹 ${result.folderCreates}，删除本地空文件夹 ${result.folderLocalDeletes}。`;
      this.pushSyncLog(message);
      this.setSyncState({
        tone: "success",
        detail: pending.length ? `${message} 仍有 ${pending.length} 个待提交改动。` : message
      });
      new Notice(message);
      return result;
    });
  }

  async pushFileInternal(file) {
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
        const conflictFile = await this.writeLocalFile(path, remoteFile.contentBase64);
        this.rememberSyncedFile(path, remoteFile.sha, remoteHash, conflictFile);
      }

      result = await this.putRemoteFile(file.path, local, `Sync ${file.path} after conflict`, remoteFile.sha);
    }

    this.rememberSyncedFile(file.path, result.file.sha, local.hash, local.file);
    await this.saveSettings();
    return true;
  }

  async pushFile(file) {
    const reason = file?.path ? `正在上传 ${file.path}…` : "正在上传本地改动…";
    return this.runSyncAction(reason, async () => {
      const uploaded = await this.pushFileInternal(file);
      const pending = await this.refreshPendingChanges();
      const message = uploaded ? `已上传 ${file.path}。` : `${file.path} 没有需要上传的变化。`;
      this.pushSyncLog(message);
      this.setSyncState({
        tone: "success",
        detail: pending.length ? `${message} 当前还有 ${pending.length} 个待提交改动。` : message
      });
      return uploaded;
    });
  }

  async pushLocalInternal() {
    let uploaded = 0;
    let deleted = 0;
    const files = this.getSyncableFiles();
    const localPaths = new Set(files.map((file) => file.path));

    for (const path of Object.keys(this.settings.remoteShas || {})) {
      if (!shouldSyncPath(path) || localPaths.has(path)) continue;
      await this.deleteRemoteFile(path, this.settings.remoteShas[path]);
      this.forgetTrackedFile(path);
      deleted += 1;
    }

    for (const file of files) {
      if (await this.pushFileInternal(file)) {
        uploaded += 1;
      }
    }

    const folders = this.getFolderMetadataPaths();
    await this.writeRemoteEmptyFolders(folders);
    this.settings.emptyFolders = folders;

    await this.saveSettings();
    return { uploaded, deleted, folders: folders.length };
  }

  async pushLocal() {
    return this.runSyncAction("正在上传本地改动…", async () => {
      const result = await this.pushLocalInternal();
      const pending = await this.refreshPendingChanges();
      const message = `推送完成：上传 ${result.uploaded}，删除 ${result.deleted}，空文件夹 ${result.folders}。`;
      this.pushSyncLog(message);
      this.setSyncState({
        tone: "success",
        detail: pending.length ? `${message} 仍有 ${pending.length} 个待提交改动。` : message
      });
      new Notice(message);
      return result;
    });
  }

  async syncNow() {
    return this.runSyncAction("正在检查本地改动…", async () => {
      const pendingBefore = await this.refreshPendingChanges(true);
      this.pushSyncLog(`同步前状态：${summarizePendingChanges(pendingBefore)}`);
      this.setSyncState({ tone: "syncing", detail: "正在拉取远端变更…" });
      const pullResult = await this.pullRemoteInternal();
      this.pushSyncLog(
        `拉取完成：更新 ${pullResult.changed}，冲突 ${pullResult.conflicts}，远端删除 ${pullResult.remoteDeletes}，本地删除 ${pullResult.localDeletes}，新建空文件夹 ${pullResult.folderCreates}，删除本地空文件夹 ${pullResult.folderLocalDeletes}。`
      );
      this.setSyncState({ tone: "syncing", detail: "正在上传本地改动…" });
      const pushResult = await this.pushLocalInternal();
      this.pushSyncLog(`推送完成：上传 ${pushResult.uploaded}，删除 ${pushResult.deleted}，空文件夹 ${pushResult.folders}。`);

      const pendingAfter = await this.refreshPendingChanges(true);
      const message = pendingAfter.length
        ? `同步完成，但还有 ${pendingAfter.length} 个待提交改动。`
        : "同步完成，当前没有待提交改动。";

      this.pushSyncLog(message);
      this.setSyncState({ tone: "success", detail: message });
      new Notice(message);
    });
  }

  async runSyncAction(startDetail, runner) {
    if (!this.ensureConfigured()) return null;

    const previous = this.syncQueue || Promise.resolve();
    let resolveCurrent;
    const current = new Promise((resolve) => {
      resolveCurrent = resolve;
    });
    this.syncQueue = current;

    await previous.catch(() => {});
    this.setSyncState({
      tone: "syncing",
      detail: startDetail,
      logs: []
    });
    this.showSyncPanel();

    try {
      return await runner();
    } catch (error) {
      console.error(error);
      this.pushSyncLog(`失败：${error.message}`);
      await this.refreshPendingChanges(true);
      this.setSyncState({
        tone: "error",
        detail: `同步失败：${error.message}`
      });
      new Notice(`Sync failed: ${error.message}`);
      return null;
    } finally {
      resolveCurrent();
      if (this.syncQueue === current) {
        this.syncQueue = null;
      }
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
