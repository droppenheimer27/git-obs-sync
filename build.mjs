import { build, context } from "esbuild";
import { readFile } from "node:fs/promises";

const licenses = [
  "node-diff3/LICENSE.md",
  "valibot/LICENSE.md",
  "@noble/hashes/LICENSE",
];
const notices = await Promise.all(
  licenses.map(
    async (path) =>
      path.split("/LICENSE")[0] +
      "\n" +
      (await readFile("node_modules/" + path, "utf8")),
  ),
);
const config = {
  entryPoints: ["src/main.ts"],
  bundle: true,
  format: "cjs",
  target: "es2020",
  platform: "browser",
  external: ["obsidian"],
  outfile: "main.js",
  logLevel: "info",
  footer: {
    js: notices
      .join("\n")
      .split("\n")
      .map((line) => "// " + line)
      .join("\n"),
  },
};
if (process.argv.includes("--watch")) await (await context(config)).watch();
else await build(config);
