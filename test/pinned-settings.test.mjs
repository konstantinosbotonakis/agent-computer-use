import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { installEnvironment } from "./install-environment.mjs";
import { TEMP_ROOT } from "./temp-root.mjs";

const PROJECT = fileURLToPath(new URL("..", import.meta.url));
const PACKAGE = JSON.parse(fs.readFileSync(path.join(PROJECT, "package.json"), "utf8"));

test("settings printed by an npm install pin the version that was installed", (t) => {
  const root = fs.mkdtempSync(path.join(TEMP_ROOT, "acu-root-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // Run from inside a node_modules folder, as npx does.
  const project = path.join(root, "node_modules", "@csltd", "agent-computer-use");
  fs.mkdirSync(project, { recursive: true });
  for (const entry of ["bin", "src", "extension", "package.json"]) fs.cpSync(path.join(PROJECT, entry), path.join(project, entry), { recursive: true });
  const { env, nodeArgs } = installEnvironment(path.join(root, "home"));

  const stdout = execFileSync(process.execPath, nodeArgs(path.join(project, "bin", "agent-computer-use.mjs"), "install"), { env, encoding: "utf8" });
  // On Windows npx is a .cmd script, which agents can only start through cmd.
  const npx = process.platform === "win32" ? `["/c", "npx", "-y", ` : `["-y", `;
  assert.ok(stdout.includes(`args:    ${npx}"@csltd/agent-computer-use@${PACKAGE.version}", "mcp"]`), stdout);
  assert.ok(stdout.includes(`npx @csltd/agent-computer-use@${PACKAGE.version} doctor`), stdout);
});
