import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const files = [
  "plugin.json", "mcp.json", "skills/get-started/SKILL.md",
  "assets/logo.png", "assets/logo-dark.png", "assets/icon.png", "assets/icon-dark.png",
];

test("package creates a portable draft ZIP with square theme icons and only the approved files", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "faisabilis-package-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const file of files) {
    const destination = join(root, file);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(file, destination);
  }
  for (const file of [".env", "node_modules/private/index.js", "data/plugin.db", "dist/server/index.js"]) {
    const destination = join(root, file);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, "excluded synthetic fixture");
  }
  const script = fileURLToPath(new URL("../scripts/package-plugin.mjs", import.meta.url));
  execFileSync(process.execPath, [script], { cwd: root });
  const zip = join(root, "dist", "faisabilis-plugin.zip");
  const entries = execFileSync("unzip", ["-Z", "-1", zip], { encoding: "utf8" }).trim().split("\n");
  assert.deepEqual(entries.sort(), [...files].sort());
  assert.ok(entries.every((entry) => !/(^|\/)(?:\.env[^/]*|node_modules|.*\.(?:db|sqlite3?))(?:\/|$)/.test(entry)));
  const readBytes = (path: string) => execFileSync("unzip", ["-p", zip, path]);
  const read = (path: string) => readBytes(path).toString("utf8");
  const manifest = JSON.parse(read("plugin.json"));
  const extension = manifest.extensions["com.openai"];
  assert.equal(manifest.$schema, "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json");
  assert.equal(extension.onboardingSkill, "./skills/get-started/SKILL.md");
  assert.ok(extension.interface.shortDescription.length < 30);
  const iconPaths = new Set<string>();
  for (const icon of ["logo", "logoDark", "composerIcon", "composerIconDark"]) {
    const path = extension.interface[icon].slice(2);
    assert.ok(entries.includes(path));
    iconPaths.add(path);
    const png = readBytes(path);
    assert.deepEqual(png.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const width = png.readUInt32BE(16);
    assert.equal(width, png.readUInt32BE(20));
    assert.ok(width >= 48 && width <= 4096 && png.length <= 5 * 1024 * 1024);
  }
  assert.equal(iconPaths.size, 4);
  assert.deepEqual(JSON.parse(read("mcp.json")).mcpServers, {
    faisabilis: {
      type: "streamable-http", url: "https://chatgpt.faisabilis.fr/mcp",
      extensions: { "com.openai": { auth: { type: "none" } } },
    },
  });
  assert.match(read("skills/get-started/SKILL.md"), /^---\nname: get-started\ndescription: [^\n]+\n---\n/);
});
