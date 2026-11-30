import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { TEMP_ROOT } from "./temp-root.mjs";

const CLI = fileURLToPath(new URL("../bin/agent-computer-use.mjs", import.meta.url));
const FAKE_REGISTRY = new URL("./fixtures/fake-registry.mjs", import.meta.url).href;

// A launchctl that only writes down what it was asked, first on PATH, so uninstall cannot stop
// a real keep-awake job on the machine running the tests.
function fakeLaunchctl(directory) {
  const bin = path.join(directory, "bin");
  const log = path.join(directory, "launchctl.log");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "launchctl"), `#!/bin/sh\necho "$*" >> "${log}"\nexit 1\n`, { mode: 0o755 });
  return { PATH: `${bin}:${process.env.PATH}`, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : []) };
}

test("install copies the host and extension and registers them with Chrome", { skip: process.platform === "win32" }, (t) => {
  const home = fs.mkdtempSync(path.join(TEMP_ROOT, "acu-home-"));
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

test("on Windows, install registers the host in the registry for the installed browsers", { skip: process.platform !== "win32" }, (t) => {
  const home = fs.mkdtempSync(path.join(TEMP_ROOT, "acu-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const localAppData = path.join(home, "AppData", "Local");
  fs.mkdirSync(path.join(localAppData, "Google", "Chrome", "User Data"), { recursive: true });
  fs.mkdirSync(path.join(localAppData, "Microsoft", "Edge", "User Data"), { recursive: true });
  const stateDir = path.join(home, ".agent-computer-use");
  const registryFile = path.join(home, "registry.json");
  const env = { ...process.env, USERPROFILE: home, LOCALAPPDATA: localAppData, AGENT_COMPUTER_USE_HOME: stateDir, ACU_TEST_REGISTRY: registryFile };
  const run = (...args) => execFileSync(process.execPath, ["--import", FAKE_REGISTRY, CLI, ...args], { env, encoding: "utf8" });
  const readRegistry = () => (fs.existsSync(registryFile) ? JSON.parse(fs.readFileSync(registryFile, "utf8")) : {});

  run("install");

  for (const file of ["native-host.mjs", "native-messaging.mjs", "paths.mjs"]) {
    assert.ok(fs.existsSync(path.join(stateDir, "host", file)), `host/${file} was copied`);
  }
  assert.ok(fs.existsSync(path.join(stateDir, "extension", "manifest.json")));
  const launcherPath = path.join(stateDir, "native-host.cmd");
  // install was told to use stateDir through AGENT_COMPUTER_USE_HOME, and Chrome starts the host without that variable.
  assert.equal(
    fs.readFileSync(launcherPath, "utf8"),
    `@echo off\r\nset "AGENT_COMPUTER_USE_HOME=${stateDir}"\r\n"${process.execPath}" "${path.join(stateDir, "host", "native-host.mjs")}" %*\r\n`,
  );
  const manifestPath = path.join(stateDir, "com.agentcomputeruse.host.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  assert.equal(manifest.path, launcherPath);
  assert.deepEqual(manifest.allowed_origins, ["chrome-extension://ihapafjdgdhggebaglklkgenffidmejp/"]);
  // Chromium and Brave have no user data folder, so they are not registered.
  assert.deepEqual(readRegistry(), {
    "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.agentcomputeruse.host": manifestPath,
    "HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\com.agentcomputeruse.host": manifestPath,
  });

  // A second install with a store ID keeps the origins allowed before.
  const storeId = "abcdefghijklmnopabcdefghijklmnop";
  run("install", "--extension-id", storeId);
  assert.deepEqual(JSON.parse(fs.readFileSync(manifestPath, "utf8")).allowed_origins, [
    "chrome-extension://ihapafjdgdhggebaglklkgenffidmejp/",
    `chrome-extension://${storeId}/`,
  ]);

  // No host is running, so doctor fails, but it finds the registration first.
  let doctorOutput;
  try {
    run("doctor");
  } catch (error) {
    doctorOutput = error.stdout;
  }
  assert.match(doctorOutput, /^ok {3}native host registered for 2 browser\(s\): Chrome, Edge$/m);
  assert.match(doctorOutput, /^ok {3}host launcher at /m);
  assert.match(doctorOutput, /^FAIL extension not reachable\. /m);

  run("uninstall");
  assert.deepEqual(readRegistry(), {});
  assert.equal(fs.existsSync(path.join(stateDir, "host")), false);
  assert.equal(fs.existsSync(path.join(stateDir, "extension")), false);
  assert.equal(fs.existsSync(launcherPath), false);
  assert.equal(fs.existsSync(manifestPath), false);
});
