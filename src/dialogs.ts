import { type App, Modal, Setting } from "obsidian";
import { previewDiff } from "./merge";
import { direction, type Preview } from "./sync";
import {
  type Conflict,
  type Issue,
  type Resolution,
  type Result,
  type RepoName,
} from "./model";

function controls(el: HTMLElement) {
  return el.createDiv({ cls: "gos-controls" });
}
function button(
  el: HTMLElement,
  label: string,
  callback: () => void,
  primary = false,
) {
  const btn = el.createEl("button", {
    text: label,
    cls: primary ? "mod-cta" : "",
  });
  btn.onclick = callback;
  return btn;
}
function issues(el: HTMLElement, items: Issue[]) {
  if (!items.length) return;
  el.createEl("h4", { text: "Skipped · " + items.length });
  const list = el.createDiv({ cls: "gos-list" });
  for (const item of items)
    list.createDiv({ text: item.path + " — " + item.reason });
}

export class ConnectModal extends Modal {
  constructor(app: App, repo: RepoName, review: Preview, start: () => void) {
    super(app);
    this.setTitle("Review first sync");
    const { contentEl: body } = this;
    body.createEl("p", {
      text: repo + " · " + review.remote.branch + " · Private",
      cls: "gos-meta",
    });
    const seed = review.remote.kind === "empty";
    body.createEl("p", {
      text: seed
        ? "This repository is empty. Upload files from this device to start the vault."
        : "Files unique to either side will be copied. Different versions will wait for your review.",
    });
    body.createEl("p", {
      text: "Hidden paths, Obsidian settings and trash stay on this device.",
    });
    const rows = review.paths.map((path) => ({
      path,
      action: direction(
        null,
        review.local.files.get(path) ?? null,
        review.remote.files.get(path) ?? null,
      ),
    }));
    const labels = {
      send: "Upload",
      receive: "Download",
      diverged: "Review",
      same: "Same",
    } as const;
    body.createDiv({
      cls: "gos-summary",
      text: Object.entries(labels)
        .map(
          ([k, label]) =>
            label + " " + rows.filter((row) => row.action === k).length,
        )
        .join("  ·  "),
    });
    const list = body.createDiv({ cls: "gos-list" });
    for (const { path, action } of rows) {
      const row = list.createDiv({ cls: "gos-row" });
      row.createEl("small", { text: labels[action] });
      row.createSpan({ text: path });
    }
    issues(body, review.skipped);
    const bar = controls(body);
    button(bar, "Cancel", () => this.close());
    if (rows.length)
      button(
        bar,
        seed ? "Upload and connect" : "Connect and sync",
        () => {
          this.close();
          start();
        },
        true,
      );
  }
  override onClose() {
    this.contentEl.empty();
  }
}

export class StatusModal extends Modal {
  constructor(
    app: App,
    status: string,
    result: Result | null,
    review: (c: Conflict) => void,
    run: (mode: "sync" | "pull") => void,
  ) {
    super(app);
    this.setTitle("Git Obs Sync");
    const body = this.contentEl;
    body.createEl("p", { text: status });
    const bar = controls(body);
    button(bar, "Pull", () => {
      this.close();
      run("pull");
    });
    button(
      bar,
      "Sync now",
      () => {
        this.close();
        run("sync");
      },
      true,
    );
    if (!result) return;
    for (const conflict of result.conflicts) {
      new Setting(body)
        .setName(conflict.path)
        .setDesc("Both versions are safe. Choose how to continue.")
        .addButton((btn) =>
          btn.setButtonText("Review").onClick(() => {
            this.close();
            review(conflict);
          }),
        );
    }
    issues(body, result.skipped);
  }
  override onClose() {
    this.contentEl.empty();
  }
}

export class ResolveModal extends Modal {
  constructor(
    app: App,
    conflict: Conflict,
    local: Uint8Array<ArrayBuffer> | null,
    remote: Uint8Array<ArrayBuffer> | null,
    choose: (choice: Resolution["choice"]) => void,
  ) {
    super(app);
    this.setTitle("Resolve conflict");
    const body = this.contentEl;
    body.createEl("p", { text: conflict.path, cls: "gos-meta" });
    const summary = (bytes: Uint8Array | null) =>
      bytes ? bytes.byteLength.toLocaleString() + " bytes" : "Deleted";
    body.createEl("p", {
      text:
        "This device: " + summary(local) + "  ·  GitHub: " + summary(remote),
    });
    const diff =
      local && remote && conflict.path.toLowerCase().endsWith(".md")
        ? previewDiff(local, remote)
        : null;
    if (diff !== null) {
      body.createEl("p", {
        text: "− This device   /   + GitHub",
        cls: "gos-meta",
      });
      const pre = body.createEl("pre", { cls: "gos-diff" });
      for (const line of diff.split("\n"))
        pre.createDiv({
          text: line,
          cls: line.startsWith("+") ? "gos-add" : "gos-remove",
        });
    } else {
      body.createEl("p", {
        text:
          "This device: " +
          (conflict.local?.slice(0, 12) ?? "missing") +
          " · GitHub: " +
          (conflict.remote?.slice(0, 12) ?? "missing"),
      });
    }
    body.createEl("p", {
      text:
        local && remote
          ? "Keep both puts the GitHub version at the original path and saves your version beside it. Choosing one version replaces the other."
          : "Choose the file to restore it, or confirm deletion. Close this window to decide later.",
    });
    const bar = controls(body);
    const finish = (choice: Resolution["choice"]) => {
      this.close();
      choose(choice);
    };
    button(bar, local ? "Use local" : "Confirm deletion", () =>
      finish("local"),
    );
    button(bar, remote ? "Use GitHub" : "Confirm deletion", () =>
      finish("remote"),
    );
    if (local && remote) button(bar, "Keep both", () => finish("both"), true);
  }
  override onClose() {
    this.contentEl.empty();
  }
}
