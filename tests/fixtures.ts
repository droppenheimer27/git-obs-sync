import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as v from "valibot";
import { GitHub, type HttpRequest, type HttpResponse } from "../src/github";
import {
  blobId,
  Changed,
  encoder,
  inventory,
  isHidden,
  oid,
  pathOf,
  repoName,
  skipReason,
  type Bytes,
  type Path,
  type Revision,
  type VaultPort,
} from "../src/model";
import { synchronize, type History } from "../src/sync";
import { pack, unpack } from "../src/state";

export const repo = v.parse(repoName, "sample/notes");
export const asText = (data: Bytes | undefined) =>
  data ? new TextDecoder().decode(data) : null;
export const buffer = (text: string) => encoder.encode(text);
const hash = (data: Bytes) =>
  v.parse(
    oid,
    createHash("sha1")
      .update("blob " + data.length + "\0")
      .update(data)
      .digest("hex"),
  );
export class MemoryVault implements VaultPort {
  readonly configDir = "settings";
  readonly data = new Map<string, Bytes>();
  readonly backups = new Map<string, Bytes>();
  async backup(path: Path, data: Bytes) {
    this.backups.set(path, data.slice());
  }
  scans = 0;
  writes = 0;
  skip = new Set<string>();
  put(path: string, text: string) {
    this.data.set(path, buffer(text));
  }
  get(path: string) {
    return asText(this.data.get(path));
  }
  async scan() {
    this.scans++;
    const list = inventory();
    for (const [name, data] of this.data) {
      if (isHidden(name, this.configDir)) continue;
      const reason = skipReason(name, data.length);
      if (reason || this.skip.has(name))
        list.skipped.push({ path: name, reason: reason ?? "Skipped" });
      else list.files.set(pathOf(name), blobId(data));
    }
    return list;
  }
  async read(path: Path) {
    return this.data.get(path) ?? null;
  }
  async apply(path: Path, expected: Revision, data: Bytes | null) {
    const current = this.data.get(path);
    if ((current ? hash(current) : null) !== expected) throw new Changed();
    if (data) this.data.set(path, data);
    else this.data.delete(path);
    this.writes++;
  }
}

const putBody = v.object({ content: v.string() });
const treeBody = v.object({
  base_tree: oid,
  tree: v.array(
    v.object({
      path: v.string(),
      sha: v.optional(v.nullable(oid)),
      content: v.optional(v.string()),
    }),
  ),
});
const makeCommit = v.object({ tree: oid, parents: v.array(oid) });
const refUpdate = v.object({ force: v.literal(false), sha: oid });
function reply(status: number, payload: unknown): HttpResponse {
  const bytes =
    payload instanceof Uint8Array
      ? new Uint8Array(payload)
      : buffer(JSON.stringify(payload));
  return { status, headers: {}, arrayBuffer: bytes.buffer };
}

export class Api {
  private objects = new Map<string, Bytes>();
  files = new Map<string, string>();
  private proposed = new Map<string, string>();
  private version = 0;
  private parent = "";
  private cached: { version: number; files: Map<string, string> } | null = null;
  cacheHead() {
    this.cached = { version: this.version, files: new Map(this.files) };
  }
  replayCache = false;
  rejectPatch = false;
  rejectAfterWrite = false;
  diverged = false;
  requests: HttpRequest[] = [];
  isPrivate = true;
  truncated = false;
  loseResponse = false;
  failInit = false;
  badBytes = false;
  advance = false;
  status = 200;
  offline = false;
  get head() {
    return this.version.toString(16).padStart(40, "0");
  }
  get tree() {
    return (this.version + 4096).toString(16).padStart(40, "0");
  }
  get count() {
    return this.version;
  }
  get(path: string) {
    return this.objects.get(this.files.get(path) ?? "");
  }
  private upload(data: Bytes) {
    const key = hash(data);
    this.objects.set(key, data);
    return key;
  }
  edit(path: string, value: string | null) {
    if (value === null) this.files.delete(path);
    else this.files.set(path, this.upload(buffer(value)));
    this.version++;
  }
  private readData(json: unknown) {
    return new Uint8Array(
      Buffer.from(v.parse(putBody, json).content, "base64"),
    );
  }
  request = (request: HttpRequest): HttpResponse => {
    this.requests.push(request);
    if (this.offline) throw new Error("offline");
    if (this.status !== 200) return reply(this.status, {});
    const { url, method, body, headers } = request;
    const prefix = "https://api.github.com/repos/" + repo;
    assert.ok(url.startsWith(prefix));
    assert.equal(headers["Authorization"], "Bearer sample-secret");
    const path = url.slice(prefix.length).replace(/[?&]_fresh=[\d-]+$/, "");
    const json: unknown = body ? JSON.parse(body) : null;
    if (method === "GET") {
      const cached = this.replayCache ? this.cached : null;
      const version = cached?.version ?? this.version;
      const head = version.toString(16).padStart(40, "0");
      const root = (version + 4096).toString(16).padStart(40, "0");
      if (path === "")
        return reply(200, {
          private: this.isPrivate,
          id: 1,
          default_branch: "main",
        });
      if (path === "/git/ref/heads/main")
        return version ? reply(200, { object: { sha: head } }) : reply(409, {});
      if (path === "/branches?per_page=1") return reply(200, []);
      if (path === "/commits/main") return reply(200, { sha: this.head });
      if (path === "/git/commits/" + head)
        return reply(200, {
          sha: head,
          tree: { sha: root },
          parents:
            version <= 1 || this.diverged
              ? []
              : [{ sha: (version - 1).toString(16).padStart(40, "0") }],
        });
      if (
        path.startsWith("/compare/") &&
        path.endsWith("..." + head + "?per_page=1")
      ) {
        const from = parseInt(
          path.slice("/compare/".length, "/compare/".length + 40),
          16,
        );
        return reply(200, {
          status: this.diverged
            ? "diverged"
            : from < version
              ? "ahead"
              : "behind",
        });
      }
      if (path === "/git/trees/" + root + "?recursive=1")
        return reply(200, {
          sha: root,
          truncated: this.truncated,
          tree: [...(cached?.files ?? this.files)].map(([name, sha]) => ({
            path: name,
            type: "blob",
            mode: "100644",
            sha,
            size: this.objects.get(sha)?.length,
          })),
        });
      if (path.startsWith("/git/blobs/")) {
        assert.equal(headers["Accept"], "application/vnd.github.raw+json");
        const data = this.objects.get(path.slice("/git/blobs/".length));
        return data
          ? reply(200, this.badBytes ? buffer("wrong bytes") : data)
          : reply(404, {});
      }
    }
    if (method === "PUT" && path.startsWith("/contents/")) {
      assert.equal(this.version, 0);
      this.files.set(
        decodeURIComponent(path.slice("/contents/".length)),
        this.upload(this.readData(json)),
      );
      this.version++;
      if (this.failInit) {
        this.failInit = false;
        throw new Error("response lost");
      }
      return reply(201, { commit: { sha: this.head } });
    }
    if (method === "POST" && path === "/git/blobs")
      return reply(201, { sha: this.upload(this.readData(json)) });
    if (method === "POST" && path === "/git/trees") {
      const parsed = v.parse(treeBody, json);
      assert.equal(parsed.base_tree, this.tree);
      this.proposed = new Map(this.files);
      for (const entry of parsed.tree) {
        if (entry.sha === null) this.proposed.delete(entry.path);
        else if (entry.content !== undefined)
          this.proposed.set(entry.path, this.upload(buffer(entry.content)));
        else if (entry.sha && this.objects.has(entry.sha))
          this.proposed.set(entry.path, entry.sha);
        else assert.fail("Invalid tree item");
      }
      return reply(201, { sha: "a".repeat(40) });
    }
    if (method === "POST" && path === "/git/commits") {
      const parsed = v.parse(makeCommit, json);
      assert.equal(parsed.tree, "a".repeat(40));
      this.parent = parsed.parents[0] ?? "";
      return reply(201, {
        sha: (this.version + 1).toString(16).padStart(40, "0"),
      });
    }
    if (method === "PATCH" && path === "/git/refs/heads/main") {
      const patch = v.parse(refUpdate, json);
      if (this.rejectPatch) return reply(422, { message: "Invalid request" });
      if (this.advance) {
        this.advance = false;
        this.version++; // The competing commit must have a different ID.
        this.edit("race.md", "phone");
      }
      if (this.head !== this.parent) return reply(422, {});
      this.files = this.proposed;
      this.version++;
      if (this.rejectAfterWrite) return reply(422, {});
      if (this.loseResponse) {
        this.loseResponse = false;
        throw new Error("response lost");
      }
      return reply(200, { object: { sha: patch.sha } });
    }
    throw new Error("Unexpected request " + method + " " + path);
  };
  remote() {
    return new GitHub(
      repo,
      () => "sample-secret",
      async (r) => this.request(r),
      (data) => Buffer.from(data).toString("base64"),
      "settings",
      () => true,
      0,
    );
  }
}

export function client(api: Api) {
  const vault = new MemoryVault();
  const hub = api.remote();
  let history: History = {
    id: 1,
    branch: "main",
    base: new Map(),
    initialized: false,
    head: null,
    outgoing: [],
  };
  const run = (opts: Partial<Parameters<typeof synchronize>[3]> = {}) =>
    synchronize(vault, hub, history, {
      mode: "sync",
      deleted: new Set(),
      checkpoint: async (h) => {
        history = unpack(
          pack({ repository: repo, secret: "github", history: h }),
        ).history;
      },
      ...opts,
    });
  return {
    vault,
    hub,
    run,
    get history() {
      return history;
    },
  };
}
