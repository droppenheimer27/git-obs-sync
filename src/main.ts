import {
  Plugin,
  PluginSettingTab,
  Setting,
  Notice,
  SecretComponent,
  requestUrl,
  arrayBufferToBase64,
  TFolder,
  type App,
} from "obsidian";
import * as v from "valibot";
import { GitHub } from "./github";
import { ConnectModal, ResolveModal, StatusModal } from "./dialogs";
import {
  checkedRead,
  isHidden,
  messageOf,
  repoName,
  SyncError,
  type Conflict,
  type Mode,
  type RepoName,
  type Result,
} from "./model";
import { SyncQueue, type Pending, type QueueHost } from "./queue";
import { deviceState, pack, settings, unpack, type Link } from "./state";
import { inspect, previewMatches, synchronize, type Preview } from "./sync";
import { DeviceVault } from "./vault";

const deviceKey = "git-obs-sync:device:v1";
const disconnected = "Connect a private repository in Settings → Git Obs Sync.";

export default class GitObsSync extends Plugin {
  private queue: SyncQueue | null = null;
  private bar: HTMLElement | null = null;
  private files!: DeviceVault;
  private result: Result | null = null;
  private alive = false;
  private connecting = false;
  private running = false;
  private lastResume = 0;
  link: Link | null = null;
  status = disconnected;
  get busy() {
    return this.connecting || this.running;
  }

  override async onload() {
    this.alive = true;
    this.files = new DeviceVault(this.app, () => this.alive);
    this.bar = this.addStatusBarItem();
    this.bar.addClass("gos-status");
    this.registerDomEvent(this.bar, "click", () => this.showStatus());
    this.addSettingTab(new SyncSettings(this.app, this));
    this.addRibbonIcon("download", "Pull from GitHub", () => this.run("pull"));
    this.addRibbonIcon("refresh-cw", "Git Obs Sync status", () =>
      this.showStatus(),
    );
    this.addCommand({
      id: "pull",
      name: "Pull",
      callback: () => this.run("pull"),
    });
    this.addCommand({
      id: "sync-now",
      name: "Sync now",
      callback: () => this.run("sync"),
    });
    this.addCommand({
      id: "status",
      name: "Show status and conflicts",
      callback: () => this.showStatus(),
    });
    const stored: unknown = await this.loadData();
    const parsed = v.safeParse(settings, stored);
    const device = v.safeParse(
      deviceState,
      this.app.loadLocalStorage(deviceKey),
    );
    const saved = parsed.success ? parsed.output : null;
    const pending = device.success ? device.output : null;
    this.show("Connect");
    this.app.workspace.onLayoutReady(() => {
      if (!this.alive) return;
      this.watch();
      if (
        saved &&
        pending &&
        saved.id === pending.id &&
        saved.branch === pending.branch
      ) {
        this.attach(unpack(saved), pending);
        this.resume();
      } else if (stored) {
        this.show("Reconnect");
        new Notice("Git Obs Sync: Reconnect this vault before syncing.");
      }
    });
  }
  override onunload() {
    this.alive = false;
    this.queue?.stop();
    this.queue = null;
  }

  private watch() {
    const vault = this.app.vault;
    const tracked = (path: string) =>
      !!path && !isHidden(path, vault.configDir) && !this.files.ownWrite(path);
    const removed = (path: string, folder: boolean): string[] =>
      folder
        ? [...(this.link?.history.base.keys() ?? [])].filter((p) =>
            p.startsWith(path + "/"),
          )
        : [path];
    this.registerEvent(
      this.app.workspace.on("editor-change", (_, info) => {
        if (info.file && tracked(info.file.path)) this.queue?.change();
      }),
    );
    this.registerEvent(
      vault.on("modify", (file) => {
        if (tracked(file.path)) this.queue?.change();
      }),
    );
    this.registerEvent(
      vault.on("create", (file) => {
        if (!(file instanceof TFolder) && tracked(file.path))
          this.queue?.change();
      }),
    );
    this.registerEvent(
      vault.on("delete", (file) => {
        if (tracked(file.path))
          this.queue?.change(removed(file.path, file instanceof TFolder));
      }),
    );
    this.registerEvent(
      vault.on("rename", (file, old) => {
        if (tracked(file.path) || tracked(old))
          this.queue?.change(
            tracked(old) ? removed(old, file instanceof TFolder) : [],
          );
      }),
    );
    this.registerDomEvent(document, "visibilitychange", () => {
      if (document.visibilityState === "hidden") void this.queue?.background();
      else this.resume();
    });
    this.registerDomEvent(
      window,
      "pagehide",
      () => void this.queue?.background(),
    );
    this.registerDomEvent(window, "focus", () => this.resume());
    this.registerDomEvent(window, "online", () => void this.queue?.resume());
  }
  private resume() {
    if (
      !this.queue ||
      document.visibilityState === "hidden" ||
      Date.now() - this.lastResume < 1500
    )
      return;
    this.lastResume = Date.now();
    void this.queue.resume();
  }
  private hub(repository: RepoName, secret: string) {
    return new GitHub(
      repository,
      () => this.app.secretStorage.getSecret(secret),
      (request) => requestUrl({ ...request, throw: false }),
      (data) => arrayBufferToBase64(data.buffer),
      this.files.configDir,
      () => this.alive,
    );
  }
  private writeDevice(link: Link, pending: Pending) {
    this.app.saveLocalStorage(deviceKey, {
      id: link.history.id,
      branch: link.history.branch,
      due: pending.due,
      deleted: pending.deleted,
    });
  }
  private attach(link: Link, pending: Pending) {
    this.link = link;
    const hub = this.hub(link.repository, link.secret);
    this.queue = new SyncQueue(
      {
        persist: (state) => this.writeDevice(link, state),
        report: (result, manual) => this.report(result, manual),
        run: async (mode, deleted, resolution) => {
          this.running = true;
          try {
            await this.files.flushEditors();
            return await synchronize(this.files, hub, link.history, {
              mode,
              deleted,
              ...(resolution ? { resolution } : {}),
              checkpoint: async (history) => {
                if (!this.alive || this.link !== link)
                  throw new SyncError("Sync stopped.");
                const snapshot = { ...history, base: new Map(history.base) };
                await this.saveData(pack({ ...link, history: snapshot }));
                link.history = snapshot;
              },
            });
          } finally {
            this.running = false;
          }
        },
      },
      pending,
    );
  }
  async preview(value: string, secret: string, refresh: () => void) {
    if (this.busy || this.link) return;
    const parsed = v.safeParse(repoName, value.trim());
    if (!parsed.success) {
      new Notice("Enter the repository as owner/name.");
      return;
    }
    if (!secret) {
      new Notice("Select a GitHub token.");
      return;
    }
    this.connecting = true;
    try {
      const data = await inspect(this.files, this.hub(parsed.output, secret));
      if (!this.alive) return;
      new ConnectModal(
        this.app,
        parsed.output,
        data,
        () => void this.connect(parsed.output, secret, data, refresh),
      ).open();
    } catch (error) {
      new Notice(messageOf(error), 8000);
    } finally {
      this.connecting = false;
    }
  }
  private async connect(
    repository: RepoName,
    secret: string,
    review: Preview,
    refresh: () => void,
  ) {
    if (this.busy || this.link || !this.alive) return;
    this.connecting = true;
    try {
      const current = await inspect(this.files, this.hub(repository, secret));
      if (!previewMatches(current, review))
        throw new SyncError("Files changed. Review first sync again.");
      const { id, branch, kind } = current.remote;
      const link: Link = {
        repository,
        secret,
        history: {
          id,
          branch,
          initialized: kind === "ready",
          head: current.remote.kind === "ready" ? current.remote.head : null,
          base: new Map(),
          outgoing: [],
        },
      };
      const pending = { deleted: [], due: Date.now() };
      await this.saveData(pack(link));
      if (!this.alive) return;
      this.writeDevice(link, pending);
      this.attach(link, pending);
      refresh();
      await this.queue?.request("sync", true);
    } catch (error) {
      new Notice(messageOf(error), 8000);
    } finally {
      this.connecting = false;
      refresh();
    }
  }
  async disconnect() {
    if (this.busy) {
      new Notice("Wait for the current sync to finish.");
      return;
    }
    this.queue?.stop();
    this.queue = null;
    this.link = null;
    this.result = null;
    this.app.saveLocalStorage(deviceKey, null);
    await this.saveData(null);
    this.show("Connect");
  }
  private show(short: string, status = disconnected) {
    this.status = status;
    this.bar?.setText("Git · " + short);
    this.bar?.setAttribute("aria-label", status);
  }
  private report(event: Parameters<QueueHost["report"]>[0], manual: boolean) {
    if (event === "busy") {
      this.show("Syncing", "Sync in progress…");
      return;
    }
    if (event === "waiting") {
      this.show("Pending", "Local edits are waiting to sync.");
      return;
    }
    const previous = this.status;
    if (event instanceof SyncError) {
      this.show("Retry", event.message);
      if (manual || event.retryMs === null)
        new Notice("Git Obs Sync: " + event.message, 7000);
      return;
    }
    const last = this.result;
    this.result = event;
    const { conflicts, skipped, pending, pulled, sent } = event;
    const warning = conflicts.length + skipped.length;
    const summary = [
      pulled + " received",
      sent + " sent",
      pending + " pending",
      conflicts.length + " conflicts",
      skipped.length + " skipped",
    ].join(" · ");
    this.show(
      warning ? "Review " + warning : pending ? "Pending" : "Synced",
      summary,
    );
    if (
      manual ||
      (warning &&
        previous !== summary &&
        (last?.conflicts.length !== conflicts.length ||
          last?.skipped.length !== skipped.length))
    )
      new Notice(
        "Git Obs Sync: " +
          summary +
          (warning ? ". Open status to review." : ""),
        7000,
      );
  }
  run(mode: Mode) {
    if (!this.queue) {
      new Notice(disconnected);
      return;
    }
    void this.queue.request(mode, true);
  }
  showStatus() {
    if (!this.queue) {
      new Notice(disconnected);
      return;
    }
    new StatusModal(
      this.app,
      this.status,
      this.result,
      (c) => void this.reviewConflict(c),
      (mode) => this.run(mode),
    ).open();
  }
  private async reviewConflict(conflict: Conflict) {
    const link = this.link;
    if (!link || this.busy) {
      new Notice("Wait for the current sync to finish.");
      return;
    }
    try {
      const { path, local, remote } = conflict;
      const a = local ? await checkedRead(this.files, path, local) : null;
      const b = remote
        ? await this.hub(link.repository, link.secret).read(remote)
        : null;
      if (link !== this.link || !this.alive) return;
      new ResolveModal(this.app, conflict, a, b, (choice) => {
        if (link === this.link)
          void this.queue?.request("sync", true, { ...conflict, choice });
      }).open();
    } catch (error) {
      new Notice(messageOf(error));
    }
  }
}

class SyncSettings extends PluginSettingTab {
  private repo = "";
  private secret = "";
  constructor(
    app: App,
    private readonly sync: GitObsSync,
  ) {
    super(app, sync);
  }
  override display() {
    const { containerEl: body, sync } = this;
    body.empty();
    const link = sync.link;
    if (link) {
      new Setting(body)
        .setName(link.repository)
        .setDesc(link.history.branch + " · " + sync.status)
        .addButton((btn) =>
          btn.setButtonText("Status").onClick(() => sync.showStatus()),
        );
      new Setting(body)
        .setName("Sync controls")
        .setDesc("Auto-send after 30 seconds. Pull receives changes only.")
        .addButton((btn) =>
          btn.setButtonText("Pull").onClick(() => sync.run("pull")),
        )
        .addButton((btn) =>
          btn
            .setButtonText("Sync now")
            .setCta()
            .onClick(() => sync.run("sync")),
        );
      new Setting(body)
        .setName("Disconnect")
        .setDesc(
          "Stop sync and forget the comparison history. Files and saved secrets stay in place.",
        )
        .addButton((btn) =>
          btn.setButtonText("Disconnect").onClick(async () => {
            await sync.disconnect();
            this.display();
          }),
        );
      return;
    }
    new Setting(body)
      .setName("Private GitHub repository")
      .setDesc(
        "Use a dedicated repository for this vault. Start on the device with your notes.",
      )
      .addText((field) =>
        field
          .setPlaceholder("owner/repository")
          .setValue(this.repo)
          .onChange((value) => {
            this.repo = value;
          }),
      );
    new Setting(body)
      .setName("GitHub token")
      .setDesc(
        "Use a fine-grained token with Contents read and write for this repository only.",
      )
      .addComponent((el) =>
        new SecretComponent(this.app, el)
          .setValue(this.secret)
          .onChange((value) => {
            this.secret = value ?? "";
          }),
      );
    new Setting(body)
      .setName("First sync")
      .setDesc("Review the file list before uploading or downloading anything.")
      .addButton((btn) =>
        btn
          .setButtonText("Preview files")
          .setCta()
          .onClick(async () => {
            btn.setDisabled(true).setButtonText("Checking…");
            try {
              await sync.preview(this.repo, this.secret, () => this.display());
            } finally {
              btn.setDisabled(false).setButtonText("Preview files");
            }
          }),
      );
  }
}
