import type { DataAdapter } from "obsidian";
import { blobId, encoder, SyncError, type Bytes, type Path } from "./model";

type Storage = Pick<
  DataAdapter,
  "exists" | "mkdir" | "list" | "writeBinary" | "readBinary" | "remove"
>;
const limit = 10;

/** Only prune snapshots created by this plugin. Never rotate before verifying a copy. */
export async function keepNote(
  storage: Storage,
  config: string,
  path: Path,
  data: Bytes,
) {
  if (!path.toLowerCase().endsWith(".md")) return;
  const root = config + "/git-obs-sync-recovery";
  const title = path.slice(path.lastIndexOf("/") + 1, -3);
  const folder =
    root +
    "/" +
    Array.from(title).slice(0, 40).join("") +
    "-" +
    blobId(encoder.encode(path)).slice(0, 12);
  const id = blobId(data);
  try {
    for (const dir of [root, folder]) {
      if (!(await storage.exists(dir))) await storage.mkdir(dir);
    }
    const saved = (await storage.list(folder)).files
      .filter(
        (file) =>
          file.startsWith(folder + "/") &&
          /^\d{13}-[0-9a-f]{40}\.md$/.test(file.slice(folder.length + 1)),
      )
      .sort();
    const suffix = "-" + id + ".md";
    const previous = saved.at(-1);
    const same = previous !== undefined && previous.endsWith(suffix);
    const copy = same ? previous : folder + "/" + Date.now() + suffix;
    if (!same) await storage.writeBinary(copy, data.buffer);
    const check = new Uint8Array(await storage.readBinary(copy));
    if (blobId(check) !== id) throw new Error("Backup verification failed");
    if (!same) {
      for (const old of saved.slice(0, Math.max(0, saved.length - limit + 1))) {
        await storage.remove(old);
      }
    }
  } catch {
    throw new SyncError(
      "Could not verify a local note backup. Sync stopped. Check storage and file access.",
    );
  }
}
