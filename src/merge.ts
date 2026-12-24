import { diff3Merge, diffComm, diffIndices } from "node-diff3";
import { decode, encoder, type Bytes } from "./model";

function lines(data: Bytes): string[] | null {
  // Bound diff cost on a phone. Preserve line endings, including a missing final newline.
  if (data.length > 1_000_000) return null;
  const text = decode(data);
  if (text === null) return null;
  const rows = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  return rows.length <= 6000 ? rows : null;
}

export function mergeNote(
  local: Bytes,
  base: Bytes,
  remote: Bytes,
): Bytes | null {
  const a = lines(local),
    o = lines(base),
    b = lines(remote);
  if (!a || !o || !b) return null;
  const merged: string[] = [];
  for (const block of diff3Merge(a, o, b)) {
    if (block.conflict) {
      // diff3 groups adjacent edits. If every edit is a line replacement,
      // keep disjoint changes even when no untouched line separates them.
      const { a: left, o: original, b: right } = block.conflict;
      if (
        !original.length ||
        [left, right].some((side) =>
          diffIndices(original, side).some(
            (edit) => edit.buffer1[1] !== edit.buffer2[1],
          ),
        )
      )
        return null;
      for (const [i, old] of original.entries()) {
        const x = left[i],
          y = right[i];
        if (
          x === undefined ||
          y === undefined ||
          (x !== old && y !== old && x !== y)
        )
          return null;
        merged.push(x === old ? y : x);
      }
      continue;
    }
    merged.push(...block.ok);
  }
  return encoder.encode(merged.join(""));
}

export function previewDiff(local: Bytes, remote: Bytes): string | null {
  const a = lines(local),
    b = lines(remote);
  if (!a || !b) return null;
  const rows: string[] = [];
  for (const block of diffComm(a, b)) {
    if (block.common) continue;
    for (const line of block.buffer1) rows.push("- " + line.trimEnd());
    for (const line of block.buffer2) rows.push("+ " + line.trimEnd());
  }
  return rows.join("\n");
}
