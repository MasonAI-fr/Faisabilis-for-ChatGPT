import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const files = [
  "plugin.json", "mcp.json", "skills/get-started/SKILL.md", "skills/site-hunt/SKILL.md",
  "assets/logo.png", "assets/logo-dark.png", "assets/icon.png", "assets/icon-dark.png",
];

test("package creates a portable draft ZIP with square theme icons and only the approved files", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "faisabilis-package-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const file of [...files, ".agents/plugins/faisabilis.app.json", ".agents/plugins/marketplace.json"]) {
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
  const project = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(manifest.version, project.version);
  assert.equal(extension.onboardingSkill, "./skills/get-started/SKILL.md");
  assert.ok(extension.interface.shortDescription.length < 30);
  assert.equal(new URL(extension.interface.supportURL).protocol, "https:");
  const iconPaths = new Set<string>();
  for (const icon of ["logo", "logoDark", "composerIcon", "composerIconDark"]) {
    const path = extension.interface[icon].slice(2);
    assert.ok(entries.includes(path));
    iconPaths.add(path);
    const png = readBytes(path);
    assert.deepEqual(png.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const width = png.readUInt32BE(16);
    assert.equal(width, png.readUInt32BE(20));
    const minWidth = icon.startsWith("logo") ? 256 : 48;
    assert.ok(width >= minWidth && width <= 4096 && png.length <= 5 * 1024 * 1024);
  }
  assert.equal(iconPaths.size, 4);
  assert.deepEqual(JSON.parse(read("mcp.json")).mcpServers, {
    faisabilis: {
      type: "streamable-http", url: "https://chatgpt.faisabilis.fr/mcp",
      extensions: { "com.openai": { auth: { type: "none" } } },
    },
  });
  assert.match(read("skills/get-started/SKILL.md"), /^---\nname: get-started\ndescription: [^\n]+\n---\n/);
  assert.match(read("skills/site-hunt/SKILL.md"), /^---\nname: site-hunt\ndescription: [^\n]+\n---\n/);
  assert.equal(extension.review.test_cases.positive.length, 5);
  assert.equal(extension.review.test_cases.negative.length, 3);
  for (const positive of extension.review.test_cases.positive) {
    assert.ok([positive.description, positive.prompt, positive.tools_triggered, positive.expected_behavior]
      .every((value) => typeof value === "string" && value.trim().length > 0));
  }
  for (const negative of extension.review.test_cases.negative) {
    assert.ok([negative.description, negative.prompt].every((value) => typeof value === "string" && value.trim().length > 0));
  }
  assert.equal(extension.review.commerce, true);
  assert.ok(extension.review.commerce_description.trim());
  assert.ok(extension.publication.release_notes.trim());
  assert.equal(extension.apps, undefined);
  assert.equal(manifest.apps, undefined);

  const marketplace = JSON.parse(await readFile(join(root, ".agents/plugins/marketplace.json"), "utf8"));
  const work = join(root, marketplace.plugins[0].source.path);
  const localManifest = JSON.parse(await readFile(join(work, ".codex-plugin/plugin.json"), "utf8"));
  assert.equal(localManifest.name, manifest.name);
  assert.equal(localManifest.version, manifest.version);
  assert.equal(localManifest.skills, "./skills/");
  assert.equal(localManifest.apps, "./.app.json");
  assert.equal(localManifest.mcpServers, undefined);
  assert.deepEqual(JSON.parse(await readFile(join(work, localManifest.apps), "utf8")), {
    apps: { faisabilis: { id: "plugin_asdk_app_6b1a5c64dc0c8191b34339a2461d59f2" } },
  });
  assert.equal(await readFile(join(work, localManifest.skills, "site-hunt/SKILL.md"), "utf8"), read("skills/site-hunt/SKILL.md"));
  await assert.rejects(readFile(join(work, "mcp.json")), { code: "ENOENT" });
});
