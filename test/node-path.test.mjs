import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { stableNodePath } from "../src/paths.mjs";
import { TEMP_ROOT } from "./temp-root.mjs";

const CLI = fileURLToPath(new URL("../bin/agent-computer-use.mjs", import.meta.url));

// A node on PATH that is the running node under another name, like /opt/homebrew/bin/node.
function nodeLink(directory) {
  fs.mkdirSync(directory, { recursive: true });
  const link = path.join(directory, "node");
  fs.symlinkSync(process.execPath, link);
  return link;
}

test("stableNodePath prefers a node on PATH that is not in a version-specific folder", (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(TEMP_ROOT, "acu-node-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cellar = nodeLink(path.join(root, "opt/homebrew/Cellar/node/26.13.1_4/bin"));
  const nvm = nodeLink(path.join(root, ".nvm/versions/node/v22.1.0/bin"));
  const fnm = nodeLink(path.join(root, "fnm/node-versions/v22.1.0/installation/bin"));
  const stable = nodeLink(path.join(root, "opt/homebrew/bin"));
  const other = path.join(root, "other/bin");
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(other, "node"), "#!/bin/sh\n", { mode: 0o755 });
  const pathOf = (...directories) => directories.join(path.delimiter);

  assert.equal(stableNodePath({ pathEnv: pathOf(path.dirname(cellar), path.dirname(nvm), path.dirname(fnm), path.dirname(stable)) }), stable, "skips the versioned folders");
  assert.equal(stableNodePath({ pathEnv: pathOf(other, path.dirname(stable)) }), stable, "skips a node that is a different program");
  assert.equal(stableNodePath({ pathEnv: pathOf("bin", ".", "", path.join(root, "missing"), path.dirname(stable)) }), stable, "skips relative, empty and missing folders");
  assert.equal(stableNodePath({ pathEnv: pathOf(path.dirname(cellar), path.dirname(nvm)) }), process.execPath, "falls back when every node is versioned");
  assert.equal(stableNodePath({ pathEnv: pathOf(other, path.join(root, "missing")) }), process.execPath, "falls back when no node on PATH is this one");
  assert.equal(stableNodePath({ pathEnv: "" }), process.execPath);
  assert.equal(stableNodePath({ pathEnv: pathOf(path.dirname(stable)), execPath: path.join(root, "gone") }), path.join(root, "gone"), "falls back when it cannot tell what is running");
  assert.equal(stableNodePath({ pathEnv: pathOf(path.dirname(cellar)), execPath: cellar }), cellar);
});

// Windows gets a .cmd launcher, and its node is always the running one.
test("install writes the stable node path into the launcher and the MCP settings it prints", { skip: process.platform === "win32" }, (t) => {
  const home = fs.mkdtempSync(path.join(TEMP_ROOT, "acu-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, process.platform === "darwin" ? "Library/Application Support/Google/Chrome" : ".config/google-chrome"), { recursive: true });
  const stateDir = path.join(home, ".agent-computer-use");
  const cellar = nodeLink(path.join(fs.realpathSync(home), "opt/homebrew/Cellar/node/26.13.1_4/bin"));
  const stable = nodeLink(path.join(fs.realpathSync(home), "opt/homebrew/bin"));
  const env = { ...process.env, HOME: home, AGENT_COMPUTER_USE_HOME: stateDir, PATH: [path.dirname(cellar), path.dirname(stable), process.env.PATH].join(path.delimiter) };

  const output = execFileSync(process.execPath, [CLI, "install"], { env, encoding: "utf8" });

  const launcher = fs.readFileSync(path.join(stateDir, "native-host.sh"), "utf8");
  assert.match(launcher, new RegExp(`^exec '${stable.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}' `, "m"));
  assert.equal(launcher.includes("Cellar"), false);
  assert.match(output, new RegExp(`command: ${stable.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n`));
});
