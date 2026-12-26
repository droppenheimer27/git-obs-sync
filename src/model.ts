import { sha1 } from "@noble/hashes/legacy.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import * as v from "valibot";

export type Bytes = Uint8Array<ArrayBuffer>;
export const oid = v.pipe(
  v.string(),
  v.regex(/^[0-9a-f]{40}$/),
  v.brand("ObjectId"),
);
export type Oid = v.InferOutput<typeof oid>;
export type Revision = Oid | null;
export const repoName = v.pipe(
  v.string(),
  v.regex(/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/),
  v.brand("Repository"),
);
export type RepoName = v.InferOutput<typeof repoName>;
export const branchName = v.pipe(
  v.string(),
  v.nonEmpty(),
  v.check((name) =>
    name.split("/").every((p) => !!p && p !== "." && p !== ".."),
  ),
);
export const maxBytes = 100_000_000;
export const encoder = new TextEncoder();

// Git blob IDs include the byte length, even for an empty file.
export function blobId(data: Bytes): Oid {
  const hash = sha1
    .create()
    .update(encoder.encode("blob " + data.byteLength + "\0"))
    .update(data);
  return v.parse(oid, bytesToHex(hash.digest()));
}
export function decode(data: Bytes): string | null {
  try {
    const text = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(data);
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
}

export class SyncError extends Error {
  constructor(
    message: string,
    readonly retryMs: number | null = null,
  ) {
    super(message);
  }
}
export class Changed extends SyncError {
  constructor() {
    super("Files changed during sync. Checking again.", 2000);
  }
}
export function messageOf(error: unknown): string {
  return error instanceof SyncError
    ? error.message
    : "Could not finish sync. Check file access and try again.";
}

// Never turn remote paths into OS or configuration paths.
export function isHidden(name: string, configDir: string): boolean {
  const path = name.toLowerCase(),
    config = configDir.toLowerCase();
  return (
    path === config ||
    path.startsWith(config + "/") ||
    path.split("/").some((part) => part.startsWith("."))
  );
}
export function portable(name: string): boolean {
  return (
    name.length > 0 &&
    name.normalize("NFC") === name &&
    name
      .split("/")
      .every(
        (part) =>
          part.length > 0 &&
          part.length <= 255 &&
          !part.startsWith(" ") &&
          !/[. ]$/.test(part) &&
          !/[\x00-\x1f<>:"\\|?*]/.test(part) &&
          !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part),
      )
  );
}
export const fileName = v.pipe(
  v.string(),
  v.check((name) => portable(name) && !isHidden(name, ".obsidian")),
  v.brand("VaultPath"),
);
export type Path = v.InferOutput<typeof fileName>;
export const pathOf = (name: string): Path => v.parse(fileName, name);

export type Index = Map<Path, Oid>;
export interface Issue {
  readonly path: string;
  readonly reason: string;
}
export interface Inventory {
  readonly files: Index;
  readonly skipped: Issue[];
}
export const inventory = (): Inventory => ({ files: new Map(), skipped: [] });
export function skipReason(name: string, size: number): string | null {
  if (!portable(name)) return "Name is not portable between devices";
  if (size > maxBytes)
    return Math.ceil(size / 1e6) + " MB exceeds the 100 MB limit";
  return null;
}
export interface VaultPort {
  readonly configDir: string;
  scan(): Promise<Inventory>;
  read(path: Path): Promise<Bytes | null>;
  backup(path: Path, data: Bytes): Promise<void>;
  apply(path: Path, expected: Revision, data: Bytes | null): Promise<void>;
}
export type Identity = Readonly<{ id: number; branch: string }>;
export type Snapshot = Inventory &
  Identity &
  (
    | { readonly kind: "empty" }
    | { readonly kind: "ready"; readonly head: Oid; readonly tree: Oid }
  );
export type Ready = Extract<Snapshot, { kind: "ready" }>;
export type Edit = { readonly path: Path; readonly id: Revision };
export interface Remote {
  snapshot(previous?: Revision): Promise<Snapshot>;
  read(id: Oid): Promise<Bytes>;
  initialize(path: Path, data: Bytes): Promise<Oid>;
  publish(
    remote: Ready,
    edits: readonly Edit[],
    read: (path: Path, id: Oid) => Promise<Bytes>,
  ): Promise<Oid>;
}
export interface Conflict {
  readonly path: Path;
  readonly local: Revision;
  readonly remote: Revision;
}
export type Resolution = Conflict & {
  readonly choice: "local" | "remote" | "both";
};
export type Mode = "pull" | "sync";
export interface Result {
  readonly conflicts: Conflict[];
  readonly skipped: Issue[];
  readonly pending: number;
  readonly pulled: number;
  readonly sent: number;
}
export function remember(index: Index, path: Path, id: Revision): void {
  if (id === null) index.delete(path);
  else index.set(path, id);
}
export async function checkedRead(
  vault: VaultPort,
  path: Path,
  expected: Oid,
): Promise<Bytes> {
  const data = await vault.read(path);
  if (!data || blobId(data) !== expected) throw new Changed();
  return data;
}
