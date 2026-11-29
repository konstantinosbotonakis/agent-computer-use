import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const PROJECT = fileURLToPath(new URL("..", import.meta.url));

// A copy of the project to install from, so a test can change its files.
function projectCopy(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acu-build-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, "project");
  fs.mkdirSync(project);
  for (const entry of ["bin", "src", "extension", "package.json"]) fs.cpSync(path.join(PROJECT, entry), path.join(project, entry), { recursive: true });
  const home = path.join(root, "home");
  fs.mkdirSync(path.join(home, process.platform === "darwin" ? "Library/Application Support/Google/Chrome" : ".config/google-chrome"), { recursive: true });
  const stateDir = path.join(home, ".agent-computer-use");
  const env = { ...process.env, HOME: home, AGENT_COMPUTER_USE_HOME: stateDir };
  const install = () => {
    execFileSync(process.execPath, [path.join(project, "bin", "agent-computer-use.mjs"), "install"], { env });
    return {
      extension: fs.readFileSync(path.join(stateDir, "extension", "build-id.txt"), "utf8"),
      host: fs.readFileSync(path.join(stateDir, "host", "build-id.txt"), "utf8"),
    };
  };
  return { project, stateDir, install };
}

test("install writes the same build id next to the extension and the host", (t) => {
  const { install } = projectCopy(t);
  const { extension, host } = install();
  assert.match(extension, /^[0-9a-f]{16}\n$/);
  assert.equal(host, extension);
});

test("the build id stays the same when nothing changed, however often install runs", (t) => {
  const { install } = projectCopy(t);
  const first = install();
  assert.deepEqual(install(), first, "the id file itself, and the time, do not change it");
});

test("the build id changes when an extension file or a host file changes", (t) => {
  const { project, install } = projectCopy(t);
  const first = install().extension;

  fs.appendFileSync(path.join(project, "extension", "background.js"), "\n// changed\n");
  const second = install().extension;
  assert.notEqual(second, first);

  fs.appendFileSync(path.join(project, "src", "native-host.mjs"), "\n// changed\n");
  const third = install().extension;
  assert.notEqual(third, second, "a new host needs the extension to reload so that Chrome starts it");

  fs.writeFileSync(path.join(project, "extension", "new-file.txt"), "x");
  const fourth = install().extension;
  assert.notEqual(fourth, third, "a new file counts too");

  fs.appendFileSync(path.join(project, "extension", "icons", "icon-16.png"), "x");
  assert.notEqual(install().extension, fourth, "so does a file in a subfolder");
});

test("the extension in the repository has no build id, so a store build never reloads itself", () => {
  assert.equal(fs.existsSync(path.join(PROJECT, "extension", "build-id.txt")), false);
});
