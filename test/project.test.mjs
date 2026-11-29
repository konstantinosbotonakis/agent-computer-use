// Rules every change has to keep, so that what we publish installs and runs. These check the
// project as a whole rather than one feature: versions, what install copies, what the extension
// asks Chrome for, what npm publishes, and the documentation agents and users read.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { startMcpClient } from "./mcp-client.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
const readJson = (file) => JSON.parse(read(file));

// Every file in a folder of the repository, as a relative path with forward slashes.
function filesIn(folder) {
  return fs
    .readdirSync(path.join(ROOT, folder), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name !== ".DS_Store")
    .map((entry) => path.relative(ROOT, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"));
}

// install copies only these files to ~/.agent-computer-use/host. Chrome runs the host from there,
// where there is no node_modules folder.
const HOST_FILES = JSON.parse(read("bin/agent-computer-use.mjs").match(/const HOST_FILES = (\[[^\]]*\])/)?.[1] ?? "null");

// Each permission changes what Chrome asks users to accept and what the Chrome Web Store reviews.
// Change this list only together with PRIVACY.md and docs/chrome-web-store.md, after review.
const REVIEWED_PERMISSIONS = ["debugger", "nativeMessaging", "tabGroups", "tabs"];
const UNREVIEWED_MANIFEST_KEYS = [
  "host_permissions",
  "optional_permissions",
  "optional_host_permissions",
  "content_scripts",
  "externally_connectable",
  "web_accessible_resources",
];

test("package.json, package-lock.json and the extension manifest have the same version", () => {
  // doctor reports a mismatch as a failure, and the publish workflow refuses the release.
  const { version } = readJson("package.json");
  const lock = readJson("package-lock.json");
  assert.equal(lock.version, version, "package-lock.json");
  assert.equal(lock.packages[""].version, version, 'package-lock.json packages[""]');
  assert.equal(readJson("extension/manifest.json").version, version, "extension/manifest.json");
});

test("the installed host imports only Node built-ins and the other files install copies", () => {
  assert.ok(Array.isArray(HOST_FILES), "bin/agent-computer-use.mjs declares HOST_FILES");
  for (const file of HOST_FILES) {
    for (const [, specifier] of read(`src/${file}`).matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["']([^"']+)["']/g)) {
      if (specifier.startsWith("node:") || builtinModules.includes(specifier)) continue;
      const copied = specifier.startsWith("./") && HOST_FILES.includes(specifier.slice(2));
      assert.ok(copied, `src/${file} imports "${specifier}", which install does not copy. Add it to HOST_FILES in bin/agent-computer-use.mjs, or use a Node built-in.`);
    }
  }
});

test("the installed host writes to stdout only through native messaging", () => {
  // Chrome reads the host's stdout as length-prefixed messages, so anything else written there
  // breaks the connection. Log with console.error, which goes to stderr.
  for (const file of HOST_FILES) {
    const source = read(`src/${file}`);
    assert.doesNotMatch(source, /console\.(log|info|debug|table|dir)\s*\(/, `src/${file} logs to stdout. Use console.error.`);
    for (const write of source.match(/process\.stdout\.write\([^;]*/g) ?? []) {
      assert.match(write, /encodeMessage\(/, `src/${file}: ${write}`);
    }
  }
});

test("every file the extension manifest and popup refer to exists", () => {
  const manifest = readJson("extension/manifest.json");
  const referenced = [
    ...Object.values(manifest.icons ?? {}),
    ...Object.values(manifest.action?.default_icon ?? {}),
    manifest.background?.service_worker,
    manifest.action?.default_popup,
  ].filter(Boolean);
  if (manifest.action?.default_popup) {
    for (const [, reference] of read(`extension/${manifest.action.default_popup}`).matchAll(/\b(?:src|href)="([^"]+)"/g)) {
      if (!/^[a-z]+:/i.test(reference) && !reference.startsWith("#")) referenced.push(reference);
    }
  }
  assert.ok(referenced.length > 0);
  for (const file of referenced) assert.ok(fs.existsSync(path.join(ROOT, "extension", file)), `extension/${file} is referenced but missing`);
});

test("the extension asks only for reviewed permissions, and the store listing justifies each one", () => {
  const manifest = readJson("extension/manifest.json");
  const update = "Update REVIEWED_PERMISSIONS in test/project.test.mjs, PRIVACY.md and docs/chrome-web-store.md together, after review.";
  assert.deepEqual([...manifest.permissions].sort(), [...REVIEWED_PERMISSIONS].sort(), `The extension's permissions changed. ${update}`);
  for (const key of UNREVIEWED_MANIFEST_KEYS) assert.equal(manifest[key], undefined, `The manifest gained "${key}". ${update}`);
  const listing = read("docs/chrome-web-store.md");
  for (const permission of manifest.permissions) {
    assert.ok(listing.includes(`**${permission}:**`), `docs/chrome-web-store.md has no justification for the ${permission} permission`);
  }
});

test("the npm package contains every runtime file and none of the development folders", { timeout: 120_000 }, () => {
  const windows = process.platform === "win32";
  const output = execFileSync(windows ? "npm.cmd" : "npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: ROOT,
    encoding: "utf8",
    shell: windows,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const packed = new Set(JSON.parse(output)[0].files.map((file) => file.path));
  const needed = ["package.json", "README.md", "PRIVACY.md", "LICENSE", ...filesIn("bin"), ...filesIn("src"), ...filesIn("extension")];
  for (const file of needed) assert.ok(packed.has(file), `${file} is missing from the npm package. Check "files" in package.json.`);
  for (const file of packed) assert.doesNotMatch(file, /^(test|scripts|store|docs|dist|\.github)\//, `${file} should not be published`);
});

test("every JavaScript file parses", () => {
  // The extension's scripts are classic scripts that Chrome loads, so they are compiled the same
  // way without being run. Everything else is a module that Node checks.
  for (const file of filesIn("extension").filter((file) => file.endsWith(".js"))) {
    assert.doesNotThrow(() => new vm.Script(read(file), { filename: file }), file);
  }
  for (const file of [...filesIn("bin"), ...filesIn("src"), ...filesIn("scripts")].filter((file) => /\.m?js$/.test(file))) {
    const result = spawnSync(process.execPath, ["--check", path.join(ROOT, file)], { encoding: "utf8" });
    assert.equal(result.status, 0, `${file}\n${result.stderr}`);
  }
});

const hasSwiftCompiler = process.platform === "darwin" && spawnSync("swiftc", ["--version"]).status === 0;
test(
  "the desktop helper compiles with the real Swift compiler",
  {
    // The other desktop tests replace swiftc with a fake. CI's macOS runner has Xcode, so the
    // check never skips there; a Mac without the Command Line Tools skips it locally.
    skip: process.platform !== "darwin" ? "macOS only" : !hasSwiftCompiler && !process.env.CI ? "swiftc is not installed" : false,
    timeout: 300_000,
  },
  () => {
    const result = spawnSync("swiftc", ["-typecheck", "-swift-version", "5", path.join(ROOT, "src", "desktop-helper.swift")], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
  },
);

test("every MCP tool has a snake_case name and a description, and README.md documents it", async (t) => {
  const client = await startMcpClient();
  t.after(client.stop);
  const { result } = await client.call("tools/list", {});
  const readme = read("README.md");
  assert.ok(result.tools.length > 0);
  for (const tool of result.tools) {
    assert.match(tool.name, /^[a-z][a-z0-9_]*$/, tool.name);
    assert.ok((tool.description ?? "").length >= 20, `${tool.name} needs a description agents can act on`);
    assert.ok(readme.includes("`" + tool.name + "`"), `${tool.name} is missing from the tool tables in README.md`);
  }
});

