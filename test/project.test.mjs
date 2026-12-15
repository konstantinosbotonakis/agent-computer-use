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

// Every file in a folder of the repository, as a relative path with forward slashes. It walks the
// folders itself, because recursive readdirSync and Dirent.parentPath are missing from early
// Node 20 releases, which package.json supports.
function filesIn(folder) {
  const found = [];
  for (const entry of fs.readdirSync(path.join(ROOT, folder), { withFileTypes: true })) {
    const relative = `${folder}/${entry.name}`;
    if (entry.isDirectory()) found.push(...filesIn(relative));
    else if (entry.isFile() && entry.name !== ".DS_Store") found.push(relative);
  }
  return found;
}

// A string that starts with a scheme, such as https: or chrome-extension:, is not a file.
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

// Manifest fields whose values are file paths, whatever the file names end with.
const MANIFEST_PATH_FIELDS = [
  (manifest) => manifest.background?.service_worker,
  (manifest) => manifest.background?.page,
  (manifest) => manifest.background?.scripts,
  (manifest) => manifest.action?.default_popup,
  (manifest) => manifest.browser_action?.default_popup,
  (manifest) => manifest.page_action?.default_popup,
  (manifest) => manifest.options_page,
  (manifest) => manifest.options_ui?.page,
  (manifest) => manifest.devtools_page,
  (manifest) => manifest.side_panel?.default_path,
  (manifest) => manifest.sandbox?.pages,
  (manifest) => Object.values(manifest.chrome_url_overrides ?? {}),
  (manifest) => (manifest.content_scripts ?? []).flatMap((script) => [...(script.js ?? []), ...(script.css ?? [])]),
  (manifest) => (manifest.declarative_net_request?.rule_resources ?? []).map((resource) => resource.path),
];

// Any other string in the manifest that looks like a file of the extension, so a field missing from
// the list above is still covered when its file has a usual extension. Match patterns with a
// wildcard name groups of files, not one file, so they are left out.
const EXTENSION_FILE = /\.(js|mjs|html|css|json|png|svg|jpe?g|gif|webp|ico)$/i;
function filesByExtension(value) {
  if (typeof value === "string") return EXTENSION_FILE.test(value) && !HAS_SCHEME.test(value) && !value.includes("*") ? [value] : [];
  if (Array.isArray(value)) return value.flatMap(filesByExtension);
  if (value && typeof value === "object") return Object.values(value).flatMap(filesByExtension);
  return [];
}

function manifestFiles(manifest) {
  const named = MANIFEST_PATH_FIELDS.flatMap((field) => [field(manifest) ?? []].flat());
  return [...new Set([...named, ...filesByExtension(manifest)])];
}

// src and href attributes in every quoting style HTML allows: double, single and none.
const HTML_REFERENCE = /\b(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;

// The names in the first column of README.md's tables, such as "| `click`, `hover` | ...".
function documentedTools(readme) {
  const names = new Set();
  for (const line of readme.split("\n")) {
    const firstCell = line.match(/^\|([^|]*)\|/)?.[1] ?? "";
    for (const [, name] of firstCell.matchAll(/`([^`]+)`/g)) names.add(name);
  }
  return names;
}

// install copies only these files to ~/.agent-computer-use/host. Chrome runs the host from there,
// where there is no node_modules folder.
const HOST_FILES = JSON.parse(read("bin/agent-computer-use.mjs").match(/const HOST_FILES = (\[[^\]]*\])/)?.[1] ?? "null");

// Each permission changes what Chrome asks users to accept and what the Chrome Web Store reviews.
// Change this list only together with PRIVACY.md and docs/chrome-web-store.md, after review.
const REVIEWED_PERMISSIONS = ["debugger", "nativeMessaging", "scripting", "storage", "tabGroups", "tabs"];
// Optional permissions are asked for only when the user turns a feature on, in the popup.
const REVIEWED_OPTIONAL_PERMISSIONS = ["identity", "identity.email"];
const REVIEWED_OPTIONAL_HOST_PERMISSIONS = ["http://*/*", "https://*/*"];
const UNREVIEWED_MANIFEST_KEYS = [
  "host_permissions",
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
    // Each write has to be exactly one encoded frame, with nothing added before or after it.
    for (const [, write] of source.matchAll(/(process\.stdout\.write\([^\n]*)/g)) {
      assert.match(write, /^process\.stdout\.write\(encodeMessage\([\w.$]+\)\);?\s*$/, `src/${file}: ${write}`);
    }
  }
});

test("every file the extension manifest and its pages refer to exists", () => {
  const extension = path.join(ROOT, "extension");
  // Chrome can only load files inside the extension, so a path that leads out of it is broken even
  // when the repository has a file there.
  const check = (file, from) => {
    // A path starting with / is relative to the extension's root, as Chrome reads it.
    const resolved = path.resolve(extension, file.startsWith("/") ? `.${file}` : file);
    const relative = path.relative(extension, resolved);
    assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative), `${from} refers to ${file}, which is outside the extension`);
    assert.ok(fs.existsSync(resolved), `${from} refers to extension/${file}, which is missing`);
    return relative.split(path.sep).join("/");
  };
  const files = manifestFiles(readJson("extension/manifest.json")).map((file) => check(file, "manifest.json"));
  assert.ok(files.length > 0);
  // Pages can link to other pages. A for...of loop over the array also visits the pages pushed
  // while it runs, so every page found is scanned, each one once.
  const pages = files.filter((file) => file.endsWith(".html"));
  for (const page of pages) {
    for (const match of read(`extension/${page}`).matchAll(HTML_REFERENCE)) {
      const reference = (match[1] ?? match[2] ?? match[3]).split(/[?#]/)[0];
      if (!reference || HAS_SCHEME.test(reference) || reference.startsWith("//")) continue;
      const file = check(reference.startsWith("/") ? reference : path.posix.join(path.posix.dirname(page), reference), page);
      if (file.endsWith(".html") && !pages.includes(file)) pages.push(file);
    }
  }
});

test("the extension asks only for reviewed permissions, and the store listing justifies each one", () => {
  const manifest = readJson("extension/manifest.json");
  const update = "Update REVIEWED_PERMISSIONS, REVIEWED_OPTIONAL_PERMISSIONS or REVIEWED_OPTIONAL_HOST_PERMISSIONS in test/project.test.mjs, PRIVACY.md and docs/chrome-web-store.md together, after review.";
  assert.deepEqual([...manifest.permissions].sort(), [...REVIEWED_PERMISSIONS].sort(), `The extension's permissions changed. ${update}`);
  assert.deepEqual([...(manifest.optional_permissions ?? [])].sort(), [...REVIEWED_OPTIONAL_PERMISSIONS].sort(), `The extension's optional permissions changed. ${update}`);
  assert.deepEqual([...(manifest.optional_host_permissions ?? [])].sort(), [...REVIEWED_OPTIONAL_HOST_PERMISSIONS].sort(), `The extension's optional host permissions changed. ${update}`);
  for (const key of UNREVIEWED_MANIFEST_KEYS) assert.equal(manifest[key], undefined, `The manifest gained "${key}". ${update}`);
  const listing = read("docs/chrome-web-store.md");
  for (const permission of [...manifest.permissions, ...(manifest.optional_permissions ?? [])]) {
    assert.ok(listing.includes(`**${permission}:**`), `docs/chrome-web-store.md has no justification for the ${permission} permission`);
  }
  const hostPermissions = (manifest.optional_host_permissions ?? []).map((pattern) => `\`${pattern}\``).join(" and ");
  assert.ok(listing.includes(`**Host permissions ${hostPermissions}:**`), "docs/chrome-web-store.md has no justification for the optional host permissions");
});

test("the npm package contains every runtime file and none of the development folders", { timeout: 120_000 }, () => {
  const windows = process.platform === "win32";
  const output = execFileSync(windows ? "npm.cmd" : "npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: ROOT,
    encoding: "utf8",
    shell: windows,
    stdio: ["ignore", "pipe", "pipe"],
  });
  // npm 11 prints a list with one entry per package. npm 12, which the publish workflow installs,
  // prints an object keyed by package name.
  const parsed = JSON.parse(output);
  const [pack] = Array.isArray(parsed) ? parsed : Object.values(parsed);
  const packed = new Set(pack.files.map((file) => file.path));
  const needed = ["package.json", "README.md", "PRIVACY.md", "LICENSE", ...filesIn("bin"), ...filesIn("src"), ...filesIn("extension")];
  for (const file of needed) assert.ok(packed.has(file), `${file} is missing from the npm package. Check "files" in package.json.`);
  for (const file of packed) assert.doesNotMatch(file, /^(test|scripts|store|docs|dist|\.github)\//, `${file} should not be published`);
});

test("every JavaScript file parses", () => {
  // The extension's .js files are classic scripts unless the manifest makes the service worker a
  // module, so they are compiled as Chrome loads them, without being run. Modules, which is
  // everything else, are checked by Node.
  const background = readJson("extension/manifest.json").background ?? {};
  const moduleWorker = background.type === "module" ? `extension/${background.service_worker}` : null;
  const modules = [...filesIn("bin"), ...filesIn("src"), ...filesIn("scripts")].filter((file) => /\.m?js$/.test(file));
  for (const file of filesIn("extension").filter((file) => /\.m?js$/.test(file))) {
    if (file.endsWith(".mjs") || file === moduleWorker) modules.push(file);
    else assert.doesNotThrow(() => new vm.Script(read(file), { filename: file }), file);
  }
  for (const file of modules) {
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

test("every MCP tool has a snake_case name, a description and a row in a README.md tool table", async (t) => {
  const client = await startMcpClient();
  t.after(client.stop);
  const { result } = await client.call("tools/list", {});
  const documented = documentedTools(read("README.md"));
  assert.ok(result.tools.length > 0);
  for (const tool of result.tools) {
    assert.match(tool.name, /^[a-z][a-z0-9_]*$/, tool.name);
    assert.ok((tool.description ?? "").length >= 20, `${tool.name} needs a description agents can act on`);
    assert.ok(documented.has(tool.name), `${tool.name} has no row in a tool table in README.md`);
  }
});

