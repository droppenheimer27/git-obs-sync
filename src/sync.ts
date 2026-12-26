import { mergeNote } from "./merge";
import {
  blobId,
  checkedRead,
  isHidden,
  pathOf,
  remember,
  SyncError,
  type Conflict,
  type Edit,
  type Identity,
  type Index,
  type Inventory,
  type Issue,
  type Mode,
  type Oid,
  type Path,
  type Remote,
  type Resolution,
  type Result,
  type Revision,
  type Snapshot,
  type VaultPort,
} from "./model";

export interface History extends Identity {
  readonly base: Index;
  head: Revision;
  initialized: boolean;
  outgoing: readonly Edit[];
}
export interface Preview {
  readonly local: Inventory;
  readonly remote: Snapshot;
  readonly skipped: Issue[];
  readonly paths: Path[];
}
export type Direction = "same" | "send" | "receive" | "diverged";
export function direction(
  base: Revision,
  local: Revision,
  remote: Revision,
): Direction {
  if (local === remote) return "same";
  if (base === remote) return "send";
  if (base === local) return "receive";
  return "diverged";
}

function selectPaths(
  local: Inventory,
  remote: Snapshot,
  base: Index,
  config: string,
) {
  const skipped = [...local.skipped, ...remote.skipped];
  const blocked = new Set(skipped.map((x) => x.path.toLowerCase()));
  const all = new Set([
    ...local.files.keys(),
    ...remote.files.keys(),
    ...base.keys(),
  ]);
  const spelling = new Map<string, string>();
  const dirs = new Set<string>();
  for (const path of all) {
    let current = "";
    for (const segment of path.split("/")) {
      current = current ? current + "/" + segment : segment;
      const key = current.toLowerCase();
      if (current !== path) dirs.add(key);
      const known = spelling.get(key);
      if (known && known !== current) blocked.add(key);
      spelling.set(key, current);
    }
  }
  for (const name of all)
    if (dirs.has(name.toLowerCase())) blocked.add(name.toLowerCase());
  const paths: Path[] = [];
  for (const path of all) {
    if (isHidden(path, config)) continue;
    const parts = path.toLowerCase().split("/");
    if (parts.some((_, i) => blocked.has(parts.slice(0, i + 1).join("/")))) {
      if (!skipped.some((x) => x.path === path))
        skipped.push({
          path,
          reason: "Path conflicts with another file or folder",
        });
    } else paths.push(path);
  }
  return { paths: paths.sort(), skipped };
}

export async function inspect(
  vault: VaultPort,
  hub: Remote,
  base: Index = new Map(),
  previous?: Revision,
): Promise<Preview> {
  const remote = await hub.snapshot(previous);
  const local = await vault.scan();
  return {
    local,
    remote,
    ...selectPaths(local, remote, base, vault.configDir),
  };
}

export function previewMatches(a: Preview, b: Preview): boolean {
  return (
    a.remote.id === b.remote.id &&
    a.remote.branch === b.remote.branch &&
    (a.remote.kind === "empty"
      ? b.remote.kind === "empty"
      : b.remote.kind === "ready" && a.remote.head === b.remote.head) &&
    a.local.files.size === b.local.files.size &&
    [...a.local.files].every(([path, id]) => b.local.files.get(path) === id)
  );
}

interface RunOptions {
  readonly mode: Mode;
  readonly resolution?: Resolution;
  readonly reviewed?: Preview;
  readonly deleted: ReadonlySet<string>;
  readonly checkpoint: (history: History) => Promise<void>;
}

function conflictCopy(
  path: Path,
  id: Oid,
  occupied: ReadonlySet<string>,
): Path {
  const dot = path.lastIndexOf(".");
  const split = dot > path.lastIndexOf("/") ? dot : path.length;
  for (let i = 1; i <= 100; i++) {
    const name =
      path.slice(0, split) +
      " (local " +
      id.slice(0, 7) +
      (i > 1 ? "-" + i : "") +
      ")" +
      path.slice(split);
    if (!occupied.has(name.toLowerCase())) return pathOf(name);
  }
  throw new SyncError("Choose a different file name for the conflict copy.");
}

export async function synchronize(
  vault: VaultPort,
  hub: Remote,
  history: History,
  options: RunOptions,
): Promise<Result> {
  const { mode, resolution, checkpoint, deleted } = options;
  const readForUpload = async (path: Path, id: Oid) => {
    const data = await checkedRead(vault, path, id);
    await vault.backup(path, data);
    return data;
  };
  // Work on a copy. Until a checkpoint succeeds the old comparison base is still valid.
  const base = new Map(history.base);
  const state: History = { ...history, base };
  const scan = await inspect(
    vault,
    hub,
    base,
    history.initialized ? history.head : undefined,
  );
  if (options.reviewed && !previewMatches(options.reviewed, scan))
    throw new SyncError("The preview changed. Review the files again.");
  const { local, remote, paths, skipped } = scan;
  if (history.id !== remote.id || history.branch !== remote.branch)
    throw new SyncError("Repository identity changed. Reconnect in settings.");
  if (
    resolution &&
    ((local.files.get(resolution.path) ?? null) !== resolution.local ||
      (remote.files.get(resolution.path) ?? null) !== resolution.remote)
  )
    throw new SyncError(
      "The conflict changed. Refresh with Pull and review again.",
    );

  if (remote.kind === "empty") {
    if (history.initialized || base.size)
      throw new SyncError("Remote history is missing. Sync stopped.");
    const first = paths.find((p) => p.endsWith(".md")) ?? paths[0];
    const id = first && local.files.get(first);
    if (!first || !id)
      throw new SyncError(
        "No files to upload. Start on the device with your notes.",
      );
    if (mode === "pull")
      return {
        conflicts: [],
        skipped,
        pending: paths.length,
        pulled: 0,
        sent: 0,
      };
    state.outgoing = [{ path: first, id }];
    await checkpoint(state);
    state.head = await hub.initialize(first, await readForUpload(first, id));
    state.initialized = true;
    await checkpoint(state);
    // Re-read even on success. Never infer that an empty branch is safe to overwrite.
    const next = await synchronize(vault, hub, state, {
      mode,
      deleted,
      checkpoint,
    });
    return { ...next, sent: next.sent + 1 };
  }
  state.initialized = true;
  state.head = remote.head;
  // A branch update may have succeeded even if the device never got the response.
  // Compare against the attempted bytes, not a local file the user could have reverted.
  const uncertain = new Set<Path>();
  for (const { path, id } of history.outgoing) {
    const now = remote.files.get(path) ?? null;
    if (now === id) remember(base, path, id);
    else if (now !== (base.get(path) ?? null)) uncertain.add(path);
  }
  const conflicts: Conflict[] = [];
  const edits: Edit[] = [];
  let pulled = 0;
  let receivedSinceSave = 0;
  const occupied = new Set(
    [...paths, ...skipped.map((x) => x.path)].map((x) => x.toLowerCase()),
  );
  const receive = async (path: Path, expected: Revision, id: Revision) => {
    const data = id ? await hub.read(id) : null;
    await vault.apply(path, expected, data);
    remember(base, path, id);
    pulled++;
    if (++receivedSinceSave >= 25) {
      await checkpoint(state);
      receivedSinceSave = 0;
    }
  };

  for (const path of paths) {
    const l = local.files.get(path) ?? null,
      r = remote.files.get(path) ?? null,
      b = base.get(path) ?? null;
    const action = direction(b, l, r);
    if (action === "same") {
      remember(base, path, r);
      continue;
    }
    if (action === "receive" && !uncertain.has(path)) {
      await receive(path, l, r);
      continue;
    }
    // A missing file alone is not proof of a local deletion (e.g. after a restore).
    if (action === "send" && (l !== null || deleted.has(path))) {
      edits.push({ path, id: l });
      continue;
    }
    if (resolution?.path === path) {
      if (
        resolution.choice === "local" ||
        (resolution.choice === "both" && l && !r)
      ) {
        edits.push({ path, id: l });
      } else {
        if (resolution.choice === "both" && l && r) {
          const copy = conflictCopy(path, l, occupied);
          await vault.apply(copy, null, await checkedRead(vault, path, l));
          edits.push({ path: copy, id: l });
        }
        await receive(path, l, r);
      }
      continue;
    }
    if (
      l &&
      b &&
      r &&
      !uncertain.has(path) &&
      path.toLowerCase().endsWith(".md")
    ) {
      const original = await checkedRead(vault, path, l);
      const merged = mergeNote(original, await hub.read(b), await hub.read(r));
      if (merged) {
        const id = blobId(merged);
        if (id !== l) {
          await vault.apply(path, l, merged);
          pulled++;
        }
        remember(base, path, r);
        if (id !== r) edits.push({ path, id });
        continue;
      }
    }
    conflicts.push({ path, local: l, remote: r });
  }
  // Incoming files are durable even if the following publish is interrupted.
  const unresolved = history.outgoing.filter(
    (item) =>
      uncertain.has(item.path) && conflicts.some((c) => c.path === item.path),
  );
  state.outgoing = mode === "sync" ? [...unresolved, ...edits] : unresolved;
  await checkpoint(state);
  if (mode === "sync" && edits.length) {
    state.head = await hub.publish(remote, edits, readForUpload);
    // These are the exact revisions sent. Later edits must survive for the next run.
    for (const edit of edits) remember(base, edit.path, edit.id);
    state.outgoing = unresolved;
    await checkpoint(state);
  }
  return {
    conflicts,
    skipped,
    pulled,
    sent: mode === "sync" ? edits.length : 0,
    pending: mode === "pull" ? edits.length : 0,
  };
}
