import * as v from "valibot";
import {
  blobId,
  branchName,
  Changed,
  decode,
  inventory,
  isHidden,
  oid,
  pathOf,
  skipReason,
  SyncError,
  type Bytes,
  type Edit,
  type Identity,
  type Oid,
  type Path,
  type Ready,
  type Remote,
  type RepoName,
  type Revision,
  type Snapshot,
} from "./model";

export interface HttpRequest {
  readonly url: string;
  readonly method: "GET" | "PUT" | "POST" | "PATCH";
  readonly headers: Record<string, string>;
  readonly body?: string;
}
export interface HttpResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly arrayBuffer: ArrayBuffer;
}
export type Transport = (request: HttpRequest) => Promise<HttpResponse>;
const object = v.object({ sha: oid });
const info = v.object({
  id: v.number(),
  private: v.boolean(),
  default_branch: branchName,
});
const reference = v.object({ object });
const commit = v.object({ sha: oid, tree: object, parents: v.array(object) });
const comparison = v.object({
  status: v.picklist(["ahead", "behind", "identical", "diverged"]),
});
let requestId = 0;
// Obsidian's HTTP cache can replay a branch tip even after our PATCH succeeded.
// Keep stable URLs for immutable Git objects only.
function fresh(path: string) {
  return (
    path +
    (path.includes("?") ? "&" : "?") +
    "_fresh=" +
    Date.now() +
    "-" +
    ++requestId
  );
}
const tree = v.object({
  sha: oid,
  truncated: v.boolean(),
  tree: v.array(
    v.object({
      path: v.string(),
      type: v.picklist(["tree", "blob", "commit"]),
      mode: v.string(),
      sha: oid,
      size: v.optional(v.number()),
    }),
  ),
});
type TreeChange = { path: Path; mode: "100644"; type: "blob" } & (
  { sha: Oid | null } | { content: string }
);
function parse<T>(
  schema: v.GenericSchema<unknown, T>,
  response: HttpResponse,
): T {
  try {
    const raw: unknown = JSON.parse(
      new TextDecoder().decode(response.arrayBuffer),
    );
    return v.parse(schema, raw);
  } catch {
    throw new SyncError("Unexpected GitHub response. Sync stopped safely.");
  }
}
const encodePath = (name: string) =>
  name.split("/").map(encodeURIComponent).join("/");
function errorFor(response: HttpResponse): SyncError {
  const { status, headers } = response;
  if (status === 401)
    return new SyncError("GitHub rejected the token. Check its expiration.");
  if (
    status === 429 ||
    (status === 403 &&
      (headers["retry-after"] || headers["x-ratelimit-remaining"] === "0"))
  ) {
    const wait =
      Number(headers["retry-after"]) * 1000 ||
      Number(headers["x-ratelimit-reset"]) * 1000 - Date.now() ||
      60_000;
    return new SyncError(
      "GitHub rate limit. Sync will retry.",
      Math.max(60_000, wait),
    );
  }
  if (status === 403)
    return new SyncError(
      "GitHub denied access. Check Contents read/write and branch rules.",
    );
  if (status === 404)
    return new SyncError(
      "Repository or object not found. Check the repository and token access.",
    );
  if (status >= 500 || status === 408)
    return new SyncError("GitHub is unavailable. Changes are queued.", 15_000);
  return new SyncError(
    "GitHub returned HTTP " +
      status +
      ". Check the branch and repository limits.",
  );
}

export class GitHub implements Remote {
  private lastWrite = 0;
  private verified: Identity | null = null;
  constructor(
    private readonly repo: RepoName,
    private readonly secret: () => string | null,
    private readonly transport: Transport,
    private readonly base64: (data: Bytes) => string,
    private readonly configDir: string,
    private readonly active: () => boolean = () => true,
    private readonly spacing = 1000,
  ) {}

  private async request(
    method: HttpRequest["method"],
    path: string,
    body?: object,
    raw = false,
  ): Promise<HttpResponse> {
    if (method !== "GET") {
      if (!this.verified)
        throw new SyncError(
          "Verify the private repository before sending files.",
        );
      const delay = this.lastWrite + this.spacing - Date.now();
      if (delay > 0)
        await new Promise<void>((resolve) => setTimeout(resolve, delay));
      this.lastWrite = Date.now();
    }
    const token = this.secret()?.trim();
    if (!this.active()) throw new SyncError("Sync stopped.");
    if (!token) throw new SyncError("Select your GitHub token in settings.");
    const headers = {
      Accept: raw
        ? "application/vnd.github.raw+json"
        : "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      "Cache-Control": "no-cache, no-store",
      Pragma: "no-cache",
    };
    let response: HttpResponse;
    try {
      response = await this.transport({
        url: "https://api.github.com/repos/" + this.repo + path,
        method,
        headers,
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new SyncError("Cannot reach GitHub. Changes are queued.", 10_000);
    }
    if (!this.active()) throw new SyncError("Sync stopped.");
    return response;
  }
  private async json<T>(
    schema: v.GenericSchema<unknown, T>,
    path: string,
    body?: object,
  ): Promise<T> {
    const response = await this.request(body ? "POST" : "GET", path, body);
    if (response.status === 422 && body) {
      const step =
        path === "/git/trees"
          ? "file list"
          : path === "/git/blobs"
            ? "file upload"
            : "commit";
      throw new SyncError(
        "GitHub rejected the " +
          step +
          " (422). Local edits kept. Review the files and retry.",
      );
    }
    if (response.status < 200 || response.status >= 300)
      throw errorFor(response);
    return parse(schema, response);
  }
  private async verify(): Promise<Identity> {
    const metadata = await this.json(info, fresh(""));
    if (!metadata.private)
      throw new SyncError("Choose a private repository. No files were sent.");
    const next = { id: metadata.id, branch: metadata.default_branch };
    if (
      this.verified &&
      (this.verified.id !== next.id || this.verified.branch !== next.branch)
    )
      throw new SyncError(
        "Repository or default branch changed. Reconnect in settings.",
      );
    this.verified = next;
    return next;
  }
  private async checkedTree(
    branch: string,
    head: Oid,
    previous?: Revision,
  ): Promise<Oid> {
    const current = await this.json(commit, "/git/commits/" + head);
    if (current.sha !== head) throw new Changed();
    if (previous === null) {
      // 0.1.0 stored file IDs only. Cross-check a second endpoint on upgrade.
      const tip = await this.json(
        object,
        fresh("/commits/" + encodePath(branch)),
      );
      if (tip.sha !== head) throw new Changed();
    } else if (
      previous &&
      previous !== head &&
      !current.parents.some((p) => p.sha === previous)
    ) {
      const { status } = await this.json(
        comparison,
        "/compare/" + previous + "..." + head + "?per_page=1",
      );
      if (status === "behind")
        throw new SyncError(
          "GitHub returned an older commit. Files kept. Retrying.",
          5000,
        );
      if (status !== "ahead")
        throw new SyncError(
          "The branch history changed. Sync stopped to protect local files.",
        );
    }
    return current.tree.sha;
  }
  async snapshot(previous?: Revision): Promise<Snapshot> {
    const identity = await this.verify();
    const ref = await this.request(
      "GET",
      fresh("/git/ref/heads/" + encodePath(identity.branch)),
    );
    const result = inventory();
    if (ref.status === 404 || ref.status === 409) {
      // A 404 can also mean missing permissions. Require a successful, empty branch list.
      const branches = await this.json(
        v.array(v.object({ name: v.string() })),
        fresh("/branches?per_page=1"),
      );
      if (branches.length)
        throw new SyncError(
          "Default branch unavailable. No files were changed.",
        );
      return { ...result, ...identity, kind: "empty" };
    }
    if (ref.status !== 200) throw errorFor(ref);
    const head = parse(reference, ref).object.sha;
    const root = await this.checkedTree(identity.branch, head, previous);
    const listing = await this.json(
      tree,
      "/git/trees/" + root + "?recursive=1",
    );
    if (listing.truncated || listing.sha !== root)
      throw new SyncError(
        "Incomplete GitHub file list. Sync stopped to protect your files.",
      );
    for (const entry of listing.tree) {
      if (entry.type === "tree" || isHidden(entry.path, this.configDir))
        continue;
      if (
        entry.type !== "blob" ||
        entry.mode !== "100644" ||
        entry.size === undefined
      ) {
        result.skipped.push({
          path: entry.path,
          reason: "Unsupported Git entry",
        });
        continue;
      }
      const reason = skipReason(entry.path, entry.size);
      if (reason) result.skipped.push({ path: entry.path, reason });
      else result.files.set(pathOf(entry.path), entry.sha);
    }
    return { ...result, ...identity, kind: "ready", head, tree: root };
  }
  async read(id: Oid): Promise<Bytes> {
    const response = await this.request(
      "GET",
      "/git/blobs/" + id,
      undefined,
      true,
    );
    if (response.status !== 200) throw errorFor(response);
    const data = new Uint8Array(response.arrayBuffer);
    if (blobId(data) !== id)
      throw new SyncError(
        "Downloaded file did not match GitHub. No replacement was made.",
      );
    return data;
  }
  async initialize(path: Path, data: Bytes): Promise<Oid> {
    await this.verify();
    const response = await this.request(
      "PUT",
      "/contents/" + encodePath(path),
      {
        message: "Initialize vault",
        content: this.base64(data),
      },
    );
    if (response.status === 409 || response.status === 422) {
      if ((await this.snapshot()).kind === "ready") throw new Changed();
      throw new SyncError(
        "GitHub rejected the first upload (" +
          response.status +
          "). Check repository permissions and retry.",
      );
    }
    if (response.status !== 201) throw errorFor(response);
    return parse(v.object({ commit: object }), response).commit.sha;
  }
  async publish(
    remote: Ready,
    edits: readonly Edit[],
    read: (path: Path, id: Oid) => Promise<Bytes>,
  ): Promise<Oid> {
    if (!edits.length) return remote.head;
    const target = await this.verify();
    if (remote.id !== target.id || target.branch !== remote.branch)
      throw new SyncError("Repository changed.");
    const changes: TreeChange[] = [];
    const existing = new Set(remote.files.values());
    let inlineBudget = 2_000_000;
    for (const { path, id } of edits) {
      const entry = { path, mode: "100644", type: "blob" } as const;
      if (id === null || existing.has(id)) {
        if (id && path.toLowerCase().endsWith(".md")) await read(path, id);
        changes.push({ ...entry, sha: id });
        continue;
      }
      const data = await read(path, id);
      const content = data.length <= inlineBudget ? decode(data) : null;
      if (content !== null) {
        inlineBudget -= data.length;
        changes.push({ ...entry, content });
      } else {
        const blob = await this.json(object, "/git/blobs", {
          encoding: "base64",
          content: this.base64(data),
        });
        if (blob.sha !== id)
          throw new SyncError(
            "GitHub stored unexpected data. Branch unchanged.",
          );
        existing.add(id);
        changes.push({ ...entry, sha: id });
      }
    }
    const next = await this.json(object, "/git/trees", {
      base_tree: remote.tree,
      tree: changes,
    });
    if (next.sha === remote.tree) return remote.head;
    const proposed = await this.json(object, "/git/commits", {
      message:
        "Sync " + edits.length + (edits.length === 1 ? " file" : " files"),
      tree: next.sha,
      parents: [remote.head],
    });
    const answer = await this.request(
      "PATCH",
      "/git/refs/heads/" + encodePath(remote.branch),
      { sha: proposed.sha, force: false },
    );
    if (answer.status === 409 || answer.status === 422) {
      const current = await this.json(
        reference,
        fresh("/git/ref/heads/" + encodePath(remote.branch)),
      );
      if (current.object.sha === proposed.sha) return proposed.sha;
      if (current.object.sha !== remote.head) throw new Changed();
      throw new SyncError(
        "GitHub rejected the branch update (" +
          answer.status +
          "). Local edits kept. Check branch rules and retry.",
      );
    }
    if (answer.status !== 200) throw errorFor(answer);
    if (parse(reference, answer).object.sha !== proposed.sha)
      throw new Changed();
    return proposed.sha;
  }
}
