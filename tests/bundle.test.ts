import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

test("release bundle loads without Node globals and depends only on Obsidian", () => {
  const mod: { exports: { default?: unknown } } = { exports: {} };
  const source = readFileSync("main.js", "utf8");
  const calls = new Set<string>();
  runInNewContext(source, {
    require: (name: string) => {
      calls.add(name);
      return { Plugin: class {}, Modal: class {}, PluginSettingTab: class {} };
    },
    module: mod,
    TextEncoder,
    TextDecoder,
  });
  assert.deepEqual([...calls], ["obsidian"]);
  assert.equal(typeof mod.exports.default, "function");
});

test("release metadata matches and mobile is enabled", () => {
  const file = (path: string): Record<string, unknown> =>
    JSON.parse(readFileSync(path, "utf8"));
  const manifest = file("manifest.json");
  const version = manifest["version"];
  assert.equal(version, file("package.json")["version"]);
  assert.equal(
    file("versions.json")[String(version)],
    manifest["minAppVersion"],
  );
  assert.equal(manifest["isDesktopOnly"], false);
});
