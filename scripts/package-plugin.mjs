import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

const files = [
  "plugin.json",
  "mcp.json",
  "skills/get-started/SKILL.md",
  "assets/logo.png",
  "assets/logo-dark.png",
  "assets/icon.png",
  "assets/icon-dark.png",
];

for (const file of files) {
  if (!lstatSync(file).isFile()) throw new Error(`Expected a regular package file at ${file}.`);
}

const dist = resolve("dist");
mkdirSync(dist, { recursive: true });
const staging = mkdtempSync(join(dist, ".package-"));
try {
  const archive = join(staging, "faisabilis-plugin.zip");
  execFileSync("zip", ["-X", "-q", archive, ...files], { stdio: "inherit" });
  renameSync(archive, join(dist, "faisabilis-plugin.zip"));
  console.log("dist/faisabilis-plugin.zip");
} finally {
  rmSync(staging, { recursive: true, force: true });
}
