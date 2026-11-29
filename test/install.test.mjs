import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../bin/agent-computer-use.mjs", import.meta.url));

// A launchctl that only writes down what it was asked, first on PATH, so uninstall cannot stop
// a real keep-awake job on the machine running the tests.
function fakeLaunchctl(directory) {
  const bin = path.join(directory, "bin");
  const log = path.join(directory, "launchctl.log");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "launchctl"), `#!/bin/sh\necho "$*" >> "${log}"\nexit 1\n`, { mode: 0o755 });
  return { PATH: `${bin}:${process.env.PATH}`, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : []) };
}

test("install copies the host and extension and registers them with Chrome", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "acu-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const chromeDir = path.join(home, process.platform === "darwin" ? "Library/Application Support/Google/Chrome" : ".config/google-chrome");
  fs.mkdirSync(chromeDir, { recursive: true });
  const stateDir = path.join(home, ".agent-computer-use");
  const launchctl = fakeLaunchctl(path.join(home, "fake"));
  const env = { ...process.env, HOME: home, AGENT_COMPUTER_USE_HOME: stateDir, PATH: launchctl.PATH };

  execFileSync(process.execPath, [CLI, "install"], { env });

  for (const file of ["native-host.mjs", "native-messaging.mjs", "paths.mjs"]) {
    assert.ok(fs.existsSync(path.join(stateDir, "host", file)), `host/${file} was copied`);
  }
  assert.ok(fs.existsSync(path.join(stateDir, "extension", "manifest.json")));
  const launcher = fs.readFileSync(path.join(stateDir, "native-host.sh"), "utf8");
  assert.match(launcher, new RegExp(path.join(stateDir, "host", "native-host.mjs").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  const manifest = JSON.parse(fs.readFileSync(path.join(chromeDir, "NativeMessagingHosts", "com.agentcomputeruse.host.json"), "utf8"));
  assert.equal(manifest.path, path.join(stateDir, "native-host.sh"));
  assert.deepEqual(manifest.allowed_origins, ["chrome-extension://ihapafjdgdhggebaglklkgenffidmejp/"]);

  execFileSync(process.execPath, [CLI, "uninstall"], { env });
  assert.equal(fs.existsSync(path.join(stateDir, "host")), false);
  assert.equal(fs.existsSync(path.join(chromeDir, "NativeMessagingHosts", "com.agentcomputeruse.host.json")), false);
  // The keep-awake job is not tied to the state folder, so uninstall asks launchd to remove it,
  // and carries on when there is none (the fake exits with an error).
  assert.deepEqual(launchctl.calls(), process.platform === "darwin" ? ["remove com.agentcomputeruse.keepawake"] : []);
});
