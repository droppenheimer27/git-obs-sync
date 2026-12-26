import {
  type App,
  MarkdownView,
  TFile,
  TFolder,
  normalizePath,
} from "obsidian";
import { keepNote } from "./recovery";
import {
  blobId,
  Changed,
  decode,
  encoder,
  inventory,
  isHidden,
  maxBytes,
  pathOf,
  skipReason,
  SyncError,
  type Bytes,
  type Inventory,
  type Path,
  type Revision,
  type VaultPort,
} from "./model";

// CodeMirror can normalize the BOM and line endings on Windows.
const normalized = (text: string) =>
  text.replace(/^\ufeff/, "").replace(/\r\n?/g, "\n");

export class DeviceVault implements VaultPort {
  private readonly writing = new Set<string>();
  constructor(
    private readonly app: App,
    private readonly active: () => boolean,
  ) {}
  get configDir() {
    return this.app.vault.configDir;
  }
  ownWrite(path: string) {
    return this.writing.has(path);
  }
  private editors() {
    return this.app.workspace
      .getLeavesOfType("markdown")
      .map((leaf) => leaf.view)
      .filter(
        (view): view is MarkdownView =>
          view instanceof MarkdownView && view.getMode() === "source",
      );
  }
  async flushEditors() {
    for (const view of this.editors()) {
      const file = view.file;
      if (
        !file ||
        isHidden(file.path, this.configDir) ||
        skipReason(file.path, file.stat.size)
      )
        continue;
      const path = pathOf(file.path);
      if (normalized(view.getViewData()) === normalized(view.data)) continue;
      const disk = await this.app.vault.read(file);
      this.check(path);
      if (
        view.file !== file ||
        file.path !== path ||
        view.getMode() !== "source"
      )
        throw new Changed();
      const draft = normalized(view.getViewData());
      if (draft === normalized(disk)) continue;
      // Only ask Obsidian to save a draft based on the version still on disk.
      if (
        normalized(view.data) !== normalized(disk) ||
        this.editors().some(
          (other) =>
            other.file === file && normalized(other.getViewData()) !== draft,
        )
      )
        throw new Changed();
      this.writing.add(path);
      try {
        await view.save();
      } finally {
        this.writing.delete(path);
      }
    }
  }
  private checkEditors(path: Path, disk: string | Bytes | null) {
    if (!path.toLowerCase().endsWith(".md")) return;
    for (const view of this.editors()) {
      if (view.file?.path !== path) continue;
      const text =
        typeof disk === "string" || disk === null ? disk : decode(disk);
      if (text === null || normalized(view.getViewData()) !== normalized(text))
        throw new Changed();
    }
  }
  async backup(path: Path, data: Bytes) {
    this.check(path);
    await keepNote(this.app.vault.adapter, this.configDir, path, data);
  }
  private check(path: Path) {
    if (!this.active()) throw new SyncError("Sync stopped.");
    if (isHidden(path, this.configDir) || normalizePath(path) !== path)
      throw new SyncError("Unsafe path. No replacement was made.");
  }

  async scan(): Promise<Inventory> {
    const result = inventory();
    // Scan the full user-visible tree, including extensions Obsidian cannot open.
    for (const file of this.app.vault.getFiles()) {
      const path = file.path;
      if (isHidden(path, this.configDir)) continue;
      const reason = skipReason(path, file.stat.size);
      if (reason) {
        result.skipped.push({ path, reason });
        continue;
      }
      const name = pathOf(path);
      const data = await this.read(name);
      if (!data) throw new Changed();
      result.files.set(name, blobId(data));
    }
    return result;
  }

  async read(path: Path): Promise<Bytes | null> {
    this.check(path);
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!file) {
      this.checkEditors(path, null);
      return null;
    }
    if (
      !(file instanceof TFile) ||
      file.path !== path ||
      file.stat.size > maxBytes
    )
      throw new Changed();
    const data = new Uint8Array(await this.app.vault.readBinary(file));
    if (file.path !== path) throw new Changed();
    this.checkEditors(path, data);
    return data;
  }
  private async parents(path: Path) {
    const vault = this.app.vault;
    let parent = "";
    for (const part of path.split("/").slice(0, -1)) {
      parent = parent ? parent + "/" + part : part;
      const folder = vault.getAbstractFileByPath(parent);
      if (!folder) await vault.createFolder(parent);
      else if (!(folder instanceof TFolder) || folder.path !== parent)
        throw new Changed();
    }
  }

  async apply(
    path: Path,
    expected: Revision,
    data: Bytes | null,
  ): Promise<void> {
    this.check(path);
    const vault = this.app.vault;
    const before = await this.read(path);
    if ((before ? blobId(before) : null) !== expected) throw new Changed();
    if (before) await this.backup(path, before);
    const file = vault.getFileByPath(path);
    this.writing.add(path);
    try {
      if (!expected) {
        if (!data) return;
        await this.parents(path);
        if (await vault.adapter.exists(path)) throw new Changed();
        this.check(path);
        this.checkEditors(path, null);
        await vault.createBinary(path, data.buffer);
      } else {
        if (!file || !before || file.path !== path) throw new Changed();
        this.check(path);
        if (!data) {
          const current = await this.read(path);
          if (!current || blobId(current) !== expected || file.path !== path)
            throw new Changed();
          this.check(path);
          this.checkEditors(path, current);
          await vault.trash(file, false);
        } else {
          const text = path.toLowerCase().endsWith(".md") ? decode(data) : null;
          if (text !== null && decode(before) !== null) {
            await vault.process(file, (current) => {
              this.check(path);
              this.checkEditors(path, current);
              if (
                file.path !== path ||
                blobId(encoder.encode(current)) !== expected
              )
                throw new Changed();
              return text;
            });
          } else {
            // The binary API lacks Vault.process. Keep a recovery file until read-back succeeds.
            const backup =
              this.configDir + "/git-obs-sync-" + expected + ".bak";
            await vault.adapter.writeBinary(backup, before.buffer);
            const current = await this.read(path);
            if (!current || blobId(current) !== expected || file.path !== path)
              throw new Changed();
            this.check(path);
            await vault.modifyBinary(file, data.buffer);
            const after = await this.read(path);
            if (!after || blobId(after) !== blobId(data))
              throw new SyncError(
                "Write check failed. Previous contents saved in " + backup,
              );
            await vault.adapter.remove(backup);
            return;
          }
        }
      }
      const after = await this.read(path);
      if ((after ? blobId(after) : null) !== (data ? blobId(data) : null))
        throw new Changed();
    } finally {
      this.writing.delete(path);
    }
  }
}
