import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { buildSync } from "esbuild";
import { blobId, encoder, pathOf } from "../src/model";
import { keepNote } from "../src/recovery";
import type { DeviceVault } from "../src/vault";

function memoryStorage() {
  const dirs = new Set<string>();
  const files = new Map<string, ArrayBuffer>();
  const adapter: Parameters<typeof keepNote>[0] = {
    async exists(p) {
      return dirs.has(p) || files.has(p);
    },
    async mkdir(p) {
      dirs.add(p);
    },
    async list(p) {
      return {
        files: [...files.keys()].filter((f) => f.startsWith(p + "/")),
        folders: [],
      };
    },
    async writeBinary(p, data) {
      files.set(p, data.slice(0));
    },
    async readBinary(p) {
      const data = files.get(p);
      assert.ok(data);
      return data.slice(0);
    },
    async remove(p) {
      files.delete(p);
    },
  };
  return { adapter, files, dirs };
}

test("recovery keeps 10 verified snapshots per path, coalesces retries and skips attachments", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const { adapter, files, dirs } = memoryStorage();
  const save = (path: string, text: string) =>
    keepNote(adapter, ".obsidian", pathOf(path), encoder.encode(text));
  await save("image.png", "none");
  assert.equal(dirs.size, 0);
  for (let i = 0; i < 12; i++) {
    t.mock.timers.tick(1000);
    await save("first/Test.md", String(i));
  }
  await save("first/Test.md", "11");
  await save("second/Test.md", "other");
  assert.equal(files.size, 11);
  assert.deepEqual(
    [...files.values()].map((data) => new TextDecoder().decode(data)),
    ["2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "other"],
  );
  adapter.readBinary = async () => new ArrayBuffer(0);
  await assert.rejects(save("first/Test.md", "12"), /local note backup/);
  assert.equal(
    files.size,
    12,
    "a failed verification must not prune a working backup",
  );
});

// Load the real device adapter against the small subset of Obsidian it uses.
const script = buildSync({
  entryPoints: ["src/vault.ts"],
  bundle: true,
  format: "cjs",
  write: false,
  external: ["obsidian"],
}).outputFiles[0]?.text;
const path = pathOf("Draft.md");
class File {
  path = path;
  stat = { size: 4 };
}
class View {
  file = new File();
  data = "base";
  draft = this.data;
  disk = this.data;
  getMode() {
    return "source";
  }
  getViewData() {
    return this.draft;
  }
  async save() {
    this.disk = this.data = this.draft;
  }
}
function fixture() {
  assert.ok(script);
  const view = new View();
  const { adapter, files } = memoryStorage();
  const hooks = { beforeProcess: () => {} };
  const app = {
    workspace: { getLeavesOfType: () => [{ view }] },
    vault: {
      adapter,
      configDir: ".obsidian",
      getAbstractFileByPath: () => view.file,
      getFileByPath: () => view.file,
      read: async () => view.disk,
      readBinary: async () => encoder.encode(view.disk).buffer,
      process: async (_: File, update: (current: string) => string) => {
        hooks.beforeProcess();
        view.disk = update(view.disk);
      },
    },
  };
  const mod: {
    exports: {
      DeviceVault?: new (
        obsidian: typeof app,
        active: () => boolean,
      ) => DeviceVault;
    };
  } = { exports: {} };
  runInNewContext(script, {
    require: (name: string) => {
      assert.equal(name, "obsidian");
      return {
        TFile: File,
        MarkdownView: View,
        normalizePath: (p: string) => p,
      };
    },
    module: mod,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    ArrayBuffer,
  });
  assert.ok(mod.exports.DeviceVault);
  const vault = new mod.exports.DeviceVault(app, () => true);
  return { vault, view, adapter, files, hooks };
}

test("Sync now saves a pending draft and refuses to overwrite a concurrent disk edit", async () => {
  const { vault, view } = fixture();
  view.draft = "typed now";
  await vault.flushEditors();
  assert.equal(view.disk, "typed now");
  view.disk = "changed outside Obsidian";
  view.draft = "newer draft";
  await assert.rejects(vault.flushEditors(), /changed during sync/);
  assert.equal(view.disk, "changed outside Obsidian");
  assert.equal(view.draft, "newer draft");
});

test("typing between scan and replacement blocks the write, including inside Vault.process", async () => {
  const { vault, view, files, hooks } = fixture();
  const id = blobId(encoder.encode("base"));
  const pull = () => vault.apply(path, id, encoder.encode("remote"));
  view.draft = "unsaved";
  await assert.rejects(pull(), /changed during sync/);
  view.draft = "base";
  hooks.beforeProcess = () => {
    view.draft = "late edit";
  };
  await assert.rejects(pull(), /changed during sync/);
  assert.equal(view.disk, "base");
  assert.equal(view.draft, "late edit");
  assert.equal(files.size, 1);
  assert.equal(vault.ownWrite(path), false);
});

test("failed backup prevents a remote replacement or deletion", async () => {
  const { vault, view, adapter } = fixture();
  adapter.writeBinary = async () => {
    throw new Error("storage full");
  };
  const id = blobId(encoder.encode("base"));
  for (const data of [encoder.encode("remote"), null]) {
    await assert.rejects(vault.apply(path, id, data), /local note backup/);
    assert.equal(view.disk, "base");
  }
});

test("an editor showing Windows line endings as LF can sync without rewriting the file", async () => {
  const { vault, view } = fixture();
  view.disk = "\ufefffirst\r\nsecond\r\n";
  view.data = view.disk;
  view.draft = "first\nsecond\n";
  await vault.flushEditors();
  assert.deepEqual(
    await vault.read(path),
    encoder.encode("\ufefffirst\r\nsecond\r\n"),
  );
});
