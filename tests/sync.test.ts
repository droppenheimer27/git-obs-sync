import assert from "node:assert/strict";
import test from "node:test";
import * as v from "valibot";
import { Api, asText, client, buffer, repo } from "./fixtures";
import {
  blobId,
  Changed,
  decode,
  encoder,
  fileName,
  repoName,
  skipReason,
} from "../src/model";
import { inspect } from "../src/sync";
import { pack, settings, unpack } from "../src/state";
import { mergeNote, previewDiff } from "../src/merge";

test("Windows → empty repo → iPhone → Windows preserves paths, binary and hidden files", async () => {
  const api = new Api(),
    pc = client(api),
    phone = client(api);
  const title = "Планы/день #1?.md".replace("?", "%");
  pc.vault.put(title, "Встреча в 10\r\n");
  pc.vault.put("Stuff.base", "filters: []");
  pc.vault.put("Idea.canvas", '{"nodes":[]}');
  const bytes = Uint8Array.of(0, 128, 255, 1);
  pc.vault.data.set("a.jpg", bytes);
  for (const name of [
    ".obsidian/plugins/x/data.json",
    ".git/HEAD",
    "settings/data.json",
    ".env",
    "files/.trash/a.md",
  ])
    pc.vault.put(name, "secret");
  const preview = await inspect(pc.vault, pc.hub);
  assert.equal(api.count, 0);
  assert.equal(preview.paths.length, 4);
  const sent = await pc.run({ reviewed: preview });
  assert.equal(sent.sent, 4);
  assert.equal(api.count, 2);
  assert.equal(api.files.size, 4);
  assert.ok(
    api.requests
      .find((r) => r.method === "PUT")
      ?.url.endsWith(
        encodeURIComponent("Планы") + "/" + encodeURIComponent("день #1%.md"),
      ),
  );
  assert.equal((await phone.run({ mode: "pull" })).pulled, 4);
  assert.deepEqual(phone.vault.data.get("a.jpg"), bytes);
  assert.equal(phone.vault.get(title), "Встреча в 10\r\n");
  phone.vault.put(title, "Встреча в 11\n");
  phone.vault.put("new.md", "new note");
  assert.equal((await phone.run()).sent, 2);
  assert.equal(api.count, 3);
  assert.equal((await pc.run({ mode: "pull" })).pulled, 2);
  assert.equal(pc.vault.get(title), "Встреча в 11\n");
  assert.equal(pc.vault.get("new.md"), "new note");
  const writes = pc.vault.writes;
  await pc.run({ mode: "pull" });
  await pc.run();
  assert.equal(pc.vault.writes, writes);
  assert.equal(api.count, 3);
});

test("pull never publishes local changes, including in an empty repository", async () => {
  const api = new Api(),
    pc = client(api);
  pc.vault.put("a.md", "mine");
  assert.equal((await pc.run({ mode: "pull" })).pending, 1);
  api.edit("b.md", "theirs");
  const result = await pc.run({ mode: "pull" });
  assert.equal(result.pending, 1);
  assert.equal(result.pulled, 1);
  assert.ok(api.requests.every((r) => r.method === "GET"));
  assert.equal(pc.vault.get("a.md"), "mine");
});

test("first sync never silently overwrites distinct copies", async () => {
  const api = new Api(),
    pc = client(api);
  pc.vault.put("a.md", "mine");
  api.edit("a.md", "remote");
  const [conflict] = (await pc.run()).conflicts;
  assert.ok(conflict);
  assert.equal(pc.vault.get("a.md"), "mine");
  await pc.run({ resolution: { ...conflict, choice: "both" } });
  const copy = [...api.files.keys()].find((p) => p.startsWith("a (local "));
  assert.ok(copy);
  assert.equal(pc.vault.get("a.md"), "remote");
  assert.equal(asText(api.get(copy)), "mine");
});

test("Markdown merge uses common ancestor, including changes made offline", async () => {
  const api = new Api(),
    pc = client(api),
    phone = client(api);
  pc.vault.put("n.md", "one\ntwo\nthree\n");
  await pc.run();
  await phone.run();
  pc.vault.put("n.md", "first\ntwo\nthree\n");
  api.offline = true;
  await assert.rejects(pc.run(), /queued/);
  api.offline = false;
  phone.vault.put("n.md", "one\ntwo\nlast\n");
  await phone.run();
  assert.equal((await pc.run()).conflicts.length, 0);
  await phone.run();
  assert.equal(phone.vault.get("n.md"), "first\ntwo\nlast\n");
  assert.equal(api.count, 3);
});

test("overlap pauses only the affected file and rejects stale user choices", async () => {
  const api = new Api(),
    pc = client(api);
  api.edit("a.md", "one");
  await pc.run();
  pc.vault.put("a.md", "local");
  api.edit("a.md", "server");
  pc.vault.put("b.md", "ok");
  const [conflict] = (await pc.run()).conflicts;
  assert.ok(conflict);
  assert.equal(asText(api.get("b.md")), "ok");
  api.edit("a.md", "newer");
  await assert.rejects(
    pc.run({ resolution: { ...conflict, choice: "local" } }),
    /conflict changed/,
  );
  const [updated] = (await pc.run()).conflicts;
  assert.ok(updated);
  await pc.run({ resolution: { ...updated, choice: "local" } });
  assert.equal(asText(api.get("a.md")), "local");
});

test("different binary versions stay intact pending a decision", async () => {
  const api = new Api(),
    pc = client(api);
  api.edit("f.pdf", "orig");
  await pc.run();
  pc.vault.data.set("f.pdf", Uint8Array.of(255, 1));
  api.edit("f.pdf", "other");
  const [conflict] = (await pc.run()).conflicts;
  assert.ok(conflict);
  assert.equal(pc.vault.writes, 1);
  await pc.run({ resolution: { ...conflict, choice: "remote" } });
  assert.equal(pc.vault.get("f.pdf"), "other");
});

test("rename is one commit. Unexplained missing files never delete a remote note", async () => {
  const api = new Api(),
    pc = client(api);
  api.edit("a.md", "original");
  await pc.run();
  pc.vault.data.delete("a.md");
  assert.equal((await pc.run()).conflicts.length, 1);
  assert.ok(api.files.has("a.md"));
  pc.vault.put("b.md", "original");
  await pc.run({ deleted: new Set(["a.md"]) });
  assert.deepEqual([...api.files.keys()], ["b.md"]);
  assert.equal(api.count, 2);
  api.edit("b.md", null);
  await pc.run();
  assert.equal(pc.vault.get("b.md"), null);
});

test("edit versus delete becomes a conflict, not a deletion", async () => {
  const api = new Api(),
    pc = client(api);
  api.edit("file.md", "one");
  await pc.run();
  pc.vault.put("file.md", "two");
  api.edit("file.md", null);
  const result = await pc.run();
  assert.equal(result.conflicts.length, 1);
  assert.equal(pc.vault.get("file.md"), "two");
});

test("lost responses to create and push reconcile without duplicate commits", async () => {
  const api = new Api(),
    pc = client(api);
  pc.vault.put("a.md", "a");
  api.failInit = true;
  await assert.rejects(pc.run(), /queued/);
  await pc.run();
  assert.equal(api.count, 1);
  pc.vault.put("a.md", "b");
  api.loseResponse = true;
  await assert.rejects(pc.run(), /queued/);
  await pc.run();
  assert.equal(api.count, 2);
});

test("a local revert made after a lost response survives the next sync", async () => {
  const api = new Api(),
    pc = client(api);
  api.edit("a.md", "original");
  await pc.run();
  pc.vault.put("a.md", "draft");
  api.loseResponse = true;
  await assert.rejects(pc.run(), /queued/);
  pc.vault.put("a.md", "original");
  await pc.run();
  assert.equal(asText(api.get("a.md")), "original");
  assert.equal(pc.vault.get("a.md"), "original");
});

test("non-fast-forward response restarts from current tree", async () => {
  const api = new Api(),
    pc = client(api);
  api.edit("a.md", "a");
  await pc.run();
  pc.vault.put("a.md", "b");
  api.advance = true;
  await assert.rejects(pc.run(), Changed);
  await pc.run();
  assert.equal(pc.vault.get("race.md"), "phone");
  assert.equal(asText(api.get("a.md")), "b");
});

test("a stale branch after a successful sync cannot roll back a note or delete a new file", async () => {
  const api = new Api(),
    pc = client(api);
  api.edit("note.md", "previous");
  await pc.run();
  api.cacheHead();
  pc.vault.put("note.md", "previous\nnew paragraph");
  pc.vault.put("new.md", "new note");
  await pc.run();
  const writes = pc.vault.writes;
  api.replayCache = true;
  for (const mode of ["pull", "sync"] as const) {
    await assert.rejects(pc.run({ mode }), /older/);
    assert.equal(pc.vault.get("note.md"), "previous\nnew paragraph");
    assert.equal(pc.vault.get("new.md"), "new note");
    assert.equal(pc.vault.writes, writes);
  }
  api.replayCache = false;
  assert.equal((await pc.run()).pulled, 0);
});

test("a 422 on an unchanged ref keeps the draft queued and rechecks without cache", async () => {
  const api = new Api(),
    pc = client(api);
  api.edit("a.md", "old");
  await pc.run();
  pc.vault.put("a.md", "typed just now");
  api.rejectPatch = true;
  await assert.rejects(pc.run(), /branch update.*422/);
  assert.equal(pc.history.outgoing.length, 1);
  assert.equal(asText(pc.vault.backups.get("a.md")), "typed just now");
  const refs = api.requests.filter((r) => r.url.includes("/git/ref/heads/"));
  assert.equal(new Set(refs.map((r) => r.url)).size, refs.length);
  assert.ok(
    refs.every((r) => r.headers["Cache-Control"]?.includes("no-cache")),
  );
  api.rejectPatch = false;
  assert.equal((await pc.run({ mode: "pull" })).pending, 1);
  assert.equal(pc.vault.get("a.md"), "typed just now");
  await pc.run();
  assert.equal(asText(api.get("a.md")), "typed just now");
});

test("verify the proposed commit when GitHub reports 422 after updating the ref", async () => {
  const api = new Api(),
    pc = client(api);
  api.edit("a.md", "old");
  await pc.run();
  pc.vault.put("a.md", "current");
  api.rejectAfterWrite = true;
  assert.equal((await pc.run()).sent, 1);
  assert.equal(pc.history.outgoing.length, 0);
  assert.equal((await pc.run()).sent, 0);
  assert.equal(api.count, 2);
});

test("upgrade checks the live branch even if legacy settings do not have a commit ID", async () => {
  const api = new Api(),
    pc = client(api);
  api.edit("note.md", "older");
  api.cacheHead();
  api.edit("note.md", "latest");
  await pc.run();
  const saved = pack({
    repository: repo,
    secret: "github",
    history: pc.history,
  });
  delete saved.head;
  const legacy = unpack(v.parse(settings, saved));
  assert.equal(legacy.history.head, null);
  pc.history.head = legacy.history.head;
  api.replayCache = true;
  await assert.rejects(pc.run(), Changed);
  assert.equal(pc.vault.get("note.md"), "latest");
  api.replayCache = false;
  await pc.run();
  assert.equal(pc.history.head, api.head);
});

test("a rewritten branch cannot overwrite or delete notes", async () => {
  const api = new Api(),
    pc = client(api);
  api.edit("note.md", "keep");
  await pc.run();
  const head = pc.history.head;
  api.edit("note.md", null);
  api.diverged = true;
  await assert.rejects(pc.run(), /branch history changed/);
  assert.equal(pc.history.head, head);
  assert.equal(pc.vault.get("note.md"), "keep");
});

test("422, retry, then stale pull never reverts the draft, even after restart", async () => {
  const api = new Api(),
    pc = client(api);
  api.edit("note.md", "old");
  api.cacheHead();
  await pc.run();
  pc.vault.put("note.md", "draft");
  api.advance = true;
  await assert.rejects(pc.run(), Changed);
  pc.vault.put("note.md", "draft and one more line");
  await pc.run();
  assert.equal(asText(api.get("note.md")), "draft and one more line");
  const freshClient = client(api);
  Object.assign(
    freshClient.history,
    unpack(
      v.parse(
        settings,
        pack({ repository: repo, secret: "github", history: pc.history }),
      ),
    ).history,
  );
  freshClient.vault.put("note.md", "draft and one more line");
  freshClient.vault.put("race.md", "phone");
  api.replayCache = true;
  await assert.rejects(freshClient.run({ mode: "pull" }), /older/);
  assert.equal(freshClient.vault.writes, 0);
  assert.equal(freshClient.vault.get("note.md"), "draft and one more line");
  api.replayCache = false;
  assert.equal((await freshClient.run()).sent, 0);
});

test("reject partial listings, corrupt downloads and changed previews", async () => {
  const api = new Api(),
    pc = client(api);
  api.edit("one.md", "one");
  await pc.run();
  api.truncated = true;
  await assert.rejects(pc.run(), /Incomplete/);
  api.truncated = false;
  api.edit("one.md", "two");
  api.badBytes = true;
  await assert.rejects(pc.run(), /did not match/);
  assert.equal(pc.vault.get("one.md"), "one");
  const reviewed = await inspect(pc.vault, pc.hub);
  pc.vault.put("local.md", "later");
  await assert.rejects(pc.run({ reviewed }), /preview changed/);
});

test("privacy gate, missing permissions and unsafe paths fail closed", async () => {
  const api = new Api(),
    pc = client(api);
  pc.vault.put("a.md", "test");
  api.isPrivate = false;
  await assert.rejects(pc.run(), /private/);
  api.isPrivate = true;
  api.status = 404;
  await assert.rejects(pc.run(), /not found/);
  assert.ok(api.requests.every((r) => r.method === "GET"));
  for (const path of [
    "../keys",
    "/x",
    "x/./y",
    "a/b.",
    "x\\..\\y",
    ".env",
    ".github/workflows/job",
    "NUL.txt",
    "a//b",
    "C:evil",
  ])
    assert.equal(v.safeParse(fileName, path).success, false, path);
  for (const repo of [
    "host/path/more",
    "me/..",
    "me/notes?query",
    "me/notes#",
    "https://host/foo/bar",
  ])
    assert.equal(v.safeParse(repoName, repo).success, false);
});

test("unportable names and oversized files remain untouched", async () => {
  const api = new Api(),
    pc = client(api);
  api.edit("file.md", "one");
  await pc.run();
  pc.vault.skip.add("file.md");
  api.edit("A.md", "A");
  api.edit("a.md", "a");
  api.edit(".obsidian/plugins/x/main.js", "hidden");
  api.edit("folder/CON", "invalid");
  const result = await pc.run({ deleted: new Set(["file.md"]) });
  assert.equal(result.skipped.length, 4);
  assert.equal(asText(api.get("file.md")), "one");
  assert.equal(pc.vault.data.size, 1);
  assert.ok(skipReason("test", 100_000_001));
});

test("blob IDs and UTF-8 preserve binary bytes, BOM and final newline", () => {
  assert.equal(blobId(buffer("")), "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
  const bom = "\ufeffa\r\n";
  assert.equal(decode(encoder.encode(bom)), bom);
  assert.equal(decode(Uint8Array.of(0xff)), null);
  assert.equal(
    mergeNote(buffer("first"), buffer("old"), buffer("other")),
    null,
  );
  assert.equal(previewDiff(buffer("old\n"), buffer("next\n")), "- old\n+ next");
});

test("adjacent independent Markdown changes merge, overlapping additions do not", () => {
  assert.equal(
    asText(
      mergeNote(buffer("A\nb"), buffer("a\nb"), buffer("a\nB")) ?? undefined,
    ),
    "A\nB",
  );
  assert.equal(mergeNote(buffer("a\nb"), buffer("a\n"), buffer("a\nc")), null);
});

test("uncertain overlap stays blocked across repeated pulls", async () => {
  const api = new Api(),
    pc = client(api);
  api.edit("a.md", "original");
  await pc.run();
  pc.vault.put("a.md", "draft");
  api.loseResponse = true;
  await assert.rejects(pc.run(), /queued/);
  pc.vault.put("a.md", "original");
  api.edit("a.md", "other");
  for (let i = 0; i < 2; i++)
    assert.equal((await pc.run({ mode: "pull" })).conflicts.length, 1);
  assert.equal(pc.vault.get("a.md"), "original");
});
