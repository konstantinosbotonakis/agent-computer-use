import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const PROJECT = fileURLToPath(new URL("..", import.meta.url));
const PACKAGE = JSON.parse(fs.readFileSync(path.join(PROJECT, "package.json"), "utf8"));

test("settings printed by an npm install pin the version that was installed", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acu-root-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // Run from inside a node_modules folder, as npx does.
  const project = path.join(root, "node_modules", "@csltd", "agent-computer-use");
  fs.mkdirSync(project, { recursive: true });
  for (const entry of ["bin", "src", "extension", "package.json"]) fs.cpSync(path.join(PROJECT, entry), path.join(project, entry), { recursive: true });
  const home = path.join(root, "home");
  fs.mkdirSync(path.join(home, process.platform === "darwin" ? "Library/Application Support/Google/Chrome" : ".config/google-chrome"), { recursive: true });
  const env = { ...process.env, HOME: home, AGENT_COMPUTER_USE_HOME: path.join(home, ".agent-computer-use") };

  const stdout = execFileSync(process.execPath, [path.join(project, "bin", "agent-computer-use.mjs"), "install"], { env, encoding: "utf8" });
  assert.ok(stdout.includes(`args:    ["-y", "@csltd/agent-computer-use@${PACKAGE.version}", "mcp"]`), stdout);
  assert.ok(stdout.includes(`npx @csltd/agent-computer-use@${PACKAGE.version} doctor`), stdout);
});
