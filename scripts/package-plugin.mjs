import { execFileSync } from "node:child_process";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const sharedFiles = [
  "skills/get-started/SKILL.md",
  "skills/site-hunt/SKILL.md",
  "assets/logo.png",
  "assets/logo-dark.png",
  "assets/icon.png",
  "assets/icon-dark.png",
];
const files = ["plugin.json", "mcp.json", ...sharedFiles];
const registeredConnection = ".agents/plugins/faisabilis.app.json";

for (const file of [...files, registeredConnection]) {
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

const work = join(dist, "faisabilis-work");
const manifest = JSON.parse(readFileSync("plugin.json", "utf8"));
const { interface: presentation, onboardingSkill } = manifest.extensions["com.openai"];
const compatibilityManifest = {
  name: manifest.name,
  version: manifest.version,
  description: manifest.description,
  author: manifest.author,
  skills: "./skills/",
  apps: "./.app.json",
  onboardingSkill,
  interface: { ...presentation, displayName: "Faisabilis Site Hunt" },
};
mkdirSync(join(work, ".codex-plugin"), { recursive: true });
for (const file of sharedFiles) {
  const target = join(work, file);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(file, target);
}
copyFileSync(registeredConnection, join(work, ".app.json"));
writeFileSync(join(work, ".codex-plugin", "plugin.json"), `${JSON.stringify(compatibilityManifest, null, 2)}\n`);
console.log("dist/faisabilis-work");
