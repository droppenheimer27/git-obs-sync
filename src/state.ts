import * as v from "valibot";
import { branchName, fileName, oid, repoName, type RepoName } from "./model";
import type { History } from "./sync";

const secretName = v.pipe(v.string(), v.regex(/^[a-z0-9-]+$/));
export const settings = v.object({
  version: v.literal(1),
  repository: repoName,
  secret: secretName,
  id: v.number(),
  branch: branchName,
  initialized: v.boolean(),
  head: v.optional(v.nullable(oid)),
  outgoing: v.array(v.object({ path: fileName, id: v.nullable(oid) })),
  files: v.array(v.tuple([fileName, oid])),
});
export type Saved = v.InferOutput<typeof settings>;
export interface Link {
  repository: RepoName;
  secret: string;
  history: History;
}
export function unpack(saved: Saved): Link {
  const { repository, secret, id, branch, initialized, files, outgoing } =
    saved;
  return {
    repository,
    secret,
    history: {
      id,
      branch,
      initialized,
      head: saved.head ?? null,
      base: new Map(files),
      outgoing,
    },
  };
}
export function pack(link: Link): Saved {
  const {
    repository,
    secret,
    history: { id, branch, initialized, head, base, outgoing },
  } = link;
  return {
    version: 1,
    repository,
    secret,
    id,
    branch,
    initialized,
    head,
    files: [...base],
    outgoing: [...outgoing],
  };
}
// Keep the device marker and pending work out of the synced file tree.
export const deviceState = v.object({
  id: v.number(),
  branch: branchName,
  due: v.nullable(v.number()),
  deleted: v.array(v.string()),
});
